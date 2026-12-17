import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pluginDir = path.resolve(import.meta.dirname, '..');
const kiroAccount = require(path.join(pluginDir, 'node', 'kiro-account.cjs'));

test('validateAccountDir enforces absolute real directory and rejects symlinks/control chars', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-acct-val-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(kiroAccount.validateAccountDir('').ok, false);
  assert.equal(kiroAccount.validateAccountDir('relative/dir').ok, false);
  assert.equal(kiroAccount.validateAccountDir('/tmp/bad\ndir').ok, false);

  const filePath = path.join(tmp, 'not-a-dir');
  fs.writeFileSync(filePath, 'x');
  assert.equal(kiroAccount.validateAccountDir(filePath, { mustExist: true }).ok, false);

  const realDir = path.join(tmp, 'acct-real');
  fs.mkdirSync(realDir);
  const symDir = path.join(tmp, 'acct-sym');
  fs.symlinkSync(realDir, symDir, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(kiroAccount.validateAccountDir(symDir, { mustExist: true }).ok, false);

  const okRes = kiroAccount.validateAccountDir(realDir, { mustExist: true });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.dir, fs.realpathSync(realDir));
});

test('buildAccountEnv, isolation markers, and login prompt parser work accurately', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-acct-env-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  const env = kiroAccount.buildAccountEnv(tmp);
  assert.equal(env.HOME, path.join(tmp, 'home'));
  assert.equal(env.XDG_CONFIG_HOME, path.join(tmp, 'config'));
  assert.equal(env.XDG_DATA_HOME, path.join(tmp, 'data'));
  assert.equal(fs.existsSync(env.HOME), true);

  assert.equal(kiroAccount.isIsolationUnverified(tmp), false);
  kiroAccount.markIsolationUnverified(tmp);
  assert.equal(kiroAccount.isIsolationUnverified(tmp), true);
  kiroAccount.clearIsolationUnverified(tmp);
  assert.equal(kiroAccount.isIsolationUnverified(tmp), false);

  const parsed = kiroAccount.parseLoginPromptOutput(
    '\u001b[1mConfirm the following code in the browser\u001b[0m\nCode: ZRNG-MFXW\nOpen this URL: https://view.awsapps.com/start/#/device?user_code=ZRNG-MFXW\n',
  );
  assert.equal(parsed.code, 'ZRNG-MFXW');
  assert.equal(parsed.url, 'https://view.awsapps.com/start/#/device?user_code=ZRNG-MFXW');
});

test('buildGuestHomeSandbox isolates personal files and detaches auth symlink before removal', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-guest-iso-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Set up a mock isolated account with a secret auth file and personal skill file.
  const acctDir = path.join(tmp, 'acct');
  const acctEnv = kiroAccount.buildAccountEnv(acctDir);
  const authDir = kiroAccount.getKiroAuthDataDirForHome(acctEnv.HOME, acctEnv.XDG_DATA_HOME);
  fs.mkdirSync(authDir, { recursive: true });
  const sentinelDb = path.join(authDir, 'data.sqlite3');
  fs.writeFileSync(sentinelDb, 'SECRET_AUTH_TOKEN_DATA');
  const personalSkillDir = path.join(acctEnv.HOME, '.agents', 'skills', 'private-skill');
  fs.mkdirSync(personalSkillDir, { recursive: true });
  fs.writeFileSync(path.join(personalSkillDir, 'SKILL.md'), 'PRIVATE');

  const sandboxDir = path.join(tmp, 'guest-sandbox');
  fs.mkdirSync(sandboxDir, { recursive: true });
  const guest = kiroAccount.buildGuestHomeSandbox(sandboxDir, acctDir);

  // Guest home sees auth store via link, but does NOT see personal skills or ~/.kiro/agents.
  const guestAuthDir = kiroAccount.getKiroAuthDataDirForHome(guest.guestHome, guest.env.XDG_DATA_HOME);
  assert.equal(fs.lstatSync(guestAuthDir).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(guestAuthDir, 'data.sqlite3'), 'utf8'), 'SECRET_AUTH_TOKEN_DATA');
  assert.equal(fs.existsSync(path.join(guest.guestHome, '.agents', 'skills')), false);
  assert.equal(fs.existsSync(path.join(guest.guestHome, '.kiro', 'agents')), false);

  // Safe removal must detach symlink first and NEVER delete the real account auth store!
  kiroAccount.safeRemoveSandboxDir(sandboxDir, guest.detachLinks);
  assert.equal(fs.existsSync(sandboxDir), false);
  assert.equal(fs.existsSync(sentinelDb), true);
  assert.equal(fs.readFileSync(sentinelDb, 'utf8'), 'SECRET_AUTH_TOKEN_DATA');
});
