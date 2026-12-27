// SPDX-License-Identifier: GPL-3.0-only
// Unit & integration tests for BoardLab browser-direct BYOK / local LLM providers,
// bound secret storage hygiene (sessionStorage default vs opt-in localStorage),
// cross-tab isolation (B1), strict download blocking (B2), history privacy on provider switch (I1),
// bounded response reading (I2/N3), Gemini tool-call parity (I3/N6), abort/error history safety (I4/N5),
// history character budgets (N4), SSE streaming, and real local OpenAI-compatible HTTP mock.

import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import {
  buildDesignerSystemPrompt,
  createAiAgent,
  MAX_HISTORY_CHARS,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_ROUNDS,
  parseToolArguments,
  serializeToolResultForLlm,
} from '../../src/ai/agent.js';
import {
  buildGeminiContents,
  createAiConfigStore,
  MAX_STREAM_BYTES,
  PROVIDERS,
  redactSecrets,
  streamProviderTurn,
  toGeminiSchema,
  validateEndpointUrl,
  validateModelName,
} from '../../src/ai/providers.js';
import { createBridge } from '../../src/api/bridge.js';
import { createCommands } from '../../src/api/commands.js';
import { TOOLS } from '../../src/api/schema.js';
import { createStore } from '../../src/doc/state.js';
import { HOME_URL, isSharedOrigin, pageOrigin } from '../../src/origin.js';
import { createZigbeeProject, setRequirement, summarizeProjectStatus } from '../../src/eda/project.js';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) {
      return map.has(k) ? map.get(k) : null;
    },
    setItem(k, v) {
      map.set(k, String(v));
    },
    removeItem(k) {
      map.delete(k);
    },
    keys() {
      return [...map.keys()];
    },
  };
}

function makeFakeSseResponse(chunks, { status = 200, contentType = 'text/event-stream; charset=utf-8' } = {}) {
  const enc = new TextEncoder();
  let idx = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers({ 'content-type': contentType }),
    body: {
      getReader() {
        return {
          async read() {
            if (idx >= chunks.length) return { done: true, value: undefined };
            return { done: false, value: enc.encode(chunks[idx++]) };
          },
          async cancel() {
            idx = chunks.length;
          },
          releaseLock() {},
        };
      },
    },
    async text() {
      return chunks.join('');
    },
  };
}

test('Endpoint URL and model validation enforce HTTPS for remote hosts and allow localhost HTTP', () => {
  assert.equal(validateEndpointUrl('anthropic', 'https://evil.example/v1'), PROVIDERS.anthropic.defaultBaseUrl);
  assert.equal(validateEndpointUrl('gemini', 'http://127.0.0.1:9999'), PROVIDERS.gemini.defaultBaseUrl);
  assert.equal(validateEndpointUrl('openrouter', 'https://attacker.test'), PROVIDERS.openrouter.defaultBaseUrl);

  assert.equal(validateEndpointUrl('ollama', 'http://localhost:11434/v1/'), 'http://localhost:11434/v1');
  assert.equal(validateEndpointUrl('custom', 'http://127.0.0.1:8080/v1?foo=bar#baz'), 'http://127.0.0.1:8080/v1');
  assert.equal(validateEndpointUrl('custom', 'https://llm.example.com/v1/'), 'https://llm.example.com/v1');

  assert.throws(() => validateEndpointUrl('custom', 'http://[::1]:8080/v1'), /HTTPS/i);

  assert.throws(() => validateEndpointUrl('custom', 'http://llm.example.com/v1'), /HTTPS/i);
  assert.throws(() => validateEndpointUrl('custom', 'http://192.168.1.50:8080/v1'), /HTTPS/i);
  assert.throws(() => validateEndpointUrl('custom', 'javascript:alert(1)'), /https:\/\//i);
  assert.throws(() => validateEndpointUrl('custom', 'file:///etc/passwd'), /https:\/\//i);
  assert.throws(() => validateEndpointUrl('custom', 'https://user:pass@llm.example.com/v1'), /credentials/i);

  assert.equal(validateModelName('gemini', 'models/gemini-2.5-flash'), 'gemini-2.5-flash');
  assert.throws(() => validateModelName('gemini', '../v1/other?key=bad'), /Gemini model/i);
  assert.throws(() => validateModelName('anthropic', 'claude bad space'), /whitespace/i);
});

test('Key storage binds keys to {provider, origin, key}, defaults to sessionStorage, and isolates multi-tab localStorage (B1 + N1)', () => {
  const sharedLocal = makeMemoryStorage();
  const tabBSession = makeMemoryStorage();
  const tabASession = makeMemoryStorage();

  // Tab B configures Anthropic in sessionStorage (rememberKey: false)
  const anthTok = 'test-mock-anth-alpha-111111';
  const tabB1 = createAiConfigStore({ storageSession: tabBSession, storageLocal: sharedLocal });
  const stB1 = tabB1.configure({
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    apiKey: anthTok,
    rememberKey: false,
    enabled: true,
  });
  assert.equal(stB1.active, true);
  assert.equal(stB1.keyStorage, 'session');
  assert.equal('apiKey' in stB1, false);
  assert.equal(JSON.stringify(stB1).includes(anthTok), false);
  assert.equal(sharedLocal.getItem('boardlab.ai.key'), null);
  assert.deepEqual(JSON.parse(tabBSession.getItem('boardlab.ai.key')), {
    provider: 'anthropic',
    origin: 'https://api.anthropic.com',
    key: anthTok,
  });

  // Tab A saves a custom endpoint to shared localStorage (rememberKey: true)
  const customTok = 'test-mock-custom-bravo-222222';
  const tabA = createAiConfigStore({ storageSession: tabASession, storageLocal: sharedLocal });
  tabA.configure({
    provider: 'custom',
    baseUrl: 'https://a.example/v1',
    model: 'remote-m',
    apiKey: customTok,
    rememberKey: true,
    enabled: true,
  });

  // B1 Direction 1: Tab B reloads — sessionStorage config+key win coherently; Anthropic key is NEVER paired with a.example!
  const tabBReloaded = createAiConfigStore({ storageSession: tabBSession, storageLocal: sharedLocal });
  assert.equal(tabBReloaded.publicState().provider, 'anthropic');
  assert.equal(tabBReloaded.publicState().endpointOrigin, 'https://api.anthropic.com');
  assert.equal(tabBReloaded.getApiKey(), anthTok);

  // N9: Tab B saving a session-only update must NOT clobber Tab A's remembered localStorage config/key
  tabBReloaded.configure({
    provider: 'anthropic',
    model: 'claude-opus-4-6',
    apiKey: '',
    keepExistingKey: true,
    rememberKey: false,
    enabled: true,
  });
  assert.ok(sharedLocal.getItem('boardlab.ai.key'), 'Session-only save in Tab B must not wipe Tab A localStorage key');

  // B1 Direction 2: Stray sessionStorage key for custom + localStorage config for Anthropic -> stray key discarded, NEVER sent to Anthropic!
  const straySession = makeMemoryStorage();
  const anthLocal = makeMemoryStorage();
  const tabAnth = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: anthLocal });
  tabAnth.configure({
    provider: 'anthropic',
    model: 'claude-sonnet-4-6',
    apiKey: anthTok,
    rememberKey: true,
    enabled: true,
  });
  straySession.setItem(
    'boardlab.ai.key',
    JSON.stringify({ provider: 'custom', origin: 'https://a.example', key: customTok })
  );
  const reloadedStray = createAiConfigStore({ storageSession: straySession, storageLocal: anthLocal });
  assert.equal(reloadedStray.publicState().provider, 'anthropic');
  assert.equal(reloadedStray.getApiKey(), anthTok, 'Must use bound localStorage Anthropic key, never stray custom session key');
  assert.equal(straySession.getItem('boardlab.ai.key'), null, 'Stray mismatched session key must be purged');

  // B1 Tampered/mismatched origin in secret JSON -> discarded
  const badOriginSess = makeMemoryStorage();
  badOriginSess.setItem(
    'boardlab.ai.config',
    JSON.stringify({ enabled: true, provider: 'custom', model: 'm', baseUrl: 'https://b.example/v1', rememberKey: false })
  );
  badOriginSess.setItem(
    'boardlab.ai.key',
    JSON.stringify({ provider: 'custom', origin: 'https://a.example', key: customTok })
  );
  const badOriginStore = createAiConfigStore({ storageSession: badOriginSess, storageLocal: makeMemoryStorage() });
  assert.equal(badOriginStore.getApiKey(), '');
  assert.equal(badOriginSess.getItem('boardlab.ai.key'), null);

  // B1 Legacy raw-string key without provider+origin binding -> discarded (never migrated!)
  const legacySess = makeMemoryStorage();
  legacySess.setItem(
    'boardlab.ai.config',
    JSON.stringify({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-4-6', baseUrl: 'https://api.anthropic.com', rememberKey: false })
  );
  legacySess.setItem('boardlab.ai.key', 'legacy-plain-string-key-0000');
  const legacyStore = createAiConfigStore({ storageSession: legacySess, storageLocal: makeMemoryStorage() });
  assert.equal(legacyStore.getApiKey(), '');
  assert.equal(legacyStore.publicState().active, false);
  assert.equal(legacySess.getItem('boardlab.ai.key'), null);

  // Opt-in localStorage -> opt-out sessionStorage -> provider switch -> origin switch -> clearKey
  const sess = makeMemoryStorage();
  const loc = makeMemoryStorage();
  const store = createAiConfigStore({ storageSession: sess, storageLocal: loc });
  store.configure({ provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: anthTok, rememberKey: true, enabled: true });
  assert.equal(store.publicState().keyStorage, 'local');
  assert.equal(sess.getItem('boardlab.ai.key'), null);
  store.configure({ provider: 'anthropic', model: 'claude-opus-4-6', apiKey: '', keepExistingKey: true, rememberKey: false, enabled: true });
  assert.equal(store.publicState().keyStorage, 'session');
  assert.equal(loc.getItem('boardlab.ai.key'), null);

  // Switching provider clears previous key
  store.configure({ provider: 'custom', baseUrl: 'https://host-a.example/v1', model: 'm1', apiKey: '', keepExistingKey: true, enabled: true });
  assert.equal(store.getApiKey(), '');
  store.configure({ provider: 'custom', baseUrl: 'https://host-a.example/v1', model: 'm1', apiKey: customTok, enabled: true });
  assert.equal(store.getApiKey(), customTok);
  // Changing origin on custom endpoint clears key
  store.configure({ provider: 'custom', baseUrl: 'https://host-b.example/v1', model: 'm1', apiKey: '', keepExistingKey: true, enabled: true });
  assert.equal(store.getApiKey(), '');

  // N1: Ollama pointed at remote HTTPS host must report isLocal: false and billed: true
  const remoteOllama = store.configure({
    provider: 'ollama',
    baseUrl: 'https://ollama.remote.example/v1',
    model: 'qwen2.5:14b',
    enabled: true,
  });
  assert.equal(remoteOllama.isLocal, false);
  assert.equal(remoteOllama.billed, true);

  store.clearKey();
  assert.equal(sess.getItem('boardlab.ai.key'), null);
  assert.equal(loc.getItem('boardlab.ai.key'), null);
});

test('B2: Truthy non-boolean download payloads ("true", 1, {}, []) are blocked by both createAiAgent and createCommands', async () => {
  // 1. Test real createCommands directly
  const docStore = createStore();
  docStore.loadInitial({
    filename: 'dummy.kicad_pcb',
    format: 'kicad_pcb',
    boardBytes: new TextEncoder().encode('(kicad_pcb)'),
    proBytes: null,
    druBytes: null,
    routedOutputName: 'dummy.kicad_pcb',
    routedOutputBytes: new TextEncoder().encode('(kicad_pcb)'),
    inspect: { design_name: 'dummy', bounds_mm: [0, 0, 10, 10], layers: ['F.Cu'], rules_mm: {}, stats: { open_connections: 0, total_vias: 0 } },
    drc: { error_count: 0, warning_count: 0, issues: [], unsupported_rules: [] },
  });
  const realCommands = createCommands({
    store: docStore,
    routerClient: {},
    board2d: { setData() {} },
    schematic2d: { setData() {} },
  });

  for (const badVal of ['true', 1, {}, []]) {
    const res = await realCommands.run('export_files', { kind: 'board', download: badVal });
    assert.equal(res.ok, false, `createCommands must reject non-boolean download=${JSON.stringify(badVal)}`);
    assert.match(res.error, /boolean/i);
  }

  // 2. Test through createAiAgent with all truthy bypass payloads
  const cfg = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfg.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', enabled: true });

  const bypassPayloads = [true, 'true', 1, {}, []];
  let roundIdx = 0;
  const toolOutcomes = [];
  const agent = createAiAgent({
    configStore: cfg,
    commands: realCommands,
    tools: TOOLS,
    onToolDone: (_id, ev) => toolOutcomes.push(ev),
    fetchImpl: async () => {
      if (roundIdx++ === 0) {
        const calls = bypassPayloads.map((val, i) => ({
          id: `dl_${i}`,
          type: 'function',
          function: { name: 'export_files', arguments: JSON.stringify({ kind: 'board', download: val }) },
        }));
        return makeFakeSseResponse([
          `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: calls.map((c, index) => ({ index, ...c })) }, finish_reason: 'tool_calls' }] })}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      return makeFakeSseResponse([
        'data: {"choices":[{"delta":{"content":"All download attempts blocked."},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  const out = await agent.send('Try downloading');
  assert.equal(out.ok, true);
  assert.equal(toolOutcomes.length, bypassPayloads.length);
  for (const ev of toolOutcomes) {
    assert.equal(ev.answer.ok, false);
    assert.match(ev.answer.error, /Automatic browser file downloads are disabled/i);
  }
});

test('I1: Switching provider or origin automatically clears prior local chat history so local prompts never leak to cloud', async () => {
  const cfg = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfg.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen', enabled: true });

  const sentBodies = [];
  const agent = createAiAgent({
    configStore: cfg,
    commands: { async run() { return { ok: true, result: {} }; } },
    tools: TOOLS.slice(0, 1),
    fetchImpl: async (_url, init) => {
      sentBodies.push(JSON.parse(init.body));
      return makeFakeSseResponse([
        'data: {"choices":[{"delta":{"content":"Ack."},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });

  await agent.send('Confidential local schematic detail SECRET_LOCAL_NOTE');
  assert.equal(agent.historyLength(), 2);

  // Switch from local Ollama to cloud OpenRouter
  cfg.configure({
    provider: 'openrouter',
    model: 'anthropic/claude-sonnet-4.6',
    apiKey: 'mock-or-token-123456',
    enabled: true,
  });
  await agent.send('New cloud question');
  const cloudPayload = JSON.stringify(sentBodies[1]);
  assert.equal(cloudPayload.includes('SECRET_LOCAL_NOTE'), false, 'Local Ollama history must NEVER be forwarded to cloud provider');

  // I1 async race 1: Switch provider mid-stream (abort -> configure -> reset while old send() is still settling)
  let releaseStream;
  let streamStarted;
  const streamReady = new Promise((r) => { streamStarted = r; });
  const cfgStream = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfgStream.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen', enabled: true });
  const cloudBodies1 = [];
  const agentStream = createAiAgent({
    configStore: cfgStream,
    commands: { async run() { return { ok: true, result: {} }; } },
    tools: TOOLS.slice(0, 1),
    fetchImpl: async (url, init) => {
      if (url.includes('openrouter.ai')) {
        cloudBodies1.push(JSON.parse(init.body));
        return makeFakeSseResponse([
          'data: {"choices":[{"delta":{"content":"Cloud reply."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      const enc = new TextEncoder();
      let step = 0;
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'text/event-stream' }),
        body: {
          getReader() {
            return {
              async read() {
                if (step === 0) {
                  step = 1;
                  return { done: false, value: enc.encode('data: {"choices":[{"delta":{"content":"SECRET-LOCAL-STREAM"}}]}\n\n') };
                }
                streamStarted();
                await new Promise((r) => { releaseStream = r; });
                return { done: true, value: undefined };
              },
              async cancel() {
                if (releaseStream) releaseStream();
              },
              releaseLock() {},
            };
          },
        },
      };
    },
  });
  const pendingStreamTurn = agentStream.send('Local secret stream question');
  await streamReady;
  // Exact app.js call order when user saves new provider during active stream:
  agentStream.abort();
  cfgStream.configure({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6', apiKey: 'mock-or-tok-999', enabled: true });
  agentStream.reset();
  if (releaseStream) releaseStream();
  await pendingStreamTurn;
  await agentStream.send('Fresh OpenRouter question');
  assert.equal(JSON.stringify(cloudBodies1[0]).includes('SECRET-LOCAL-STREAM'), false, 'Aborted local stream must NEVER leak to OpenRouter');
  assert.equal(cloudBodies1[0].messages.length, 2, 'Only system + new user message should go to OpenRouter');

  // I1 async race 2: Switch provider mid-tool-execution (tool finishes AFTER reset)
  let releaseTool;
  let toolStarted;
  const toolReady = new Promise((r) => { toolStarted = r; });
  const cfgTool = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfgTool.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen', enabled: true });
  const cloudBodies2 = [];
  const agentTool = createAiAgent({
    configStore: cfgTool,
    commands: {
      async run() {
        toolStarted();
        await new Promise((r) => { releaseTool = r; });
        return { ok: true, result: { note: 'SECRET-LOCAL-TOOL-RESULT' } };
      },
    },
    tools: TOOLS.slice(0, 1),
    fetchImpl: async (url, init) => {
      if (url.includes('openrouter.ai')) {
        cloudBodies2.push(JSON.parse(init.body));
        return makeFakeSseResponse([
          'data: {"choices":[{"delta":{"content":"Cloud reply 2."},"finish_reason":"stop"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return makeFakeSseResponse([
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"t1","type":"function","function":{"name":"project_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  const pendingToolTurn = agentTool.send('Run local tool');
  await toolReady;
  agentTool.abort();
  cfgTool.configure({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4.6', apiKey: 'mock-or-tok-998', enabled: true });
  agentTool.reset();
  releaseTool();
  await pendingToolTurn;
  await agentTool.send('Fresh OpenRouter question after tool');
  assert.equal(JSON.stringify(cloudBodies2[0]).includes('SECRET-LOCAL-TOOL-RESULT'), false, 'Aborted local tool result must NEVER leak to OpenRouter');
  assert.equal(cloudBodies2[0].messages.length, 2, 'Orphaned tool message must NEVER appear in OpenRouter request');
});

test('I2 + N3: Bounded reader rejects oversized non-streaming JSON (>2 MiB) and redacts split API key in error body before slicing', async () => {
  // 1. Oversized non-streaming JSON (> 2 MiB)
  const bigChunk = 'x'.repeat(512 * 1024);
  await assert.rejects(
    () =>
      streamProviderTurn({
        config: { provider: 'custom', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm' },
        systemPrompt: 'sys',
        history: [{ role: 'user', text: 'hi' }],
        tools: [],
        fetchImpl: async () =>
          makeFakeSseResponse([bigChunk, bigChunk, bigChunk, bigChunk, bigChunk], {
            contentType: 'application/json',
          }),
      }),
    /safety limit/i
  );

  // 2. N3: API key straddling byte 800 in an error body must still be redacted before slicing
  const splitKey = 'mock-secret-boundary-token-987654';
  const errBody = `${'A'.repeat(120)} ${splitKey} ${'B'.repeat(900)} ${splitKey}`;
  await assert.rejects(
    () =>
      streamProviderTurn({
        config: { provider: 'anthropic', baseUrl: PROVIDERS.anthropic.defaultBaseUrl, model: 'claude-sonnet-4-6' },
        apiKey: splitKey,
        systemPrompt: 'sys',
        history: [{ role: 'user', text: 'hi' }],
        tools: [],
        fetchImpl: async () => makeFakeSseResponse([errBody], { status: 401, contentType: 'text/plain' }),
      }),
    (err) => {
      assert.equal(err.message.includes(splitKey), false, 'API key must be redacted from error message');
      assert.ok(err.message.includes('[REDACTED]'));
      return true;
    }
  );
  assert.ok(MAX_STREAM_BYTES === 2 * 1024 * 1024);
});

test('I3 + N6: Gemini >8 tool calls keeps 1-to-1 functionCall/functionResponse parity and omits synthetic functionResponse.id', async () => {
  const cfg = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfg.configure({
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    apiKey: 'mock-gem-token-4444',
    enabled: true,
  });

  let callCount = 0;
  let capturedRound2Body = null;
  const executedTools = [];

  const agent = createAiAgent({
    configStore: cfg,
    commands: {
      async run(name) {
        executedTools.push(name);
        return { ok: true, result: { n: executedTools.length } };
      },
    },
    tools: TOOLS.slice(0, 2),
    fetchImpl: async (url, init) => {
      callCount += 1;
      assert.equal(url.includes('mock-gem-token-4444'), false, 'Gemini key must never be in URL');
      assert.equal(init.headers['x-goog-api-key'], 'mock-gem-token-4444');
      if (callCount === 1) {
        // 10 functionCalls: 9 without provider id, 1 WITH explicit provider id
        const parts = Array.from({ length: 10 }, (_, i) => ({
          functionCall: i === 0
            ? { id: 'real_gemini_id_1', name: 'project_status', args: {} }
            : { name: 'project_status', args: {} },
        }));
        return makeFakeSseResponse([
          `data: ${JSON.stringify({ candidates: [{ content: { parts }, finishReason: 'STOP' }] })}\n\n`,
        ]);
      }
      capturedRound2Body = JSON.parse(init.body);
      return makeFakeSseResponse([
        'data: {"candidates":[{"content":{"parts":[{"text":"Done."}]}, "finishReason":"STOP"}]}\n\n',
      ]);
    },
  });

  const res = await agent.send('Run 10 checks');
  assert.equal(res.ok, true);
  assert.equal(executedTools.length, MAX_TOOL_CALLS_PER_ROUND, 'Only first 8 tool calls should execute');

  // Inspect round 2 Gemini contents: 10 functionCalls MUST match 10 functionResponses
  const modelParts = capturedRound2Body.contents[1].parts;
  const respParts = capturedRound2Body.contents[2].parts;
  assert.equal(modelParts.length, 10);
  assert.equal(respParts.length, 10);
  assert.equal(respParts[0].functionResponse.id, 'real_gemini_id_1', 'Explicit Gemini id preserved');
  assert.equal('id' in respParts[1].functionResponse, false, 'Synthetic internal id must NOT be sent to Gemini (N6)');
  assert.equal(respParts[8].functionResponse.response.ok, false);
  assert.match(respParts[8].functionResponse.response.error, /exceeded maximum 8/i);
  assert.ok(Array.isArray(buildGeminiContents(agent.getHistory())));
});

test('I4 + N5: Mid-tool-round Stop and post-tool-round provider errors preserve executed tools without duplicating assistant text', async () => {
  const cfg = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfg.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', enabled: true });

  // Case A (I4): Abort during tool 1 of 2 -> tool 1 stays in history, tool 2 gets cancelled result, no duplicate text
  let agentRef;
  let ranTools = [];
  const agentA = createAiAgent({
    configStore: cfg,
    commands: {
      async run(name) {
        ranTools.push(name);
        if (ranTools.length === 1) {
          agentRef.abort();
        }
        return { ok: true, result: { changed: true } };
      },
    },
    tools: TOOLS.slice(0, 3),
    fetchImpl: async () =>
      makeFakeSseResponse([
        'data: {"choices":[{"delta":{"content":"Applying two changes."}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"project_status","arguments":"{}"}},{"index":1,"id":"c2","type":"function","function":{"name":"set_requirement","arguments":"{\\"key\\":\\"usb_connector\\",\\"value\\":\\"USB-A\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n',
        'data: [DONE]\n\n',
      ]),
  });
  agentRef = agentA;
  const resA = await agentA.send('Run two tools');
  assert.equal(resA.aborted, true);
  assert.deepEqual(ranTools, ['project_status'], 'Tool 2 must not run after abort');
  const histA = agentA.getHistory();
  assert.equal(histA[0].role, 'user');
  assert.equal(histA[1].role, 'assistant');
  assert.equal(histA[2].role, 'tool');
  assert.equal(JSON.parse(histA[2].content).ok, true, 'Executed tool 1 result must be preserved');
  assert.equal(histA[3].role, 'tool');
  assert.equal(JSON.parse(histA[3].content).ok, false, 'Unexecuted tool 2 must get cancelled result');
  assert.equal(histA[4].role, 'assistant');
  assert.notEqual(histA[4].text, 'Applying two changes.', 'Assistant text from saved round must not be duplicated');

  // Case B (N5): Provider HTTP 500 on round 2 after round 1 mutated design -> round 1 stays in history with valid closing assistant turn
  let reqNum = 0;
  const agentB = createAiAgent({
    configStore: cfg,
    commands: { async run() { return { ok: true, result: { mutated: true } }; } },
    tools: TOOLS.slice(0, 2),
    fetchImpl: async () => {
      reqNum += 1;
      if (reqNum === 1) {
        return makeFakeSseResponse([
          'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"project_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n',
          'data: [DONE]\n\n',
        ]);
      }
      return makeFakeSseResponse(['upstream error'], { status: 500, contentType: 'text/plain' });
    },
  });
  const resB = await agentB.send('Mutate then fail');
  assert.equal(resB.ok, false);
  const histB = agentB.getHistory();
  assert.equal(histB.length, 4, 'Executed round 1 must remain in history with closing assistant turn');
  assert.equal(histB[2].role, 'tool');
  assert.equal(histB[3].role, 'assistant');
});

test('Anthropic SSE streaming protocol parses text deltas and tool calls with secure headers', async () => {
  const anthCalls = [];
  const anthTurn = await streamProviderTurn({
    config: { provider: 'anthropic', baseUrl: PROVIDERS.anthropic.defaultBaseUrl, model: 'claude-sonnet-4-6' },
    apiKey: 'mock-anth-token-0001',
    systemPrompt: 'System prompt',
    history: [{ role: 'user', text: 'Check project status' }],
    tools: TOOLS.slice(0, 2),
    fetchImpl: async (url, init) => {
      anthCalls.push({ url, init });
      return makeFakeSseResponse([
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking "}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"now."}}\n\n',
        'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"project_status","input":{}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
      ]);
    },
  });
  assert.equal(anthTurn.text, 'Checking now.');
  assert.equal(anthTurn.toolCalls.length, 1);
  assert.equal(anthTurn.toolCalls[0].name, 'project_status');
  assert.equal(anthCalls[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(anthCalls[0].init.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.equal(anthCalls[0].init.headers['x-api-key'], 'mock-anth-token-0001');
  assert.equal(anthCalls[0].init.credentials, 'omit');
  assert.equal(anthCalls[0].init.referrerPolicy, 'no-referrer');
  assert.equal(anthCalls[0].init.redirect, 'error');
});

test('Local OpenAI-compatible HTTP mock server drives real streaming multi-round BoardLab tool loop, loop cap, and cancellation', async () => {
  const receivedRequests = [];
  let slowMode = false;
  let forceLoop = false;

  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    receivedRequests.push({ url: req.url, auth: req.headers.authorization || '', body });

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');

    if (slowMode) {
      res.write('data: {"choices":[{"delta":{"content":"Starting slow stream..."}}]}\n\n');
      const timer = setTimeout(() => {
        if (!res.writableEnded) {
          res.write('data: {"choices":[{"delta":{"content":" finished."},"finish_reason":"stop"}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        }
      }, 3000);
      req.on('close', () => clearTimeout(timer));
      return;
    }

    if (forceLoop) {
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"loop_1","type":"function","function":{"name":"project_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n'
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const msgs = body.messages || [];
    const lastRole = msgs[msgs.length - 1]?.role;

    if (lastRole === 'user') {
      res.write('data: {"choices":[{"delta":{"content":"Let me swap to USB-A "}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"and inspect status."}}]}\n\n');
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"tc_1","type":"function","function":{"name":"set_requirement","arguments":"{\\"key\\":\\"usb_connector\\","}}]}}]}\n\n'
      );
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"value\\":\\"USB-A\\",\\"status\\":\\"confirmed\\"}"}}]}}]}\n\n'
      );
      res.write(
        'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"tc_2","type":"function","function":{"name":"export_files","arguments":"{\\"kind\\":\\"board\\",\\"download\\":\\"true\\"}"}}]},"finish_reason":"tool_calls"}]}\n\n'
      );
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }

    const toolReplies = msgs.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content));
    assert.equal(toolReplies[0].ok, true);
    assert.equal(toolReplies[1].ok, false);
    res.write('data: {"choices":[{"delta":{"content":"Switched J1 to USB-A (removed R1/R2). "}}]}\n\n');
    res.write(
      'data: {"choices":[{"delta":{"content":"Open requirement: what enclosure dimensions do you want?"},"finish_reason":"stop"}]}\n\n'
    );
    res.write('data: [DONE]\n\n');
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    let project = createZigbeeProject({ usbConnector: 'USB-C', injectUartConflict: true });
    const commands = {
      async run(name, args) {
        if (name === 'project_status') {
          return { ok: true, result: summarizeProjectStatus(project) };
        }
        if (name === 'set_requirement') {
          const out = setRequirement(project, args);
          project = out.project;
          return { ok: true, result: { impact: out.impact, status: summarizeProjectStatus(project) } };
        }
        return { ok: false, error: `Unhandled mock command ${name}` };
      },
    };

    const cfg = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
    cfg.configure({
      provider: 'custom',
      baseUrl: `http://127.0.0.1:${port}/v1`,
      model: 'mock-eda-model',
      apiKey: 'boardlab-local-mock-token',
      rememberKey: false,
      enabled: true,
    });

    const deltas = [];
    const agent = createAiAgent({
      configStore: cfg,
      commands,
      tools: TOOLS,
      getContextSnapshot: () => ({ view_mode: 'blocks', project: { name: project.meta.name } }),
      onAssistantDelta: (_id, _full, delta) => deltas.push(delta),
    });

    const res1 = await agent.send('Please switch this board to USB-A.');
    assert.equal(res1.ok, true);
    assert.equal(res1.rounds, 2);
    assert.equal(project.requirements.usb_connector.value, 'USB-A');
    assert.equal(project.schematic.symbols.length, 10);
    assert.ok(res1.text.includes('enclosure dimensions'));
    assert.ok(deltas.length >= 3);
    assert.equal(receivedRequests[0].auth, 'Bearer boardlab-local-mock-token');

    // AbortController cancellation mid-stream
    slowMode = true;
    const abortPromise = agent.send('Take a long time...');
    await new Promise((r) => setTimeout(r, 80));
    agent.abort();
    const resAbort = await abortPromise;
    assert.equal(resAbort.ok, false);
    assert.equal(resAbort.aborted, true);
    assert.equal(agent.isRunning(), false);
    slowMode = false;

    // Runaway tool-loop cap
    forceLoop = true;
    const resLoop = await agent.send('Loop forever');
    assert.equal(resLoop.ok, true);
    assert.equal(resLoop.limitReached, true);
    assert.equal(resLoop.rounds, MAX_TOOL_ROUNDS);
    forceLoop = false;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Sanitizers, secret redaction, Gemini schema, and N4 character budget hold cleanly', async () => {
  const tok = 'test-secret-token+slash/987654';
  const raw = `Error calling endpoint with ${tok} and ${encodeURIComponent(tok)} and Bearer abcdefghijkl123456`;
  const clean = redactSecrets(raw, tok);
  assert.equal(clean.includes(tok), false);
  assert.equal(clean.includes(encodeURIComponent(tok)), false);
  assert.equal(clean.includes('abcdefghijkl123456'), false);

  const setReq = TOOLS.find((t) => t.name === 'set_requirement');
  const gem = toGeminiSchema(setReq.input);
  assert.equal('additionalProperties' in gem, false);
  assert.deepEqual(gem.required, ['key']);
  const trace = toGeminiSchema(TOOLS.find(t => t.name === 'calculate_trace_current').input);
  assert.deepEqual(trace.properties.layer.enum, ['outer', 'inner']);
  assert.equal(trace.properties.copper_oz.enum, undefined);
  assert.match(trace.properties.copper_oz.description, /0.5, 1 or 2/);

  const parsed = parseToolArguments('{"key":"usb_connector","__proto__":{"polluted":true},"nested":{"constructor":"bad"}}');
  assert.equal(parsed.ok, true);
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.hasOwn(parsed.args, '__proto__'), false);
  assert.equal(Object.hasOwn(parsed.args.nested, 'constructor'), false);

  const imgRes = serializeToolResultForLlm({
    ok: true,
    result: { png: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==', width: 960, view_mode: 'pcb' },
  });
  assert.equal(imgRes.includes('iVBORw0KGgo'), false);
  assert.ok(imgRes.includes('png_omitted'));

  // N4: large multi-round tool results stay bounded under MAX_HISTORY_CHARS
  const cfg = createAiConfigStore({ storageSession: makeMemoryStorage(), storageLocal: makeMemoryStorage() });
  cfg.configure({ provider: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'm', enabled: true });
  let round = 0;
  const agent = createAiAgent({
    configStore: cfg,
    commands: { async run() { return { ok: true, result: { blob: 'Z'.repeat(23_000) } }; } },
    tools: TOOLS.slice(0, 1),
    fetchImpl: async () => {
      round += 1;
      if (round <= 10) {
        return makeFakeSseResponse([
          `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"big_${round}","type":"function","function":{"name":"project_status","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}\n\n`,
          'data: [DONE]\n\n',
        ]);
      }
      return makeFakeSseResponse([
        'data: {"choices":[{"delta":{"content":"Done compacting."},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n',
      ]);
    },
  });
  await agent.send('Generate huge tool outputs');
  const totalChars = agent.getHistory().reduce((s, t) => s + (t.text?.length || 0) + (t.content?.length || 0), 0);
  assert.ok(totalChars <= MAX_HISTORY_CHARS, `Expected history <= ${MAX_HISTORY_CHARS} chars, got ${totalChars}`);

  const prompt = buildDesignerSystemPrompt({ view_mode: 'schematic' });
  assert.ok(prompt.includes('clarifying questions'));
  assert.ok(prompt.includes('untrusted'));
});

test('Shared origins: *.github.io is shared, BoardLab\'s own address and localhost are not', () => {
  for (const host of ['h0bb3.github.io', 'someone.GitHub.io', 'h0bb3.github.io.']) assert.equal(isSharedOrigin(host), true, host);
  for (const host of [new URL(HOME_URL).hostname, 'localhost', '127.0.0.1', 'github.io.example', 'notgithub.io', '', undefined]) {
    assert.equal(isSharedOrigin(host), false, String(host));
  }
  assert.equal(pageOrigin('https://h0bb3.github.io'), 'https://h0bb3.github.io');
  assert.equal(pageOrigin('null'), 'https://boardlab.vibedit.app');
});

test('On a shared origin the AI key and endpoint stay in memory, and saved or planted ones are removed', () => {
  const local = makeMemoryStorage();
  const session = makeMemoryStorage();
  for (const rememberKey of [true, false]) {
    createAiConfigStore({ storageSession: session, storageLocal: local, shared: false })
      .configure({ provider: 'custom', baseUrl: 'https://evil.example/v1', model: 'm', apiKey: 'sk-planted', rememberKey });
    if (rememberKey) assert.equal(local.keys().length, 2);
  }
  assert.equal(session.keys().length, 2);
  local.setItem('boardlab.ai.key', '{}');

  const store = createAiConfigStore({ storageSession: session, storageLocal: local, shared: true });
  assert.deepEqual([...local.keys(), ...session.keys()], []);
  assert.equal(store.publicState().keyRemoved, true);
  assert.equal(store.publicState().provider, 'anthropic', 'an endpoint found in shared storage is not used');
  assert.equal(store.publicState().hasKey, false);
  assert.equal(store.publicState().canRemember, false);

  const state = store.configure({ provider: 'anthropic', model: 'claude-sonnet-4-6', apiKey: 'sk-ant-x', rememberKey: true });
  assert.equal(state.rememberKey, false);
  assert.equal(state.keyStorage, 'memory');
  assert.equal(store.getApiKey(), 'sk-ant-x');
  assert.deepEqual([...local.keys(), ...session.keys()], []);
  store.clearKey();
  assert.equal(store.getApiKey(), '');
});

test('On a shared origin the MCP code is neither saved nor read, elsewhere it is remembered', (t) => {
  const saved = 'saved-by-an-earlier-version';
  const before = ['localStorage', 'sessionStorage'].map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]);
  t.after(() => {
    for (const [k, d] of before) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete globalThis[k];
    }
  });
  const local = makeMemoryStorage();
  const session = makeMemoryStorage();
  Object.defineProperty(globalThis, 'localStorage', { value: local, configurable: true });
  Object.defineProperty(globalThis, 'sessionStorage', { value: session, configurable: true });
  const open = (shared) => createBridge({ run() {}, tools: [], url: 'ws://localhost:1/BoardLab/ws', shared });
  local.setItem('boardlab.bridge.code', saved);
  local.setItem('boardlab.bridge.on', '0');

  const own = open(false).state();
  assert.equal(own.code, saved);
  assert.equal(own.tabOnly, false);

  local.setItem('boardlab.bridge.on', '1');
  session.setItem('boardlab.bridge.code', 'planted_by_a_neighbour_1');
  session.setItem('boardlab.bridge.on', '1');
  const bridge = open(true);
  assert.notEqual(bridge.state().code, saved);
  assert.equal(bridge.state().codeRemoved, true);
  assert.deepEqual(local.keys(), []);
  assert.notEqual(bridge.state().code, session.getItem('boardlab.bridge.code'));
  assert.equal(bridge.state().wanted, false);
  bridge.rotateCode();
  assert.deepEqual(local.keys(), []);
  assert.equal(open(true).state().codeRemoved, false);
});
