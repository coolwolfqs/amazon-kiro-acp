import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const pluginDir = path.resolve(import.meta.dirname, '..');
const manifest = JSON.parse(fs.readFileSync(path.join(pluginDir, 'ghost.json'), 'utf8'));

test('ghost.json conforms to Cindy Manifest v3, 4-locale, and releaseNotes rules', () => {
  assert.equal(manifest.schemaVersion, 3);
  assert.equal(manifest.id, 'amazon-kiro-acp');
  assert.match(manifest.version, /^\d+\.\d+\.\d+$/);
  assert.ok(manifest.releaseNotes && manifest.releaseNotes.length <= 500);
  assert.ok(manifest.icon && fs.existsSync(path.join(pluginDir, manifest.icon)));
  for (const locale of ['en', 'zh-CN', 'ja', 'ko']) {
    const rel = manifest.locales?.[locale];
    assert.ok(rel, `missing manifest.locales.${locale}`);
    const parsed = JSON.parse(fs.readFileSync(path.join(pluginDir, rel), 'utf8'));
    assert.ok(parsed.name && parsed.description && parsed.whenToUse);
    if (locale !== 'en') {
      assert.ok(manifest.harnesses[0].locales?.[locale]?.description);
    }
  }
});

test('browser files satisfy Cindy CSP and theme rules (no color-scheme, navigator.language, or inline scripts)', () => {
  const html = fs.readFileSync(path.join(pluginDir, 'settings.html'), 'utf8');
  const mainJs = fs.readFileSync(path.join(pluginDir, 'main.js'), 'utf8');
  const settingsJs = fs.readFileSync(path.join(pluginDir, 'settings.js'), 'utf8');

  assert.equal(/color-scheme\s*:/i.test(html), false, 'CSS color-scheme breaks Cindy host theming');
  assert.equal(/<script\b(?![^>]*\bsrc=)/i.test(html), false, 'inline <script> violates CSP');
  assert.equal(/\bon[a-z]+\s*=/i.test(html), false, 'inline event attributes violate CSP');
  assert.equal(/navigator\.languages?\b/i.test(mainJs + '\n' + settingsJs), false, 'must use Cindy host locale instead of navigator.language');
});
