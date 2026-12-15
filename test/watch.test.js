import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMailcore, watchCalendar } from '../src/index.js';
import { seenWith } from '../src/watch.js';

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

/** A mailcore whose clients and streams are fakes (no network). */
function fakeCore({ state, accounts = { work: { provider: 'ews', host: 'https://x', email: 'me@x', calendar: { watch: false } } } } = {}) {
  const saves = [];
  const mc = createMailcore({ accounts, credentials: { getPassword: async () => ({ password: 'x' }) }, state: state || { load: () => ({}), save: (o) => saves.push(o) } });
  const calls = { findInbox: 0, findEvents: 0, streamStarted: 0 };
  let inbox = async () => [{ id: 'work:1', subject: 's', isRead: false, received: '2026-10-25T00:00:00Z' }];
  mc.withClient = async (name, fn) => fn({
    findInbox: (o) => { calls.findInbox++; return inbox(o); },
    findEvents: async () => { calls.findEvents++; return []; },
    getMessage: async (id) => ({ id, body: '', bodyType: 'Text' })
  });
  let streamGate = null;
  mc.stream = async (name, hooks) => {
    calls.hooks = hooks;
    if (streamGate) await streamGate;
    return { start: () => { calls.streamStarted++; }, stop: () => {} };
  };
  return { mc, calls, saves, setInbox: (f) => { inbox = f; }, gateStream: (p) => { streamGate = p; } };
}

test('stop() during the first poll installs nothing afterwards', async () => {
  const { mc, calls, saves, setInbox } = fakeCore();
  const gate = deferred();
  setInbox(() => gate.promise.then(() => []));
  const w = await mc.watch({ cache: false });
  const started = w.start();
  await tick();
  w.stop();
  gate.resolve();
  await started;
  await tick(5);
  assert.equal(w.timers.length, 0, 'no poll interval');
  assert.equal(w.streams.length, 0, 'no stream');
  assert.equal(calls.streamStarted, 0);
  assert.equal(saves.length, 0, 'the stale poll saved no state');
});

test('a stream that connects after stop() is never started', async () => {
  const { mc, calls, gateStream } = fakeCore();
  const gate = deferred();
  gateStream(gate.promise);
  const w = await mc.watch({ cache: false });
  const started = w.start();
  await tick(5);
  assert.equal(w.timers.length, 1, 'the poll interval is on while running');
  w.stop();
  gate.resolve();
  await started;
  assert.equal(calls.streamStarted, 0);
  assert.equal(w.streams.length, 0);
  assert.equal(w.timers.length, 0);
});

test('a push or retry scheduled before stop() does not poll after it', async () => {
  const { mc, calls } = fakeCore();
  const w = await mc.watch({ cache: false });
  await w.start();
  assert.equal(calls.streamStarted, 1);
  const before = calls.findInbox;
  calls.hooks.onNewMail(); // schedules a check in 500 ms
  assert.equal(w.timeouts.size, 1);
  w.stop();
  assert.equal(w.timeouts.size, 0);
  await tick(600);
  assert.equal(calls.findInbox, before);
});

test('a state store that loads null is treated as empty', async () => {
  let saved = null;
  const { mc } = fakeCore({ state: { load: () => (saved ? structuredClone(saved) : null), save: (o) => { saved = o; } } });
  const w = await mc.watch({ cache: false, push: false });
  const failures = [];
  const baselines = [];
  w.on('failure', (f) => failures.push(f.error.message));
  w.on('baseline', (b) => baselines.push(b.account));
  await w.start();
  w.stop();
  assert.deepEqual(failures, []);
  assert.deepEqual(baselines, ['work']);
  assert.deepEqual(saved.seenIds, ['work:1']);
});

test('a calendar watcher stopped right after creation never runs', async () => {
  const { mc, calls } = fakeCore();
  const cw = watchCalendar(mc, { account: 'work' }); // queues start on the next tick
  cw.stop();
  await tick(5);
  assert.equal(calls.findEvents, 0);
});

test('a calendar refresh in flight at stop() emits nothing and schedules nothing', async () => {
  const { mc } = fakeCore();
  const gate = deferred();
  let n = 0;
  mc.withClient = async (name, fn) => fn({ findEvents: async () => { n++; await gate.promise; return [{ id: 'work:e', subject: 'x', start: '2026-10-26T09:00:00Z' }]; } });
  const cw = watchCalendar(mc, { account: 'work', start: false, snapshot: { load: () => ({ baselined: true, events: {}, fired: {} }), save: () => {} } });
  const changes = [];
  cw.on('changes', (c) => changes.push(c));
  cw.start();
  cw.refreshNow(); // a second request while the first runs: would queue a retry
  cw.stop();
  gate.resolve();
  await tick(1100);
  assert.deepEqual(changes, []);
  assert.equal(n, 1);
});

test('an auth gate holds the calendar refresh and the poll back, and hears how sign-in went', async () => {
  const { mc, calls } = fakeCore();
  let blocked = true;
  const heard = [];
  const gate = { blocked: () => blocked, ok: () => heard.push('ok'), failed: (e) => heard.push('failed:' + e.code) };
  const cw = watchCalendar(mc, { account: 'work', start: false, authGate: gate });
  await cw.refreshNow();
  assert.equal(calls.findEvents, 0);
  blocked = false;
  await cw.refreshNow();
  assert.equal(calls.findEvents, 1);
  mc.withClient = async () => { throw Object.assign(new Error('401'), { code: 'EWS_AUTH' }); };
  await cw.refreshNow();
  assert.deepEqual(heard, ['ok', 'failed:EWS_AUTH']);
  cw.stop();

  const w = await mc.watch({ push: false, calendar: false, authGate: () => ({ blocked: () => true, ok() {}, failed() {} }) });
  await w.start();
  assert.equal(calls.findInbox, 0, 'a blocked account is not polled');
  w.stop();
});

test('a poll tells the auth gate how sign-in went', async () => {
  const { mc } = fakeCore();
  const heard = [];
  const gate = { blocked: () => false, ok: () => heard.push('ok'), failed: (e) => heard.push('failed:' + e.code) };
  const w = await mc.watch({ push: false, calendar: false, authGate: () => gate });
  await w.start();
  assert.deepEqual(heard, ['ok']);
  mc.withClient = async () => { throw Object.assign(new Error('401'), { code: 'EWS_AUTH' }); };
  await w.check('work');
  assert.deepEqual(heard, ['ok', 'failed:EWS_AUTH']);
  w.stop();
});

test('what is seen: mail a check still lists is not what a busier account pushes out of the list', () => {
  // one list for all the accounts, cut at its old end: a quiet inbox's two mails, seen long ago, then a busy one's
  const known = new Set(['quiet:1', 'quiet:2', 'busy:1', 'busy:2', 'busy:3']);
  // the quiet inbox is checked: what it lists moves to the end (nothing is new to it)
  assert.deepEqual(seenWith(known, ['quiet:1', 'quiet:2'], 5), ['busy:1', 'busy:2', 'busy:3', 'quiet:1', 'quiet:2']);
  // the busy one gets two more: its own oldest go, not the quiet inbox's
  const next = seenWith(new Set(['busy:1', 'busy:2', 'busy:3', 'quiet:1', 'quiet:2']), ['busy:4', 'busy:5', undefined, ''], 5);
  assert.deepEqual(next, ['busy:3', 'quiet:1', 'quiet:2', 'busy:4', 'busy:5']);
  // under the cap, nothing goes
  assert.deepEqual(seenWith(new Set(['a']), ['b']), ['a', 'b']);
});

/** A state store that keeps what it is given, so a second poll is past the baseline. */
const keptState = () => { let saved = null; return { load: () => (saved ? structuredClone(saved) : null), save: (o) => { saved = o; } }; };

test('fresh holds every new mail of a poll, read or not, and comes before mail; not on the baseline poll', async () => {
  const { mc, setInbox } = fakeCore({ state: keptState() });
  setInbox(async () => [{ id: 'work:1', subject: 'old', isRead: false }]);
  const w = await mc.watch({ cache: false, push: false });
  const heard = [];
  w.on('fresh', ({ account, items }) => heard.push(['fresh', account, items.map((i) => i.id)]));
  w.on('mail', ({ account, items }) => heard.push(['mail', account, items.map((i) => i.id)]));
  await w.start();
  assert.deepEqual(heard, [], 'the baseline poll emits neither');
  setInbox(async () => [{ id: 'work:3', subject: 'unread', isRead: false }, { id: 'work:2', subject: 'read', isRead: true }, { id: 'work:1', subject: 'old', isRead: false }]);
  await w.check('work');
  assert.deepEqual(heard, [['fresh', 'work', ['work:3', 'work:2']], ['mail', 'work', ['work:3']]]);
  // only read new mail: fresh, and no mail
  heard.length = 0;
  setInbox(async () => [{ id: 'work:4', subject: 'read', isRead: true }]);
  await w.check('work');
  assert.deepEqual(heard, [['fresh', 'work', ['work:4']]]);
  // nothing new: neither
  heard.length = 0;
  await w.check('work');
  assert.deepEqual(heard, []);
  w.stop();
});

/** A cache that takes every write and holds nothing (no database): what the watcher's body fetch needs. */
function fakeCache(mc) {
  const bodies = [];
  Object.assign(mc.cache, {
    cachedAccounts: () => ['work'],
    openCache: () => ({}),
    prune: () => 0,
    upsertItems: (account, items) => items.map((i) => i.id),
    upsertBody: (account, msg) => bodies.push(msg.id)
  });
  return bodies;
}

test('onBody is told of each body stored; one that throws or rejects does not fail the check', async () => {
  const accounts = { work: { provider: 'ews', host: 'https://x', email: 'me@x', calendar: { watch: false }, cache: {} } };
  const { mc, setInbox } = fakeCore({ state: keptState(), accounts });
  const bodies = fakeCache(mc);
  const told = [];
  const logged = [];
  let n = 0;
  const w = await mc.watch({ push: false, log: (m) => logged.push(m), onBody: (account, m) => {
    told.push([account, m.id]);
    if (++n === 1) throw new Error('boom');
    return Promise.reject(new Error('later'));
  } });
  const failures = [];
  const mail = [];
  w.on('failure', (f) => failures.push(f));
  w.on('mail', ({ items }) => mail.push(...items.map((i) => i.id)));
  await w.start(); // the baseline backfills headers only: no body
  assert.deepEqual(told, []);
  setInbox(async () => [{ id: 'work:3', subject: 'b', isRead: false }, { id: 'work:2', subject: 'a', isRead: false }]);
  await w.check('work');
  assert.deepEqual(told, [['work', 'work:3'], ['work', 'work:2']]);
  assert.deepEqual(bodies, ['work:3', 'work:2'], 'both bodies stored all the same');
  assert.deepEqual(mail, ['work:3', 'work:2']);
  assert.deepEqual(failures, []);
  assert.equal(logged.filter((m) => /onBody failed/.test(m)).length, 2);
  w.stop();
});

test('a push checks at once when IMAP asked, after 500 ms when the server told', async () => {
  const { mc, calls } = fakeCore();
  const w = await mc.watch({ cache: false });
  await w.start();
  const before = calls.findInbox;
  calls.hooks.onNewMail('asked', 42);
  await tick(20);
  assert.equal(calls.findInbox, before + 1, 'asked: checked at once');
  calls.hooks.onNewMail('told');
  await tick(250);
  assert.equal(calls.findInbox, before + 1, 'told: not yet');
  await tick(400);
  assert.equal(calls.findInbox, before + 2, 'told: checked after 500 ms');
  w.stop();
});

test('start() with no account resolves, prunes what a cache holds, and stop() is safe after it', async () => {
  const { mc } = fakeCore({ accounts: {} });
  let pruned = 0;
  Object.assign(mc.cache, { cachedAccounts: () => [], openCache: () => ({}), prune: () => { pruned++; return 3; } });
  const logged = [];
  const w = await mc.watch({ log: (m) => logged.push(m) });
  assert.equal(await w.start(), w);
  assert.equal(pruned, 1);
  assert.ok(logged.includes('no accounts to watch'));
  assert.equal(w.timers.length, 0);
  w.stop();
  w.stop();
});

test('an onBody that never settles is given up after 5 s: the check completes and mail is emitted', async (t) => {
  const accounts = { work: { provider: 'ews', host: 'https://x', email: 'me@x', calendar: { watch: false }, cache: {} } };
  const { mc, setInbox } = fakeCore({ state: keptState(), accounts });
  const bodies = fakeCache(mc);
  const called = deferred();
  const logged = [];
  const w = await mc.watch({ push: false, log: (m) => logged.push(m), onBody: () => { called.resolve(); return new Promise(() => {}); } });
  const mail = [];
  w.on('mail', ({ items }) => mail.push(...items.map((i) => i.id)));
  await w.start();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  setInbox(async () => [{ id: 'work:2', subject: 'stuck', isRead: false }]);
  const checked = w.check('work');
  await called.promise;
  t.mock.timers.tick(4999);
  await Promise.resolve();
  assert.deepEqual(mail, [], 'still waiting just before the bound');
  t.mock.timers.tick(1);
  await checked;
  assert.deepEqual(bodies, ['work:2']);
  assert.deepEqual(mail, ['work:2']);
  assert.deepEqual(logged.filter((m) => /onBody took too long/.test(m)), ['[work] onBody took too long for stuck']);
  w.stop();
});

test('stop() while a body\'s hook is pending: no further body is stored or told', async () => {
  const accounts = { work: { provider: 'ews', host: 'https://x', email: 'me@x', calendar: { watch: false }, cache: {} } };
  const { mc, setInbox } = fakeCore({ state: keptState(), accounts });
  const bodies = fakeCache(mc);
  const called = deferred();
  const release = deferred();
  const told = [];
  const w = await mc.watch({ push: false, onBody: (account, m) => { told.push(m.id); called.resolve(); return release.promise; } });
  await w.start();
  setInbox(async () => [{ id: 'work:3', subject: 'b', isRead: false }, { id: 'work:2', subject: 'a', isRead: false }]);
  const checked = w.check('work');
  await called.promise;
  w.stop();
  release.resolve();
  await checked;
  assert.deepEqual(bodies, ['work:3']);
  assert.deepEqual(told, ['work:3']);
});
