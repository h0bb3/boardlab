// SPDX-License-Identifier: GPL-3.0-only
// Headless Kortlabbet MCP session: executes the canonical Kortlabbet tool set directly on the
// native freerouting-rs engine and renders PNG board previews via preview-png.js.

import crypto from 'node:crypto';
import path from 'node:path';
import { DEMO_BOARDS, INSTRUCTIONS, TOOLS } from '../src/api/schema.js';
import {
  computeBoardDiff,
  explainBoardSummary,
  explainDrcIssue,
  explainDrcSummary,
  explainRoutingDiff,
} from '../src/doc/explain.js';
import {
  exportFabNative,
  inspectNative,
  loadDemoFiles,
  routeNative,
  sanitizeError,
} from './native-router.js';
import { renderBoardPng } from './preview-png.js';

const INLINE_LIMIT_BYTES = 65_536;
const MAX_DOWNLOAD_FILES = 64;
const MAX_DOWNLOAD_BYTES = 32 * 1024 * 1024;

export function safeDownloadFilename(name) {
  const clean = path.basename(String(name || '')).replace(/[^A-Za-z0-9._-]/g, '_');
  return clean && !clean.startsWith('.') ? clean.slice(0, 120) : 'export.bin';
}

function decodeInput(text, encoding = 'utf8') {
  if (encoding === 'base64') return Buffer.from(String(text), 'base64');
  return Buffer.from(String(text), 'utf8');
}

export function createHeadlessSession({ routerBin = null, fileStore = null } = {}) {
  const downloads = fileStore || createDownloadStore();

  /** @type {Array<{ revision: number, label: string, filename: string, format: string, boardBytes: Buffer, proBytes: Buffer | null, druBytes: Buffer | null, routedOutputName: string | null, routedOutputBytes: Buffer | null, inspect: object, drc: object }>} */
  let history = [];
  let cursor = -1;
  let proposal = null;
  let view = {
    front: true,
    back: true,
    pads: true,
    zones: true,
    ratsnest: true,
    issues: true,
    keepouts: true,
    highlight_net: '',
    highlight_component: '',
    focus_issue: '',
  };

  const current = () => (cursor >= 0 ? history[cursor] : null);
  const activeState = (target = 'active') => {
    if (target === 'proposal') {
      if (!proposal) throw new Error('There is no pending routing proposal.');
      return proposal;
    }
    if (target === 'active' && proposal) return proposal;
    const cur = current();
    if (!cur) throw new Error('No board is loaded. Call load_board first.');
    return cur;
  };

  function summaryOf(entry) {
    return {
      design_name: entry.inspect.design_name,
      filename: entry.filename,
      format: entry.format,
      bounds_mm: entry.inspect.bounds_mm,
      layers: entry.inspect.layers,
      rules_mm: entry.inspect.rules_mm,
      stats: entry.inspect.stats,
      drc: {
        passed: entry.drc.passed,
        error_count: entry.drc.error_count,
        warning_count: entry.drc.warning_count,
        unconnected_count: entry.drc.unconnected_count,
      },
    };
  }

  function statePayload() {
    const cur = current();
    if (!cur) {
      return {
        loaded: false,
        revision: 0,
        undo_depth: 0,
        redo_depth: 0,
        pending_proposal: null,
        summary: explainBoardSummary(null),
        available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
      };
    }
    return {
      loaded: true,
      revision: cur.revision,
      label: cur.label,
      undo_depth: cursor,
      redo_depth: history.length - 1 - cursor,
      board: summaryOf(cur),
      pending_proposal: proposal
        ? {
            base_revision: proposal.baseRevision,
            engine: proposal.engine,
            ms: Math.round(proposal.ms),
            sha256: proposal.sha256,
            diff: proposal.diff,
            drc: {
              passed: proposal.drc.passed,
              error_count: proposal.drc.error_count,
              warning_count: proposal.drc.warning_count,
              unconnected_count: proposal.drc.unconnected_count,
            },
          }
        : null,
      view,
      summary: explainBoardSummary(cur.inspect),
      available_demos: DEMO_BOARDS.map((d) => ({ id: d.id, label: d.label, format: d.format })),
    };
  }

  async function runTool(name, args = {}) {
    try {
      const a = args && typeof args === 'object' ? args : {};
      if (name === 'get_board_state') {
        return okJson(statePayload());
      }
      if (name === 'get_selection') {
        return okJson({
          mode: 'headless',
          selection: null,
          note: 'No live browser tab is attached; headless sessions have no interactive pointer selection.',
          view,
        });
      }
      if (name === 'load_board') {
        let loaded;
        if (a.demo) {
          loaded = loadDemoFiles(a.demo);
        } else if (a.filename && a.content) {
          loaded = {
            filename: a.filename,
            boardBytes: decodeInput(a.content, a.encoding),
            proBytes: a.pro_content ? decodeInput(a.pro_content, a.encoding) : null,
            druBytes: a.dru_content ? decodeInput(a.dru_content, a.encoding) : null,
          };
        } else {
          return errText('Provide either "demo" or both "filename" and "content".');
        }
        const { inspect, drc, ms } = await inspectNative({ ...loaded, routerBin });
        const rev = {
          revision: 1,
          label: `Loaded ${loaded.filename}`,
          filename: loaded.filename,
          format: inspect.format,
          boardBytes: loaded.boardBytes,
          proBytes: loaded.proBytes,
          druBytes: loaded.druBytes,
          routedOutputName: null,
          routedOutputBytes: null,
          inspect,
          drc,
        };
        history = [rev];
        cursor = 0;
        proposal = null;
        view.highlight_net = '';
        view.highlight_component = '';
        view.focus_issue = '';
        return okJson({
          loaded: true,
          revision: 1,
          ms: Math.round(ms),
          board: summaryOf(rev),
          summary: explainBoardSummary(inspect),
          drc_summary: explainDrcSummary(drc),
        });
      }
      if (name === 'route_board') {
        const cur = current();
        if (!cur) return errText('No board is loaded. Call load_board first.');
        const requestedWasm = a.engine === 'wasm';
        const res = await routeNative({
          filename: cur.filename,
          boardBytes: cur.boardBytes,
          proBytes: cur.proBytes,
          druBytes: cur.druBytes,
          maxPasses: a.max_passes ?? 40,
          seed: a.seed ?? 0,
          deterministic: requestedWasm ? true : (a.deterministic ?? true),
          maxTimeSecs: a.max_time_secs ?? 20,
          routerBin,
        });
        const engineNote = requestedWasm
          ? 'Headless MCP runs native freerouting-rs in deterministic mode (byte-identical to browser WASM).'
          : undefined;
        const diff = computeBoardDiff(cur.inspect, res.inspect);
        const nextBoardBytes = cur.format === 'kicad_pcb' ? res.routedBytes : cur.boardBytes;
        const candidate = {
          baseRevision: cur.revision,
          filename: cur.filename,
          format: cur.format,
          boardBytes: nextBoardBytes,
          proBytes: cur.proBytes,
          druBytes: cur.druBytes,
          routedOutputName: res.outputName,
          routedOutputBytes: res.routedBytes,
          inspect: res.inspect,
          drc: res.drc,
          sha256: res.sha256,
          ms: res.ms,
          engine: 'server',
          diff,
        };
        if (a.apply === true) {
          const nextRev = {
            revision: cur.revision + 1,
            label: `Routed (${res.inspect.stats.total_vias} vias, ${res.inspect.stats.open_connections} open)`,
            filename: cur.filename,
            format: cur.format,
            boardBytes: candidate.boardBytes,
            proBytes: candidate.proBytes,
            druBytes: candidate.druBytes,
            routedOutputName: candidate.routedOutputName,
            routedOutputBytes: candidate.routedOutputBytes,
            inspect: candidate.inspect,
            drc: candidate.drc,
          };
          history = history.slice(0, cursor + 1);
          history.push(nextRev);
          cursor = history.length - 1;
          proposal = null;
          return okJson({
            applied: true,
            revision: nextRev.revision,
            engine: 'server',
            ...(engineNote ? { engine_note: engineNote } : {}),
            ms: Math.round(res.ms),
            sha256: res.sha256,
            output_file: res.outputName,
            diff: { ...diff, changed_nets: diff.changed_nets.slice(0, 30) },
            drc: {
              passed: res.drc.passed,
              error_count: res.drc.error_count,
              warning_count: res.drc.warning_count,
              unconnected_count: res.drc.unconnected_count,
            },
            explanation: explainRoutingDiff(diff, { engine: 'server', ms: res.ms }),
          });
        }
        proposal = candidate;
        return okJson({
          applied: false,
          proposal_ready: true,
          base_revision: cur.revision,
          engine: 'server',
          ...(engineNote ? { engine_note: engineNote } : {}),
          ms: Math.round(res.ms),
          sha256: res.sha256,
          output_file: res.outputName,
          diff: { ...diff, changed_nets: diff.changed_nets.slice(0, 30) },
          drc: {
            passed: res.drc.passed,
            error_count: res.drc.error_count,
            warning_count: res.drc.warning_count,
            unconnected_count: res.drc.unconnected_count,
          },
          explanation: explainRoutingDiff(diff, { engine: 'server', ms: res.ms }),
          next_step: `Inspect with inspect_diff, run_drc, or preview_board, then commit with apply_proposal({ base_revision: ${cur.revision} }).`,
        });
      }
      if (name === 'inspect_diff') {
        const cur = current();
        if (!cur) return errText('No board is loaded.');
        const limit = Math.max(1, Math.min(200, Math.round(a.limit ?? 40)));
        if (proposal) {
          return okJson({
            comparing: `revision ${cur.revision} -> pending proposal`,
            base_revision: cur.revision,
            diff: { ...proposal.diff, changed_nets: proposal.diff.changed_nets.slice(0, limit) },
            explanation: explainRoutingDiff(proposal.diff, { engine: proposal.engine, ms: proposal.ms }),
          });
        }
        if (cursor > 0) {
          const prev = history[cursor - 1];
          const diff = computeBoardDiff(prev.inspect, cur.inspect);
          return okJson({
            comparing: `revision ${prev.revision} -> revision ${cur.revision}`,
            base_revision: prev.revision,
            diff: { ...diff, changed_nets: diff.changed_nets.slice(0, limit) },
            explanation: explainRoutingDiff(diff, { engine: 'server' }),
          });
        }
        return okJson({ comparing: 'none', message: 'No pending proposal or prior revision to diff against.' });
      }
      if (name === 'apply_proposal') {
        const cur = current();
        if (!cur) return errText('No board is loaded.');
        if (!proposal) return errText('No pending routing proposal to apply.');
        if (a.base_revision !== cur.revision || proposal.baseRevision !== cur.revision) {
          return errText(
            `Revision mismatch: expected base_revision ${cur.revision} (got ${a.base_revision}). Re-inspect before applying.`
          );
        }
        const nextRev = {
          revision: cur.revision + 1,
          label: `Routed (${proposal.inspect.stats.total_vias} vias, ${proposal.inspect.stats.open_connections} open)`,
          filename: proposal.filename,
          format: proposal.format,
          boardBytes: proposal.boardBytes,
          proBytes: proposal.proBytes,
          druBytes: proposal.druBytes,
          routedOutputName: proposal.routedOutputName,
          routedOutputBytes: proposal.routedOutputBytes,
          inspect: proposal.inspect,
          drc: proposal.drc,
        };
        history = history.slice(0, cursor + 1);
        history.push(nextRev);
        cursor = history.length - 1;
        proposal = null;
        return okJson({
          applied: true,
          revision: nextRev.revision,
          board: summaryOf(nextRev),
          drc_summary: explainDrcSummary(nextRev.drc),
        });
      }
      if (name === 'discard_proposal') {
        if (!proposal) return okJson({ discarded: false, message: 'No pending proposal.' });
        proposal = null;
        return okJson({ discarded: true, revision: current()?.revision ?? 0 });
      }
      if (name === 'run_drc') {
        const entry = activeState(a.target || 'active');
        return okJson({
          target: entry === proposal ? 'proposal' : 'current',
          revision: current()?.revision ?? 0,
          ...entry.drc,
          summary: explainDrcSummary(entry.drc),
        });
      }
      if (name === 'explain_issue') {
        const entry = activeState('active');
        if (a.net) {
          const netObj = (entry.inspect.nets || []).find((n) => n.name === a.net);
          if (!netObj) return errText(`Net "${a.net}" was not found on ${entry.inspect.design_name}.`);
          const relIssues = (entry.drc.issues || []).filter((i) => (i.nets || []).includes(a.net));
          if (a.focus !== false) {
            view.highlight_net = a.net;
            view.focus_issue = relIssues[0]?.id || '';
          }
          return okJson({
            net: netObj,
            issues: relIssues.map(explainDrcIssue),
            explanation:
              `Net ${netObj.name} has ${netObj.pin_count} pins, ${netObj.trace_count} trace segments (${netObj.length_mm} mm), ` +
              `${netObj.via_count} vias, and ${netObj.open_connections} open connection(s)` +
              `${netObj.has_pour ? ' (with a copper pour zone)' : ''}. ` +
              `${relIssues.length} DRC item(s) reference this net.`,
          });
        }
        const issues = entry.drc.issues || [];
        let issue = null;
        if (a.issue_id && a.issue_id !== 'this') {
          issue = issues.find((i) => i.id === a.issue_id) || null;
          if (!issue) return errText(`DRC issue "${a.issue_id}" not found.`);
        } else {
          issue = issues.find((i) => i.severity === 'error') || issues[0] || null;
        }
        if (!issue) {
          return okJson({
            issue: null,
            explanation: explainDrcSummary(entry.drc),
            unsupported_rules: entry.drc.unsupported_rules,
          });
        }
        if (a.focus !== false) {
          view.focus_issue = issue.id;
          view.highlight_net = issue.nets?.[0] || '';
        }
        return okJson(explainDrcIssue(issue));
      }
      if (name === 'set_view') {
        for (const k of ['front', 'back', 'pads', 'zones', 'ratsnest', 'issues', 'keepouts']) {
          if (typeof a[k] === 'boolean') view[k] = a[k];
        }
        if (typeof a.highlight_net === 'string') view.highlight_net = a.highlight_net;
        if (typeof a.highlight_component === 'string') view.highlight_component = a.highlight_component;
        if (typeof a.focus_issue === 'string') view.focus_issue = a.focus_issue;
        if (a.fit === true) view.focus_issue = '';
        return okJson({ view });
      }
      if (name === 'preview_board') {
        const entry = activeState(a.target || 'active');
        const renderView = {
          ...view,
          ...(a.focus_issue ? { focus_issue: a.focus_issue } : {}),
          ...(a.highlight_net ? { highlight_net: a.highlight_net } : {}),
        };
        const width = a.width ?? 960;
        const height = a.height ?? 640;
        const png = renderBoardPng(entry.inspect, { drc: entry.drc, view: renderView, width, height });
        const meta = {
          target: entry === proposal ? 'proposal' : 'current',
          revision: current()?.revision ?? 0,
          design_name: entry.inspect.design_name,
          width,
          height,
          open_connections: entry.inspect.stats.open_connections,
          vias: entry.inspect.stats.total_vias,
          drc_errors: entry.drc.error_count,
          drc_warnings: entry.drc.warning_count,
          view: renderView,
        };
        return {
          content: [
            { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
            { type: 'text', text: JSON.stringify(meta) },
          ],
        };
      }
      if (name === 'export_files') {
        const target = a.target ?? 'current';
        if (target !== 'current' && target !== 'proposal') {
          return errText('export_files target must be "current" or "proposal".');
        }
        const entry = activeState(target);
        const kind = a.kind;
        if (kind === 'board') {
          const outName = safeDownloadFilename(entry.routedOutputName || entry.filename);
          const bytes = entry.routedOutputBytes || entry.boardBytes;
          const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
          if (a.download) {
            const stored = downloads.put(outName, bytes, 'text/plain; charset=utf-8');
            return okJson({
              kind: 'board',
              filename: stored.filename,
              bytes: bytes.length,
              sha256,
              downloaded: true,
              fileId: stored.fileId,
              header: 'X-Kortlabbet-File',
            });
          }
          if (bytes.length > INLINE_LIMIT_BYTES) {
            return errText(
              `The inline export limit is 64 KiB (${outName} is ${bytes.length} bytes). Call export_files with download: true.`
            );
          }
          return okJson({
            kind: 'board',
            filename: outName,
            bytes: bytes.length,
            sha256,
            text: bytes.toString('utf8'),
          });
        }
        if (entry.format === 'dsn') {
          return errText(
            'Gerber/Excellon fabrication export is not available for Specctra .dsn routing files because routed traces live in the exported .ses session. Export kind: "board" (.ses), import it into the original KiCad .kicad_pcb, and export fabrication files from the .kicad_pcb.'
          );
        }
        const fab = await exportFabNative({
          filename: entry.filename,
          boardBytes: entry.boardBytes,
          proBytes: entry.proBytes,
          druBytes: entry.druBytes,
          routerBin,
        });
        if (kind === 'manifest') {
          return okJson({ kind: 'manifest', manifest: fab.manifest, ms: Math.round(fab.ms) });
        }
        const bundleJson = Buffer.from(
          JSON.stringify({ manifest: fab.manifest, files: fab.files }),
          'utf8'
        );
        const sha256 = crypto.createHash('sha256').update(bundleJson).digest('hex');
        const bundleName = safeDownloadFilename(
          `${entry.filename.replace(/\.(kicad_pcb|dsn)$/i, '')}-fab.json`
        );
        if (a.download) {
          const stored = downloads.put(bundleName, bundleJson, 'application/json');
          return okJson({
            kind: 'fab',
            filename: stored.filename,
            downloaded: true,
            fileId: stored.fileId,
            header: 'X-Kortlabbet-File',
            bytes: bundleJson.length,
            sha256,
            manifest: fab.manifest,
          });
        }
        if (bundleJson.length > INLINE_LIMIT_BYTES) {
          return errText(
            `The inline export limit is 64 KiB (fab package is ${bundleJson.length} bytes across ${fab.files.length} files). Call export_files with download: true or kind: "manifest".`
          );
        }
        return okJson({
          kind: 'fab',
          filename: bundleName,
          bytes: bundleJson.length,
          sha256,
          manifest: fab.manifest,
          files: fab.files,
        });
      }
      if (name === 'undo') {
        if (cursor <= 0) return errText('Nothing to undo.');
        cursor -= 1;
        proposal = null;
        return okJson({ undone: true, revision: current().revision, label: current().label });
      }
      if (name === 'redo') {
        if (cursor + 1 >= history.length) return errText('Nothing to redo.');
        cursor += 1;
        proposal = null;
        return okJson({ redone: true, revision: current().revision, label: current().label });
      }
      return errText(`Unknown tool "${name}".`);
    } catch (err) {
      return errText(sanitizeError(err?.message || err || 'Command failed.'));
    }
  }

  return {
    tools: TOOLS,
    instructions: INSTRUCTIONS,
    runTool,
    downloads,
  };
}

export function createDownloadStore() {
  const map = new Map();
  let totalBytes = 0;

  function put(filename, bytes, contentType = 'application/octet-stream') {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    if (buf.length > MAX_DOWNLOAD_BYTES) {
      throw new Error('Export exceeds maximum download size.');
    }
    while (map.size >= MAX_DOWNLOAD_FILES || totalBytes + buf.length > MAX_DOWNLOAD_BYTES) {
      const oldest = map.keys().next().value;
      if (!oldest) break;
      totalBytes -= map.get(oldest).bytes.length;
      map.delete(oldest);
    }
    const fileId = crypto.randomBytes(24).toString('hex');
    const safeName = safeDownloadFilename(filename);
    map.set(fileId, { filename: safeName, bytes: buf, contentType, createdAt: Date.now() });
    totalBytes += buf.length;
    return { fileId, filename: safeName, bytes: buf.length };
  }

  function get(fileId) {
    return map.get(String(fileId || '')) || null;
  }

  function remove(fileId) {
    const item = map.get(String(fileId || ''));
    if (!item) return false;
    totalBytes -= item.bytes.length;
    map.delete(String(fileId));
    return true;
  }

  return { put, get, remove };
}

function okJson(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] };
}

function errText(msg) {
  return { isError: true, content: [{ type: 'text', text: String(msg) }] };
}
