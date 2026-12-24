// SPDX-License-Identifier: GPL-3.0-only
// Safe native freerouting-rs runner for server-fallback routing, headless MCP, and fab export.

import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { partialRouteArgs } from '../src/router/wasi.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, '..');
export const DEMOS_DIR = path.join(REPO_ROOT, 'assets', 'demos');
export const DEFAULT_ROUTER_BIN = path.join(REPO_ROOT, 'router', 'target', 'release', 'freerouting-rs');

export const MAX_INPUT_BYTES = 12 * 1024 * 1024; // 12 MiB
export const MAX_CONCURRENT_JOBS = 2;

let activeJobs = 0;

export function sanitizeError(raw) {
  return String(raw || 'Router process failed.')
    .replace(/(?:[A-Za-z]:)?[\\/][^\s:'",)]+/g, '<path>')
    .slice(0, 600);
}

function validateFilename(filename) {
  const raw = String(filename || '');
  if (raw.includes('\0') || raw.includes('/') || raw.includes('\\') || path.basename(raw) !== raw) {
    throw new Error('Filename must be a plain .kicad_pcb or .dsn filename without path separators.');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}\.(kicad_pcb|dsn)$/i.test(raw)) {
    throw new Error('Filename must be a plain .kicad_pcb or .dsn filename.');
  }
  return raw;
}

function toBuffer(data, label) {
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data)
      : Buffer.from(String(data), 'utf8');
  if (buf.length === 0) throw new Error(`${label} is empty.`);
  if (buf.length > MAX_INPUT_BYTES) {
    throw new Error(`${label} exceeds the ${Math.round(MAX_INPUT_BYTES / (1024 * 1024))} MiB limit.`);
  }
  return buf;
}

function runRouterProcess(binPath, args, cwd, timeoutMs) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    execFile(
      binPath,
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        env: { PATH: process.env.PATH || '/usr/bin:/bin' },
      },
      (err, stdout, stderr) => {
        const ms = performance.now() - start;
        const log = `${stdout || ''}${stderr || ''}`;
        if (err) {
          // Exit code 3 means --verify-drc found clearance violations after writing outputs.
          if (typeof err.code === 'number' && err.code === 3) {
            return resolve({ exitCode: 3, ms, log });
          }
          if (err.killed) {
            return reject(new Error(`Server router timed out after ${Math.round(timeoutMs / 1000)} s.`));
          }
          return reject(new Error(`Server router failed: ${sanitizeError(log || err.message)}`));
        }
        resolve({ exitCode: 0, ms, log });
      }
    );
  });
}

async function withJobDir({ filename, boardBytes, proBytes, druBytes, routerBin }, fn) {
  const bin = routerBin || process.env.BOARDLAB_ROUTER_BIN || DEFAULT_ROUTER_BIN;
  if (!fs.existsSync(bin)) {
    throw new Error('Native freerouting-rs binary is not built. Run ./tools/build-router.sh.');
  }
  if (activeJobs >= MAX_CONCURRENT_JOBS) {
    const err = new Error('Server router is busy. Try again in a moment or use local WebAssembly routing.');
    err.statusCode = 429;
    throw err;
  }
  const safeName = validateFilename(filename);
  const stem = safeName.replace(/\.(kicad_pcb|dsn)$/i, '');
  const boardBuf = toBuffer(boardBytes, 'Board file');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'boardlab-job-'));
  activeJobs += 1;
  try {
    fs.writeFileSync(path.join(tmpDir, safeName), boardBuf);
    if (proBytes) {
      fs.writeFileSync(path.join(tmpDir, `${stem}.kicad_pro`), toBuffer(proBytes, '.kicad_pro file'));
    }
    if (druBytes) {
      fs.writeFileSync(path.join(tmpDir, `${stem}.kicad_dru`), toBuffer(druBytes, '.kicad_dru file'));
    }
    return await fn({ bin, tmpDir, safeName, stem, isDsn: /\.dsn$/i.test(safeName) });
  } catch (err) {
    const clean = new Error(sanitizeError(err?.message || err));
    if (err?.statusCode) clean.statusCode = err.statusCode;
    throw clean;
  } finally {
    activeJobs = Math.max(0, activeJobs - 1);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function inspectNative(opts) {
  return withJobDir(opts, async ({ bin, tmpDir, safeName, isDsn }) => {
    const args = ['-de', safeName, '--drc-only', '--inspect', 'inspect.json', '--drc-json', 'drc.json'];
    if (isDsn) args.push('--no-board-file');
    const { ms, log } = await runRouterProcess(bin, args, tmpDir, 20_000);
    const inspect = JSON.parse(fs.readFileSync(path.join(tmpDir, 'inspect.json'), 'utf8'));
    const drc = JSON.parse(fs.readFileSync(path.join(tmpDir, 'drc.json'), 'utf8'));
    return { inspect, drc, ms, log };
  });
}

export async function routeNative(opts) {
  const maxPasses = Math.max(1, Math.min(100, Math.round(Number(opts.maxPasses ?? 40) || 40)));
  const seed = Math.max(0, Math.round(Number(opts.seed ?? 0) || 0));
  const deterministic = opts.deterministic === true;
  const maxTimeSecs = Math.max(1, Math.min(60, Number(opts.maxTimeSecs ?? 20) || 20));
  const threads = deterministic ? 1 : Math.max(1, Math.min(4, Math.round(Number(opts.threads ?? 4) || 4)));

  return withJobDir(opts, async ({ bin, tmpDir, safeName, isDsn }) => {
    const outputName = isDsn ? '_boardlab_out.ses' : '_boardlab_out.kicad_pcb';
    const displayOutputName = isDsn
      ? safeName.replace(/\.dsn$/i, '.ses')
      : safeName.replace(/\.kicad_pcb$/i, '_routed.kicad_pcb');
    const args = [
      '-de',
      safeName,
      '-do',
      outputName,
      '-mp',
      String(maxPasses),
      '--seed',
      String(seed),
      '--inspect',
      'inspect.json',
      '--drc-json',
      'drc.json',
      '--verify-drc',
    ];
    if (deterministic) {
      args.push('--deterministic');
    } else {
      args.push('-j', String(threads), '--max-time', String(maxTimeSecs));
    }
    if (isDsn) args.push('--no-board-file');
    args.push(...partialRouteArgs(opts));

    const timeoutMs = (deterministic ? 60 : maxTimeSecs + 15) * 1000;
    const { exitCode, ms, log } = await runRouterProcess(bin, args, tmpDir, timeoutMs);
    const routedBytes = fs.readFileSync(path.join(tmpDir, outputName));
    const inspect = JSON.parse(fs.readFileSync(path.join(tmpDir, 'inspect.json'), 'utf8'));
    const drc = JSON.parse(fs.readFileSync(path.join(tmpDir, 'drc.json'), 'utf8'));
    const sha256 = crypto.createHash('sha256').update(routedBytes).digest('hex');
    return {
      outputName: displayOutputName,
      routedBytes,
      sha256,
      inspect,
      drc,
      drcClearanceExit: exitCode,
      ms,
      engine: 'server',
      deterministic,
      threads,
      log,
    };
  });
}

export async function exportFabNative(opts) {
  return withJobDir(opts, async ({ bin, tmpDir, safeName, stem, isDsn }) => {
    const args = ['-de', safeName, '--drc-only', '--export-fab', 'fab'];
    if (isDsn) args.push('--no-board-file');
    const { ms, log } = await runRouterProcess(bin, args, tmpDir, 25_000);
    const fabDir = path.join(tmpDir, 'fab');
    const manifestName = `${stem}-manifest.json`;
    const manifestText = fs.readFileSync(path.join(fabDir, manifestName), 'utf8');
    const manifest = JSON.parse(manifestText);
    const files = [];
    for (const entry of manifest.files || []) {
      const full = path.join(fabDir, entry.name);
      if (fs.existsSync(full)) {
        const text = fs.readFileSync(full, 'utf8');
        files.push({
          name: entry.name,
          function: entry.function,
          bytes: Buffer.byteLength(text, 'utf8'),
          text,
        });
      }
    }
    files.push({
      name: manifestName,
      function: 'Manifest',
      bytes: Buffer.byteLength(manifestText, 'utf8'),
      text: manifestText,
    });
    return { manifest, files, ms, log };
  });
}

export function loadDemoFiles(demoId) {
  const map = {
    sonde_xilinx: { filename: 'sonde_xilinx.kicad_pcb', pro: 'sonde_xilinx.kicad_pro' },
    ecc83: { filename: 'ecc83.kicad_pcb', pro: 'ecc83.kicad_pro' },
    pic_programmer: { filename: 'pic_programmer.kicad_pcb', pro: 'pic_programmer.kicad_pro' },
    'sonde_xilinx-dsn': { filename: 'sonde_xilinx.dsn', pro: null },
    'ecc83-dsn': { filename: 'ecc83.dsn', pro: null },
  };
  const entry = map[demoId];
  if (!entry) throw new Error(`Unknown demo board "${demoId}".`);
  const boardBytes = fs.readFileSync(path.join(DEMOS_DIR, entry.filename));
  const proBytes = entry.pro ? fs.readFileSync(path.join(DEMOS_DIR, entry.pro)) : null;
  return { filename: entry.filename, boardBytes, proBytes, druBytes: null };
}
