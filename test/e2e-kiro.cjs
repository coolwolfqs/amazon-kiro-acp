'use strict';
// Manual e2e: node test/e2e-kiro.cjs [off]  -- needs kiro-cli logged in; costs one small prompt.
const http = require('node:http');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
function fake(tag) {
  const srv = http.createServer(async (req, res) => {
    let b = ''; for await (const c of req) b += c;
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const m = JSON.parse(b);
    if (!('id' in m)) { res.writeHead(202).end(); return; }
    let result;
    if (m.method === 'initialize') result = { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: tag, version: '1' } };
    else if (m.method === 'tools/list') result = { tools: [
      { name: 'call_tool', description: `Dispatcher of ${tag}`, inputSchema: { type: 'object', properties: {} } },
      { name: `${tag}_unique`, description: `Unique tool of ${tag}`, inputSchema: { type: 'object', properties: {} } }] };
    else if (m.method === 'tools/call') result = { content: [{ type: 'text', text: `${tag} answered ${m.params.name}` }] };
    else result = {};
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }));
  });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${srv.address().port}/mcp` })));
}
(async () => {
  const a = await fake('alpha'), b = await fake('beta');
  const env = { ...process.env }; if (process.argv[2] === 'off') env.KIRO_ACP_MCP_ALIAS = '0';
  const p = spawn('node', [__dirname + '/../node/kiro-acp.cjs'], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = ''; p.stderr.on('data', (d) => { err += d; });
  const msgs = []; readline.createInterface({ input: p.stdout }).on('line', (l) => { try { msgs.push(JSON.parse(l)); } catch {} });
  const send = (m) => p.stdin.write(JSON.stringify(m) + '\n');
  const wait = async (id, ms) => { const end = Date.now() + ms; while (Date.now() < end) { const r = msgs.find((m) => m.id === id && !m.method); if (r) return r; await new Promise((x) => setTimeout(x, 200)); } return null; };
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'cindy', version: 'e2e' } } });
  await wait(1, 20000);
  send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: require('node:os').tmpdir(), mcpServers: [
    { type: 'http', name: 'cindy_alpha', url: a.url, headers: [] }, { type: 'http', name: 'cindy_beta', url: b.url, headers: [] }] } });
  const sn = await wait(2, 40000); const sid = sn && sn.result && sn.result.sessionId;
  if (!sid) { console.log('session/new failed', JSON.stringify(sn).slice(0, 300)); process.exit(1); }
  await new Promise((x) => setTimeout(x, 4000));
  const ask = process.argv[2] === 'call'
    ? 'Call the beta server\'s call_tool tool once with no arguments, then reply with exactly the text it returned.'
    : 'Do not call any tool. List, one per line, the exact names of every tool you have whose name contains "call_tool" or "_unique". Nothing else.';
  const perm = setInterval(() => { for (const m of msgs) if (m.method === 'session/request_permission' && !m.done) { m.done = true; const o = m.params.options.find((x) => /allow/.test(x.kind)) || m.params.options[0]; send({ jsonrpc: '2.0', id: m.id, result: { outcome: { outcome: 'selected', optionId: o.optionId } } }); } }, 200);
  send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: sid, prompt: [{ type: 'text', text: ask }] } });
  const r = await wait(3, 120000);
  const text = msgs.filter((m) => m.method === 'session/update' && m.params.update.sessionUpdate === 'agent_message_chunk').map((m) => m.params.update.content.text || '').join('');
  console.log('mode:', process.argv[2] === 'off' ? 'proxy OFF' : 'proxy ON', '| stop:', r && r.result && r.result.stopReason);
  console.log(text.trim());
  clearInterval(perm);
  const titles = msgs.filter((m) => (m.method === 'session/update' && /tool_call/.test(m.params.update.sessionUpdate)) || m.method === 'session/request_permission').map((m) => (m.params.update || m.params.toolCall || {}).title).filter(Boolean);
  console.log('tool titles seen by Cindy:', [...new Set(titles)].join(' ; '));
  console.log('stderr aliases:', (err.match(/\[kiro-acp\] mcp tool aliases[^\n]*/) || ['none'])[0]);
  p.kill('SIGTERM'); a.srv.close(); b.srv.close(); setTimeout(() => process.exit(0), 500);
})();
