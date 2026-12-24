// SPDX-License-Identifier: GPL-3.0-only
// BoardLab WASI Preview 1 harness for running freerouting-rs.wasm in memory (browser Worker or Node).
// Adapted from the t720-wasm feasibility proof (953ce78); zero host filesystem paths, deterministic.

const enc = new TextEncoder();
const dec = new TextDecoder();

function normalizeVirtualPath(raw) {
  const s = raw.replace(/\\/g, '/').replace(/^\/+/, '').replace(/^\.\//, '');
  const parts = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  return parts.join('/');
}

/**
 * Executes a compiled freerouting-rs WASI WebAssembly.Module against an in-memory file map.
 *
 * @param {WebAssembly.Module} module
 * @param {string[]} argv                  CLI arguments (argv[0] is program name)
 * @param {Map<string, Uint8Array>} inputFiles  Virtual input files relative to preopened dir "."
 * @returns {Promise<{exitCode: number, ms: number, initialBytes: number, linearBytes: number, log: string, files: Map<string, Uint8Array>}>}
 */
export async function runWasi(module, argv, inputFiles) {
  const args = argv.map((s) => enc.encode(`${s}\0`));
  /** @type {Map<string, Uint8Array>} */
  const files = new Map();
  for (const [k, v] of inputFiles.entries()) {
    files.set(normalizeVirtualPath(k), v instanceof Uint8Array ? v : new Uint8Array(v));
  }
  /** @type {Map<string, { chunks: Uint8Array[], total: number }>} */
  const writes = new Map();
  const dirs = new Set(['', '.', 'fab']);
  /** @type {Map<number, { path: string, pos: number, writable: boolean, isDir: boolean }>} */
  const handles = new Map();
  let nextFd = 4;
  let mem = null;
  let log = '';
  let exitCode = 0;
  const EXIT_SENTINEL = {};

  const view = () => new DataView(mem.buffer);
  const u32 = (p, v) => view().setUint32(p, v, true);
  const u64 = (p, v) => view().setBigUint64(p, BigInt(v), true);
  const buf = (p, n) => new Uint8Array(mem.buffer, p, n);
  const readPath = (p, n) => normalizeVirtualPath(dec.decode(buf(p, n)));

  function materialize(name) {
    const w = writes.get(name);
    if (w) {
      const out = new Uint8Array(w.total);
      let off = 0;
      for (const ch of w.chunks) {
        out.set(ch, off);
        off += ch.length;
      }
      files.set(name, out);
      writes.delete(name);
      return out;
    }
    return files.get(name);
  }

  function writeStat(p, size, isDir) {
    buf(p, 64).fill(0);
    buf(p + 16, 1)[0] = isDir ? 3 : 4; // directory = 3, regular_file = 4
    u64(p + 24, 1);
    u64(p + 32, size);
    return 0;
  }

  function vectors(p, n, outPtr, fn) {
    let total = 0;
    for (let i = 0; i < n; i++, p += 8) {
      const ptr = view().getUint32(p, true);
      const len = view().getUint32(p + 4, true);
      const slice = buf(ptr, len);
      total += fn(slice);
    }
    u32(outPtr, total);
    return 0;
  }

  const wasi = {
    args_sizes_get(argcPtr, argvBufSizePtr) {
      u32(argcPtr, args.length);
      u32(argvBufSizePtr, args.reduce((sum, a) => sum + a.length, 0));
      return 0;
    },
    args_get(argvPtr, argvBufPtr) {
      let ptr = argvPtr;
      let b = argvBufPtr;
      for (const a of args) {
        u32(ptr, b);
        ptr += 4;
        buf(b, a.length).set(a);
        b += a.length;
      }
      return 0;
    },
    environ_sizes_get(countPtr, sizePtr) {
      u32(countPtr, 0);
      u32(sizePtr, 0);
      return 0;
    },
    environ_get() {
      return 0;
    },
    clock_time_get(_id, _precision, outPtr) {
      u64(outPtr, Math.floor(performance.now() * 1e6));
      return 0;
    },
    clock_res_get(_id, outPtr) {
      u64(outPtr, 1000);
      return 0;
    },
    random_get(p, n) {
      crypto.getRandomValues(buf(p, n));
      return 0;
    },
    fd_prestat_get(fd, outPtr) {
      if (fd !== 3) return 8; // EBADF
      u32(outPtr, 0); // dir
      u32(outPtr + 4, 1); // name_len = 1 (".")
      return 0;
    },
    fd_prestat_dir_name(fd, p, _len) {
      if (fd !== 3) return 8;
      buf(p, 1)[0] = 46; // '.'
      return 0;
    },
    fd_fdstat_get(fd, p) {
      buf(p, 24).fill(0);
      const h = handles.get(fd);
      const kind = fd === 3 || h?.isDir ? 3 : fd < 3 ? 2 : 4;
      buf(p, 1)[0] = kind;
      u64(p + 8, 0x3fffffffn);
      u64(p + 16, 0x3fffffffn);
      return 0;
    },
    fd_fdstat_set_flags() {
      return 0;
    },
    path_create_directory(_dirFd, pathPtr, pathLen) {
      const p = readPath(pathPtr, pathLen);
      dirs.add(p);
      return 0;
    },
    path_filestat_get(_dirFd, _flags, pathPtr, pathLen, outPtr) {
      const p = readPath(pathPtr, pathLen);
      if (dirs.has(p)) return writeStat(outPtr, 0, true);
      const f = materialize(p);
      if (!f) return 44; // ENOENT
      return writeStat(outPtr, f.length, false);
    },
    path_open(_dirFd, _dirflags, pathPtr, pathLen, oflags, _baseRights, _inheritRights, _fdflags, outFdPtr) {
      const p = readPath(pathPtr, pathLen);
      const wantDir = (oflags & 2) !== 0;
      const create = (oflags & 1) !== 0;
      const trunc = (oflags & 8) !== 0;
      if (wantDir || (dirs.has(p) && !create)) {
        if (!dirs.has(p)) return 44;
        handles.set(nextFd, { path: p, pos: 0, writable: false, isDir: true });
        u32(outFdPtr, nextFd++);
        return 0;
      }
      const exists = files.has(p) || writes.has(p);
      if (!exists && !create) return 44; // ENOENT
      if (!exists || trunc) {
        files.delete(p);
        writes.set(p, { chunks: [], total: 0 });
      }
      handles.set(nextFd, { path: p, pos: 0, writable: create || trunc, isDir: false });
      u32(outFdPtr, nextFd++);
      return 0;
    },
    fd_filestat_get(fd, outPtr) {
      if (fd === 3) return writeStat(outPtr, 0, true);
      const h = handles.get(fd);
      if (!h) return 8;
      if (h.isDir) return writeStat(outPtr, 0, true);
      const f = materialize(h.path);
      if (!f) return 44;
      return writeStat(outPtr, f.length, false);
    },
    fd_read(fd, iovsPtr, iovsLen, nreadPtr) {
      const h = handles.get(fd);
      if (!h) return 8;
      const f = materialize(h.path);
      if (!f) return 44;
      return vectors(iovsPtr, iovsLen, nreadPtr, (dst) => {
        const slice = f.subarray(h.pos, h.pos + dst.length);
        dst.set(slice);
        h.pos += slice.length;
        return slice.length;
      });
    },
    fd_write(fd, iovsPtr, iovsLen, nwrittenPtr) {
      if (fd !== 1 && fd !== 2) {
        const h = handles.get(fd);
        if (!h || !h.writable) return 8; // EBADF
      }
      return vectors(iovsPtr, iovsLen, nwrittenPtr, (src) => {
        if (fd === 1 || fd === 2) {
          log += dec.decode(src, { stream: true });
          return src.length;
        }
        const h = handles.get(fd);
        let w = writes.get(h.path);
        if (!w) {
          w = { chunks: [], total: 0 };
          writes.set(h.path, w);
        }
        const copy = src.slice();
        w.chunks.push(copy);
        w.total += copy.length;
        h.pos += copy.length;
        return src.length;
      });
    },
    fd_seek(fd, offsetBig, whence, outPosPtr) {
      const h = handles.get(fd);
      if (!h) return 8;
      const offset = Number(offsetBig);
      const size = materialize(h.path)?.length ?? 0;
      if (whence === 0) h.pos = Math.max(0, offset);
      else if (whence === 1) h.pos = Math.max(0, h.pos + offset);
      else if (whence === 2) h.pos = Math.max(0, size + offset);
      u64(outPosPtr, h.pos);
      return 0;
    },
    fd_readdir(fd, bufPtr, bufLen, cookieBig, bufusedPtr) {
      const h = handles.get(fd);
      const prefix = fd === 3 || !h || !h.path || h.path === '.' ? '' : `${h.path}/`;
      const allNames = new Set([...files.keys(), ...writes.keys()]);
      const names = [];
      for (const name of allNames) {
        if (prefix === '' && !name.includes('/')) names.push(name);
        else if (prefix && name.startsWith(prefix)) {
          const rest = name.slice(prefix.length);
          if (rest && !rest.includes('/')) names.push(rest);
        }
      }
      names.sort();
      const start = Number(cookieBig);
      let used = 0;
      const target = buf(bufPtr, bufLen);
      const dv = new DataView(mem.buffer, bufPtr, bufLen);
      for (let i = start; i < names.length; i++) {
        const nameBytes = enc.encode(names[i]);
        const entryLen = 24 + nameBytes.length;
        if (used + entryLen > bufLen) break;
        dv.setBigUint64(used, BigInt(i + 1), true); // d_next
        dv.setBigUint64(used + 8, BigInt(i + 10), true); // d_ino
        dv.setUint32(used + 16, nameBytes.length, true); // d_namlen
        target[used + 20] = 4; // regular file
        target.set(nameBytes, used + 24);
        used += entryLen;
      }
      u32(bufusedPtr, used);
      return 0;
    },
    fd_close(fd) {
      const h = handles.get(fd);
      if (h && h.writable) materialize(h.path);
      handles.delete(fd);
      return 0;
    },
    fd_sync() {
      return 0;
    },
    fd_datasync() {
      return 0;
    },
    path_unlink_file(_dirFd, pathPtr, pathLen) {
      const p = readPath(pathPtr, pathLen);
      const existed = files.delete(p) || writes.delete(p);
      return existed ? 0 : 44;
    },
    sched_yield() {
      return 0;
    },
    poll_oneoff() {
      return 0;
    },
    proc_exit(code) {
      exitCode = code;
      throw EXIT_SENTINEL;
    },
  };

  const t0 = performance.now();
  const { exports } = await WebAssembly.instantiate(module, {
    wasi_snapshot_preview1: wasi,
  });
  mem = exports.memory;
  const initialBytes = mem.buffer.byteLength;
  try {
    exports._start();
    exitCode = 0;
  } catch (err) {
    if (err !== EXIT_SENTINEL) {
      throw new Error(`WASM execution error: ${String(err)} | ${log.slice(-600)}`);
    }
  }
  const ms = performance.now() - t0;

  // Flush any remaining open write buffers
  for (const name of [...writes.keys()]) {
    materialize(name);
  }

  return {
    exitCode,
    ms,
    initialBytes,
    linearBytes: mem.buffer.byteLength,
    log: log + dec.decode(),
    files,
  };
}

function makeInputMap({ filename, boardBytes, proBytes, druBytes }) {
  const safeName = filename.replace(/^.*[/\\]/, '');
  const stem = safeName.replace(/\.(kicad_pcb|dsn)$/i, '');
  const map = new Map();
  map.set(safeName, boardBytes instanceof Uint8Array ? boardBytes : enc.encode(String(boardBytes)));
  if (proBytes) {
    map.set(`${stem}.kicad_pro`, proBytes instanceof Uint8Array ? proBytes : enc.encode(String(proBytes)));
  }
  if (druBytes) {
    map.set(`${stem}.kicad_dru`, druBytes instanceof Uint8Array ? druBytes : enc.encode(String(druBytes)));
  }
  return { safeName, stem, map };
}

export async function sha256Hex(bytes) {
  const hashBuf = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(hashBuf), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Parses a board and runs structured DRC in WASM without routing.
 */
export async function inspectBoardWasm(module, { filename, boardBytes, proBytes, druBytes }) {
  const { safeName, map } = makeInputMap({ filename, boardBytes, proBytes, druBytes });
  const isDsn = /\.dsn$/i.test(safeName);
  const argv = [
    'freerouting-rs',
    '-de',
    safeName,
    '--drc-only',
    '--inspect',
    'inspect.json',
    '--drc-json',
    'drc.json',
  ];
  if (isDsn) argv.push('--no-board-file');
  const res = await runWasi(module, argv, map);
  if (res.exitCode !== 0) {
    throw new Error(`Board load failed (exit ${res.exitCode}): ${res.log.trim().slice(-500)}`);
  }
  const inspectRaw = res.files.get('inspect.json');
  const drcRaw = res.files.get('drc.json');
  if (!inspectRaw || !drcRaw) {
    throw new Error('WASM inspect did not produce inspect.json and drc.json.');
  }
  return {
    inspect: JSON.parse(dec.decode(inspectRaw)),
    drc: JSON.parse(dec.decode(drcRaw)),
    ms: res.ms,
    linearBytes: res.linearBytes,
    log: res.log,
  };
}

/** Arguments that limit a run to some nets and around some boxes (mm, as in inspect). */
export function partialRouteArgs({ onlyNets = [], avoid = [] }) {
  return [
    ...onlyNets.flatMap(net => ['--only-net', net]),
    ...avoid.flatMap(box => ['--avoid', box.join(',')]),
  ];
}

/**
 * Routes a board in WASM (--deterministic by default since wasm32-wasip1 is single-threaded)
 * and returns the routed output file, inspect JSON, DRC report, timing, and SHA-256 hash.
 */
export async function routeBoardWasm(
  module,
  { filename, boardBytes, proBytes, druBytes, maxPasses = 40, seed = 0, verifyDrc = true, onlyNets, avoid }
) {
  const { safeName, map } = makeInputMap({ filename, boardBytes, proBytes, druBytes });
  const isDsn = /\.dsn$/i.test(safeName);
  const internalOut = isDsn ? '_boardlab_out.ses' : '_boardlab_out.kicad_pcb';
  const outputName = isDsn
    ? safeName.replace(/\.dsn$/i, '.ses')
    : safeName.replace(/\.kicad_pcb$/i, '_routed.kicad_pcb');
  const argv = [
    'freerouting-rs',
    '-de',
    safeName,
    '-do',
    internalOut,
    '-mp',
    String(Math.max(1, Math.min(100, Math.round(maxPasses)))),
    '--seed',
    String(Math.max(0, Math.round(seed))),
    '--deterministic',
    '--inspect',
    'inspect.json',
    '--drc-json',
    'drc.json',
  ];
  if (isDsn) argv.push('--no-board-file');
  if (verifyDrc) argv.push('--verify-drc');
  argv.push(...partialRouteArgs({ onlyNets, avoid }));
  const res = await runWasi(module, argv, map);
  // Exit code 3 means --verify-drc detected clearance violations, but routed output + drc.json were written.
  if (res.exitCode !== 0 && res.exitCode !== 3) {
    throw new Error(`Routing failed (exit ${res.exitCode}): ${res.log.trim().slice(-600)}`);
  }
  const routedBytes = res.files.get(internalOut);
  const inspectRaw = res.files.get('inspect.json');
  const drcRaw = res.files.get('drc.json');
  if (!routedBytes || !inspectRaw || !drcRaw) {
    throw new Error(`Router did not emit expected outputs (${internalOut}, inspect.json, drc.json).`);
  }
  return {
    outputName,
    routedBytes,
    sha256: await sha256Hex(routedBytes),
    inspect: JSON.parse(dec.decode(inspectRaw)),
    drc: JSON.parse(dec.decode(drcRaw)),
    drcClearanceExit: res.exitCode,
    ms: res.ms,
    linearBytes: res.linearBytes,
    log: res.log,
  };
}

/**
 * Exports RS-274X Gerbers, Excellon drill file, and manifest in WASM without re-routing.
 */
export async function exportFabWasm(module, { filename, boardBytes, proBytes, druBytes }) {
  const { safeName, stem, map } = makeInputMap({ filename, boardBytes, proBytes, druBytes });
  const isDsn = /\.dsn$/i.test(safeName);
  const argv = [
    'freerouting-rs',
    '-de',
    safeName,
    '--drc-only',
    '--export-fab',
    'fab',
  ];
  if (isDsn) argv.push('--no-board-file');
  const res = await runWasi(module, argv, map);
  if (res.exitCode !== 0) {
    throw new Error(`Fabrication export failed (exit ${res.exitCode}): ${res.log.trim().slice(-500)}`);
  }
  const manifestBytes = res.files.get(`fab/${stem}-manifest.json`);
  if (!manifestBytes) {
    throw new Error('Fabrication export did not produce manifest JSON.');
  }
  const manifest = JSON.parse(dec.decode(manifestBytes));
  const exportedFiles = [];
  for (const entry of manifest.files || []) {
    const data = res.files.get(`fab/${entry.name}`);
    if (data) {
      exportedFiles.push({
        name: entry.name,
        function: entry.function,
        bytes: data.length,
        text: dec.decode(data),
      });
    }
  }
  exportedFiles.push({
    name: `${stem}-manifest.json`,
    function: 'Manifest',
    bytes: manifestBytes.length,
    text: dec.decode(manifestBytes),
  });
  return {
    manifest,
    files: exportedFiles,
    ms: res.ms,
    log: res.log,
  };
}
