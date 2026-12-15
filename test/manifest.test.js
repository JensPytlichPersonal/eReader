import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (file) => fs.readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
const bootOf = (page) => read(`${page}.html`).match(/<script>(.*?)<\/script>/s)[1];
const boot = bootOf('index');

/** The manifest a page links to after its boot script has run on a device. */
function manifestFor({ userAgent = 'Mozilla/5.0 (Linux; Android 10; K) Chrome/140', settings = {}, linked = true } = {}) {
  const link = { href: '/manifest.webmanifest' };
  const documentElement = { dataset: {} };
  vm.runInNewContext(boot, {
    localStorage: { getItem: () => JSON.stringify({ v: 2, ...settings }) },
    matchMedia: () => ({ matches: false }),
    navigator: { userAgent },
    document: { documentElement, querySelector: () => (linked ? link : null) },
  });
  return { href: link.href, skin: documentElement.dataset.skin };
}

test('the boot script is the same in all five pages', () => {
  for (const page of ['reader', 'settings', 'login', 'users']) assert.equal(bootOf(page), boot, page);
});

test('an e-ink reader gets the manifest without the status bar, other devices keep the usual one', () => {
  const eink = '/manifest-eink.webmanifest';
  assert.deepEqual(manifestFor(), { href: '/manifest.webmanifest', skin: 'soft' });
  assert.deepEqual(manifestFor({ userAgent: 'Mozilla/5.0 (Linux; Android 11; BOOX Go6)' }), { href: eink, skin: 'eink' });
  assert.deepEqual(manifestFor({ settings: { device: 'Boox' } }), { href: eink, skin: 'eink' }, 'known by its name');
  assert.deepEqual(manifestFor({ settings: { device: 'Boox', skin: 'soft' } }), { href: eink, skin: 'soft' }, 'in the Soft look');
  assert.deepEqual(manifestFor({ settings: { skin: 'eink' } }), { href: eink, skin: 'eink' }, 'the E-ink look picked');
  assert.equal(manifestFor({ settings: { device: 'Boox' }, linked: false }).skin, 'eink', 'a page without a manifest');
});

test('the two manifests differ only in the display mode', () => {
  const usual = JSON.parse(read('manifest.webmanifest'));
  assert.equal(usual.display, 'standalone');
  assert.deepEqual(JSON.parse(read('manifest-eink.webmanifest')), { ...usual, display: 'fullscreen' });
});
