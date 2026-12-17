'use strict';

/**
 * Loopback MCP proxy that resolves tool-name collisions for Kiro CLI.
 *
 * Kiro exposes MCP tools to the model by bare tool name, so when two MCP servers
 * offer the same name (for example several Cindy servers using the
 * `list_tools` / `call_tool` dispatcher pattern) only one survives and the
 * others are silently unreachable. This proxy sits between Kiro and every HTTP
 * MCP server Cindy hands to a session:
 *
 *  - before session/new it lists each server's tools and finds names that occur
 *    on more than one server or clash with Kiro built-in tools;
 *  - only those names are exposed as `<server>__<name>` (server without the
 *    `cindy_` prefix); unique names stay unchanged;
 *  - `tools/call` for an alias is mapped back to the original name.
 *
 * Upstream URLs and headers stay in this process. The proxy listens on
 * 127.0.0.1 only and each server path carries a random token.
 */

const http = require('node:http');
const crypto = require('node:crypto');

const KIRO_BUILTIN_TOOLS = new Set([
  'read', 'write', 'shell', 'glob', 'grep', 'code', 'web_fetch', 'web_search',
  'todo_list', 'subagent', 'use_aws', 'knowledge', 'introspect', 'goal', 'delegate',
]);
const DISCOVERY_TIMEOUT_MS = 4000;
const WARMUP_DISCOVERY_TIMEOUT_MS = 12000;
const WARMUP_CLOSE_TIMEOUT_MS = 2000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_PROXY_BODY_BYTES = 10 * 1024 * 1024;
const MAX_ROUTES = 64;
const MAX_TOOL_NAME = 64;
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'authorization']);

function isLoopbackHostHeader(hostHeader, expectedPort) {
  if (typeof hostHeader !== 'string' || !hostHeader.trim()) return false;
  const h = hostHeader.trim().toLowerCase();
  return h === `127.0.0.1:${expectedPort}` || h === `localhost:${expectedPort}` || h === '127.0.0.1' || h === 'localhost';
}

function shortServerName(name) {
  return String(name).replace(/^cindy_/, '').replace(/[^A-Za-z0-9_-]/g, '_') || 'mcp';
}

function headerListToObject(headers) {
  const out = {};
  if (Array.isArray(headers)) {
    for (const h of headers) if (h && typeof h.name === 'string') out[h.name] = String(h.value ?? '');
  } else if (headers && typeof headers === 'object') {
    Object.assign(out, headers);
  }
  return out;
}

/** Parse a JSON or SSE MCP response body into JSON-RPC messages. */
function parseMcpBody(text, contentType) {
  if (String(contentType || '').includes('text/event-stream')) {
    const msgs = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      try { msgs.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ }
    }
    return msgs;
  }
  try {
    const v = JSON.parse(text);
    return Array.isArray(v) ? v : [v];
  } catch {
    return [];
  }
}

async function rpc(url, headers, sessionId, body, signal) {
  const h = { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (sessionId) h['mcp-session-id'] = sessionId;
  const res = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(body), signal });
  const text = await res.text();
  return { res, msgs: parseMcpBody(text, res.headers.get('content-type')) };
}

/**
 * Discover tools of one HTTP MCP server.
 * When `keepSession` is true (remote/guest warmup), retains the warmed upstream
 * `mcp-session-id`, `initialize` result, and full `tools/list` payload so the
 * loopback proxy can replay handshake calls instantaneously without a second
 * remote round-trip.
 */
async function discoverTools(server, { keepSession = false, timeoutMs } = {}) {
  const deadline = typeof timeoutMs === 'number' && timeoutMs > 0
    ? timeoutMs
    : (keepSession ? WARMUP_DISCOVERY_TIMEOUT_MS : DISCOVERY_TIMEOUT_MS);
  const signal = AbortSignal.timeout(deadline);
  const headers = headerListToObject(server.headers);
  let sessionId;
  let keepAlive = false;
  try {
    const init = await rpc(server.url, headers, null, {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kiro-acp-proxy', version: '2.0.0' } },
    }, signal);
    if (!init.res.ok) return null;
    const initMsg = init.msgs.find((m) => m && m.result);
    sessionId = init.res.headers.get('mcp-session-id') || undefined;
    await rpc(server.url, headers, sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' }, signal).catch(() => {});
    const names = [];
    const allTools = [];
    let cursor;
    for (let page = 0; page < 20; page += 1) {
      const r = await rpc(server.url, headers, sessionId, {
        jsonrpc: '2.0', id: 2 + page, method: 'tools/list', params: cursor ? { cursor } : {},
      }, signal);
      const result = r.msgs.find((m) => m && m.result)?.result;
      if (!result) break;
      for (const t of result.tools || []) {
        if (t && typeof t.name === 'string') {
          names.push(t.name);
          allTools.push(t);
        }
      }
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    if (keepSession && initMsg && initMsg.result) {
      keepAlive = true;
      return {
        names,
        warmed: {
          sessionId: sessionId || null,
          initResult: initMsg.result,
          tools: allTools,
          initReplayed: false,
          toolsReplayed: false,
        },
      };
    }
    return { names, warmed: null };
  } catch {
    return null;
  } finally {
    if (sessionId && !keepAlive) {
      fetch(server.url, { method: 'DELETE', headers: { ...headers, 'mcp-session-id': sessionId } }).catch(() => {});
    }
  }
}

function createMcpProxy(options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const envTimeout = Number.parseInt(process.env.KIRO_ACP_MCP_TIMEOUT_MS || '', 10);
  const upstreamTimeoutMs = typeof options.upstreamTimeoutMs === 'number' && options.upstreamTimeoutMs > 0
    ? options.upstreamTimeoutMs
    : (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_UPSTREAM_TIMEOUT_MS);
  const routes = new Map(); // token -> route
  const sessionTokens = new Map(); // sessionKey -> Set<token>
  const builtinTools = new Set(KIRO_BUILTIN_TOOLS);
  let server = null;
  let port = 0;

  function updateBuiltinTools(names) {
    if (!Array.isArray(names)) return 0;
    let added = 0;
    for (const raw of names) {
      if (typeof raw === 'string' && raw.trim() && !builtinTools.has(raw.trim())) {
        builtinTools.add(raw.trim());
        added += 1;
      }
    }
    return added;
  }

  function releaseSession(sessionKey) {
    if (!sessionKey || !sessionTokens.has(sessionKey)) return 0;
    const tokens = sessionTokens.get(sessionKey);
    sessionTokens.delete(sessionKey);
    let released = 0;
    for (const token of tokens) {
      const route = routes.get(token);
      if (route) {
        deleteWarmedSession(route);
        routes.delete(token);
        released += 1;
      }
    }
    return released;
  }

  function deleteWarmedSession(route) {
    if (!route || !route.warmed || !route.warmed.sessionId || route.warmed.deleted) return;
    route.warmed.deleted = true;
    const signal = AbortSignal.timeout(WARMUP_CLOSE_TIMEOUT_MS);
    fetch(route.url, {
      method: 'DELETE',
      headers: { ...route.headers, 'mcp-session-id': route.warmed.sessionId },
      signal,
    }).catch(() => {});
  }

  function tryServeWarmedHandshake(route, parsed, res) {
    if (!route.warmed || !parsed || Array.isArray(parsed) || typeof parsed !== 'object') return false;
    const method = parsed.method;
    const outHeaders = { 'content-type': 'application/json' };
    if (route.warmed.sessionId) {
      outHeaders['mcp-session-id'] = route.warmed.sessionId;
    }

    if (method === 'initialize' && !route.warmed.initReplayed && route.warmed.initResult) {
      route.warmed.initReplayed = true;
      res.writeHead(200, outHeaders);
      res.end(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: route.warmed.initResult }));
      return true;
    }

    if (method === 'notifications/initialized' && route.warmed.initReplayed && !route.warmed.notifiedReplayed) {
      route.warmed.notifiedReplayed = true;
      res.writeHead(202, route.warmed.sessionId ? { 'mcp-session-id': route.warmed.sessionId } : {});
      res.end();
      return true;
    }

    if (
      method === 'tools/list' &&
      !route.warmed.toolsReplayed &&
      (!parsed.params || !parsed.params.cursor) &&
      Array.isArray(route.warmed.tools)
    ) {
      route.warmed.toolsReplayed = true;
      const clonedTools = route.warmed.tools.map((t) => ({ ...t }));
      const payload = rewriteOutgoing(route, { jsonrpc: '2.0', id: parsed.id, result: { tools: clonedTools } });
      res.writeHead(200, outHeaders);
      res.end(JSON.stringify(payload));
      return true;
    }

    return false;
  }

  function setRoute(token, route) {
    routes.set(token, route);
    while (routes.size > MAX_ROUTES) {
      const oldestKey = routes.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = routes.get(oldestKey);
      deleteWarmedSession(oldest);
      routes.delete(oldestKey);
    }
  }

  function aliasFor(route, name) {
    if (!route.collisions.has(name)) return name;
    const alias = `${route.prefix}__${name}`;
    return alias.length <= MAX_TOOL_NAME ? alias : name;
  }

  function rewriteOutgoing(route, msg) {
    const tools = msg && msg.result && Array.isArray(msg.result.tools) ? msg.result.tools : null;
    if (!tools) return msg;
    for (const t of tools) {
      if (!t || typeof t.name !== 'string') continue;
      const alias = aliasFor(route, t.name);
      if (alias !== t.name) {
        route.aliases.set(alias, t.name);
        t.name = alias;
      }
    }
    return msg;
  }

  function rewriteIncoming(route, msg) {
    if (msg && msg.method === 'tools/call' && msg.params && route.aliases.has(msg.params.name)) {
      return {
        rewritten: true,
        msg: { ...msg, params: { ...msg.params, name: route.aliases.get(msg.params.name) } },
      };
    }
    return { rewritten: false, msg };
  }

  function isToolsListPayload(parsed) {
    if (Array.isArray(parsed)) {
      return parsed.some((item) => item && item.method === 'tools/list');
    }
    return Boolean(parsed && parsed.method === 'tools/list');
  }

  async function writeStreamChunk(res, chunk) {
    if (res.writableEnded || res.destroyed) return false;
    if (!res.write(chunk)) {
      await new Promise((resolve) => {
        const onDone = () => {
          res.off('drain', onDone);
          res.off('close', onDone);
          resolve();
        };
        res.once('drain', onDone);
        res.once('close', onDone);
      });
    }
    return !res.writableEnded && !res.destroyed;
  }

  async function handle(req, res) {
    if (!isLoopbackHostHeader(req.headers.host, port)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'Forbidden host' } }));
      return;
    }
    const m = /^\/m\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(req.url || '');
    const route = m && routes.get(m[1]);
    if (!route) { res.writeHead(404).end(); return; }

    const chunks = [];
    let totalBytes = 0;
    for await (const c of req) {
      totalBytes += c.length;
      if (totalBytes > MAX_PROXY_BODY_BYTES) {
        res.writeHead(413, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Request body too large' } }));
        return;
      }
      chunks.push(c);
    }
    let bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined;
    let bodyToSend = bodyBuf;
    let shouldRewriteResponse = false;

    if (bodyBuf && bodyBuf.length > 0) {
      const mayBeWarmedHandshake = Boolean(
        route.warmed && (
          (!route.warmed.initReplayed && bodyBuf.includes('initialize')) ||
          (!route.warmed.notifiedReplayed && bodyBuf.includes('notifications/initialized')) ||
          (!route.warmed.toolsReplayed && bodyBuf.includes('tools/list'))
        ),
      );
      const mayNeedToolsList = bodyBuf.includes('tools/list');
      const mayNeedAliasRewrite = route.aliases.size > 0 && bodyBuf.includes('tools/call');
      if (mayBeWarmedHandshake || mayNeedToolsList || mayNeedAliasRewrite) {
        try {
          const parsed = JSON.parse(bodyBuf.toString('utf8'));
          if (mayBeWarmedHandshake && tryServeWarmedHandshake(route, parsed, res)) {
            return;
          }
          shouldRewriteResponse = isToolsListPayload(parsed);
          if (mayNeedAliasRewrite) {
            if (Array.isArray(parsed)) {
              let anyChanged = false;
              const mapped = parsed.map((x) => {
                const r = rewriteIncoming(route, x);
                if (r.rewritten) anyChanged = true;
                return r.msg;
              });
              if (anyChanged) bodyToSend = JSON.stringify(mapped);
            } else {
              const r = rewriteIncoming(route, parsed);
              if (r.rewritten) bodyToSend = JSON.stringify(r.msg);
            }
          }
        } catch { /* forward raw */ }
      }
    }

    const headers = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_HEADERS.has(k.toLowerCase())) headers[k] = v;
    }
    if (route.warmed && route.warmed.sessionId && !Object.keys(headers).some((k) => k.toLowerCase() === 'mcp-session-id')) {
      headers['mcp-session-id'] = route.warmed.sessionId;
    }
    for (const [hk, hv] of Object.entries(route.headers)) {
      const lower = hk.toLowerCase();
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === lower) delete headers[existing];
      }
      headers[hk] = hv;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), upstreamTimeoutMs);
    if (timeoutId.unref) timeoutId.unref();
    const onReqClose = () => {
      if (!res.writableEnded) controller.abort();
    };
    req.on('close', onReqClose);

    let upstream;
    try {
      upstream = await fetch(route.url, {
        method: req.method,
        headers,
        body: req.method === 'GET' || req.method === 'DELETE' ? undefined : bodyToSend,
        duplex: 'half',
        signal: controller.signal,
      });
    } catch (e) {
      clearTimeout(timeoutId);
      req.off('close', onReqClose);
      log(`[kiro-acp] mcp proxy upstream error (${route.name}): ${e && e.message ? e.message : e}`);
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32000, message: 'MCP upstream unreachable' } }));
      return;
    }

    try {
      const outHeaders = {};
      upstream.headers.forEach((v, k) => {
        const lower = k.toLowerCase();
        if (!HOP_HEADERS.has(lower) && lower !== 'content-encoding') outHeaders[k] = v;
      });
      const type = upstream.headers.get('content-type') || '';
      res.writeHead(upstream.status, outHeaders);
      if (type.includes('text/event-stream') && typeof res.flushHeaders === 'function') {
        res.flushHeaders();
      }
      if (!upstream.body) { res.end(); return; }

      // Fast zero-parse streaming pass-through for all non-tools/list calls (e.g. tools/call).
      if (!shouldRewriteResponse) {
        for await (const chunk of upstream.body) {
          const ok = await writeStreamChunk(res, chunk);
          if (!ok) break;
        }
        if (!res.writableEnded) res.end();
        return;
      }

      if (type.includes('text/event-stream')) {
        const decoder = new TextDecoder();
        let buf = '';
        for await (const chunk of upstream.body) {
          buf += decoder.decode(chunk, { stream: true });
          let start = 0;
          let i;
          while ((i = buf.indexOf('\n', start)) >= 0) {
            let line = buf.slice(start, i + 1);
            start = i + 1;
            if (line.startsWith('data:')) {
              const raw = line.slice(5).trim();
              try { line = `data: ${JSON.stringify(rewriteOutgoing(route, JSON.parse(raw)))}\n`; } catch { /* keep */ }
            }
            const ok = await writeStreamChunk(res, line);
            if (!ok) return;
          }
          if (start > 0) buf = buf.slice(start);
        }
        if (buf) await writeStreamChunk(res, buf);
        if (!res.writableEnded) res.end();
        return;
      }
      if (type.includes('application/json')) {
        const text = await upstream.text();
        try {
          const parsed = JSON.parse(text);
          res.end(JSON.stringify(Array.isArray(parsed) ? parsed.map((x) => rewriteOutgoing(route, x)) : rewriteOutgoing(route, parsed)));
        } catch {
          res.end(text);
        }
        return;
      }
      for await (const chunk of upstream.body) {
        const ok = await writeStreamChunk(res, chunk);
        if (!ok) break;
      }
      if (!res.writableEnded) res.end();
    } finally {
      clearTimeout(timeoutId);
      req.off('close', onReqClose);
    }
  }

  async function start() {
    if (server) return;
    server = http.createServer((req, res) => {
      handle(req, res).catch((e) => {
        log(`[kiro-acp] mcp proxy error: ${e && e.message ? e.message : e}`);
        try { if (!res.headersSent) res.writeHead(500); res.end(); } catch { /* ignore */ }
      });
    });
    server.keepAliveTimeout = 5000;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { port = server.address().port; resolve(); });
    });
  }

  /**
   * Discover tools of all HTTP/SSE servers, decide collisions, optionally retain
   * warmed handshakes (`warmup: true`), and return the mcpServers list with
   * proxied servers pointed at the loopback relay.
   */
  async function register(mcpServers, registerOptions = {}) {
    if (!Array.isArray(mcpServers) || mcpServers.length === 0) return mcpServers;
    const remoteServers = mcpServers.filter((s) => (
      s && typeof s.url === 'string' && (s.type === 'http' || s.type === 'sse' || !s.type) && !s.command
    ));
    if (remoteServers.length === 0) return mcpServers;

    const sessionKey = registerOptions && typeof registerOptions.sessionKey === 'string' && registerOptions.sessionKey.trim()
      ? registerOptions.sessionKey.trim()
      : null;
    if (sessionKey) {
      releaseSession(sessionKey);
    }

    const warmupEnabled = Boolean(registerOptions && registerOptions.warmup) && process.env.KIRO_ACP_MCP_WARMUP !== '0';
    const discoveries = await Promise.all(
      remoteServers.map((s) => discoverTools(s, { keepSession: warmupEnabled && s.type !== 'sse' })),
    );
    const lists = discoveries.map((d) => (d && Array.isArray(d.names) ? d.names : null));
    const counts = new Map();
    remoteServers.forEach((s, i) => {
      for (const n of new Set(lists[i] || [])) counts.set(n, (counts.get(n) || 0) + 1);
    });
    const known = new Set(counts.keys());

    const summary = [];
    const rewritten = new Map();
    const usedPrefixes = new Set(Array.from(routes.values(), (r) => r.prefix));
    const ownedTokens = sessionKey ? new Set() : null;
    remoteServers.forEach((s, i) => {
      const discovery = discoveries[i];
      const names = lists[i];
      const warmed = discovery && discovery.warmed ? discovery.warmed : null;
      const collisions = new Set();
      if (names) {
        for (const n of names) if (counts.get(n) > 1 || builtinTools.has(n)) collisions.add(n);
      } else {
        // Discovery failed: alias any name already known elsewhere, decided lazily at tools/list.
        for (const n of known) collisions.add(n);
        for (const n of builtinTools) collisions.add(n);
      }
      if (names && collisions.size === 0 && !warmed) return; // nothing to fix or replay: leave direct
      const basePrefix = shortServerName(s.name);
      let prefix = basePrefix;
      let suffix = 2;
      while (usedPrefixes.has(prefix)) {
        prefix = `${basePrefix}_${suffix++}`;
      }
      usedPrefixes.add(prefix);
      const token = crypto.randomBytes(18).toString('base64url');
      const route = {
        name: s.name, url: s.url, headers: headerListToObject(s.headers),
        prefix, collisions, aliases: new Map(), warmed,
      };
      setRoute(token, route);
      if (ownedTokens) ownedTokens.add(token);
      rewritten.set(s, { ...s, url: `http://127.0.0.1:${port}/m/${token}`, headers: [] });
      const tag = warmed && collisions.size === 0 ? '(warmed)' : (names ? '' : '(undiscovered)');
      summary.push(`${s.name}${tag}: ${[...collisions].filter((n) => !names || names.includes(n)).join(',') || '-'}`);
    });
    if (sessionKey && ownedTokens && ownedTokens.size > 0) {
      sessionTokens.set(sessionKey, ownedTokens);
    }
    if (summary.length) log(`[kiro-acp] mcp relay: ${summary.join(' | ')}`);
    return mcpServers.map((s) => rewritten.get(s) || s);
  }

  /** Map `@server/<alias>` titles back to the original tool name for display and approvals. */
  function restoreTitle(title) {
    if (typeof title !== 'string' || !title.includes('__')) return title;
    const slashIdx = title.lastIndexOf('/');
    const toolPart = slashIdx >= 0 ? title.slice(slashIdx + 1) : title;
    const headPart = slashIdx >= 0 ? title.slice(0, slashIdx + 1) : '';
    for (const route of routes.values()) {
      if (route.aliases.has(toolPart)) {
        return headPart + route.aliases.get(toolPart);
      }
    }
    return title;
  }

  function close() {
    for (const route of routes.values()) {
      deleteWarmedSession(route);
    }
    routes.clear();
    sessionTokens.clear();
    if (server) { try { server.close(); server.closeAllConnections?.(); } catch { /* ignore */ } }
    server = null;
  }

  return {
    start,
    register,
    releaseSession,
    restoreTitle,
    updateBuiltinTools,
    close,
    get port() { return port; },
    get builtinToolsCount() { return builtinTools.size; },
  };
}

module.exports = { createMcpProxy, KIRO_BUILTIN_TOOLS, parseMcpBody, shortServerName };
