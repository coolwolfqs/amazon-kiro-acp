import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pluginDir = path.resolve(import.meta.dirname, '..');
const bridge = require(path.join(pluginDir, 'node', 'bridge.cjs'));

test('initialize advertises steering only on v3 and systemPrompt only in remote mode', () => {
  const stV3Remote = bridge.createBridgeState(() => {}, {
    remoteWorkspace: { dir: '/tmp/rem', writeAgentConfig: () => {} },
  });
  stV3Remote.handleClientMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  const rV3 = stV3Remote.handleAgentMessage({
    jsonrpc: '2.0',
    id: 1,
    result: {
      agentCapabilities: {
        _meta: { kiro: { extensionMethods: ['_kiro/session/compact'] } },
      },
    },
  });
  assert.equal(rV3.toClient[0].result._meta.steering.supported, true);
  assert.deepEqual(rV3.toClient[0].result.agentCapabilities.sessionCapabilities.systemPrompt, {});

  const stV2Local = bridge.createBridgeState(() => {});
  stV2Local.handleClientMessage({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} });
  const rV2 = stV2Local.handleAgentMessage({
    jsonrpc: '2.0',
    id: 2,
    result: { agentCapabilities: { loadSession: true } },
  });
  assert.equal(rV2.toClient[0].result._meta, undefined);
  assert.equal(rV2.toClient[0].result.agentCapabilities.sessionCapabilities, undefined);
});

test('auto-responds to _kiro/terminal/shell_type without leaking to Cindy', () => {
  const st = bridge.createBridgeState(() => {}, { shellType: 'zsh' });
  const out = st.handleAgentMessage({
    jsonrpc: '2.0',
    id: 42,
    method: '_kiro/terminal/shell_type',
    params: { sessionId: 's1' },
  });
  assert.equal(out.toClient.length, 0);
  assert.deepEqual(out.toAgent, [{ jsonrpc: '2.0', id: 42, result: { shellType: 'zsh' } }]);
});

test('mid-turn _session/steering injects concurrent prompt and resolves with latest turn', () => {
  const emitted = [];
  const st = bridge.createBridgeState((m) => emitted.push(m), { supportsKiroSteering: true });

  // No running turn -> promptRequired.
  const idle = st.handleClientMessage({
    jsonrpc: '2.0',
    id: 9,
    method: '_session/steering',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'hi' }] },
  });
  assert.equal(idle.forward, null);
  assert.deepEqual(emitted.pop().result, { outcome: 'promptRequired', reason: 'noRunningTurn' });

  // Start initial prompt.
  st.handleClientMessage({
    jsonrpc: '2.0',
    id: 10,
    method: 'session/prompt',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'count to 20' }] },
  });

  // Send steering mid-turn.
  const steer = st.handleClientMessage({
    jsonrpc: '2.0',
    id: 11,
    method: '_session/steering',
    params: { sessionId: 's1', prompt: [{ type: 'text', text: 'stop and say ok' }] },
  });
  assert.deepEqual(emitted.pop(), { jsonrpc: '2.0', id: 11, result: { outcome: 'injected' } });
  assert.equal(steer.forward.method, 'session/prompt');
  const steerId = steer.forward.id;

  // Original prompt returns cancelled -> dropped silently.
  const r1 = st.handleAgentMessage({ jsonrpc: '2.0', id: 10, result: { stopReason: 'cancelled' } });
  assert.equal(r1.toClient.length, 0);

  // Steered prompt returns end_turn -> settles original Cindy clientId 10!
  const r2 = st.handleAgentMessage({ jsonrpc: '2.0', id: steerId, result: { stopReason: 'end_turn' } });
  const final = r2.toClient.find((m) => m.id === 10);
  assert.ok(final);
  assert.equal(final.result.stopReason, 'end_turn');
});

test('guest workspace rejects session/list and remote workspace validates systemPrompt & tool_call_update', () => {
  const emitted = [];
  let writtenPrompt = null;
  let violations = 0;
  const st = bridge.createBridgeState((m) => emitted.push(m), {
    remoteWorkspace: {
      dir: '/tmp/rem-guest',
      writeAgentConfig: (_servers, sp) => { writtenPrompt = sp; },
    },
    guestWorkspace: true,
    restoreTitle: (t) => t.replace('exec__Glob', 'Glob'),
    onRemoteViolation: () => { violations += 1; },
  });

  // Guest rejects session/list.
  const listRes = st.handleClientMessage({ jsonrpc: '2.0', id: 1, method: 'session/list', params: {} });
  assert.equal(listRes.forward, null);
  assert.equal(emitted.pop().error.code, -32601);

  // Invalid systemPrompt fails closed with -32602.
  const badSp = st.handleClientMessage({
    jsonrpc: '2.0',
    id: 2,
    method: 'session/new',
    params: { cwd: '/x', mcpServers: [], systemPrompt: { mode: 'replace', content: [{ type: 'text', text: 'x' }] } },
  });
  assert.equal(badSp.forward, null);
  assert.equal(emitted.pop().error.code, -32602);

  // Valid systemPrompt escapes @[ and strips systemPrompt before forwarding.
  const okSp = st.handleClientMessage({
    jsonrpc: '2.0',
    id: 3,
    method: 'session/new',
    params: {
      cwd: '/x',
      mcpServers: [{ name: 'cindy_exec' }],
      systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'Follow @[secret] rules' }] },
    },
  });
  assert.equal(okSp.forward.params.systemPrompt, undefined);
  assert.equal(writtenPrompt, 'Follow @\\[secret] rules');

  // Tool Load with empty rawInput.id must fail closed.
  assert.equal(bridge.isAllowedRemoteToolCall({ title: 'Tool Load', rawInput: {} }, new Set(['cindy_exec'])), false);
  assert.equal(bridge.isAllowedRemoteToolCall({ title: 'Tool Load', rawInput: { id: 'tool::cindy_exec::Read' } }, new Set(['cindy_exec'])), true);

  // Register the session allowlist for s1 via a remote session/load request.
  st.handleClientMessage({
    jsonrpc: '2.0',
    id: 30,
    method: 'session/load',
    params: { sessionId: 's1', cwd: '/x', mcpServers: [{ name: 'cindy_exec' }] },
  });
  // Aliased @cindy_exec/exec__Glob restores title BEFORE kind lookup.
  const okUpdate = st.handleAgentMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: '@cindy_exec/exec__Glob', kind: 'other' },
    },
  });
  assert.equal(okUpdate.toClient[0].params.update.title, 'Glob');
  assert.equal(okUpdate.toClient[0].params.update.kind, 'search');

  // Non-MCP tool_call_update must trigger violation.
  const badUpdate = st.handleAgentMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'c2', title: 'shell' },
    },
  });
  assert.equal(badUpdate.toClient.length, 0);
  assert.equal(violations, 1);

  // Unknown session ids fail closed instead of borrowing another session's allowlist.
  const otherUpdate = st.handleAgentMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'unknown-session',
      update: { sessionUpdate: 'tool_call', toolCallId: 'c3', title: '@cindy_exec/exec__Glob' },
    },
  });
  assert.equal(otherUpdate.toClient.length, 0);
  assert.equal(violations, 2);
});

test('steering response arriving before the original prompt drops the late duplicate', () => {
  const st = bridge.createBridgeState(() => {}, { supportsKiroSteering: true });
  st.handleClientMessage({
    jsonrpc: '2.0', id: 20, method: 'session/prompt',
    params: { sessionId: 's-steer', prompt: [{ type: 'text', text: 'first' }] },
  });
  const steer = st.handleClientMessage({
    jsonrpc: '2.0', id: 21, method: '_session/steering',
    params: { sessionId: 's-steer', prompt: [{ type: 'text', text: 'second' }] },
  });
  const steerId = steer.forward.id;
  const latestFirst = st.handleAgentMessage({ jsonrpc: '2.0', id: steerId, result: { stopReason: 'end_turn' } });
  assert.equal(latestFirst.toClient.length, 1);
  assert.equal(latestFirst.toClient[0].id, 20);
  const lateOriginal = st.handleAgentMessage({ jsonrpc: '2.0', id: 20, result: { stopReason: 'cancelled' } });
  assert.equal(lateOriginal.toClient.length, 0);
});

test('todo_list maps to deduplicated ACP plan entries', () => {
  const st = bridge.createBridgeState(() => {});
  const msg = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 's1',
      update: {
        sessionUpdate: 'tool_call',
        title: 'todo_list',
        rawInput: {
          tasks: [
            { task_description: 'Step 1', status: 'completed' },
            { task_description: 'Step 2', status: 'in_progress' },
            { task_description: 'Step 3', status: 'pending' },
          ],
        },
      },
    },
  };
  const first = st.handleAgentMessage(msg);
  assert.equal(first.toClient.length, 2);
  assert.equal(first.toClient[1].params.update.sessionUpdate, 'plan');
  assert.deepEqual(first.toClient[1].params.update.entries.map((e) => e.status), ['completed', 'in_progress', 'pending']);

  // Duplicate digest is suppressed.
  const second = st.handleAgentMessage(msg);
  assert.equal(second.toClient.length, 1);
});

test('resolveWorktreeGitDirs accepts valid linked git worktree and rejects forged pointer', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-wt-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const common = path.join(tmp, 'repo.git');
  const wtGitDir = path.join(common, 'worktrees', 'feat');
  const wtDir = path.join(tmp, 'wt-feat');
  fs.mkdirSync(path.join(common, 'objects'), { recursive: true });
  fs.mkdirSync(wtGitDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });
  fs.writeFileSync(path.join(common, 'HEAD'), 'ref: refs/heads/main\n');
  const dotGit = path.join(wtDir, '.git');
  fs.writeFileSync(dotGit, `gitdir: ${wtGitDir}\n`);
  fs.writeFileSync(path.join(wtGitDir, 'gitdir'), `${dotGit}\n`);
  fs.writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');

  const valid = bridge.resolveWorktreeGitDirs(wtDir);
  assert.deepEqual(valid, [fs.realpathSync(common)]);

  // Forged backpointer fails verification.
  fs.writeFileSync(path.join(wtGitDir, 'gitdir'), '/tmp/wrong/.git\n');
  assert.deepEqual(bridge.resolveWorktreeGitDirs(wtDir), []);
});

test('fast leaked XML filter handles heavy generics and cross-chunk leaked tags', () => {
  const f = bridge.createLeakedXmlStreamFilter();
  const generics = 'type M = Map<string, Array<Record<string, number>>>; if (a < b && c > d) {}\n';
  const leaked = '<tool_use_' + 'purpose>secret</tool_use_purpose>\nVisible reply.';
  let out = '';
  out += f.push(generics);
  out += f.push(leaked.slice(0, 12));
  out += f.push(leaked.slice(12));
  out += f.flush();
  assert.equal(f.hasDetectedLeak(), true);
  assert.equal(out, `${generics}Visible reply.`);
});

test('error classification prioritizes proxy/network and retry logic respects Retry-After & deterministic errors', () => {
  const proxyAuthErr = { code: -32603, message: 'proxyconnect tcp: HTTP 407 Proxy Authentication Required' };
  assert.equal(bridge.classifyCindyError(proxyAuthErr).kind, 'network-error');

  const retryAfterErr = { code: -32603, message: 'Service overloaded, Retry-After: 4s' };
  assert.equal(bridge.extractRetryAfterMs(retryAfterErr), 4000);
  assert.equal(bridge.computeRetryDelayMs(1500, retryAfterErr), 4000);

  const deterministicErr = { code: -32603, message: 'Schema validation failed for tool input' };
  assert.equal(bridge.isRetryablePromptError(deterministicErr), false);

  const genericInternal = { code: -32603, message: 'Internal error' };
  assert.equal(bridge.isRetryablePromptError(genericInternal), true);
});

test('multi-session bridge isolates concurrent prompts and cleans up on session/close', () => {
  const closedSessions = [];
  const emitted = [];
  const st = bridge.createBridgeState((m) => emitted.push(m), {
    onSessionClose: (sid) => closedSessions.push(sid),
  });

  // Start two concurrent turns on distinct sessionIds.
  st.handleClientMessage({
    jsonrpc: '2.0', id: 101, method: 'session/prompt',
    params: { sessionId: 'sess-A', prompt: [{ type: 'text', text: 'hello A' }] },
  });
  st.handleClientMessage({
    jsonrpc: '2.0', id: 202, method: 'session/prompt',
    params: { sessionId: 'sess-B', prompt: [{ type: 'text', text: 'hello B' }] },
  });

  // Interleaved chunks stay isolated per sessionId.
  const cA = st.handleAgentMessage({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 'sess-A', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply A' } } },
  });
  const cB = st.handleAgentMessage({
    jsonrpc: '2.0', method: 'session/update',
    params: { sessionId: 'sess-B', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Reply B' } } },
  });
  assert.equal(cA.toClient[0].params.update.content.text, 'Reply A');
  assert.equal(cB.toClient[0].params.update.content.text, 'Reply B');

  // Complete sess-B first without disturbing sess-A!
  const doneB = st.handleAgentMessage({ jsonrpc: '2.0', id: 202, result: { stopReason: 'end_turn' } });
  assert.equal(doneB.toClient.find((m) => m.id === 202).result.stopReason, 'end_turn');

  const doneA = st.handleAgentMessage({ jsonrpc: '2.0', id: 101, result: { stopReason: 'end_turn' } });
  assert.equal(doneA.toClient.find((m) => m.id === 101).result.stopReason, 'end_turn');

  // session/close notifies cleanup callback.
  st.handleClientMessage({ jsonrpc: '2.0', id: 300, method: 'session/close', params: { sessionId: 'sess-A' } });
  assert.deepEqual(closedSessions, ['sess-A']);
});

test('v3 context breakdown emits step outputTokens delta and v2 downgrades embeddedContext & validates images', () => {
  const emitted = [];
  const logs = [];
  const st = bridge.createBridgeState((m) => emitted.push(m), {
    supportsEmbeddedContext: false,
    logStderr: (l) => logs.push(l),
  });

  // Step 1 context breakdown establishes baseline cumulative output tokens (1000).
  const u1 = st.handleAgentMessage({
    jsonrpc: '2.0', method: 'session/update',
    params: {
      sessionId: 's1',
      update: {
        sessionUpdate: 'session_info_update',
        _meta: {
          kiro: {
            contextUsage: { usagePercentage: 2 },
            breakdown: { yourPrompts: { tokens: 5000 }, kiroResponses: { tokens: 1000 } },
          },
        },
      },
    },
  });
  assert.equal(u1.toClient[1].params.update.sessionUpdate, 'usage_update');
  assert.equal(u1.toClient[1].params.update._meta, undefined);

  // Step 2 increases kiroResponses by +450 -> emits _meta.cindy.requestUsage.outputTokens = 450 & logs modelFallback.
  const u2 = st.handleAgentMessage({
    jsonrpc: '2.0', method: 'session/update',
    params: {
      sessionId: 's1',
      update: {
        sessionUpdate: 'session_info_update',
        _meta: {
          kiro: {
            kind: 'context_usage',
            contextUsage: { usagePercentage: 2 },
            breakdown: { yourPrompts: { tokens: 5000 }, kiroResponses: { tokens: 1450 } },
            modelFallback: { fromModel: 'claude-opus-5.5', toModel: 'claude-sonnet-5.5', reason: 'capacity' },
          },
        },
      },
    },
  });
  assert.equal(u2.toClient[1].params.update._meta.cindy.requestUsage.outputTokens, 450);
  assert.ok(logs.some((l) => l.includes('claude-opus-5.5 -> claude-sonnet-5.5')));

  // v2 embeddedContext resource block is downgraded to plain text.
  const downgraded = st.handleClientMessage({
    jsonrpc: '2.0', id: 50, method: 'session/prompt',
    params: {
      sessionId: 's1',
      prompt: [{ type: 'resource', resource: { uri: 'file:///demo.txt', text: 'hello world' } }],
    },
  });
  assert.equal(downgraded.forward.params.prompt[0].type, 'text');
  assert.match(downgraded.forward.params.prompt[0].text, /demo\.txt/);

  // Oversized image block fails closed with -32602.
  const badImg = st.handleClientMessage({
    jsonrpc: '2.0', id: 51, method: 'session/prompt',
    params: {
      sessionId: 's1',
      prompt: [{ type: 'image', mimeType: 'image/png', data: 'A'.repeat(18 * 1024 * 1024) }],
    },
  });
  assert.equal(badImg.forward, null);
  assert.equal(emitted.pop().error.code, -32602);
});
