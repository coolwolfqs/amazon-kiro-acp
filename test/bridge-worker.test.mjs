import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { createRequire } from 'node:module';
import { buildMockWorkerEnv, createMockKiroBinary } from './mock-kiro.mjs';

const require = createRequire(import.meta.url);
const pluginDir = path.resolve(import.meta.dirname, '..');
const bridge = require(path.join(pluginDir, 'node', 'bridge.cjs'));
const resolveKiro = require(path.join(pluginDir, 'node', 'resolve-kiro.cjs'));

test('bridge preserves async model catalog arriving during pendingRemoteModeLocks', () => {
  const state = bridge.createBridgeState(() => {}, {
    remoteWorkspace: { dir: '/tmp/fake-remote', writeAgentConfig: () => {} },
  });

  state.handleClientMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'session/new',
    params: { cwd: '/remote', mcpServers: [] },
  });

  const lockOut = state.handleAgentMessage({
    jsonrpc: '2.0',
    id: 1,
    result: {
      sessionId: 'sess-rem',
      configOptions: [{
        id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: 'kiro_default',
        options: [
          { value: 'kiro_default', name: 'Default' },
          { value: bridge.REMOTE_AGENT_NAME, name: 'Remote' },
        ],
      }],
    },
  });
  assert.equal(lockOut.toClient.length, 0);
  assert.equal(lockOut.toAgent.length, 1);

  const midUpdate = state.handleAgentMessage({
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId: 'sess-rem',
      update: {
        sessionUpdate: 'config_option_update',
        configOptions: [
          {
            id: 'mode', category: 'mode', type: 'select', name: 'Mode', currentValue: bridge.REMOTE_AGENT_NAME,
            options: [{ value: bridge.REMOTE_AGENT_NAME, name: 'Remote' }],
          },
          {
            id: 'model', category: 'model', type: 'select', name: 'Model', currentValue: 'auto',
            options: [{ value: 'auto', name: 'Auto' }],
          },
        ],
      },
    },
  });
  assert.equal(midUpdate.toClient.length, 0);

  const lockDone = state.handleAgentMessage({
    jsonrpc: '2.0',
    id: lockOut.toAgent[0].id,
    result: {},
  });
  const finalRes = lockDone.toClient.find((m) => m.id === 1);
  assert.ok(finalRes && finalRes.result);
  assert.equal(bridge.hasPopulatedModelOption(finalRes.result.configOptions), true);
  assert.equal(finalRes.result.configOptions.find((o) => o.id === 'mode').currentValue, 'default');
});

test('createLeakedXmlStreamFilter preserves tilde fences and longer backtick blocks', () => {
  const f1 = bridge.createLeakedXmlStreamFilter();
  const s1 = f1.push('~~~xml\n<invoke>keep</invoke>\n~~~\n') + f1.flush();
  assert.match(s1, /<invoke>keep<\/invoke>/);

  const f2 = bridge.createLeakedXmlStreamFilter();
  const s2 = f2.push('````md\n```\n<tool_use_purpose>keep</tool_use_purpose>\n```\n````\n') + f2.flush();
  assert.match(s2, /<tool_use_purpose>keep<\/tool_use_purpose>/);
});

test('leaked XML filter processes tag-heavy chunks linearly and preserves plain tags', () => {
  const f = bridge.createLeakedXmlStreamFilter();
  const chunk = '<span class="x">cell</span>'.repeat(4000);
  const t0 = Date.now();
  let out = '';
  for (let i = 0; i < 5; i++) out += f.push(chunk);
  out += f.flush();
  const elapsed = Date.now() - t0;
  assert.equal(out.length, chunk.length * 5);
  assert.equal(out, chunk.repeat(5));
  assert.ok(elapsed < 2000, `expected linear filtering, took ${elapsed}ms`);
});

test('parseUsageOutput and parseListModelsJson parse real Kiro CLI output formats', () => {
  const parsedUsage = resolveKiro.parseUsageOutput(
    'Estimated Usage | resets on 2027-01-01 | KIRO PRO\nCredits (100 of 1000 covered in plan), 10.0%\n',
    1000,
  );
  assert.equal(parsedUsage.detail.plan, 'KIRO PRO');
  assert.equal(parsedUsage.usage.windows[0].remainingPercent, 90);

  const parsedModels = resolveKiro.parseListModelsJson(JSON.stringify({
    default_model: 'auto',
    models: [{ model_id: 'auto', model_name: 'Auto', context_window_tokens: 1000000, rate_multiplier: 1, rate_unit: 'credits' }],
  }));
  assert.equal(parsedModels.contextWindows.auto, 1000000);
});

test('worker.cjs isolates usage cache across Kiro accounts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-kiro-worker-acct-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  const xdgConfig = path.join(dir, 'xdg');
  const whoamiFile = path.join(dir, 'whoami.txt');
  const usageFile = path.join(dir, 'usage.txt');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(xdgConfig, { recursive: true });

  fs.writeFileSync(whoamiFile, '{"email":"acctA@example.test"}');
  fs.writeFileSync(usageFile, 'Estimated Usage | resets on 2027-01-01 | KIRO PRO\nCredits (100 of 1000 covered in plan), 10.0%\n');

  createMockKiroBinary(binDir, `
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    if (args[0] === '--version') { console.log('kiro-cli 3.11.1'); process.exit(0); }
    if (args[0] === 'whoami') {
      const val = fs.readFileSync(${JSON.stringify(whoamiFile)}, 'utf8').trim();
      if (val === 'SIGNED_OUT') { console.error('Not logged in'); process.exit(1); }
      console.log(val); process.exit(0);
    }
    if (args[0] === 'chat') {
      process.stdout.write(fs.readFileSync(${JSON.stringify(usageFile)}, 'utf8'));
      process.exit(0);
    }
    process.exit(0);
  `);

  const worker = spawn(process.execPath, [path.join(pluginDir, 'node', 'worker.cjs')], {
    env: buildMockWorkerEnv(dir, binDir, xdgConfig),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => { try { worker.kill('SIGKILL'); } catch {} });

  const pending = new Map();
  readline.createInterface({ input: worker.stdout }).on('line', (line) => {
    const msg = JSON.parse(line);
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });
  const call = (id, method, params = {}) => new Promise((resolve) => {
    pending.set(id, resolve);
    worker.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });

  const u1 = await call(1, 'usageDetail', {});
  assert.equal(u1.result.ok, true);
  assert.equal(u1.result.detail.plan, 'KIRO PRO');

  // Switch to Account B; cached plan & credits from Account A must NOT leak.
  fs.writeFileSync(whoamiFile, '{"email":"acctB@example.test"}');
  fs.writeFileSync(usageFile, 'Estimated Usage | resets on 2027-02-01 | KIRO FREE\nCredits (10 of 100 covered in plan), 10.0%\n');

  const dB = await call(2, 'detect', {});
  assert.equal(dB.result.account.email, 'acctB@example.test');
  assert.equal(dB.result.account.plan, null);

  const u2 = await call(3, 'usageDetail', {});
  assert.equal(u2.result.ok, true);
  assert.equal(u2.result.cached, false);
  assert.equal(u2.result.detail.plan, 'KIRO FREE');

  fs.writeFileSync(whoamiFile, 'SIGNED_OUT');
  const uOut = await call(4, 'usage', {});
  assert.equal(uOut.result, null);

  worker.stdin.end();
});
