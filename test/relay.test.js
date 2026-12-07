import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRelayPath, originAllowed, relayTargetPath } from '../src/relay.js';

const url = new URL('https://study.example.com/sync/');
const request = (origin) =>
  new Request(url, { headers: origin ? { origin } : {} });

test('only the page’s own origin may use the relay', () => {
  assert.equal(originAllowed(request('https://study.example.com'), url), true);
  assert.equal(originAllowed(request(), url), false);
  assert.equal(originAllowed(request('https://elsewhere.test'), url), false);
  // A shared host suffix must not make every tenant a sibling.
  assert.equal(originAllowed(request('https://attacker.workers.dev'), url), false);
  // Scheme and port are part of an origin.
  assert.equal(originAllowed(request('http://study.example.com'), url), false);
  assert.equal(originAllowed(request('https://study.example.com:8443'), url), false);
});

test('ALLOW_ORIGIN admits named origins and nothing else', () => {
  const local = request('http://localhost:3001');

  assert.equal(originAllowed(local, url), false);
  assert.equal(originAllowed(local, url, { ALLOW_ORIGIN: 'http://localhost:3001' }), true);
  assert.equal(
    originAllowed(request('http://localhost:3002'), url, {
      ALLOW_ORIGIN: 'http://localhost:3001',
    }),
    false,
  );
  assert.equal(originAllowed(request('http://localhost:3002'), url, { ALLOW_ORIGIN: '*' }), true);
});

test('routes exactly the relay prefixes', () => {
  for (const path of ['/sync', '/sync/', '/sync/1', '/wisp', '/wisp/', '/wisp/x']) {
    assert.equal(isRelayPath(path), true, path);
  }
  for (const path of ['/', '/syncopate', '/wispy', '/syncx', '/wispz']) {
    assert.equal(isRelayPath(path), false, path);
  }
});

test('strips the relay prefix without inventing a path', () => {
  assert.equal(relayTargetPath('/sync'), '');
  assert.equal(relayTargetPath('/sync/'), '');
  assert.equal(relayTargetPath('/sync/wi/session'), 'wi/session');
  assert.equal(relayTargetPath('/wisp/'), '');
  assert.equal(relayTargetPath('/wisp/wi/'), 'wi/');
  assert.equal(relayTargetPath('/syncopate'), '');
  assert.equal(relayTargetPath('/'), '');
});
