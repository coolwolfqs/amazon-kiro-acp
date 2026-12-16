'use strict';
// node --test test/mcp-proxy.test.cjs
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { createMcpProxy } = require('../node/mcp-proxy.cjs');

function fakeServer(tools, { sse = false, token } = {}) {
  const calls = [];
  const srv = http.createServer(async (req, res) => {
    if (token && req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end(); return; }
    let body = ''; for await (const c of req) body += c;
    if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
    const msg = JSON.parse(body);
    if (!('id' in msg)) { res.writeHead(202).end(); return; }
    let result;
    if (msg.method === 'initialize') result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'f', version: '1' } };
    else if (msg.method === 'tools/list') result = { tools: tools.map((name) => ({ name, inputSchema: { type: 'object' } })) };
    else if (msg.method === 'tools/call') { calls.push(msg.params.name); result = { content: [{ type: 'text', text: 'called ' + msg.params.name }] }; }
    const out = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
    if (sse) { res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 's1' }); res.end(`event: message\ndata: ${out}\n\n`); }
    else { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 's1' }); res.end(out); }
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, url: `http://127.0.0.1:${srv.address().port}/mcp` })));
}

async function post(url, body) {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) });
  const text = await res.text();
  const line = text.split('\n').find((l) => l.startsWith('data:'));
  return JSON.parse(line ? line.slice(5) : text);
}

test('aliases only colliding names and maps calls back', async () => {
  const a = await fakeServer(['list_tools', 'call_tool', 'memory_only'], { token: 'ta' });
  const b = await fakeServer(['list_tools', 'call_tool', 'read'], { sse: true });
  const c = await fakeServer(['unique_tool']);
  const proxy = createMcpProxy();
  await proxy.start();
  const servers = await proxy.register([
    { type: 'http', name: 'cindy_memory', url: a.url, headers: [{ name: 'Authorization', value: 'Bearer ta' }] },
    { type: 'http', name: 'cindy_android', url: b.url, headers: [] },
    { type: 'http', name: 'cindy_docs', url: c.url, headers: [] },
    { name: 'local', command: 'node', args: [] },
  ]);
  assert.strictEqual(servers[2].url, c.url, 'non-colliding server stays direct');
  assert.ok(servers[0].url.startsWith('http://127.0.0.1:'), 'colliding server proxied');
  assert.deepStrictEqual(servers[0].headers, [], 'upstream auth not exposed');
  assert.strictEqual(servers[3].command, 'node');

  const la = await post(servers[0].url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepStrictEqual(la.result.tools.map((t) => t.name), ['memory__list_tools', 'memory__call_tool', 'memory_only']);
  const lb = await post(servers[1].url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepStrictEqual(lb.result.tools.map((t) => t.name), ['android__list_tools', 'android__call_tool', 'android__read']);

  const r = await post(servers[0].url, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'memory__call_tool', arguments: {} } });
  assert.strictEqual(r.result.content[0].text, 'called call_tool');
  assert.deepStrictEqual(a.calls, ['call_tool']);
  assert.strictEqual(proxy.restoreTitle('@cindy_memory/memory__call_tool'), '@cindy_memory/call_tool');
  assert.strictEqual(proxy.restoreTitle('@cindy_docs/unique_tool'), '@cindy_docs/unique_tool');

  proxy.close(); for (const s of [a, b, c]) s.srv.close();
});

test('no collisions leaves list untouched', async () => {
  const a = await fakeServer(['x']); const b = await fakeServer(['y']);
  const proxy = createMcpProxy(); await proxy.start();
  const list = [{ type: 'http', name: 'a', url: a.url, headers: [] }, { type: 'http', name: 'b', url: b.url, headers: [] }];
  const out = await proxy.register(list);
  assert.deepStrictEqual(out, list);
  proxy.close(); a.srv.close(); b.srv.close();
});

test('blocks non-loopback Host headers and deduplicates colliding sanitized prefixes', async () => {
  const a = await fakeServer(['call_tool']);
  const b = await fakeServer(['call_tool']);
  const proxy = createMcpProxy();
  await proxy.start();
  const servers = await proxy.register([
    { type: 'http', name: 'cindy_foo_bar', url: a.url, headers: [] },
    { type: 'http', name: 'foo_bar', url: b.url, headers: [] },
  ]);

  const la = await post(servers[0].url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const lb = await post(servers[1].url, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.strictEqual(la.result.tools[0].name, 'foo_bar__call_tool');
  assert.strictEqual(lb.result.tools[0].name, 'foo_bar_2__call_tool');
  assert.strictEqual(proxy.restoreTitle('@cindy_foo_bar/foo_bar__call_tool'), '@cindy_foo_bar/call_tool');
  assert.strictEqual(proxy.restoreTitle('@foo_bar/foo_bar_2__call_tool'), '@foo_bar/call_tool');

  // DNS rebinding guard: spoofed Host header must be rejected with 403.
  const reqRes = await new Promise((resolve, reject) => {
    const req = http.request(
      servers[0].url,
      {
        method: 'POST',
        headers: { Host: 'evil.example:8080', 'Content-Type': 'application/json' },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    );
    req.on('error', reject);
    req.end('{}');
  });
  assert.strictEqual(reqRes, 403);

  proxy.close(); a.srv.close(); b.srv.close();
});
