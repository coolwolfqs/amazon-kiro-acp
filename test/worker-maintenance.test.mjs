import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { createRequire } from 'node:module';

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
  assert.match(clean, /~\/bin\/kiro-cli/);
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

test('worker.cjs supports setEngineMode, cliMaintenance check, isolated accountStatus, and usage backoff', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'amazon-kiro-worker-v2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const binDir = path.join(dir, 'bin');
  const xdgConfig = path.join(dir, 'xdg');
  const usageModeFile = path.join(dir, 'usage-mode.txt');
  const usageCallsFile = path.join(dir, 'usage-calls.txt');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(xdgConfig, { recursive: true });
  fs.writeFileSync(usageModeFile, 'FAIL');
  fs.writeFileSync(usageCallsFile, '');

  const kiroBin = path.join(binDir, 'kiro-cli');
  fs.writeFileSync(
    kiroBin,
    [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "kiro-cli 3.11.0"; exit 0; fi',
      'if [ "$1" = "whoami" ]; then echo \'{"email":"worker@example.test","provider":"Google"}\'; exit 0; fi',
      'if [ "$1" = "update" ] && [ "$2" = "--check" ]; then echo "Update available: 3.11.0 → 3.11.1"; exit 0; fi',
      'if [ "$1" = "chat" ]; then',
      '  echo "1" >> "' + usageCallsFile + '"',
      '  mode=$(cat "' + usageModeFile + '")',
      '  if [ "$mode" = "FAIL" ]; then echo "upstream 503" >&2; exit 1; fi',
      '  echo "Estimated Usage | resets on 2027-01-01 | KIRO PRO"',
      '  echo "Credits (100 of 1000 covered in plan), 10.0%"',
      '  exit 0',
      'fi',
      'exit 0',
      '',
    ].join('\n'),
    { mode: 0o755 },
  );

  const worker = spawn(process.execPath, [path.join(pluginDir, 'node', 'worker.cjs')], {
    env: { ...process.env, HOME: dir, XDG_CONFIG_HOME: xdgConfig, PATH: `${binDir}:/usr/bin:/bin` },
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
  assert.equal(det1.result.version, '3.11.0');
  await call(3, 'setEngineMode', { engineMode: 'auto' });

  // CLI update check.
  const chk = await call(4, 'cliMaintenance', { action: 'check' });
  assert.equal(chk.result.ok, true);
  assert.equal(chk.result.state, 'newer');
  assert.equal(chk.result.latestVersion, '3.11.1');

  // Unverified isolated accountDir must report signed-out.
  const isolatedAcct = path.join(dir, 'isolated-acct');
  fs.mkdirSync(isolatedAcct, { recursive: true });
  kiroAccount.markIsolationUnverified(isolatedAcct);
  const acctSt = await call(5, 'accountStatus', { accountDir: isolatedAcct });
  assert.deepEqual(acctSt.result, { state: 'signed-out' });

  // Persistent failure backoff prevents repeated upstream hammers unless forced.
  const uFail1 = await call(6, 'usageDetail', {});
  assert.equal(uFail1.result.ok, false);
  const uBackoff = await call(7, 'usageDetail', {});
  assert.equal(uBackoff.result.error, 'backoff');
  const callsAfterBackoff = fs.readFileSync(usageCallsFile, 'utf8').trim().split('\n').filter(Boolean).length;
  assert.equal(callsAfterBackoff, 1, 'second non-forced call respected backoff without spawning CLI');

  // Forced call bypasses backoff and clears it on success.
  fs.writeFileSync(usageModeFile, 'OK');
  const uForce = await call(8, 'usageDetail', { force: true });
  assert.equal(uForce.result.ok, true);
  assert.equal(uForce.result.detail.plan, 'KIRO PRO');

  worker.stdin.end();
});
