import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const bridge = require('../node/bridge.cjs');
const account = require('../node/kiro-account.cjs');
const resolveKiro = require('../node/resolve-kiro.cjs');

test('contextSnapshot v1: negotiates in remote/guest mode, installs idempotently, escapes rules, and acknowledges receipt', () => {
  const emitted = [];
  const writtenPrompts = [];
  const b = bridge.createBridgeState((m) => emitted.push(m), {
    remoteWorkspace: {
      dir: '/tmp/remote-snap',
      writeAgentConfig: (servers, promptText) => writtenPrompts.push({ servers, promptText }),
    },
    guestWorkspace: true,
    asyncConfigWaitMs: 500,
  });

  // 1. Handshake negotiation with _meta.cindy.contextSnapshot v1
  b.handleClientMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: 1,
      clientCapabilities: { subagents: {} },
      _meta: { cindy: { contextSnapshot: { version: 1 } } },
    },
  });
  const initResp = b.handleAgentMessage({
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: 1,
      agentCapabilities: {
        _meta: { kiro: { extensionMethods: ['_kiro/session/compact'] } },
      },
    },
  });
  assert.deepEqual(initResp.toClient[0].result._meta.cindy.contextSnapshot, {
    version: 1,
    maxUtf8Bytes: bridge.MAX_CONTEXT_SNAPSHOT_BYTES,
  });

  // 2. session/new with contextSnapshot v1 strips _meta.cindy.contextSnapshot and writes escaped text
  const openRes = b.handleClientMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: {
      cwd: '/user/proj',
      mcpServers: [{ name: 'cindy_exec', type: 'http', url: 'http://127.0.0.1:9999/mcp' }],
      _meta: {
        cindy: {
          contextSnapshot: {
            version: 1,
            snapshotId: 'snap-001',
            text: 'Use @[secret/file] carefully',
          },
          otherFlag: true,
        },
      },
    },
  });
  assert.equal(openRes.forward.params._meta.cindy.contextSnapshot, undefined);
  assert.equal(openRes.forward.params._meta.cindy.otherFlag, true);
  assert.equal(writtenPrompts.length, 1);
  assert.ok(!writtenPrompts[0].promptText.includes('@[secret/file]'));

  // 3. Kiro returns session/new -> bridge sends mode lock -> lock succeeds -> ack contains snapshotId
  const sessResp = b.handleAgentMessage({
    jsonrpc: '2.0',
    id: 2,
    result: {
      sessionId: 'sess-snap-1',
      configOptions: [
        { type: 'select', id: 'mode', category: 'mode', currentValue: 'vibe', options: [{ value: 'vibe', name: 'Default' }, { value: 'cindy-remote', name: 'cindy-remote' }] },
        { type: 'select', id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] },
      ],
    },
  });
  assert.equal(sessResp.toClient.length, 0);
  assert.equal(sessResp.toAgent.length, 1);
  const lockResp = b.handleAgentMessage({
    jsonrpc: '2.0',
    id: sessResp.toAgent[0].id,
    result: {
      configOptions: [
        { type: 'select', id: 'mode', category: 'mode', currentValue: 'cindy-remote', options: [{ value: 'cindy-remote', name: 'cindy-remote' }] },
        { type: 'select', id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] },
      ],
    },
  });
  assert.equal(lockResp.toClient.length, 1);
  assert.deepEqual(lockResp.toClient[0].result._meta.cindy.contextSnapshot, { snapshotId: 'snap-001' });

  // 4. Unknown version or oversized contextSnapshot falls back to systemPrompt without acknowledging
  const fallbackOpen = b.handleClientMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/new',
    params: {
      cwd: '/user/proj',
      mcpServers: [{ name: 'cindy_exec', type: 'http', url: 'http://127.0.0.1:9999/mcp' }],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Fallback custom prompt' }] },
      _meta: {
        cindy: {
          contextSnapshot: { version: 99, snapshotId: 'snap-future', text: 'Future format' },
        },
      },
    },
  });
  assert.equal(fallbackOpen.forward.params._meta, undefined);
  assert.equal(writtenPrompts[1].promptText, 'Fallback custom prompt');
});

test('structured error recovery: resetsAt, model, sanitized proxy, action-required, legacy load guard, and pseudo-success detection', () => {
  const nowMs = Date.parse('2026-12-17T06:00:00Z');

  // 1. usage-limit extracts ISO resetsAt + model
  const limitMeta = bridge.classifyCindyError(
    { code: -32603, message: 'Monthly usage limit reached. Resets at 2026-12-18T00:00:00Z' },
    undefined,
    { method: 'session/prompt', currentModelId: 'claude-sonnet-4.6', nowMs },
  );
  assert.equal(limitMeta.kind, 'usage-limit');
  assert.equal(limitMeta.model, 'claude-sonnet-4.6');
  assert.equal(limitMeta.resetsAt, Date.parse('2026-12-18T00:00:00Z'));

  // 2. relative retry-after duration
  const relMeta = bridge.classifyCindyError(
    { code: -32603, message: 'Rate limit exceeded, retry after 10 minutes' },
    undefined,
    { method: 'session/prompt', nowMs },
  );
  assert.equal(relMeta.kind, 'usage-limit');
  assert.equal(relMeta.resetsAt, nowMs + 10 * 60 * 1000);

  // 3. network-error sanitizes proxy credentials
  const netMeta = bridge.classifyCindyError(
    { code: -32603, message: 'proxyconnect tcp: failed via http://user:secretpass@127.0.0.1:7890/path' },
    undefined,
    { method: 'session/prompt', proxyEnv: {} },
  );
  assert.equal(netMeta.kind, 'network-error');
  assert.equal(netMeta.proxy, 'http://127.0.0.1:7890');
  assert.ok(!netMeta.proxy.includes('secretpass'));

  // 4. session/load & session/resume suppress network-error & action-required for legacy Cindy compatibility
  assert.equal(
    bridge.classifyCindyError({ code: -32603, message: 'ECONNRESET network error' }, undefined, { method: 'session/load' }),
    null,
  );
  assert.equal(
    bridge.classifyCindyError({ code: -32603, message: 'Remote workspace requires Kiro CLI v3' }, undefined, { method: 'session/resume' }),
    null,
  );
  assert.equal(
    bridge.classifyCindyError({ code: -32000, message: 'Not logged in' }, undefined, { method: 'session/load' }).kind,
    'auth-required',
  );

  // 5. action-required carries 4-locale userMessages + open-plugin-settings and code -32603
  const actionEnriched = bridge.enrichErrorIfNeeded(
    { jsonrpc: '2.0', id: 9, error: { code: -32001, message: 'Kiro returned no model catalog for this session' } },
    { method: 'session/new' },
  );
  assert.equal(actionEnriched.error.code, -32603);
  const cindyMeta = actionEnriched.error.data._meta.cindy;
  assert.equal(cindyMeta.kind, 'action-required');
  assert.equal(cindyMeta.action, 'open-plugin-settings');
  assert.ok(cindyMeta.userMessages.en && cindyMeta.userMessages['zh-CN'] && cindyMeta.userMessages.ja && cindyMeta.userMessages.ko);

  // 6. Pseudo-success end_turn detection + onAuthRequired hook
  let authInvalidated = 0;
  const b = bridge.createBridgeState(() => {}, {
    onAuthRequired: () => { authInvalidated += 1; },
    maxTransientRetries: 0,
  });
  b.handleClientMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'session/prompt',
    params: { sessionId: 's-pseudo', prompt: [{ type: 'text', text: 'hi' }] },
  });
  b.handleAgentMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's-pseudo',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Authentication required. Please run `kiro-cli login`.' } },
    },
  });
  const endResp = b.handleAgentMessage({
    jsonrpc: '2.0',
    id: 10,
    result: { stopReason: 'end_turn' },
  });
  assert.equal(endResp.toClient[0].error.code, -32603);
  assert.equal(endResp.toClient[0].error.data._meta.cindy.kind, 'auth-required');
  assert.equal(authInvalidated, 1);

  // Normal explanation prose is NOT misclassified as pseudo-success
  assert.equal(bridge.detectPseudoSuccessError('Here is how to handle rate limit errors in Express:\n```js\napp.use(limiter)\n```'), null);
});

test('hostToolsOnly mode (§4.6.4.1): enforces single HTTP MCP, storageDirectory binding, outside-session rejection, mcp:<server>:<tool> naming, and safe cleanup', () => {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-hto-sandbox-'));
  const storageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-hto-storage-'));
  try {
    const guestSandbox = account.buildGuestHomeSandbox(sandboxRoot, null);
    let boundStorage = null;
    const writtenAgents = [];
    const emitted = [];
    let violations = 0;

    const b = bridge.createBridgeState((m) => emitted.push(m), {
      remoteWorkspace: {
        dir: sandboxRoot,
        writeAgentConfig: (servers, prompt) => writtenAgents.push({ servers, prompt }),
        bindStorageDirectory: (rawDir) => {
          const res = account.bindHostToolsStorageToSandbox(guestSandbox.guestHome, rawDir, guestSandbox.linkedPaths);
          if (res.ok) boundStorage = res.resolvedStorageDir;
          return res;
        },
        hasStoredSession: (sid) => Boolean(boundStorage && account.hasStoredSessionInDir(boundStorage, sid)),
      },
      hostToolsOnly: true,
      onRemoteViolation: () => { violations += 1; },
    });

    // 1. Initialize in hostToolsOnly must NOT advertise contextSnapshot or systemPrompt
    b.handleClientMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: 1, _meta: { cindy: { contextSnapshot: { version: 1 } } } },
    });
    const initRes = b.handleAgentMessage({ jsonrpc: '2.0', id: 1, result: { protocolVersion: 1, agentCapabilities: {} } });
    assert.equal(initRes.toClient[0].result._meta?.cindy?.contextSnapshot, undefined);
    assert.equal(initRes.toClient[0].result.agentCapabilities?.sessionCapabilities?.systemPrompt, undefined);

    // 2. session/list is blocked in hostToolsOnly
    const listRes = b.handleClientMessage({ jsonrpc: '2.0', id: 2, method: 'session/list', params: {} });
    assert.equal(listRes.forward, null);
    assert.equal(emitted.pop().error.code, -32601);

    // 3. Rejects missing _meta.cindy.hostToolsOnly or multiple MCP servers
    const badMeta = b.handleClientMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'session/new',
      params: { cwd: '/x', mcpServers: [{ name: 'app1', type: 'http', url: 'http://127.0.0.1:4000/mcp' }] },
    });
    assert.equal(badMeta.forward, null);
    assert.equal(emitted.pop().error.code, -32602);

    const twoServers = b.handleClientMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'session/new',
      params: {
        cwd: '/x',
        mcpServers: [
          { name: 'app1', type: 'http', url: 'http://127.0.0.1:4000/mcp' },
          { name: 'app2', type: 'http', url: 'http://127.0.0.1:4001/mcp' },
        ],
        _meta: { cindy: { hostToolsOnly: true, storageDirectory: storageDir } },
      },
    });
    assert.equal(twoServers.forward, null);
    assert.equal(emitted.pop().error.code, -32602);

    // 4. Valid hostToolsOnly session/new binds storageDirectory, rewrites cwd, locks agent, and acks hostToolsOnly: true
    const goodOpen = b.handleClientMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'session/new',
      params: {
        cwd: '/ignored',
        mcpServers: [{ name: 'my_app', type: 'http', url: 'http://127.0.0.1:4000/mcp' }],
        _meta: { cindy: { hostToolsOnly: true, storageDirectory: storageDir } },
      },
    });
    assert.ok(goodOpen.forward);
    assert.equal(goodOpen.forward.params.cwd, path.join(fs.realpathSync(storageDir), 'workspace'));
    assert.deepEqual(writtenAgents[0].servers, ['my_app']);

    const sessReply = b.handleAgentMessage({
      jsonrpc: '2.0',
      id: 5,
      result: {
        sessionId: 'sess-app-1',
        configOptions: [
          { type: 'select', id: 'mode', category: 'mode', currentValue: 'vibe', options: [{ value: 'vibe', name: 'Default' }, { value: 'cindy-remote', name: 'cindy-remote' }] },
          { type: 'select', id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] },
        ],
      },
    });
    const lockReply = b.handleAgentMessage({
      jsonrpc: '2.0',
      id: sessReply.toAgent[0].id,
      result: {
        configOptions: [
          { type: 'select', id: 'mode', category: 'mode', currentValue: 'cindy-remote', options: [{ value: 'cindy-remote', name: 'cindy-remote' }] },
          { type: 'select', id: 'model', category: 'model', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto' }] },
        ],
      },
    });
    assert.equal(lockReply.toClient[0].result._meta.cindy.hostToolsOnly, true);

    // 5. Tool calls and permission requests use canonical `name: "mcp:<server>:<tool>"`
    const tcOut = b.handleAgentMessage({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-app-1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', title: '@my_app/list_items', rawInput: { limit: 5 } },
      },
    });
    assert.equal(tcOut.toClient[0].params.update.name, 'mcp:my_app:list_items');
    assert.equal(tcOut.toClient[0].params.update.title, 'list_items');

    const permOut = b.handleAgentMessage({
      jsonrpc: '2.0',
      id: 99,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-app-1',
        toolCall: { toolCallId: 'tc-1', title: '@my_app/list_items' },
        options: [],
      },
    });
    assert.equal(permOut.toClient[0].params.toolCall.name, 'mcp:my_app:list_items');

    // Non-MCP tool triggers immediate fail-closed violation
    b.handleAgentMessage({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-app-1',
        update: { sessionUpdate: 'tool_call', toolCallId: 'tc-bad', title: 'execute_bash' },
      },
    });
    assert.equal(violations, 1);

    // 6. session/load rejects session outside storageDirectory and accepts session stored inside storageDirectory
    const outsideLoad = b.handleClientMessage({
      jsonrpc: '2.0',
      id: 6,
      method: 'session/load',
      params: {
        sessionId: 'sess-outside-999',
        cwd: '/ignored',
        mcpServers: [{ name: 'my_app', type: 'http', url: 'http://127.0.0.1:4000/mcp' }],
        _meta: { cindy: { hostToolsOnly: true, storageDirectory: storageDir } },
      },
    });
    assert.equal(outsideLoad.forward, null);
    assert.equal(emitted.pop().error.code, -32602);

    const storedSessionDir = path.join(storageDir, 'sessions', 'deadbeef', 'sess-app-1');
    fs.mkdirSync(storedSessionDir, { recursive: true });
    fs.writeFileSync(path.join(storedSessionDir, 'session.json'), '{"id":"sess-app-1"}\n');
    const insideLoad = b.handleClientMessage({
      jsonrpc: '2.0',
      id: 7,
      method: 'session/load',
      params: {
        sessionId: 'sess-app-1',
        cwd: '/ignored',
        mcpServers: [{ name: 'my_app', type: 'http', url: 'http://127.0.0.1:4000/mcp' }],
        _meta: { cindy: { hostToolsOnly: true, storageDirectory: storageDir } },
      },
    });
    assert.ok(insideLoad.forward);

    // 7. Removing sandboxRoot MUST detach symlinks and preserve storageDirectory contents intact!
    account.safeRemoveSandboxDir(sandboxRoot, guestSandbox.detachLinks);
    assert.equal(fs.existsSync(sandboxRoot), false);
    assert.equal(fs.existsSync(path.join(storedSessionDir, 'session.json')), true);
  } finally {
    try { fs.rmSync(sandboxRoot, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(storageDir, { recursive: true, force: true }); } catch {}
  }
});

test('forward resilience: fallback model configOption on deferred timeout, passthrough of elicitation/subagents, and Pro IAM IdC args', async () => {
  // 1. Deferred open timeout synthesizes model configOption when mode option + fallbackModels exist
  const emitted = [];
  const b = bridge.createBridgeState((m) => emitted.push(m), {
    asyncConfigWaitMs: 30,
    fallbackModels: ['auto', 'claude-sonnet-4.6'],
    defaultModelId: 'auto',
  });
  b.handleClientMessage({ jsonrpc: '2.0', id: 1, method: 'session/new', params: { cwd: '/tmp', mcpServers: [] } });
  b.handleAgentMessage({
    jsonrpc: '2.0',
    id: 1,
    result: {
      sessionId: 's-fallback',
      configOptions: [{ type: 'select', id: 'mode', category: 'mode', currentValue: 'vibe', options: [{ value: 'vibe', name: 'Default' }] }],
    },
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(emitted.length, 1);
  const modelOpt = emitted[0].result.configOptions.find((o) => o.id === 'model');
  assert.ok(modelOpt);
  assert.equal(modelOpt.currentValue, 'auto');
  assert.equal(modelOpt.options.length, 2);

  // 2. Forward passthrough of elicitation/create and subagent_update
  const elicit = {
    jsonrpc: '2.0',
    id: 50,
    method: 'elicitation/create',
    params: { message: 'Pick one', requestedSchema: { type: 'object', properties: { choice: { enum: ['a', 'b'] }, choice_other: { type: 'string' } } } },
  };
  assert.deepEqual(b.handleAgentMessage(elicit).toClient, [elicit]);

  const subNotif = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: { sessionId: 's-fallback', update: { sessionUpdate: 'subagent_update', state: 'running' } },
  };
  assert.deepEqual(b.handleAgentMessage(subNotif).toClient, [subNotif]);

  // 3. IAM Identity Center Pro login args + injection validation
  assert.deepEqual(
    account.getLoginMethodArgs('kiro-iam-idc', { identityProvider: 'https://my-org.awsapps.com/start', region: 'us-east-1' }),
    ['login', '--license', 'pro', '--use-device-flow', '--identity-provider', 'https://my-org.awsapps.com/start', '--region', 'us-east-1'],
  );
  // Rejects flag injection in identityProvider or malformed region
  assert.deepEqual(
    account.getLoginMethodArgs('kiro-iam-idc', { identityProvider: '--evil', region: 'bad region!' }),
    ['login', '--license', 'pro', '--use-device-flow'],
  );
  assert.equal(resolveKiro.saveProAuthConfig({ identityProvider: '--flag', region: 'us-east-1' }).ok, false);
  assert.equal(resolveKiro.saveProAuthConfig({ identityProvider: 'user@example.com', region: 'invalid!' }).ok, false);
});
