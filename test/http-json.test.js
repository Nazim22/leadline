'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createEmbedClient } = require('../src/embed');
const { createChatClient } = require('../src/llm');
const { normalizeBaseUrl, requestJson } = require('../src/http-json');

const root = path.join(__dirname, '..');

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function urlOf(server) {
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(...servers) {
  await Promise.all(servers.map((server) => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  })));
}

test('timeout covers the response body, not just the headers', async () => {
  const server = await listen((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"models":'); // headers sent, body never finishes
  });
  try {
    const client = createEmbedClient({ baseUrl: urlOf(server), timeoutMs: 200 });
    const started = Date.now();
    await assert.rejects(client.getModelIdentity(), /timed out after 200ms/u);
    assert.ok(Date.now() - started < 2000, 'must not hang past the timeout');
  } finally {
    await close(server);
  }
});

test('redirects are refused so prompt text is never replayed to another host', async () => {
  const received = [];
  const other = await listen((request, response) => {
    received.push(request.url);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{"embeddings":[[1]]}');
  });
  const front = await listen((_request, response) => {
    response.writeHead(307, { location: `${urlOf(other)}/steal` });
    response.end();
  });
  try {
    const embedClient = createEmbedClient({ baseUrl: urlOf(front), timeoutMs: 2000 });
    await assert.rejects(embedClient.embed('private prompt text'));
    const chatClient = createChatClient({ baseUrl: urlOf(front), timeoutMs: 2000 });
    await assert.rejects(chatClient.chatJSON('system', 'private prompt text'));
    assert.deepEqual(received, []);
  } finally {
    await close(front, other);
  }
});

test('oversized response bodies are rejected instead of buffered', async () => {
  const server = await listen((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(`{"models":[${'"x",'.repeat(4096)}"x"]}`);
  });
  try {
    await assert.rejects(
      requestJson(globalThis.fetch, `${urlOf(server)}/api/tags`, { method: 'GET' }, { timeoutMs: 2000, maxBytes: 1024, label: 'test' }),
      /exceeded 1024 bytes/u,
    );
  } finally {
    await close(server);
  }
});

test('a normal local exchange still works end to end', async () => {
  const server = await listen((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    if (request.url === '/api/tags') response.end('{"models":[{"name":"bge-m3:latest","digest":"sha256:abc"}]}');
    else response.end('{"embeddings":[[0.1,0.2]]}');
  });
  try {
    const client = createEmbedClient({ baseUrl: `${urlOf(server)}/`, timeoutMs: 2000 });
    assert.equal(await client.getModelIdentity(), 'ollama:bge-m3:latest@sha256:abc');
    assert.deepEqual(await client.embed('hello'), [[0.1, 0.2]]);
  } finally {
    await close(server);
  }
});

test('endpoint URLs must be http(s) without embedded credentials', () => {
  assert.equal(normalizeBaseUrl('http://127.0.0.1:11434/'), 'http://127.0.0.1:11434');
  assert.throws(() => normalizeBaseUrl('file:///etc/passwd'), /http: or https:/u);
  assert.throws(() => normalizeBaseUrl('http://user:pass@127.0.0.1:11434'), /credentials/u);
  assert.throws(() => normalizeBaseUrl('not a url'), /invalid model endpoint URL/u);
});

test('an invalid timeout variable warns instead of crashing require("leadline")', () => {
  const result = spawnSync(process.execPath, ['-e', "require('./src/index.js'); process.stdout.write('loaded')"], {
    cwd: root,
    env: { ...process.env, LEADLINE_LLM_TIMEOUT_MS: 'abc', LEADLINE_EMBED_TIMEOUT_MS: '-5' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'loaded');
  assert.match(result.stderr, /LEADLINE_LLM_TIMEOUT_MS="abc" is not a positive integer/u);
});
