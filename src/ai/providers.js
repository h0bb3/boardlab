// SPDX-License-Identifier: GPL-3.0-only
// Direct browser-to-LLM provider configuration, storage hygiene (sessionStorage default,
// opt-in localStorage), endpoint validation, secret redaction, and SSE streaming parsers.
// Zero server proxy: keys never leave the user's browser except to the chosen provider.

import { isSharedOrigin, pageOrigin } from '../origin.js';

export const MAX_STREAM_BYTES = 2 * 1024 * 1024; // 2 MiB hard cap for all provider responses
const MAX_ERROR_READ_BYTES = 16 * 1024; // 16 KiB hard cap for error bodies (redacted before slicing)

export const PROVIDERS = Object.freeze({
  anthropic: Object.freeze({
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    shortLabel: 'Anthropic',
    protocol: 'anthropic',
    defaultBaseUrl: 'https://api.anthropic.com',
    editableBaseUrl: false,
    defaultModel: 'claude-sonnet-4-6',
    requiresKey: true,
    billed: true,
    keyPlaceholder: 'Paste your Anthropic API key',
    corsNote:
      'Calls api.anthropic.com directly from your browser (anthropic-dangerous-direct-browser-access). Billed to your Anthropic account.',
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Google Gemini',
    shortLabel: 'Gemini',
    protocol: 'gemini',
    defaultBaseUrl: 'https://generativelanguage.googleapis.com',
    editableBaseUrl: false,
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true,
    billed: true,
    keyPlaceholder: 'Paste your Google AI Studio API key',
    corsNote:
      'Calls generativelanguage.googleapis.com directly with x-goog-api-key header (never in URL). Billed to your Google AI account.',
  }),
  openrouter: Object.freeze({
    id: 'openrouter',
    label: 'OpenRouter',
    shortLabel: 'OpenRouter',
    protocol: 'openai',
    defaultBaseUrl: 'https://openrouter.ai/api/v1',
    editableBaseUrl: false,
    defaultModel: 'anthropic/claude-sonnet-4.6',
    requiresKey: true,
    billed: true,
    keyPlaceholder: 'Paste your OpenRouter API key',
    corsNote:
      'Calls openrouter.ai/api/v1 directly from your browser. Supports Claude, Gemini, GPT, Qwen, and more. Billed to your OpenRouter account.',
  }),
  ollama: Object.freeze({
    id: 'ollama',
    label: 'Ollama (local)',
    shortLabel: 'Ollama',
    protocol: 'openai',
    defaultBaseUrl: 'http://localhost:11434/v1',
    editableBaseUrl: true,
    defaultModel: 'qwen2.5:14b',
    requiresKey: false,
    billed: false,
    keyPlaceholder: 'Optional (leave blank for local Ollama)',
    corsNote: `Calls your Ollama OpenAI-compatible API directly. Start local Ollama with OLLAMA_ORIGINS="${pageOrigin()}" so that it answers this page.`,
  }),
  custom: Object.freeze({
    id: 'custom',
    label: 'OpenAI-compatible endpoint',
    shortLabel: 'OpenAI-compat',
    protocol: 'openai',
    defaultBaseUrl: 'http://127.0.0.1:8080/v1',
    editableBaseUrl: true,
    defaultModel: 'gpt-4o-mini',
    requiresKey: false,
    billed: true,
    keyPlaceholder: 'API key (optional for local servers)',
    corsNote:
      'Any CORS-enabled OpenAI Chat Completions endpoint (llama-server, LM Studio, vLLM, OpenAI). Remote endpoints must use HTTPS.',
  }),
});

export const PROVIDER_LIST = Object.freeze(Object.values(PROVIDERS));

export function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1';
}

export function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

export function validateEndpointUrl(providerId, rawUrl) {
  const spec = PROVIDERS[providerId];
  if (!spec) throw new Error(`Unknown AI provider "${String(providerId)}".`);
  if (!spec.editableBaseUrl) {
    return spec.defaultBaseUrl;
  }
  const input = String(rawUrl ?? '').trim() || spec.defaultBaseUrl;
  let u;
  try {
    u = new URL(input);
  } catch {
    throw new Error('Endpoint URL is not a valid http(s) URL.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new Error('Endpoint URL must use https:// (or http:// on localhost only).');
  }
  if (u.username || u.password) {
    throw new Error('Endpoint URL must not embed credentials (username:password@).');
  }
  const loopback = isLoopbackHost(u.hostname);
  if (u.protocol === 'http:' && !loopback) {
    throw new Error(
      'Remote endpoints must use HTTPS so keys and prompts are not sent in cleartext. Plain HTTP is allowed only for localhost / 127.0.0.1.'
    );
  }
  u.search = '';
  u.hash = '';
  return u.href.replace(/\/+$/, '');
}

export function validateModelName(providerId, rawModel) {
  const spec = PROVIDERS[providerId];
  if (!spec) throw new Error(`Unknown AI provider "${String(providerId)}".`);
  let model = String(rawModel ?? '').trim();
  if (!model) throw new Error('Enter a model name.');
  if (model.length > 160) throw new Error('Model name is too long (max 160 characters).');
  if (/[\r\n\t\s]/.test(model)) throw new Error('Model name must not contain whitespace.');
  if (spec.protocol === 'gemini') {
    model = model.replace(/^models\//, '');
    if (!/^[A-Za-z0-9._-]+$/.test(model)) {
      throw new Error('Gemini model name may only contain letters, digits, ".", "_", and "-".');
    }
  } else if (/[\x00-\x1f\x7f]/.test(model)) {
    throw new Error('Model name contains control characters.');
  }
  return model;
}

/**
 * Strips any occurrence of the active API key and common secret patterns from error strings.
 */
export function redactSecrets(text, apiKey = '') {
  let out = String(text ?? '');
  const key = String(apiKey ?? '').trim();
  if (key.length >= 6) {
    out = out.split(key).join('[REDACTED]');
    try {
      const encoded = encodeURIComponent(key);
      if (encoded !== key) out = out.split(encoded).join('[REDACTED]');
    } catch {
      /* ignore */
    }
  }
  out = out
    .replace(/\b(Bearer\s+)[^\s"',;]{8,}/gi, '$1[REDACTED]')
    .replace(/\b(sk-ant-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/\b(sk-or-v1-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/\b(AIza[A-Za-z0-9_-]{16,})\b/g, '[REDACTED]')
    .replace(/([?&](?:key|api_key|token)=)[^&\s"']+/gi, '$1[REDACTED]');
  return out;
}

function safeStorageGet(storage, key) {
  try {
    return storage ? storage.getItem(key) : null;
  } catch {
    return null;
  }
}

function safeStorageSet(storage, key, val) {
  try {
    if (!storage) return false;
    if (val === null || val === undefined || val === '') storage.removeItem(key);
    else storage.setItem(key, val);
    return true;
  } catch {
    return false;
  }
}

function safeStorageRemove(storage, key) {
  try {
    if (storage) storage.removeItem(key);
  } catch {
    /* ignore */
  }
}

function endpointHostOf(url) {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function parseConfigBlob(raw) {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !PROVIDERS[parsed.provider]) {
      return null;
    }
    const provider = parsed.provider;
    const spec = PROVIDERS[provider];
    const baseUrl = validateEndpointUrl(provider, parsed.baseUrl || spec.defaultBaseUrl);
    let model = spec.defaultModel;
    try {
      model = validateModelName(provider, parsed.model || spec.defaultModel);
    } catch {
      model = spec.defaultModel;
    }
    return {
      enabled: parsed.enabled === true,
      provider,
      model,
      baseUrl,
      rememberKey: parsed.rememberKey === true,
    };
  } catch {
    return null;
  }
}

/**
 * Parses a bound secret record `{ provider, origin, key }`.
 * Legacy plain-string secrets without provider+origin binding are intentionally rejected and discarded.
 */
function parseBoundSecret(raw, expectedProvider, expectedOrigin) {
  if (!raw || typeof raw !== 'string') return { key: '', valid: false };
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { key: '', valid: false };
    }
    if (parsed.provider !== expectedProvider || parsed.origin !== expectedOrigin) {
      return { key: '', valid: false };
    }
    const k = typeof parsed.key === 'string' ? parsed.key.trim() : '';
    if (!k || /[\r\n\x00-\x1f\x7f]/.test(k)) {
      return { key: '', valid: false };
    }
    return { key: k, valid: true };
  } catch {
    return { key: '', valid: false };
  }
}

/**
 * Manages Browser AI settings & secret key storage.
 * Keys live ONLY inside this closure + sessionStorage (default) or localStorage (explicit opt-in),
 * always bound to `{ provider, origin, key }` and loaded coherently from the SAME storage layer
 * (sessionStorage preferred over localStorage) so multi-tab localStorage updates can never pair
 * a key with a different provider or origin.
 * Public state NEVER exposes the API key.
 */
export function createAiConfigStore({
  keySuffix = '',
  storageSession = typeof sessionStorage !== 'undefined' ? sessionStorage : null,
  storageLocal = typeof localStorage !== 'undefined' ? localStorage : null,
  shared = isSharedOrigin(),
} = {}) {
  const KEY_CFG = `boardlab.ai.config${keySuffix}`;
  const KEY_SECRET = `boardlab.ai.key${keySuffix}`;
  let keyRemoved = false;
  if (shared) {
    // Other sites read and write this storage: what an earlier version left
    // there is removed, the endpoint too, since another site could have set it
    // to an address of its own and wait for a key.
    keyRemoved = Boolean(safeStorageGet(storageLocal, KEY_SECRET));
    for (const storage of [storageLocal, storageSession]) {
      safeStorageRemove(storage, KEY_SECRET);
      safeStorageRemove(storage, KEY_CFG);
    }
    storageLocal = storageSession = null;
  }
  const listeners = new Set();

  let config = {
    enabled: false,
    provider: 'anthropic',
    model: PROVIDERS.anthropic.defaultModel,
    baseUrl: PROVIDERS.anthropic.defaultBaseUrl,
    rememberKey: false,
  };
  let apiKey = '';
  let apiKeyProvider = '';
  let apiKeyOrigin = '';
  let keyStorage = 'none'; // 'none' | 'session' | 'local' | 'memory' (shared origin)

  // Hydrate config and secret coherently from the SAME storage layer (session first, then local)
  const sessCfg = parseConfigBlob(safeStorageGet(storageSession, KEY_CFG));
  const locCfg = parseConfigBlob(safeStorageGet(storageLocal, KEY_CFG));

  if (sessCfg) {
    config = { ...sessCfg, rememberKey: false };
    const cfgOrigin = originOf(config.baseUrl);
    const rawSessKey = safeStorageGet(storageSession, KEY_SECRET);
    if (rawSessKey) {
      const bound = parseBoundSecret(rawSessKey, config.provider, cfgOrigin);
      if (bound.valid) {
        apiKey = bound.key;
        apiKeyProvider = config.provider;
        apiKeyOrigin = cfgOrigin;
        keyStorage = 'session';
      } else {
        safeStorageRemove(storageSession, KEY_SECRET);
      }
    }
  } else if (locCfg) {
    config = locCfg;
    const cfgOrigin = originOf(config.baseUrl);
    if (config.rememberKey) {
      const rawLocKey = safeStorageGet(storageLocal, KEY_SECRET);
      if (rawLocKey) {
        const bound = parseBoundSecret(rawLocKey, config.provider, cfgOrigin);
        if (bound.valid) {
          apiKey = bound.key;
          apiKeyProvider = config.provider;
          apiKeyOrigin = cfgOrigin;
          keyStorage = 'local';
        } else {
          safeStorageRemove(storageLocal, KEY_SECRET);
        }
      }
    } else if (safeStorageGet(storageLocal, KEY_SECRET)) {
      safeStorageRemove(storageLocal, KEY_SECRET);
    }
    // Never pair a stray sessionStorage key with a localStorage config
    if (safeStorageGet(storageSession, KEY_SECRET)) {
      safeStorageRemove(storageSession, KEY_SECRET);
    }
  } else {
    // No valid config found; clean up any stray/legacy unbound keys
    if (safeStorageGet(storageSession, KEY_SECRET)) safeStorageRemove(storageSession, KEY_SECRET);
    if (safeStorageGet(storageLocal, KEY_SECRET)) safeStorageRemove(storageLocal, KEY_SECRET);
  }

  // If a key-requiring provider lost its session key on tab reload, stay cleanly disabled until re-entered
  const initSpec = PROVIDERS[config.provider];
  if (config.enabled && initSpec.requiresKey && !apiKey) {
    config.enabled = false;
  }

  function persist({ wipeLocal = false } = {}) {
    const cfgOrigin = originOf(config.baseUrl);
    const serializedCfg = JSON.stringify({
      enabled: config.enabled,
      provider: config.provider,
      model: config.model,
      baseUrl: config.baseUrl,
      rememberKey: config.rememberKey,
    });
    if (config.rememberKey) {
      safeStorageSet(storageLocal, KEY_CFG, serializedCfg);
      safeStorageRemove(storageSession, KEY_CFG);
    } else {
      safeStorageSet(storageSession, KEY_CFG, serializedCfg);
      if (wipeLocal) safeStorageRemove(storageLocal, KEY_CFG);
    }

    if (apiKey && apiKeyProvider === config.provider && apiKeyOrigin === cfgOrigin) {
      const boundSecret = JSON.stringify({
        provider: config.provider,
        origin: cfgOrigin,
        key: apiKey,
      });
      if (config.rememberKey) {
        safeStorageSet(storageLocal, KEY_SECRET, boundSecret);
        safeStorageRemove(storageSession, KEY_SECRET);
        keyStorage = 'local';
      } else {
        safeStorageSet(storageSession, KEY_SECRET, boundSecret);
        if (wipeLocal) safeStorageRemove(storageLocal, KEY_SECRET);
        keyStorage = shared ? 'memory' : 'session';
      }
    } else {
      apiKey = '';
      apiKeyProvider = '';
      apiKeyOrigin = '';
      safeStorageRemove(storageSession, KEY_SECRET);
      if (wipeLocal || config.rememberKey) safeStorageRemove(storageLocal, KEY_SECRET);
      keyStorage = 'none';
    }
  }

  function getBoundApiKey() {
    if (!apiKey) return '';
    if (apiKeyProvider !== config.provider || apiKeyOrigin !== originOf(config.baseUrl)) {
      return '';
    }
    return apiKey;
  }

  function publicState() {
    const spec = PROVIDERS[config.provider] || PROVIDERS.anthropic;
    const hasKey = getBoundApiKey().length > 0;
    const ready = !spec.requiresKey || hasKey;
    const active = config.enabled && ready;
    let isLocal = false;
    try {
      isLocal = isLoopbackHost(new URL(config.baseUrl).hostname);
    } catch {
      isLocal = false;
    }
    return Object.freeze({
      enabled: config.enabled,
      active,
      ready,
      provider: config.provider,
      providerLabel: spec.label,
      providerShortLabel: spec.shortLabel,
      protocol: spec.protocol,
      model: config.model,
      baseUrl: config.baseUrl,
      endpointOrigin: originOf(config.baseUrl),
      endpointHost: endpointHostOf(config.baseUrl),
      isLocal,
      billed: !isLocal && (spec.billed || spec.id === 'ollama'),
      requiresKey: spec.requiresKey,
      rememberKey: config.rememberKey,
      canRemember: !shared,
      keyRemoved,
      hasKey,
      keyStorage: hasKey ? keyStorage : 'none',
    });
  }

  function notify() {
    const snap = publicState();
    for (const fn of listeners) {
      try {
        fn(snap);
      } catch (err) {
        console.error('AI config listener error:', err);
      }
    }
  }

  /**
   * Saves validated settings. If `nextKey` is empty and `keepExistingKey` is true,
   * keeps the currently stored key ONLY when both provider and endpoint origin match.
   */
  function configure({
    provider,
    model,
    baseUrl,
    apiKey: nextKey,
    keepExistingKey = true,
    rememberKey = false,
    enabled = true,
  }) {
    const spec = PROVIDERS[provider];
    if (!spec) throw new Error(`Unknown AI provider "${String(provider)}".`);
    const validUrl = validateEndpointUrl(provider, baseUrl);
    const validOrigin = originOf(validUrl);
    const validModel = validateModelName(provider, model);
    const sameProvider = provider === config.provider;
    const sameOrigin = validOrigin !== '' && validOrigin === originOf(config.baseUrl);
    const trimmedKey = typeof nextKey === 'string' ? nextKey.trim() : '';

    let resolvedKey = trimmedKey;
    if (!resolvedKey && keepExistingKey && sameProvider && sameOrigin) {
      resolvedKey = getBoundApiKey();
    }
    if (resolvedKey && /[\r\n\x00-\x1f\x7f]/.test(resolvedKey)) {
      throw new Error('API key contains invalid control or newline characters.');
    }
    if (enabled && spec.requiresKey && !resolvedKey) {
      throw new Error(`${spec.label} requires an API key.`);
    }

    const wasRemembered = config.rememberKey;
    config = {
      enabled: Boolean(enabled),
      provider,
      model: validModel,
      baseUrl: validUrl,
      rememberKey: Boolean(rememberKey) && !shared,
    };
    apiKey = resolvedKey;
    apiKeyProvider = resolvedKey ? provider : '';
    apiKeyOrigin = resolvedKey ? validOrigin : '';
    // N9: only wipe localStorage when this tab explicitly opted out of Remember (preserves other tabs' localStorage)
    persist({ wipeLocal: wasRemembered && !config.rememberKey });
    notify();
    return publicState();
  }

  function setEnabled(flag) {
    const spec = PROVIDERS[config.provider];
    if (flag && spec.requiresKey && !getBoundApiKey()) {
      throw new Error(`${spec.label} requires an API key.`);
    }
    config = { ...config, enabled: Boolean(flag) };
    persist();
    notify();
    return publicState();
  }

  function clearKey() {
    apiKey = '';
    apiKeyProvider = '';
    apiKeyOrigin = '';
    keyStorage = 'none';
    const spec = PROVIDERS[config.provider];
    if (spec.requiresKey) {
      config = { ...config, enabled: false };
    }
    config = { ...config, rememberKey: false };
    safeStorageRemove(storageSession, KEY_SECRET);
    safeStorageRemove(storageLocal, KEY_SECRET);
    safeStorageRemove(storageLocal, KEY_CFG);
    persist({ wipeLocal: true });
    notify();
    return publicState();
  }

  function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    publicState,
    getApiKey: getBoundApiKey,
    configure,
    setEnabled,
    clearKey,
    subscribe,
  };
}

/**
 * Converts a JSON Schema object into Gemini's OpenAPI-subset FunctionDeclaration parameters schema
 * (stripping unsupported keywords like additionalProperties).
 */
export function toGeminiSchema(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
    return { type: 'object', properties: {} };
  }
  const out = {};
  if (typeof schema.type === 'string') out.type = schema.type;
  if (typeof schema.description === 'string') out.description = schema.description;
  // Gemini's FunctionDeclaration schema only accepts enum on STRING fields.
  if (schema.type === 'string' && Array.isArray(schema.enum)) out.enum = schema.enum.slice();
  if (typeof schema.minimum === 'number') out.minimum = schema.minimum;
  if (typeof schema.maximum === 'number') out.maximum = schema.maximum;
  if (schema.items && typeof schema.items === 'object') {
    out.items = toGeminiSchema(schema.items);
  }
  if (schema.properties && typeof schema.properties === 'object') {
    out.properties = {};
    for (const [k, v] of Object.entries(schema.properties)) {
      out.properties[k] = toGeminiSchema(v);
    }
  }
  if (Array.isArray(schema.required) && schema.required.length) {
    out.required = schema.required.slice();
  }
  return out;
}

/**
 * Formats normalized conversation turns into OpenAI Chat Completions messages.
 */
function buildOpenAiMessages(systemPrompt, history) {
  const out = [{ role: 'system', content: systemPrompt }];
  for (const turn of history) {
    if (turn.role === 'user') {
      out.push({ role: 'user', content: turn.text });
    } else if (turn.role === 'assistant') {
      const msg = { role: 'assistant', content: turn.text || null };
      if (turn.toolCalls?.length) {
        msg.tool_calls = turn.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: {
            name: tc.name,
            arguments: tc.argumentsText || '{}',
          },
        }));
      }
      out.push(msg);
    } else if (turn.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: turn.toolCallId,
        content: turn.content,
      });
    }
  }
  return out;
}

/**
 * Formats normalized conversation turns into Anthropic Messages API messages.
 */
function buildAnthropicMessages(history) {
  const out = [];
  let pendingToolResults = [];

  const flushToolResults = () => {
    if (!pendingToolResults.length) return;
    out.push({ role: 'user', content: pendingToolResults });
    pendingToolResults = [];
  };

  for (const turn of history) {
    if (turn.role === 'tool') {
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: turn.toolCallId,
        content: turn.content,
        ...(turn.isError ? { is_error: true } : {}),
      });
      continue;
    }
    flushToolResults();
    if (turn.role === 'user') {
      out.push({ role: 'user', content: turn.text });
    } else if (turn.role === 'assistant') {
      const blocks = [];
      if (turn.text) blocks.push({ type: 'text', text: turn.text });
      for (const tc of turn.toolCalls || []) {
        let inputObj = {};
        try {
          const parsed = JSON.parse(tc.argumentsText || '{}');
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) inputObj = parsed;
        } catch {
          inputObj = {};
        }
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: inputObj,
        });
      }
      if (blocks.length) out.push({ role: 'assistant', content: blocks });
    }
  }
  flushToolResults();
  return out;
}

/**
 * Formats normalized conversation turns into Gemini `contents`.
 * Only includes `functionResponse.id` when Gemini itself sent a `functionCall.id` (N6).
 */
export function buildGeminiContents(history) {
  const out = [];
  let pendingResponses = [];

  const flushResponses = () => {
    if (!pendingResponses.length) return;
    out.push({ role: 'user', parts: pendingResponses });
    pendingResponses = [];
  };

  for (const turn of history) {
    if (turn.role === 'tool') {
      let respObj;
      try {
        const parsed = JSON.parse(turn.content);
        respObj = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : { result: parsed };
      } catch {
        respObj = { result: turn.content };
      }
      pendingResponses.push({
        functionResponse: {
          name: turn.name,
          ...(turn.providerCallId ? { id: turn.providerCallId } : {}),
          response: respObj,
        },
      });
      continue;
    }
    flushResponses();
    if (turn.role === 'user') {
      out.push({ role: 'user', parts: [{ text: turn.text }] });
    } else if (turn.role === 'assistant') {
      if (Array.isArray(turn.rawGeminiParts) && turn.rawGeminiParts.length) {
        out.push({ role: 'model', parts: turn.rawGeminiParts });
      } else {
        const parts = [];
        if (turn.text) parts.push({ text: turn.text });
        for (const tc of turn.toolCalls || []) {
          let args = {};
          try {
            const parsed = JSON.parse(tc.argumentsText || '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed;
          } catch {
            args = {};
          }
          parts.push({
            functionCall: {
              name: tc.name,
              ...(tc.providerCallId ? { id: tc.providerCallId } : {}),
              args,
            },
          });
        }
        if (parts.length) out.push({ role: 'model', parts });
      }
    }
  }
  flushResponses();
  return out;
}

/**
 * Unified bounded response reader for JSON, error bodies, and fallback text.
 * Cancels the underlying stream immediately if `maxBytes` is exceeded (or truncates when `truncate: true`).
 */
export async function readBoundedText(response, { signal, maxBytes = MAX_STREAM_BYTES, truncate = false } = {}) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await response.text();
    const byteLen = new TextEncoder().encode(text).byteLength;
    if (byteLen > maxBytes) {
      if (truncate) return text.slice(0, maxBytes);
      throw new Error(`Provider response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB safety limit.`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let out = '';

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        const err = new Error('Request cancelled');
        err.name = 'AbortError';
        throw err;
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (totalBytes + value.byteLength > maxBytes) {
        if (truncate) {
          const remaining = Math.max(0, maxBytes - totalBytes);
          if (remaining > 0) out += decoder.decode(value.subarray(0, remaining), { stream: false });
          await reader.cancel().catch(() => {});
          return out;
        }
        await reader.cancel().catch(() => {});
        throw new Error(`Provider response exceeded ${Math.round(maxBytes / (1024 * 1024))} MiB safety limit.`);
      }
      totalBytes += value.byteLength;
      out += decoder.decode(value, { stream: true });
    }
    out += decoder.decode();
    return out;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

async function readBoundedJson(response, { signal, maxBytes = MAX_STREAM_BYTES } = {}) {
  const text = await readBoundedText(response, { signal, maxBytes, truncate: false });
  return JSON.parse(text);
}

/**
 * Reads an SSE response stream with a hard byte budget, yielding each `data:` payload string.
 */
async function readSseStream(response, { signal, maxBytes = MAX_STREAM_BYTES, onEvent }) {
  if (!response.body || typeof response.body.getReader !== 'function') {
    const text = await readBoundedText(response, { signal, maxBytes, truncate: false });
    for (const block of text.split(/\r?\n\r?\n/)) {
      emitSseBlock(block, onEvent);
    }
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let totalBytes = 0;
  let buffer = '';

  try {
    while (true) {
      if (signal?.aborted) {
        await reader.cancel().catch(() => {});
        const err = new Error('Request cancelled');
        err.name = 'AbortError';
        throw err;
      }
      const { value, done } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('Provider response exceeded 2 MiB safety limit.');
      }
      buffer += decoder.decode(value, { stream: true });
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop() || '';
      for (const block of parts) {
        emitSseBlock(block, onEvent);
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) emitSseBlock(buffer, onEvent);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
}

function emitSseBlock(block, onEvent) {
  let eventName = 'message';
  const dataLines = [];
  for (const rawLine of block.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    if (rawLine.startsWith('event:')) {
      eventName = rawLine.slice(6).trim();
    } else if (rawLine.startsWith('data:')) {
      dataLines.push(rawLine.slice(5).trimStart());
    }
  }
  if (!dataLines.length) return;
  if (dataLines.length === 1) {
    onEvent(eventName, dataLines[0]);
    return;
  }
  const joined = dataLines.join('\n');
  try {
    JSON.parse(joined);
    onEvent(eventName, joined);
  } catch {
    for (const line of dataLines) {
      if (line) onEvent(eventName, line);
    }
  }
}

async function readSanitizedError(response, apiKey, signal) {
  let body = '';
  try {
    // Bounded read (16 KiB max), then redact full read BEFORE slicing to 320 chars (I2 + N3)
    body = await readBoundedText(response, { signal, maxBytes: MAX_ERROR_READ_BYTES, truncate: true });
  } catch {
    body = '';
  }
  let detail = '';
  if (body) {
    try {
      const parsed = JSON.parse(body);
      detail =
        parsed?.error?.message ||
        parsed?.message ||
        (typeof parsed?.error === 'string' ? parsed.error : '') ||
        body;
    } catch {
      detail = body;
    }
  }
  const cleanDetail = redactSecrets(String(detail || '').trim(), apiKey).slice(0, 320);
  return `Provider returned HTTP ${response.status}${cleanDetail ? `: ${cleanDetail}` : ''}`;
}

/**
 * Executes a single streaming LLM turn against the configured provider (direct from browser).
 * Returns `{ text, toolCalls: [{ id, providerCallId?, name, argumentsText }], stopReason, rawGeminiParts? }`.
 */
export async function streamProviderTurn({
  config,
  apiKey = '',
  systemPrompt,
  history,
  tools,
  signal,
  onTextDelta = () => {},
  fetchImpl = fetch,
}) {
  const spec = PROVIDERS[config.provider];
  if (!spec) throw new Error(`Unknown AI provider "${String(config.provider)}".`);

  const baseUrl = validateEndpointUrl(config.provider, config.baseUrl);
  const model = validateModelName(config.provider, config.model);
  const key = String(apiKey ?? '').trim();
  if (spec.requiresKey && !key) {
    throw new Error(`${spec.label} requires an API key.`);
  }

  let url;
  let headers;
  let body;

  if (spec.protocol === 'anthropic') {
    url = `${baseUrl}/v1/messages`;
    headers = {
      'content-type': 'application/json',
      'x-api-key': key,
      'anthropic-version': '2023-06-01',
      'anthropic-dangerous-direct-browser-access': 'true',
    };
    body = {
      model,
      max_tokens: 4096,
      stream: true,
      system: systemPrompt,
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.input,
      })),
      messages: buildAnthropicMessages(history),
    };
  } else if (spec.protocol === 'gemini') {
    url = `${baseUrl}/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    headers = {
      'content-type': 'application/json',
      'x-goog-api-key': key,
    };
    body = {
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: buildGeminiContents(history),
      tools: [
        {
          functionDeclarations: tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: toGeminiSchema(t.input),
          })),
        },
      ],
    };
  } else {
    // OpenAI Chat Completions protocol (OpenRouter, Ollama, Custom)
    url = baseUrl.endsWith('/chat/completions') ? baseUrl : `${baseUrl}/chat/completions`;
    headers = { 'content-type': 'application/json' };
    if (key) headers.authorization = `Bearer ${key}`;
    if (config.provider === 'openrouter') {
      headers['x-title'] = 'BoardLab';
    }
    body = {
      model,
      stream: true,
      messages: buildOpenAiMessages(systemPrompt, history),
      tools: tools.map((t) => ({
        type: 'function',
        function: {
          name: t.name,
          description: t.description,
          parameters: t.input,
        },
      })),
      tool_choice: 'auto',
    };
  }

  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
    });
  } catch (err) {
    if (err?.name === 'AbortError' || signal?.aborted) {
      const abortErr = new Error('Request cancelled');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    const baseMsg = redactSecrets(err?.message || String(err), key);
    const corsHint =
      config.provider === 'ollama'
        ? ` Check that Ollama is running and allows CORS (e.g. OLLAMA_ORIGINS="${pageOrigin()}").`
        : config.provider === 'custom'
          ? ' Check that the endpoint is reachable, uses HTTPS (or localhost), and sends Access-Control-Allow-Origin headers.'
          : ' Check your network connection and browser extensions.';
    throw new Error(`Could not reach ${endpointHostOf(url) || spec.label}: ${baseMsg}.${corsHint}`);
  }

  if (!response.ok) {
    throw new Error(await readSanitizedError(response, key, signal));
  }

  const contentType = String(response.headers?.get('content-type') || '').toLowerCase();

  // --- Anthropic protocol ---
  if (spec.protocol === 'anthropic') {
    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const data = await readBoundedJson(response, { signal });
      let text = '';
      const toolCalls = [];
      for (const blk of data.content || []) {
        if (blk.type === 'text' && blk.text) {
          text += blk.text;
          onTextDelta(blk.text);
        } else if (blk.type === 'tool_use') {
          toolCalls.push({
            id: String(blk.id || `tool_${toolCalls.length + 1}`),
            name: String(blk.name || ''),
            argumentsText: JSON.stringify(blk.input || {}),
          });
        }
      }
      return { text, toolCalls, stopReason: data.stop_reason || 'end_turn' };
    }

    let text = '';
    let stopReason = 'end_turn';
    const blocks = new Map();
    await readSseStream(response, {
      signal,
      onEvent(ev, dataStr) {
        if (!dataStr || dataStr === '[DONE]') return;
        let payload;
        try {
          payload = JSON.parse(dataStr);
        } catch {
          return;
        }
        const type = payload.type || ev;
        if (type === 'error') {
          throw new Error(redactSecrets(payload.error?.message || 'Anthropic stream error', key));
        }
        if (type === 'content_block_start') {
          const blk = payload.content_block;
          if (blk?.type === 'tool_use') {
            blocks.set(payload.index, {
              type: 'tool_use',
              id: String(blk.id || `tool_${payload.index}`),
              name: String(blk.name || ''),
              argumentsText: '',
            });
          } else if (blk?.type === 'text') {
            blocks.set(payload.index, { type: 'text' });
            if (blk.text) {
              text += blk.text;
              onTextDelta(blk.text);
            }
          }
        } else if (type === 'content_block_delta') {
          const d = payload.delta;
          if (d?.type === 'text_delta' && typeof d.text === 'string') {
            text += d.text;
            onTextDelta(d.text);
          } else if (d?.type === 'input_json_delta' && typeof d.partial_json === 'string') {
            const cur = blocks.get(payload.index);
            if (cur && cur.type === 'tool_use') {
              cur.argumentsText += d.partial_json;
            }
          }
        } else if (type === 'message_delta' && payload.delta?.stop_reason) {
          stopReason = payload.delta.stop_reason;
        }
      },
    });
    const toolCalls = [...blocks.values()]
      .filter((b) => b.type === 'tool_use' && b.name)
      .map((b) => ({
        id: b.id,
        name: b.name,
        argumentsText: b.argumentsText.trim() || '{}',
      }));
    return { text, toolCalls, stopReason };
  }

  // --- Gemini protocol ---
  if (spec.protocol === 'gemini') {
    let text = '';
    let stopReason = 'STOP';
    const toolCalls = [];
    const rawGeminiParts = [];
    let callSeq = 1;

    const ingestGeminiChunk = (chunk) => {
      if (chunk?.error?.message) {
        throw new Error(redactSecrets(chunk.error.message, key));
      }
      const cand = chunk?.candidates?.[0];
      if (!cand) return;
      if (cand.finishReason) stopReason = cand.finishReason;
      const parts = cand.content?.parts || [];
      for (const part of parts) {
        rawGeminiParts.push(part);
        if (typeof part.text === 'string' && !part.thought) {
          text += part.text;
          onTextDelta(part.text);
        }
        if (part.functionCall && typeof part.functionCall.name === 'string') {
          const providerCallId =
            typeof part.functionCall.id === 'string' && part.functionCall.id ? part.functionCall.id : null;
          toolCalls.push({
            id: providerCallId || `gemini_call_${callSeq++}`,
            providerCallId,
            name: part.functionCall.name,
            argumentsText: JSON.stringify(part.functionCall.args || {}),
          });
        }
      }
    };

    if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
      const data = await readBoundedJson(response, { signal });
      if (Array.isArray(data)) {
        for (const item of data) ingestGeminiChunk(item);
      } else {
        ingestGeminiChunk(data);
      }
      return { text, toolCalls, stopReason, rawGeminiParts };
    }

    await readSseStream(response, {
      signal,
      onEvent(_ev, dataStr) {
        if (!dataStr || dataStr === '[DONE]') return;
        let payload;
        try {
          payload = JSON.parse(dataStr);
        } catch {
          return;
        }
        ingestGeminiChunk(payload);
      },
    });
    return { text, toolCalls, stopReason, rawGeminiParts };
  }

  // --- OpenAI Chat Completions protocol (OpenRouter, Ollama, Custom) ---
  if (contentType.includes('application/json') && !contentType.includes('text/event-stream')) {
    const data = await readBoundedJson(response, { signal });
    const choice = data?.choices?.[0];
    const msg = choice?.message || {};
    const text = typeof msg.content === 'string' ? msg.content : '';
    if (text) onTextDelta(text);
    const toolCalls = (msg.tool_calls || []).map((tc, idx) => ({
      id: String(tc.id || `call_${idx + 1}`),
      name: String(tc.function?.name || ''),
      argumentsText:
        typeof tc.function?.arguments === 'string'
          ? tc.function.arguments
          : JSON.stringify(tc.function?.arguments || {}),
    }));
    return { text, toolCalls, stopReason: choice?.finish_reason || 'stop' };
  }

  let text = '';
  let stopReason = 'stop';
  const tcMap = new Map();

  await readSseStream(response, {
    signal,
    onEvent(_ev, dataStr) {
      if (!dataStr || dataStr === '[DONE]') return;
      let payload;
      try {
        payload = JSON.parse(dataStr);
      } catch {
        return;
      }
      if (payload?.error?.message) {
        throw new Error(redactSecrets(payload.error.message, key));
      }
      const choice = payload?.choices?.[0];
      if (!choice) return;
      if (choice.finish_reason) stopReason = choice.finish_reason;
      const delta = choice.delta || {};
      if (typeof delta.content === 'string' && delta.content.length) {
        text += delta.content;
        onTextDelta(delta.content);
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = Number.isInteger(tc.index) ? tc.index : tcMap.size;
          let cur = tcMap.get(idx);
          if (!cur) {
            cur = { id: `call_${idx + 1}`, name: '', argumentsText: '' };
            tcMap.set(idx, cur);
          }
          if (typeof tc.id === 'string' && tc.id) cur.id = tc.id;
          if (typeof tc.function?.name === 'string' && tc.function.name) {
            cur.name += tc.function.name;
          }
          if (typeof tc.function?.arguments === 'string') {
            cur.argumentsText += tc.function.arguments;
          }
        }
      }
    },
  });

  const toolCalls = [...tcMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, tc]) => ({
      id: tc.id,
      name: tc.name.trim(),
      argumentsText: tc.argumentsText.trim() || '{}',
    }))
    .filter((tc) => tc.name);

  return { text, toolCalls, stopReason };
}
