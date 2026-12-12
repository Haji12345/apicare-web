// ========================================================================
// Tests for src/lib/ga-ids.js — plain Node, no browser needed.
//   node src/lib/ga-ids.test.mjs
// ========================================================================

import assert from 'node:assert/strict';
import { clientIdFromCookie, sessionIdFromCookie, watchGaIds } from './ga-ids.js';

const ID = 'G-V6JJSE8GGH';
const GA_COOKIE = '_ga=GA1.1.1234567890.1765432100';
const SESSION_COOKIE = '_ga_V6JJSE8GGH=GS2.1.s1765432199$o3$g1$t1765432250$j60$l0$h0';
const BOTH = `a=1; ${GA_COOKIE}; ${SESSION_COOKIE}; b=2`;

// A stand-in for the browser's `window`. `calls` records every gtag call.
function makeWin({ cookie = '', saved = null, answer } = {}) {
  const calls = [];
  const win = {
    document: { cookie },
    apicareConsent: { saved },
    gtag: (...args) => {
      calls.push(args);
      const [command, , field, callback] = args;
      if (command === 'get' && answer) answer(field, callback);
    },
  };
  return { win, calls };
}

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('client id is read from the _ga cookie', () => {
  assert.equal(clientIdFromCookie('a=1; _ga=GA1.1.1234567890.1765432100; b=2'), '1234567890.1765432100');
  assert.equal(clientIdFromCookie('_ga=GA1.2.1234567890.1765432100'), '1234567890.1765432100');
  assert.equal(clientIdFromCookie('a=1'), '');
  assert.equal(clientIdFromCookie(''), '');
  assert.equal(clientIdFromCookie(undefined), '');
  assert.equal(clientIdFromCookie('_ga=GA1.1.<script>.1765432100'), '');
  assert.equal(clientIdFromCookie('_ga=rubbish'), '');
  // The session cookie's name also starts with "_ga": it must not be mistaken for _ga.
  assert.equal(clientIdFromCookie(SESSION_COOKIE), '');
});

test('session id is read from the stream cookie, old and new format', () => {
  assert.equal(sessionIdFromCookie('_ga_V6JJSE8GGH=GS1.1.1765432199.3.1.1765432250.0.0.0', ID), '1765432199');
  assert.equal(sessionIdFromCookie('_ga_V6JJSE8GGH=GS2.1.s1765432199$o3$g1$t1765432250$j60$l0$h0', ID), '1765432199');
  assert.equal(sessionIdFromCookie(BOTH, ID), '1765432199');
  assert.equal(sessionIdFromCookie('_ga_OTHER=GS1.1.5.1', ID), '');
  assert.equal(sessionIdFromCookie(GA_COOKIE, ID), '');
  assert.equal(sessionIdFromCookie('_ga_V6JJSE8GGH=GS3.1.whatever', ID), '');
  assert.equal(sessionIdFromCookie('_ga_V6JJSE8GGH=GS2.1.o3$g1', ID), '');
  assert.equal(sessionIdFromCookie('', ID), '');
});

test('no _ga cookie → nothing, and Google is not asked', () => {
  const { win, calls } = makeWin({ cookie: 'a=1', answer: (f, cb) => cb('999.888') });
  const ids = watchGaIds(win, ID);
  assert.deepEqual(ids.current(), {});
  assert.equal(calls.length, 0);
});

test('"Only necessary" → nothing, even with both cookies', () => {
  const { win, calls } = makeWin({
    cookie: BOTH,
    saved: { analytics: false, marketing: false },
    answer: (f, cb) => cb(f === 'client_id' ? '999.888' : 777),
  });
  const ids = watchGaIds(win, ID);
  assert.deepEqual(ids.current(), {});
  assert.equal(calls.length, 0);
});

test('the answer from Google is used, as text', () => {
  const { win, calls } = makeWin({
    cookie: BOTH,
    saved: { analytics: true, marketing: false },
    answer: (f, cb) => cb(f === 'client_id' ? '555555.1765000000' : 1765000123),
  });
  const ids = watchGaIds(win, ID);
  assert.deepEqual(ids.current(), { clientId: '555555.1765000000', sessionId: '1765000123' });
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [['get', ID, 'client_id'], ['get', ID, 'session_id']]);
  ids.current();
  assert.equal(calls.length, 2, 'Google is asked once, not on every read');
});

test('Google never answers → both values come from the cookies', () => {
  const { win } = makeWin({ cookie: BOTH });
  assert.deepEqual(watchGaIds(win, ID).current(), { clientId: '1234567890.1765432100', sessionId: '1765432199' });
});

test('a late answer is picked up; a rubbish answer is ignored', () => {
  const pending = [];
  const { win } = makeWin({ cookie: BOTH, answer: (f, cb) => pending.push([f, cb]) });
  const ids = watchGaIds(win, ID);
  assert.deepEqual(ids.current(), { clientId: '1234567890.1765432100', sessionId: '1765432199' });
  for (const [f, cb] of pending) cb(f === 'client_id' ? '<b>x</b>' : 1765000123);
  assert.deepEqual(ids.current(), { clientId: '1234567890.1765432100', sessionId: '1765000123' });
});

test('no gtag on the page → cookies, and no error', () => {
  const win = { document: { cookie: BOTH } }; // no gtag, no apicareConsent
  assert.deepEqual(watchGaIds(win, ID).current(), { clientId: '1234567890.1765432100', sessionId: '1765432199' });
});

test('only the client id cookie → client id alone', () => {
  const { win } = makeWin({ cookie: GA_COOKIE });
  assert.deepEqual(watchGaIds(win, ID).current(), { clientId: '1234567890.1765432100' });
});

test('cookies and consent are read at the moment of asking, not at page load', () => {
  const { win, calls } = makeWin({ cookie: '' });
  const ids = watchGaIds(win, ID);
  assert.deepEqual(ids.current(), {});
  win.document.cookie = BOTH; // Google Analytics started after the page loaded
  assert.deepEqual(ids.current(), { clientId: '1234567890.1765432100', sessionId: '1765432199' });
  assert.equal(calls.length, 2, 'Google is asked once the cookie exists');
  win.apicareConsent.saved = { analytics: false, marketing: false }; // then the buyer said "Only necessary"
  assert.deepEqual(ids.current(), {});
});

test('a broken page never makes it throw', () => {
  const thrower = { get document() { throw new Error('no document'); }, gtag() { throw new Error('blocked'); } };
  assert.deepEqual(watchGaIds(thrower, ID).current(), {});
  const badTag = { document: { cookie: BOTH }, gtag() { throw new Error('blocked'); } };
  assert.deepEqual(watchGaIds(badTag, ID).current(), { clientId: '1234567890.1765432100', sessionId: '1765432199' });
  assert.deepEqual(watchGaIds(undefined, ID).current(), {});
});

let failed = 0;
for (const t of tests) {
  try {
    t.fn();
    console.log(`  ✓ ${t.name}`);
  } catch (err) {
    failed++;
    console.log(`  ✗ ${t.name}\n    ${err.message.split('\n').join('\n    ')}`);
  }
}
console.log(failed ? `\n${failed} failed` : `\nAll ${tests.length} passed`);
process.exit(failed ? 1 : 0);
