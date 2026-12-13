'use strict';

// Shared transport for the optional local model clients (src/llm.js, src/embed.js).
// Neither client is on the hook path; both talk to a local Ollama by default.
//
// Guarantees, each covered by test/http-json.test.js:
//   * the timeout covers the whole exchange, response body included, so a server
//     that sends headers and then stalls cannot hang the caller;
//   * redirects are refused, so a POST body (prompt text) is never replayed to
//     whatever host a Location header names;
//   * response bodies are capped, so a misbehaving endpoint cannot exhaust memory;
//   * only http: and https: base URLs are accepted.

const DEFAULT_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;

function positiveIntegerFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  const value = Number(raw);
  if (Number.isInteger(value) && value > 0) return value;
  // A typo in an optional tuning variable must not crash `require('leadline')`.
  process.emitWarning(`${name}=${JSON.stringify(raw)} is not a positive integer; using ${fallback}`, 'LeadlineConfigWarning');
  return fallback;
}

function normalizeBaseUrl(baseUrl) {
  let parsed;
  try {
    parsed = new URL(String(baseUrl));
  } catch {
    throw new TypeError(`invalid model endpoint URL: ${JSON.stringify(String(baseUrl))}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TypeError(`model endpoint must use http: or https:, got ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new TypeError('model endpoint URL must not embed credentials');
  }
  return String(baseUrl).replace(/\/+$/u, '');
}

async function readBodyText(response, maxBytes) {
  const reader = response.body && typeof response.body.getReader === 'function' ? response.body.getReader() : null;
  if (reader) {
    const chunks = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response body exceeded ${maxBytes} bytes`);
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  if (typeof response.text === 'function') {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw new Error(`response body exceeded ${maxBytes} bytes`);
    return text;
  }
  return null;
}

async function requestJson(fetchFn, url, options, { timeoutMs, maxBytes = DEFAULT_MAX_RESPONSE_BYTES, label }) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  const exchange = (async () => {
    const response = await fetchFn(url, { ...options, redirect: 'error', signal: controller.signal });
    if (!response.ok) {
      await response.body?.cancel?.().catch(() => {});
      return { response, data: null };
    }
    const text = await readBodyText(response, maxBytes);
    if (text == null) return { response, data: await response.json() };
    try {
      return { response, data: JSON.parse(text) };
    } catch {
      throw new Error(`${label} returned a body that is not valid JSON`);
    }
  })();
  exchange.catch(() => {});
  try {
    return await Promise.race([exchange, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = {
  DEFAULT_MAX_RESPONSE_BYTES, normalizeBaseUrl, positiveIntegerFromEnv, requestJson,
};
