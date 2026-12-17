import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const pluginDir = path.resolve(import.meta.dirname, '..');

test('main.js publishes standaloneProvider capabilities, guestWorkspace, hostToolsOnly, 4 account methods, and forwards cli-progress', async () => {
  const source = fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8');
  const publishedPayloads = [];
  const kvWrites = [];
  const broadcastMessages = [];
  let hostMessageListener = null;

  class FakeBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
    }
    postMessage(msg) {
      broadcastMessages.push(msg);
    }
  }

  const sandbox = {
    BroadcastChannel: FakeBroadcastChannel,
    Date,
    Object,
    Array,
    Promise,
    String,
    Boolean,
    Number,
    fetch: async (url, init = {}) => {
      if (url === '/app-context') {
        return { ok: true, status: 200, json: async () => ({ uiLocale: 'zh-CN' }) };
      }
      if (url === '/kv' && (!init.method || init.method === 'GET')) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      if (url === '/kv' && init.method === 'PUT') {
        kvWrites.push(JSON.parse(init.body));
        return { ok: true, status: 200 };
      }
      if (url === '/harnesses' && init.method === 'PUT') {
        publishedPayloads.push(JSON.parse(init.body));
        return { ok: true, status: 200 };
      }
      return { ok: false, status: 404, text: async () => '' };
    },
    cindy: {
      node: {
        request: async ({ method }) => {
          if (method === 'detect') {
            return {
              ok: true,
              result: {
                available: true,
                reason: 'ok',
                cliPath: '/usr/local/bin/kiro-cli',
                source: 'auto',
                chosen: null,
                version: '3.11.1',
                engineMode: 'auto',
                account: { signedIn: true, email: 'test@example.com', fingerprint: 'abc123' },
              },
            };
          }
          if (method === 'listModels') {
            return {
              ok: true,
              result: {
                ok: true,
                models: [{ id: 'auto', name: 'Auto', group: 'Kiro' }],
                modes: ['default', 'plan'],
                defaultMode: 'default',
              },
            };
          }
          return { ok: true, result: { ok: true } };
        },
      },
      onHostMessage: (fn) => {
        hostMessageListener = fn;
      },
    },
  };

  vm.runInNewContext(source, sandbox, { filename: 'main.js' });
  await new Promise((r) => setTimeout(r, 60));

  assert.ok(publishedPayloads.length >= 1, 'main.js published harness status');
  const latest = publishedPayloads[publishedPayloads.length - 1].harnesses[0];
  assert.equal(latest.id, 'kiro');
  assert.equal(latest.available, true);
  assert.equal(latest.reportsUsage, true);
  assert.equal(latest.remoteWorkspace, true);
  assert.equal(latest.guestWorkspace, true);
  assert.equal(latest.hostToolsOnly, true);
  assert.equal(latest.accounts.methods.length, 4);
  assert.equal(latest.accounts.methods[0].id, 'kiro-google');
  assert.equal(latest.accounts.methods[0].label, 'Google 账号（Kiro）');
  assert.equal(latest.accounts.methods[3].id, 'kiro-iam-idc');

  // Settings usage timeout must exceed main.js USAGE_TIMEOUT_MS so a slow /usage probe is not cut off early.
  const settingsSource = fs.readFileSync(path.join(pluginDir, 'settings.js'), 'utf8');
  assert.match(settingsSource, /var USAGE_REQUEST_TIMEOUT_MS = 65000;/);
  const mainUsageTimeout = Number((source.match(/var USAGE_TIMEOUT_MS = (\d+);/) || [])[1]);
  assert.ok(mainUsageTimeout > 0 && mainUsageTimeout < 65000);

  // Verify cli-progress host notification forwards to BroadcastChannel.
  assert.equal(typeof hostMessageListener, 'function');
  hostMessageListener({
    type: 'event',
    name: 'node-notification',
    method: 'cli-progress',
    params: { op: 'update', events: [{ kind: 'step', stage: 'updating', message: 'Running kiro-cli update...' }] },
  });
  assert.ok(broadcastMessages.some((m) => m.type === 'cli-state' && m.cliState.logs.includes('Running kiro-cli update...')));
});

test('settings.html and settings.js have matching DOM IDs and complete 4-locale dictionaries', () => {
  const html = fs.readFileSync(path.join(pluginDir, 'settings.html'), 'utf8');
  const js = fs.readFileSync(path.join(pluginDir, 'settings.js'), 'utf8');

  // Extract all id="..." in settings.html.
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const referencedIds = new Set([...js.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]));
  for (const id of referencedIds) {
    assert.ok(htmlIds.has(id), `settings.js references missing DOM id "${id}" in settings.html`);
  }

  // Extract STRINGS object from settings.js and verify en/zh-CN/ja/ko have identical key coverage.
  const match = js.match(/var STRINGS = (\{[\s\S]*?\n  \});/);
  assert.ok(match, 'STRINGS dictionary found in settings.js');
  const stringsObj = vm.runInNewContext(`(${match[1]})`);
  const enKeys = Object.keys(stringsObj.en).sort();
  for (const loc of ['zh-CN', 'ja', 'ko']) {
    assert.ok(stringsObj[loc], `locale ${loc} exists in settings.js`);
    const locKeys = Object.keys(stringsObj[loc]).sort();
    assert.deepEqual(locKeys, enKeys, `locale ${loc} keys must match en keys exactly`);
  }
});
