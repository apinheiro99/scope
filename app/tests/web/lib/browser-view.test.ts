// What the Browser screen sends to the panel browser for a key, a click and a typed address.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addressFor, keyFor, pointOnPage } from '../../../web/src/lib/browser/owner-input.ts';
import { browserServiceUrl as webUrl } from '../../../web/src/lib/browser/service.ts';
import { browserServiceUrl } from '../../../src/browser/settings.ts';

const key = (name: string, held: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey', boolean>> = {}) =>
  keyFor({ key: name, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...held });

test('letters are left to the text box; control keys and shortcuts are sent as keys', () => {
  assert.equal(key('a'), null);
  assert.equal(key('É', { shiftKey: true }), null);
  assert.equal(key('Dead'), null);
  assert.equal(key('Enter'), 'Enter');
  assert.equal(key(' '), null);
  assert.equal(key('Tab', { shiftKey: true }), 'Shift+Tab');
  assert.equal(key('a', { ctrlKey: true }), 'Control+a');
  assert.equal(key('Shift', { shiftKey: true }), null);
  assert.equal(key('v', { ctrlKey: true }), null, 'paste arrives as the paste event');
  assert.equal(key('@', { ctrlKey: true, altKey: true }), null, 'AltGr writes text');
});

test('a point on the picture becomes a point on the page', () => {
  assert.deepEqual(pointOnPage({ clientX: 110, clientY: 70 }, { left: 10, top: 20, width: 640, height: 400 }, { width: 1280, height: 800 }), { x: 200, y: 100 });
});

test('a typed address gets https', () => {
  assert.equal(addressFor(' example.com/jobs '), 'https://example.com/jobs');
  assert.equal(addressFor('http://example.com'), 'http://example.com');
  assert.equal(addressFor(''), null);
});

test('the web server looks for the browser process where it listens', () => {
  for (const env of [{}, { SCOPE_BROWSER_PORT: '5000' }]) assert.equal(webUrl(env), browserServiceUrl(env));
});
