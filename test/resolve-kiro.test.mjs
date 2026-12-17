import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pluginDir = path.resolve(import.meta.dirname, '..');
const resolveKiro = require(path.join(pluginDir, 'node', 'resolve-kiro.cjs'));

test('parseVersion and isVersionAtLeast handle semver and prereleases', () => {
  assert.equal(resolveKiro.parseVersion('kiro-cli 3.11.1\n'), '3.11.1');
  assert.equal(resolveKiro.parseVersion('kiro-cli 3.12.0-beta.1'), '3.12.0-beta.1');
  assert.equal(resolveKiro.parseVersion(''), null);
  assert.equal(resolveKiro.isVersionAtLeast('3.11.1', 3, 11, 0), true);
  assert.equal(resolveKiro.isVersionAtLeast('3.11.0', 3, 11, 1), false);
  assert.equal(resolveKiro.isVersionAtLeast('2.9.9', 3, 0, 0), false);
});

test('parseWhoami handles JSON, plaintext, and signed-out outputs', () => {
  const jsonOk = resolveKiro.parseWhoami('{"accountType":"SocialGoogle","provider":"Google","email":"User@Example.com"}', '', 0);
  assert.equal(jsonOk.signedIn, true);
  assert.equal(jsonOk.email, 'User@Example.com');
  assert.equal(jsonOk.provider, 'Google');
  assert.ok(jsonOk.fingerprint && jsonOk.fingerprint.length === 16);

  const jsonNull = resolveKiro.parseWhoami('{"account":null}', '', 0);
  assert.equal(jsonNull.signedIn, false);

  const plainOk = resolveKiro.parseWhoami('Logged in with Builder ID\nEmail: dev@example.test\n', '', 0);
  assert.equal(plainOk.signedIn, true);
  assert.equal(plainOk.provider, 'Builder ID');
  assert.equal(plainOk.email, 'dev@example.test');

  const signedOut = resolveKiro.parseWhoami('', 'Not logged in. Please log in first.', 1);
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.fingerprint, null);
});

test('parseUsageOutput strips ANSI and parses plan + bonus credits', () => {
  const raw = [
    '\u001b[1mEstimated Usage | resets on 2027-03-01 | KIRO PRO+\u001b[0m',
    'Bonus credits',
    'Trial credits: 50.5/500 credits used, expires in 120 days',
    'Credits (200 of 1,000 covered in plan), 20.0%',
  ].join('\n');
  const parsed = resolveKiro.parseUsageOutput(raw, 1_700_000_000_000);
  assert.ok(parsed);
  assert.equal(parsed.detail.plan, 'KIRO PRO+');
  assert.equal(parsed.detail.resetsOn, '2027-03-01');
  assert.equal(parsed.detail.planCredits.remaining, 800);
  assert.equal(parsed.detail.planCredits.remainingPercent, 80);
  assert.equal(parsed.detail.bonusCredits.length, 1);
  assert.equal(parsed.detail.bonusCredits[0].remaining, 449.5);
  assert.equal(parsed.usage.windows.length, 2);
});

test('cross-platform executable detection, extra dirs, and Windows cmd.exe safety', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-win-check-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const extless = path.join(tmp, 'kiro-cli');
  const exe = path.join(tmp, 'kiro-cli.exe');
  const cmd = path.join(tmp, 'kiro-cli.cmd');
  fs.writeFileSync(extless, '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(exe, 'MZ');
  fs.writeFileSync(cmd, '@echo off\r\n');

  // On win32, extensionless POSIX shim must be rejected while .exe/.cmd pass.
  assert.equal(resolveKiro.isExecutableFile(extless, 'win32'), false);
  assert.equal(resolveKiro.isExecutableFile(exe, 'win32'), true);
  assert.equal(resolveKiro.isExecutableFile(cmd, 'win32'), true);
  assert.deepEqual(resolveKiro.getExecutableNames('win32'), ['kiro-cli.exe', 'kiro-cli.cmd', 'kiro-cli.bat']);
  assert.deepEqual(resolveKiro.getExecutableNames('darwin'), ['kiro-cli']);

  const winDirs = resolveKiro.getExtraBinDirs('win32', 'C:\\Users\\demo', {
    LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local',
    APPDATA: 'C:\\Users\\demo\\AppData\\Roaming',
  });
  assert.ok(winDirs.includes(path.join('C:\\Users\\demo\\AppData\\Local', 'Kiro-Cli')));
  assert.ok(winDirs.some((d) => d.includes('scoop')));
  assert.ok(winDirs.some((d) => d.includes('WinGet')));
  assert.ok(winDirs.some((d) => d.includes('chocolatey')));

  const posixDirs = resolveKiro.getExtraBinDirs('linux', '/home/demo', {});
  assert.ok(posixDirs.includes('/home/linuxbrew/.linuxbrew/bin'));
  assert.ok(posixDirs.includes('/snap/bin'));

  assert.equal(resolveKiro.isWindowsBatchShim('C:\\bin\\kiro-cli.cmd'), true);
  assert.equal(resolveKiro.isWindowsBatchShim('C:\\bin\\kiro-cli.exe'), false);

  const spec = resolveKiro.buildWindowsCmdSpawnSpec('C:\\bin\\kiro-cli.cmd', ['acp', '--agent-engine', 'v3'], {
    ComSpec: 'C:\\Windows\\System32\\cmd.exe',
  });
  assert.equal(spec.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(spec.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(spec.args[3], /kiro-cli\.cmd/);

  assert.throws(
    () => resolveKiro.buildWindowsCmdSpawnSpec('C:\\bin\\kiro-cli.cmd', ['--flag', 'bad&calc']),
    /unsafe cmd\.exe metacharacters/i,
  );
  assert.throws(
    () => resolveKiro.buildWindowsCmdSpawnSpec('C:\\bad%PATH%\\kiro-cli.cmd', ['--version']),
    /unsafe shell characters/i,
  );
});

test('engineMode persistence, decoupled activity file, and stale temp dir sweep', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-cfg-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const oldXdg = process.env.XDG_CONFIG_HOME;
  const oldAppData = process.env.APPDATA;
  process.env.XDG_CONFIG_HOME = tmp;
  process.env.APPDATA = tmp;
  resolveKiro.clearResolveCache();
  t.after(() => {
    if (oldXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = oldXdg;
    if (oldAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = oldAppData;
    resolveKiro.clearResolveCache();
  });

  assert.equal(resolveKiro.readEngineMode(), 'auto');
  assert.equal(resolveKiro.saveEngineMode('v2').ok, true);
  assert.equal(resolveKiro.readEngineMode(), 'v2');
  assert.equal(resolveKiro.saveEngineMode('invalid').ok, false);
  assert.equal(resolveKiro.saveEngineMode('auto').ok, true);
  assert.equal(resolveKiro.readEngineMode(), 'auto');

  // Stale temp directory sweep removes old dirs and preserves fresh ones.
  const sweepRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-sweep-root-'));
  t.after(() => fs.rmSync(sweepRoot, { recursive: true, force: true }));
  const oldDir = path.join(sweepRoot, 'cindy-kiro-remote-old');
  const freshDir = path.join(sweepRoot, 'cindy-kiro-remote-fresh');
  const unrelatedDir = path.join(sweepRoot, 'other-dir-old');
  fs.mkdirSync(oldDir);
  fs.mkdirSync(freshDir);
  fs.mkdirSync(unrelatedDir);
  const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
  fs.utimesSync(oldDir, twoDaysAgo, twoDaysAgo);
  fs.utimesSync(unrelatedDir, twoDaysAgo, twoDaysAgo);

  const removed = resolveKiro.cleanupStaleTempDirs(['cindy-kiro-remote-'], 24 * 60 * 60 * 1000, sweepRoot);
  assert.equal(removed, 1);
  assert.equal(fs.existsSync(oldDir), false);
  assert.equal(fs.existsSync(freshDir), true);
  assert.equal(fs.existsSync(unrelatedDir), true);
});
