import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMailcore, memoryStore, watchCalendar } from '../src/index.js';
import { seenWith, summarize, withoutStreams } from '../src/watch.js';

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
  assert.equal(saves.length, 1, 'the stale poll saved no state (only start() reset the push states)');
  assert.deepEqual(saves[0].streams, {});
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

test('fresh holds every new mail of a poll, read or not, and comes before mail; not on the baseline poll', async (t) => {
  const { mc, setInbox } = fakeCore({ state: keptState() });
  setInbox(async () => [{ id: 'work:1', subject: 'old', isRead: false }]);
  const w = await mc.watch({ cache: false, push: false });
  t.after(() => w.stop());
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

test('onBody is told of each body stored; one that throws or rejects does not fail the check', async (t) => {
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
  t.after(() => w.stop());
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

test('a push checks at once when IMAP asked, after 500 ms when the server told', async (t) => {
  const { mc, calls } = fakeCore();
  const w = await mc.watch({ cache: false });
  t.after(() => w.stop());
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

test('start() with no account resolves, prunes what a cache holds, and stop() is safe after it', async (t) => {
  const { mc } = fakeCore({ accounts: {} });
  let pruned = 0;
  Object.assign(mc.cache, { cachedAccounts: () => [], openCache: () => ({}), prune: () => { pruned++; return 3; } });
  const logged = [];
  const w = await mc.watch({ log: (m) => logged.push(m) });
  t.after(() => w.stop());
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
  t.after(() => w.stop());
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

test('stop() while a body\'s hook is pending: no further body is stored or told', async (t) => {
  const accounts = { work: { provider: 'ews', host: 'https://x', email: 'me@x', calendar: { watch: false }, cache: {} } };
  const { mc, setInbox } = fakeCore({ state: keptState(), accounts });
  const bodies = fakeCache(mc);
  const called = deferred();
  const release = deferred();
  const told = [];
  const w = await mc.watch({ push: false, onBody: (account, m) => { told.push(m.id); called.resolve(); return release.promise; } });
  t.after(() => w.stop());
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

test('push in one word: an account removed since the last run does not hold it at reconnecting', () => {
  const at = Date.now();
  // as a run left it: every account of today connected, and one removed days ago, last seen reconnecting
  const left = { seenIds: ['a:1'], lastPollAt: at, streaming: 'reconnecting', streams: { home: { state: 'connected', at }, gone: { state: 'reconnecting', at: at - 5 * 86400e3 } } };
  assert.equal(summarize(left.streams), 'reconnecting');
  // the run starting lets those states go, and keeps the rest of what it knew
  const started = withoutStreams(left);
  assert.deepEqual(started.streams, {});
  assert.equal(started.streaming, 'off');
  assert.deepEqual(started.seenIds, ['a:1']);
  assert.equal(started.lastPollAt, at);
  // then each stream says its own: connected when all that spoke are, reconnecting while one is on its way back
  assert.equal(summarize({}), 'off'); // (none yet: not "connected")
  assert.equal(summarize(undefined), 'off');
  assert.equal(summarize({ home: { state: 'connected' } }), 'connected');
  assert.equal(summarize({ home: { state: 'connected' }, work: { state: 'reconnecting' } }), 'reconnecting');
  assert.equal(summarize({ home: { state: 'connected' }, work: { state: 'off' } }), 'off');
});

test('start() lets the push states of the run before go and keeps the rest; also with no account', async (t) => {
  for (const accounts of [undefined, {}]) {
    const kept = keptState();
    kept.save({ seenIds: ['work:1'], lastPollAt: 1, streaming: 'reconnecting', streamingAt: 1, streams: { gone: { state: 'reconnecting', at: 1 } } });
    const { mc } = fakeCore({ state: kept, accounts });
    const w = await mc.watch({ cache: false, push: false });
    t.after(() => w.stop());
    await w.start();
    const st = kept.load();
    assert.deepEqual(st.streams, {});
    assert.equal(st.streaming, 'off');
    assert.ok(st.streamingAt > 1);
    assert.ok(st.seenIds.includes('work:1'));
    w.stop();
  }
});

test('a stream state change writes streams, streaming and streamingAt in one save, and the stream event carries the summary', async (t) => {
  const accounts = {
    work: { provider: 'ews', host: 'https://x', email: 'me@x', calendar: { watch: false } },
    home: { provider: 'ews', host: 'https://y', email: 'me@y', calendar: { watch: false } }
  };
  const saves = [];
  let saved = null;
  const { mc } = fakeCore({ accounts, state: { load: () => (saved ? structuredClone(saved) : null), save: (o) => { saved = o; saves.push(o); } } });
  const hooks = {};
  mc.stream = async (name, h) => { hooks[name] = h; return { start() {}, stop() {} }; };
  const w = await mc.watch({ cache: false });
  t.after(() => w.stop());
  const heard = [];
  w.on('stream', (e) => heard.push(e));
  await w.start();
  const n = saves.length;
  hooks.work.onState('connected');
  assert.equal(saves.length, n + 1, 'one save');
  const one = saves.at(-1);
  assert.deepEqual(Object.keys(one.streams), ['work']);
  assert.equal(one.streams.work.state, 'connected');
  assert.equal(one.streaming, 'connected');
  assert.equal(one.streamingAt, one.streams.work.at);
  assert.ok(one.seenIds.length, 'what the polls saved is kept');
  hooks.home.onState('connected');
  assert.equal(saved.streaming, 'connected', 'both connected');
  hooks.home.onState('reconnecting');
  assert.equal(saved.streaming, 'reconnecting', 'one reconnecting');
  hooks.work.onState('off');
  hooks.home.onState('off');
  assert.equal(saved.streaming, 'off', 'none');
  assert.deepEqual(heard.map((e) => [e.account, e.state, e.streaming]), [
    ['work', 'connected', 'connected'], ['home', 'connected', 'connected'], ['home', 'reconnecting', 'reconnecting'],
    ['work', 'off', 'reconnecting'], ['home', 'off', 'off']
  ]);
  // stopped: a late stream callback writes nothing
  w.stop();
  const after = saves.length;
  hooks.work.onState('connected');
  assert.equal(saves.length, after);
  assert.equal(saved.streaming, 'off');
});

test('a state that cannot be read at a stream change is not saved over; the event still comes', async (t) => {
  const saves = [];
  let saved = null;
  let failLoad = false;
  const { mc } = fakeCore({ state: { load: () => { if (failLoad) { failLoad = false; throw new Error('unreadable'); } return saved ? structuredClone(saved) : null; }, save: (o) => { saved = o; saves.push(o); } } });
  let hooks;
  mc.stream = async (name, h) => { hooks = h; return { start() {}, stop() {} }; };
  const w = await mc.watch({ cache: false });
  t.after(() => w.stop());
  const heard = [];
  w.on('stream', (e) => heard.push([e.account, e.state, e.streaming]));
  await w.start();
  const n = saves.length;
  failLoad = true;
  hooks.onState('connected');
  assert.equal(saves.length, n, 'nothing saved');
  assert.deepEqual(heard, [['work', 'connected', 'connected']]);
  hooks.onState('reconnecting');
  assert.equal(saves.length, n + 1);
  assert.equal(saved.streaming, 'reconnecting');
  assert.equal(saved.streams.work.state, 'reconnecting');
  assert.deepEqual(saved.seenIds, ['work:1'], 'the other keys are kept');
  assert.ok(saved.baselinedAccounts.work);
  w.stop();
});

const PROVIDERS = {
  ews: { provider: 'ews', host: 'https://x', email: 'me@x' },
  jmap: { provider: 'jmap', email: 'me@x', jmap: { session: 'https://x/jmap/session' } },
  imap: { provider: 'imap', email: 'me@x', imap: { host: '127.0.0.1' } }
};

/** A mailcore with a real cache in a temporary folder, one account `work` of the given provider, and a listing the test sets. */
function cachedCore(t, provider, cache = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-watch-'));
  const mc = createMailcore({ accounts: { work: { ...PROVIDERS[provider], calendar: { watch: false }, cache: { bodies: false, ...cache } } }, credentials: { getPassword: async () => ({ password: 'x' }) }, dataDir: dir, cacheKey: 'k'.repeat(64), state: memoryStore() });
  const watchers = []; // stopped before the folder goes, whatever the test's outcome
  t.after(() => { for (const w of watchers) w.stop(); mc.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let listing = [];
  const fetched = [];
  mc.withClient = async (name, fn) => fn({ findInbox: async () => listing.map((i) => ({ ...i })), getMessage: async (id, o) => { fetched.push(id); return { id, body: 'b', bodyType: o.bodyType }; } });
  const at = (h) => new Date(Date.now() - h * 3600e3).toISOString();
  const mail = (n, h, extra = {}) => ({ id: `work:${n}`, subject: `mail ${n}`, received: at(h), isRead: false, isFlagged: false, messageId: `<${n}@x>`, ...extra });
  const held = () => mc.cache.idsOf('work').sort();
  const watch = async (o) => { const w = await mc.watch(o); watchers.push(w); return w; };
  return { mc, mail, held, watch, fetched, list: (items) => { listing = items; } };
}

for (const provider of ['ews', 'jmap', 'imap']) {
  test(`a check drops cached rows its listing no longer holds: ${provider}`, async (t) => {
    const { mc, mail, held, list, watch } = cachedCore(t, provider);
    const old = mail(9, 50); // older than the oldest row listed: never dropped by a check
    // the first, larger listing fills the cache: it drops nothing, not even a row cached before that it does not hold
    mc.cache.upsertItems('work', [mail(5, 2.5)]);
    list([mail(1, 1), mail(2, 2), mail(3, 3), old]);
    const w = await watch({ push: false });
    const changes = [];
    w.on('mailchanged', (c) => changes.push(c));
    await w.start();
    assert.deepEqual(held(), ['work:1', 'work:2', 'work:3', 'work:5', 'work:9']);
    assert.deepEqual(changes, []);
    // mail 2 and 5 left the inbox; mail 9 is beyond what the page lists now
    list([mail(1, 1), mail(3, 3)]);
    await w.check('work');
    if (provider === 'imap') {
      assert.deepEqual(held(), ['work:1', 'work:2', 'work:3', 'work:5', 'work:9'], 'IMAP lists by arrival: nothing dropped');
      assert.deepEqual(changes, []);
    } else {
      assert.deepEqual(held(), ['work:1', 'work:3', 'work:9']);
      assert.deepEqual(changes, [{ account: 'work', gone: 2 }]);
    }
    // an empty listing drops nothing (there is no oldest row to go by)
    changes.length = 0;
    list([]);
    await w.check('work');
    assert.equal(held().length, provider === 'imap' ? 5 : 3);
    assert.deepEqual(changes, []);
    w.stop();
  });
}

test('mailchanged: rows read or flagged elsewhere, before fresh and mail; nothing when nothing changed', async (t) => {
  const { mail, list, watch } = cachedCore(t, 'ews');
  list([mail(1, 1), mail(2, 2), mail(3, 3)]);
  const w = await watch({ push: false });
  const heard = [];
  for (const e of ['mailchanged', 'fresh', 'mail']) w.on(e, (p) => heard.push([e, e === 'mailchanged' ? p : p.items.map((i) => i.id)]));
  await w.start();
  assert.deepEqual(heard, [], 'not on the first poll');
  list([mail(4, 0.5), mail(1, 1, { isRead: true }), mail(2, 2, { isFlagged: true }), mail(3, 3)]);
  await w.check('work');
  assert.deepEqual(heard, [['mailchanged', { account: 'work', changed: 2 }], ['fresh', ['work:4']], ['mail', ['work:4']]]);
  heard.length = 0;
  await w.check('work');
  assert.deepEqual(heard, [], 'nothing changed: nothing said');
  // gone and changed in one check: two events, changed first
  list([mail(4, 0.5, { isRead: true }), mail(1, 1, { isRead: true }), mail(3, 3)]);
  await w.check('work');
  assert.deepEqual(heard, [['mailchanged', { account: 'work', changed: 1 }], ['mailchanged', { account: 'work', gone: 1 }]]);
  w.stop();
});

test('cache off (the watcher or the account): no row dropped, no mailchanged', async (t) => {
  for (const [opts, cache] of [[{ cache: false }, {}], [{}, { enabled: false }]]) {
    const { mc, mail, held, list, watch } = cachedCore(t, 'ews', cache);
    mc.cache.upsertItems('work', [mail(1, 1), mail(2, 2), mail(3, 3)]);
    list([mail(1, 1, { isRead: true }), mail(2, 2), mail(3, 3)]);
    const w = await watch({ push: false, ...opts });
    const changes = [];
    w.on('mailchanged', (c) => changes.push(c));
    await w.start();
    const before = held(); // (an account whose cache is off has its rows pruned at start, as before)
    list([mail(1, 1), mail(3, 3)]);
    await w.check('work');
    assert.deepEqual(held(), before);
    assert.deepEqual(changes, []);
    w.stop();
  }
});

test('a watcher stopped by a mailchanged listener drops nothing more and says nothing more', async (t) => {
  const { mail, held, list, watch } = cachedCore(t, 'ews');
  list([mail(1, 1), mail(2, 2), mail(3, 3)]);
  const w = await watch({ push: false });
  await w.start();
  const changes = [];
  w.on('mailchanged', (c) => { changes.push(c); w.stop(); });
  list([mail(1, 1, { isRead: true }), mail(3, 3)]);
  await w.check('work');
  assert.deepEqual(changes, [{ account: 'work', changed: 1 }]);
  assert.deepEqual(held(), ['work:1', 'work:2', 'work:3'], 'the unlisted row is still cached');
});

test('a mailchanged listener that throws costs a log line, not the rest of the check', async (t) => {
  const { mail, held, list, fetched, watch } = cachedCore(t, 'ews', { bodies: true });
  const logged = [];
  list([mail(1, 1), mail(2, 2), mail(3, 3)]);
  const w = await watch({ push: false, log: (m) => logged.push(m) });
  await w.start();
  const heard = [];
  w.on('mailchanged', (c) => { heard.push(c); if (c.changed) throw new Error('listener'); });
  w.on('mail', ({ items }) => heard.push(items.map((i) => i.id)));
  list([mail(4, 0.5), mail(1, 1, { isRead: true }), mail(3, 3)]);
  await w.check('work');
  assert.deepEqual(heard, [{ account: 'work', changed: 1 }, { account: 'work', gone: 1 }, ['work:4']]);
  assert.deepEqual(held(), ['work:1', 'work:3', 'work:4'], 'the unlisted row dropped');
  assert.deepEqual(fetched, ['work:4', 'work:4'], 'the new body fetched (text and HTML)');
  assert.deepEqual(logged.filter((m) => /mailchanged listener failed/.test(m)), ['[work] mailchanged listener failed: listener']);
  assert.ok(!logged.some((m) => /cache write failed/.test(m)));
});

const isPruneTimer = (/** @type {any} */ x) => x._idleTimeout === 6 * 3600e3;

test('a prune that throws at start leaves caching on: the check writes its rows, the prune timer is on', async (t) => {
  const { mc, mail, held, list, watch } = cachedCore(t, 'ews');
  let prunes = 0;
  mc.cache.prune = () => { prunes++; throw new Error('database is locked'); };
  list([mail(1, 1), mail(2, 2)]);
  const logged = [];
  const w = await watch({ push: false, pollSeconds: 3600, log: (m) => logged.push(m) });
  t.after(() => w.stop());
  await w.start();
  assert.equal(prunes, 1);
  assert.deepEqual(logged.filter((m) => /cache/.test(m)), ['cache not ready at start (tried again at each check): database is locked']);
  assert.deepEqual(held(), ['work:1', 'work:2'], 'the rows cached all the same');
  assert.ok(w.timers.some(isPruneTimer), 'the prune timer is on');
  w.stop();
});

for (const provider of ['ews', 'imap']) {
  test(`a cache that never opens: checks succeed, mail is emitted, one log line per failed cache operation: ${provider}`, async (t) => {
    const { mc, mail, list, watch } = cachedCore(t, provider);
    let opens = 0;
    mc.cache.openCache = () => { opens++; throw new Error('database is locked'); };
    list([mail(1, 1)]);
    const logged = [];
    const w = await watch({ push: false, sync: true, pollSeconds: 3600, log: (m) => logged.push(m) });
    t.after(() => w.stop());
    const failures = [];
    const got = [];
    w.on('failure', (f) => failures.push(f));
    w.on('mail', ({ items }) => got.push(...items.map((i) => i.id)));
    await w.start();
    list([mail(2, 0.5), mail(1, 1)]);
    await w.check('work');
    assert.deepEqual(failures, []);
    assert.deepEqual(got, ['work:2']);
    // start, then per check the check's write and (IMAP, sync) the pass after it
    const perCheck = provider === 'imap' ? ['[work] cache write failed: database is locked', '[work] could not bring the cache in step: database is locked'] : ['[work] cache write failed: database is locked'];
    assert.deepEqual(logged.filter((m) => /cache/.test(m)), ['cache not ready at start (tried again at each check): database is locked', ...perCheck, ...perCheck]);
    assert.equal(opens, 1 + perCheck.length * 2);
    assert.ok(w.timers.some(isPruneTimer));
    w.stop();
  });
}
