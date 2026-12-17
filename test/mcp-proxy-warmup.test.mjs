import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pluginDir = path.resolve(import.meta.dirname, '..');
const { createMcpProxy } = require(path.join(pluginDir, 'node', 'mcp-proxy.cjs'));

function createCountingMcpServer(tools) {
  const counts = { initialize: 0, initialized: 0, list: 0, call: 0, del: 0 };
  const seenSessions = [];
  const srv = http.createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      counts.del += 1;
      res.writeHead(200).end();
      return;
    }
    let body = '';
    for await (const c of req) body += c;
    const msg = JSON.parse(body);
    if (msg.method === 'notifications/initialized') {
      counts.initialized += 1;
      res.writeHead(202).end();
      return;
    }
    let result;
    if (msg.method === 'initialize') {
      counts.initialize += 1;
      result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'srv', version: '1' } };
    } else if (msg.method === 'tools/list') {
      counts.list += 1;
      result = { tools: tools.map((name) => ({ name, inputSchema: { type: 'object' } })) };
    } else if (msg.method === 'tools/call') {
      counts.call += 1;
      seenSessions.push(req.headers['mcp-session-id'] || null);
      if (msg.params.name === 'big_payload') {
        result = { content: [{ type: 'text', text: 'X'.repeat(256 * 1024) }] };
      } else {
        result = { content: [{ type: 'text', text: `ok:${msg.params.name}` }] };
      }
    }
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'warm-sess-1' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
  });
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ srv, counts, seenSessions, url: `http://127.0.0.1:${srv.address().port}/mcp` });
    });
  });
}

async function postJson(url, body, extraHeaders = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...extraHeaders },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : null };
}

test('warmup mode replays initialize/initialized/tools/list from loopback cache and streams tools/call', async (t) => {
  const upstream = await createCountingMcpServer(['ping_remote', 'big_payload']);
  const proxy = createMcpProxy();
  await proxy.start();
  t.after(() => {
    proxy.close();
    upstream.srv.close();
  });

  const registered = await proxy.register(
    [{ type: 'http', name: 'cindy_exec', url: upstream.url, headers: [] }],
    { warmup: true },
  );
  assert.ok(registered[0].url.startsWith('http://127.0.0.1:'), 'warmed server routed through loopback');
  assert.equal(upstream.counts.initialize, 1);
  assert.equal(upstream.counts.list, 1);
  assert.equal(upstream.counts.del, 0, 'warmed session stays open');

  // Kiro connects and sends initialize -> replayed from cache (upstream still at 1!).
  const initRes = await postJson(registered[0].url, { jsonrpc: '2.0', id: 99, method: 'initialize', params: {} });
  assert.equal(initRes.status, 200);
  assert.equal(initRes.body.id, 99);
  assert.equal(initRes.headers.get('mcp-session-id'), 'warm-sess-1');
  assert.equal(upstream.counts.initialize, 1);

  // notifications/initialized -> replayed from cache (202).
  const notifRes = await postJson(registered[0].url, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notifRes.status, 202);
  assert.equal(upstream.counts.initialized, 1);

  // tools/list -> replayed from cache (upstream still at 1!).
  const listRes = await postJson(registered[0].url, { jsonrpc: '2.0', id: 100, method: 'tools/list', params: {} });
  assert.equal(listRes.body.id, 100);
  assert.deepEqual(listRes.body.result.tools.map((x) => x.name), ['ping_remote', 'big_payload']);
  assert.equal(upstream.counts.list, 1);

  // Live tools/call streams straight through and injects warmed mcp-session-id.
  const callRes = await postJson(registered[0].url, {
    jsonrpc: '2.0',
    id: 101,
    method: 'tools/call',
    params: { name: 'big_payload', arguments: {} },
  });
  assert.equal(callRes.body.result.content[0].text.length, 256 * 1024);
  assert.equal(upstream.counts.call, 1);
  assert.equal(upstream.seenSessions[0], 'warm-sess-1');

  // Close sends DELETE cleanup for warmed session.
  proxy.close();
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(upstream.counts.del, 1);
});

test('mcp-proxy rejects oversized request bodies with HTTP 413', async (t) => {
  const upstream = await createCountingMcpServer(['list_tools']);
  const proxy = createMcpProxy();
  await proxy.start();
  t.after(() => {
    proxy.close();
    upstream.srv.close();
  });

  const registered = await proxy.register(
    [
      { type: 'http', name: 'srv_a', url: upstream.url, headers: [] },
      { type: 'http', name: 'srv_b', url: upstream.url, headers: [] },
    ],
  );
  const oversized = 'A'.repeat(10 * 1024 * 1024 + 64);
  const res = await fetch(registered[0].url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: oversized,
  });
  assert.equal(res.status, 413);
});

test('mcp-proxy supports SSE servers, dynamic updateBuiltinTools, and per-session releaseSession', async (t) => {
  const upstream = await createCountingMcpServer(['custom_builtin_tool', 'safe_tool']);
  const proxy = createMcpProxy();
  await proxy.start();
  t.after(() => {
    proxy.close();
    upstream.srv.close();
  });

  // Dynamically add a newly discovered Kiro built-in tool name.
  assert.equal(proxy.updateBuiltinTools(['custom_builtin_tool']), 1);

  const registered = await proxy.register(
    [{ type: 'sse', name: 'cindy_sse', url: upstream.url, headers: [] }],
    { sessionKey: 'sess-sse-1' },
  );
  assert.ok(registered[0].url.startsWith('http://127.0.0.1:'), 'SSE server colliding with dynamic builtin is proxied');

  const listRes = await postJson(registered[0].url, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
  assert.deepEqual(listRes.body.result.tools.map((x) => x.name), ['sse__custom_builtin_tool', 'safe_tool']);

  // Releasing the session immediately tears down its route (404 afterwards).
  assert.equal(proxy.releaseSession('sess-sse-1'), 1);
  const afterClose = await fetch(registered[0].url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  assert.equal(afterClose.status, 404);
});
