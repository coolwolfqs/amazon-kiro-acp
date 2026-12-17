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
const { cleanLogLine, parseUpdateCheckOutput } = require(path.join(pluginDir, 'node', 'cli-maintenance.cjs'));
const kiroAccount = require(path.join(pluginDir, 'node', 'kiro-account.cjs'));

test('cleanLogLine strips ANSI, replaces homedir, and redacts secrets', () => {
  const home = os.homedir();
  const dirty = `\u001b[32mDownloading from https://user:secretpass@example.com/pkg to ${home}/bin/kiro-cli Authorization: Bearer supersecret123456 token=abc123 ghp_1234567890abcdef\u001b[0m`;
  const clean = cleanLogLine(dirty);
  assert.doesNotMatch(clean, /\u001b/);
  assert.doesNotMatch(clean, /secretpass/);
  assert.doesNotMatch(clean, /supersecret123456/);
  assert.doesNotMatch(clean, /ghp_1234567890abcdef/);
  assert.match(clean, /~[/\\]bin[/\\]kiro-cli/);
  assert.match(clean, /\*\*\*:\*\*\*@example\.com/);
});

test('parseUpdateCheckOutput recognizes newer and current states', () => {
  const newer = parseUpdateCheckOutput('Checking for updates...\nUpdate available: 3.11.0 → 3.11.1\n', '', '3.11.0');
  assert.equal(newer.state, 'newer');
  assert.equal(newer.currentVersion, '3.11.0');
  assert.equal(newer.latestVersion, '3.11.1');

  const current = parseUpdateCheckOutput('Already on the latest version (3.11.1)\n', '', '3.11.1');
  assert.equal(current.state, 'current');
  assert.equal(current.currentVersion, '3.11.1');
});

test('worker.cjs supports setEngineMode, cliMaintenance, diagnostics, probe cleanup, SWR usage, and backoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-kiro-worker-v21-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  const xdgConfig = path.join(dir, 'xdg');
  const usageModeFile = path.join(dir, 'usage-mode.txt');
  const usageCallsFile = path.join(dir, 'usage-calls.txt');
  const deletedSessionsFile = path.join(dir, 'deleted-sessions.txt');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.writeFileSync(usageModeFile, 'FAIL');
  fs.writeFileSync(usageCallsFile, '');
  fs.writeFileSync(deletedSessionsFile, '');

  createMockKiroBinary(binDir, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    const args = process.argv.slice(2);
    if (args[0] === '--version') { console.log('kiro-cli 3.11.1'); process.exit(0); }
    if (args[0] === 'whoami') { console.log(JSON.stringify({ email: 'secret-user@example.test', provider: 'Google' })); process.exit(0); }
    if (args[0] === 'update' && args[1] === '--check') { console.log('Update available: 3.11.0 → 3.11.1'); process.exit(0); }
    if (args[0] === 'chat' && args.includes('--list-models')) {
      console.log(JSON.stringify({
        default_model: 'auto',
        models: [{ model_id: 'auto', model_name: 'Auto', context_window_tokens: 1000000, rate_multiplier: 1, rate_unit: 'Credit' }],
      }));
      process.exit(0);
    }
    if (args[0] === 'chat') {
      fs.appendFileSync(${JSON.stringify(usageCallsFile)}, '1\\n');
      const mode = fs.readFileSync(${JSON.stringify(usageModeFile)}, 'utf8').trim();
      if (mode === 'FAIL') { console.error('upstream 503'); process.exit(1); }
      console.log('Estimated Usage | resets on 2027-01-01 | KIRO PRO');
      console.log('Credits (100 of 1000 covered in plan), 10.0%');
      process.exit(0);
    }
    if (args[0] === 'acp') {
      readline.createInterface({ input: process.stdin }).on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          console.log(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: {
                _meta: { kiro: { extensionMethods: ['_kiro/session/compact', '_kiro/session/delete'] } },
              },
            },
          }));
        } else if (msg.method === 'session/new') {
          console.log(JSON.stringify({
            jsonrpc: '2.0', id: msg.id,
            result: {
              sessionId: 'ephemeral-probe-sess-1',
              configOptions: [
                { id: 'mode', category: 'mode', type: 'select', currentValue: 'vibe', options: [{ value: 'vibe', name: 'Default' }, { value: 'plan', name: 'Plan' }] },
                { id: 'model', category: 'model', type: 'select', currentValue: 'auto', options: [{ value: 'auto', name: 'Auto', _meta: { kiro: { effortLevels: ['low', 'high'], defaultEffortLevel: 'high' } } }] },
              ],
            },
          }));
        } else if (msg.method === '_kiro/session/delete') {
          fs.appendFileSync(${JSON.stringify(deletedSessionsFile)}, String(msg.params && msg.params.sessionId) + '\\n');
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { deleted: true } }));
        }
      });
      return;
    }
    process.exit(0);
  `);

  const worker = spawn(process.execPath, [path.join(pluginDir, 'node', 'worker.cjs')], {
    env: {
      ...buildMockWorkerEnv(dir, binDir, xdgConfig),
      HTTPS_PROXY: 'http://user:pass123@proxy.local:7890',
    },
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

  // Engine mode persistence.
  const eng1 = await call(1, 'setEngineMode', { engineMode: 'v2' });
  assert.equal(eng1.result.ok, true);
  const det1 = await call(2, 'detect', { force: true });
  assert.equal(det1.result.engineMode, 'v2');
  assert.equal(det1.result.version, '3.11.1');
  await call(3, 'setEngineMode', { engineMode: 'auto' });

  // CLI update check.
  const chk = await call(4, 'cliMaintenance', { action: 'check' });
  assert.equal(chk.result.ok, true);
  assert.equal(chk.result.state, 'newer');

  // listModels cleans up ephemeral probe session via _kiro/session/delete and caches efforts.
  const m1 = await call(5, 'listModels', {});
  assert.equal(m1.result.ok, true);
  assert.deepEqual(m1.result.models[0].efforts, ['low', 'high']);
  const deleted = fs.readFileSync(deletedSessionsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean);
  assert.deepEqual(deleted, ['ephemeral-probe-sess-1']);

  // catalogOnly fallback preserves cached efforts and modes without running ACP probe!
  const m2 = await call(6, 'listModels', { catalogOnly: true });
  assert.equal(m2.result.ok, true);
  assert.deepEqual(m2.result.models[0].efforts, ['low', 'high']);
  assert.deepEqual(m2.result.modes, ['default', 'plan']);

  // One-click diagnostics must succeed, measure v3 init latency, report protocol readiness, and redact email + proxy password!
  const diag = await call(7, 'diagnostics', {});
  assert.equal(diag.result.ok, true);
  assert.equal(diag.result.checks.length, 6);
  assert.ok(diag.result.checks.some((c) => c.id === 'protocol' && c.summary.includes('contextSnapshot=v1') && c.summary.includes('hostToolsOnly=supported')));
  assert.doesNotMatch(diag.result.summaryText, /secret-user@example\.test/);
  assert.doesNotMatch(diag.result.summaryText, /pass123/);
  assert.match(diag.result.summaryText, /http:\/\/proxy\.local:7890/);
  assert.match(diag.result.summaryText, /steering=true/);

  // Unverified isolated accountDir must report signed-out.
  const isolatedAcct = path.join(dir, 'isolated-acct');
  fs.mkdirSync(isolatedAcct, { recursive: true });
  kiroAccount.markIsolationUnverified(isolatedAcct);
  const acctSt = await call(8, 'accountStatus', { accountDir: isolatedAcct });
  assert.deepEqual(acctSt.result, { state: 'signed-out' });

  // Persistent failure backoff prevents repeated upstream hammers unless forced.
  const uFail1 = await call(9, 'usageDetail', {});
  assert.equal(uFail1.result.ok, false);
  const uBackoff = await call(10, 'usageDetail', {});
  assert.equal(uBackoff.result.error, 'backoff');
  const callsAfterBackoff = fs.readFileSync(usageCallsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).length;
  assert.equal(callsAfterBackoff, 1, 'second non-forced call respected backoff without spawning CLI');

  // Forced call bypasses backoff and clears it on success.
  fs.writeFileSync(usageModeFile, 'OK');
  const uForce = await call(11, 'usageDetail', { force: true });
  assert.equal(uForce.result.ok, true);
  assert.equal(uForce.result.detail.plan, 'KIRO PRO');

  worker.stdin.end();
});
