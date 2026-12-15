// Keeping the cache in step with the server (src/sync.js, and the watcher with sync: true), against a made-up
// server that answers changesIn the way ImapClient does. A real cache in a temporary folder; no network.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMailcore, memoryStore } from '../src/index.js';
import { syncFolder } from '../src/sync.js';

const credentials = { getPassword: async () => ({ password: 'x' }) };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };

/** A folder on a made-up server. `counter: false`: one that keeps no change counter (no CONDSTORE). */
function folder({ path: name = 'INBOX', counter = true, account = 'home' } = {}) {
  const f = { name, validity: '7', next: 5000, modseq: 100, messages: new Map(), asked: [] }; // (numbers far from 1, as in a mailbox with a past)
  const id = (uid) => `${encodeURIComponent(f.name)}/${f.validity}/${uid}`;
  f.add = (more = {}) => { const uid = f.next++; f.messages.set(uid, { seen: false, flagged: false, at: ++f.modseq, ...more }); return uid; };
  f.set = (uid, flags) => { Object.assign(f.messages.get(uid), flags, { at: ++f.modseq }); };
  f.remove = (uid) => { f.messages.delete(uid); f.modseq++; };
  f.item = (uid) => ({ id: `${account}:${id(uid)}`, account, subject: `mail ${uid}`, fromName: 'Ann', fromEmail: 'ann@example.com', received: new Date(Date.now() - 3600e3).toISOString(), isRead: f.messages.get(uid).seen, isFlagged: f.messages.get(uid).flagged, conversationId: `T${uid}`, messageId: `<${uid}@x>` });
  f.client = {
    async changesIn(_which, { mark, from, flags }) {
      const now = { path: f.name, validity: f.validity, next: f.next, exists: f.messages.size, modseq: counter ? String(f.modseq) : null };
      if (!mark || mark.path !== f.name || mark.validity !== f.validity) return { mark: now, reset: true };
      const moved = now.exists !== mark.exists || now.next !== mark.next;
      const counted = !!(now.modseq && mark.modseq);
      const flagsMoved = counted ? now.modseq !== mark.modseq : flags === 'all';
      if (!moved && !(flags && flagsMoved)) return { mark: now, same: true, flags: [], uids: null };
      f.asked.push({ from, flags, since: counted && flags !== 'all' ? mark.modseq : null, uids: moved });
      const changed = flags && flagsMoved ? [...f.messages].filter(([uid, m]) => uid >= from && (!counted || flags === 'all' || m.at > Number(mark.modseq))).map(([uid, m]) => ({ id: `${account}:${id(uid)}`, uid, isRead: m.seen, isFlagged: m.flagged })) : [];
      return { mark: now, flags: changed, uids: moved ? new Set([...f.messages.keys()].filter((u) => u >= from)) : null };
    },
    async listByUids(_which, uids) { return uids.filter((u) => f.messages.has(u)).map(f.item); }
  };
  return f;
}

// --- syncFolder (ported from Sideora's test/sync.test.js) ---------------------------

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-sync-'));
const mc = createMailcore({ accounts: { home: { provider: 'imap', email: 'me@home.invalid', imap: { host: '127.0.0.1' }, cache: { days: 30 } } }, credentials, dataDir: home, cacheKey: 'k'.repeat(64), state: memoryStore() });
const cache = mc.cache;
cache.openCache({ create: true });
test.after(() => { mc.close(); fs.rmSync(home, { recursive: true, force: true }); });
const state = () => Object.fromEntries(cache.findCached(['home'], { limit: 100 }).map((i) => [Number(i.id.split('/').pop()), `${i.isRead ? 'read' : 'unread'}${i.isFlagged ? ' flagged' : ''}`]));

test('the first look gives no difference: the whole listing is due', async () => {
  const f = folder();
  for (let i = 0; i < 5; i++) f.add();
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { reset: true });
  assert.equal(cache.getMeta('sync:home:inbox'), null, 'no mark is kept until the whole listing was made');
});

test('read, flagged, gone and missed mail follow, by the difference only', async () => {
  const f = folder();
  const [a, b, c, d] = [f.add(), f.add(), f.add(), f.add()];
  cache.upsertItems('home', [a, b, c, d].map(f.item)); // the whole listing, and the mark it leaves
  cache.setMeta('sync:home:inbox', JSON.stringify((await f.client.changesIn('inbox', { mark: null })).mark));

  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { read: 0, flagged: 0, gone: 0, added: 0 });
  assert.equal(f.asked.length, 0, 'nothing changed: nothing is asked beyond where the folder stands');

  f.set(a, { seen: true });
  f.set(b, { flagged: true });
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { read: 1, flagged: 1, gone: 0, added: 0 });
  assert.equal(JSON.parse(cache.getMeta('sync:home:inbox')).modseq, String(f.modseq), 'the mark moved on to where the folder stands now');
  assert.deepEqual(state(), { [a]: 'read', [b]: 'unread flagged', [c]: 'unread', [d]: 'unread' });
  assert.deepEqual(f.asked.pop(), { from: a, flags: 'changed', since: '104', uids: false }, 'only what changed since the counter, among what the cache holds, and no list of numbers');

  f.remove(c); // archived in another client
  const e = f.add({ seen: true }); // and one came while nothing was looking
  const old = f.add(); // and one "arrived" that is older than the cache keeps: a mail moved back in from long ago
  const itemOf = f.item;
  f.item = (uid) => (uid === old ? { ...itemOf(uid), received: new Date(Date.now() - 90 * 86400e3).toISOString() } : itemOf(uid));
  const got = await syncFolder(mc, f.client, 'home', 'inbox');
  assert.deepEqual(got, { read: 0, flagged: 0, gone: 1, added: 1 });
  assert.deepEqual(got.items.map((i) => i.id), [itemOf(e).id], 'what it added is handed on, for its body to be fetched');
  assert.equal(f.asked.pop().from, a, 'asked from the lowest message held, not from the first of the mailbox');
  const mark = JSON.parse(cache.getMeta('sync:home:inbox'));
  assert.deepEqual([mark.next, mark.exists], [f.next, f.messages.size], 'the mark holds where the numbers stand now');
  assert.deepEqual(state(), { [a]: 'read', [b]: 'unread flagged', [d]: 'unread', [e]: 'read' });

  f.set(a, { seen: false });
  f.set(a, { seen: true }); // changed and changed back: the counter moved, the cache did not have to
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { read: 0, flagged: 0, gone: 0, added: 0 });
});

test('what came since the mark is asked about even when the checks cached the newest of it', async () => {
  for (const id of cache.idsOf('home')) cache.removeMessage(id);
  const f = folder();
  cache.setMeta('sync:home:inbox', JSON.stringify((await f.client.changesIn('inbox', { mark: null })).mark)); // an empty inbox, known
  const uids = Array.from({ length: 40 }, () => f.add());
  cache.upsertItems('home', uids.slice(-25).map(f.item)); // the check listed the newest 25
  assert.equal((await syncFolder(mc, f.client, 'home', 'inbox')).added, 15);
  assert.equal(cache.idsOf('home').length, 40);
});

test('every missed arrival is added before the mark moves on, however many', async () => {
  for (const id of cache.idsOf('home')) cache.removeMessage(id);
  const f = folder();
  const first = f.add();
  cache.upsertItems('home', [f.item(first)]);
  cache.setMeta('sync:home:inbox', JSON.stringify((await f.client.changesIn('inbox', { mark: null })).mark));
  for (let i = 0; i < 450; i++) f.add();
  assert.equal((await syncFolder(mc, f.client, 'home', 'inbox')).added, 450);
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { read: 0, flagged: 0, gone: 0, added: 0 });
  assert.equal(cache.idsOf('home').length, 451);
});

test('rows of an earlier generation of the mailbox are not taken for its messages', async () => {
  for (const id of cache.idsOf('home')) cache.removeMessage(id);
  const f = folder();
  const a = f.add();
  cache.upsertItems('home', [f.item(a), { ...f.item(a), id: 'home:INBOX/6/1' }]); // the same number, in a mailbox since rebuilt
  cache.setMeta('sync:home:inbox', JSON.stringify((await f.client.changesIn('inbox', { mark: null })).mark));
  f.remove(a);
  assert.equal((await syncFolder(mc, f.client, 'home', 'inbox')).gone, 1);
  assert.deepEqual(cache.idsOf('home'), ['home:INBOX/6/1'], 'only the row of this generation went');
});

test('a rebuilt mailbox is no difference to take', async () => {
  const f = folder();
  f.add();
  cache.setMeta('sync:home:inbox', JSON.stringify({ path: 'INBOX', validity: '6', next: 9, exists: 3, modseq: '50' }));
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { reset: true });
});

test('a server without a change counter: flags only when all are asked for, removals whenever the count moved', async () => {
  for (const id of cache.idsOf('home')) cache.removeMessage(id);
  const f = folder({ counter: false });
  const [a, b] = [f.add(), f.add()];
  cache.upsertItems('home', [a, b].map(f.item));
  cache.setMeta('sync:home:inbox', JSON.stringify((await f.client.changesIn('inbox', { mark: null })).mark));
  f.set(a, { seen: true });
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { read: 0, flagged: 0, gone: 0, added: 0 }, 'between two full looks, flags are not asked for');
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox', { allFlags: true }), { read: 1, flagged: 0, gone: 0, added: 0 });
  f.remove(b);
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'inbox'), { read: 0, flagged: 0, gone: 1, added: 0 });
});

test('sent mail: new messages are noted for their thread, gone ones forgotten, flags left alone', async () => {
  const f = folder({ path: 'Sent' });
  const [a, b] = [f.add(), f.add()];
  cache.noteSent('home', [a, b].map(f.item));
  cache.setMeta('sync:home:sent', JSON.stringify((await f.client.changesIn('sent', { mark: null })).mark));
  f.set(a, { seen: true });
  const c = f.add();
  f.remove(b);
  assert.deepEqual(await syncFolder(mc, f.client, 'home', 'sent'), { read: 0, flagged: 0, gone: 1, added: 1 });
  assert.deepEqual(cache.idsOf('home', 'sent').map((id) => Number(id.split('/').pop())).sort(), [a, c]);
  assert.equal(f.asked.pop().flags, false);
});

// --- the watcher, with sync: true ---------------------------------------------------

const PROVIDERS = {
  ews: { provider: 'ews', host: 'https://x', email: 'me@x' },
  imap: { provider: 'imap', email: 'me@x', imap: { host: '127.0.0.1' } }
};

/**
 * A mailcore with a real cache in a temporary folder, one account `work`, and a made-up server: an inbox and a Sent
 * folder (changesIn on IMAP only, as AccountClient), a listing for the checks the test sets, and a push stream whose
 * hooks the test calls. `gate(client)`, when set: what the next difference taken of the inbox waits for.
 */
function syncCore(t, provider) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-sync-watch-'));
  const core = createMailcore({ accounts: { work: { ...PROVIDERS[provider], calendar: { watch: false }, cache: {} } }, credentials, dataDir: dir, cacheKey: 'k'.repeat(64), state: memoryStore() });
  const watchers = []; // stopped before the folder goes, whatever the test's outcome
  t.after(() => { for (const w of watchers) w.stop(); core.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const inbox = folder({ account: 'work' });
  const sent = folder({ account: 'work', path: 'Sent' });
  const s = { core, inbox, sent, calls: [], closed: [], listing: () => [], gate: null, hooks: null, logged: [], uses: 0, made: [], newSince: async () => null };
  const newest = (f) => [...f.messages.keys()].sort((a, b) => b - a).map(f.item);
  const makeClient = () => {
    const c = {
      backend: { asWatcher() { s.calls.push(['asWatcher']); }, lookAgain() { s.calls.push(['lookAgain']); } },
      async newSince(from, o) { s.calls.push(['newSince', { from, ...o }]); return s.newSince(from, o); },
      async findInbox(o = {}) {
        s.calls.push(['findInbox', o]);
        // a whole listing (by its span) or a check's page
        return o.sinceIso ? newest(o.folder === 'sent' ? sent : inbox).slice(o.offset, o.offset + o.limit) : s.listing();
      },
      async getMessage(id, o) { s.calls.push(['getMessage', id]); if (s.bodyGate) { const g = s.bodyGate; s.bodyGate = null; await g(); } return { id, subject: 'x', body: 'b', bodyType: o.bodyType }; },
      async changesIn(which, o) {
        s.calls.push(['changesIn', which]);
        if (provider !== 'imap') return null;
        if (s.gate && which === 'inbox' && o.mark) { const g = s.gate; s.gate = null; await g(c); }
        return (which === 'sent' ? sent : inbox).client.changesIn(which, o);
      },
      async listByUids(which, uids) { return (which === 'sent' ? sent : inbox).client.listByUids(which, uids); },
      async close() { s.closed.push(c); c.onClose?.(); }
    };
    return c;
  };
  // an ordinary use (signed in for it), and a client of its own (what a kept connection is made of)
  core.withClient = async (name, fn) => { s.uses++; return fn(makeClient()); };
  core.client = async () => { const c = makeClient(); s.made.push(c); return c; };
  core.stream = async (name, hooks) => { s.hooks = hooks; return { start() {}, stop() {} }; };
  s.watch = async (o) => { const w = await core.watch({ log: (m) => s.logged.push(m), ...o }); watchers.push(w); return w; };
  s.count = (method, test = () => true) => s.calls.filter(([m, o]) => m === method && test(o)).length;
  return s;
}

/** Wait (real time) until `cond()` holds, two seconds at most. */
async function until(cond) {
  for (let i = 0; i < 200 && !cond(); i++) await tick(10);
  assert.ok(cond(), 'waited for in vain');
}
/** Let the promises of a pass run, with the timers mocked. */
const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };

test('sync, not IMAP: the cache is settled by whole listings a few seconds after the first check, then every 15 minutes; nothing after stop()', async (t) => {
  const s = syncCore(t, 'ews');
  const [a, b] = [s.inbox.add(), s.inbox.add()];
  s.sent.add();
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const w = await s.watch({ push: false, sync: true, pollSeconds: 3600 });
  t.after(() => w.stop());
  await w.start();
  const inboxListings = () => s.count('findInbox', (o) => o.sinceIso && !o.folder && !o.offset);
  const sentListings = () => s.count('findInbox', (o) => o.sinceIso && o.folder === 'sent' && !o.offset);
  t.mock.timers.tick(4999);
  await flush();
  assert.equal(inboxListings(), 0);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual([inboxListings(), sentListings()], [1, 1], 'inbox and sent listed, 5 s after the first check');
  assert.deepEqual(s.core.cache.idsOf('work').sort(), [a, b].map((u) => s.inbox.item(u).id).sort(), 'what the listing holds is cached');
  assert.equal(s.core.cache.idsOf('work', 'sent').length, 1, 'the sent thread noted');
  assert.equal(s.count('changesIn'), 0, 'no difference is taken where there is none to take');
  t.mock.timers.tick(15 * 60e3 - 5000 - 1);
  await flush();
  assert.equal(inboxListings(), 1);
  t.mock.timers.tick(1);
  await flush();
  assert.deepEqual([inboxListings(), sentListings()], [2, 2], 'again 15 minutes on');
  w.stop();
  t.mock.timers.tick(60 * 60e3);
  await flush();
  assert.deepEqual([inboxListings(), sentListings()], [2, 2], 'nothing after stop()');
});

test('sync, IMAP: the pass after a check says what it changed, fetches the bodies of mail it added, and is cut short by a push', { timeout: 5000 }, async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox, sent, core } = s;
  const [a, b, c] = [inbox.add(), inbox.add(), inbox.add()];
  sent.add();
  s.listing = () => [a, b, c].map(inbox.item);
  const told = [];
  const w = await s.watch({ sync: true, onBody: (account, m) => { told.push([account, m.id]); } });
  t.after(() => w.stop());
  const changes = [];
  const failures = [];
  w.on('mailchanged', (e) => changes.push(e));
  w.on('failure', (f) => failures.push(f));
  await w.start();
  // the first pass finds no mark: the whole listings are due, and run on their own, one after the other
  await until(() => core.cache.getMeta('sync:work:inbox') && core.cache.getMeta('sync:work:sent'));
  assert.ok(core.cache.getMeta('sync:work:inbox:whole'));
  assert.deepEqual(changes, [], 'a whole listing says nothing');

  // read, flagged and archived elsewhere, and a mail the check does not list
  s.listing = () => [];
  inbox.set(a, { seen: true });
  inbox.set(b, { flagged: true });
  inbox.remove(c);
  const d = inbox.add();
  await w.check('work');
  assert.deepEqual(changes, [{ account: 'work', read: 1, flagged: 1, gone: 1, added: 1 }]);
  assert.deepEqual(s.calls.filter(([m]) => m === 'getMessage').map(([, id]) => id), [inbox.item(d).id, inbox.item(d).id], 'its body fetched (text and HTML)');
  assert.deepEqual(told, [['work', inbox.item(d).id]]);
  assert.deepEqual(core.cache.idsOf('work').sort(), [a, b, d].map((u) => inbox.item(u).id).sort());

  // a push mid-pass: the pass's connection is let go, which ends it; not a failure, and a check follows
  changes.length = 0;
  const e = inbox.add();
  const reached = deferred();
  s.gate = (client) => new Promise((_, reject) => { client.onClose = () => reject(new Error('connection closed')); reached.resolve(); });
  const checks = s.count('findInbox', (o) => !o.sinceIso);
  const checked = w.check('work');
  await reached.promise;
  s.hooks.onNewMail('asked');
  await checked;
  assert.equal(s.closed.length, 1, 'the connection of the pass let go');
  assert.deepEqual(changes, [], 'the pass cut short wrote nothing');
  assert.deepEqual(failures, []);
  assert.ok(!s.logged.some((m) => /could not bring the cache in step/.test(m)), 'a pass cut short is not a failure');
  await until(() => changes.length);
  assert.ok(s.count('findInbox', (o) => !o.sinceIso) > checks + 1, 'a check followed');
  assert.deepEqual(changes, [{ account: 'work', read: 0, flagged: 0, gone: 0, added: 1 }], 'the difference taken again');
  assert.deepEqual(told.at(-1), ['work', inbox.item(e).id]);
  w.stop();
});

test('sync, IMAP: a watcher stopped during the pass writes nothing more and says nothing', async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox, core } = s;
  inbox.add();
  s.listing = () => [];
  const w = await s.watch({ push: false, sync: true });
  t.after(() => w.stop());
  const changes = [];
  w.on('mailchanged', (e) => changes.push(e));
  await w.start();
  await until(() => core.cache.getMeta('sync:work:inbox'));
  const mark = core.cache.getMeta('sync:work:inbox');
  inbox.add();
  const reached = deferred();
  const release = deferred();
  s.gate = () => { reached.resolve(); return release.promise; };
  const checked = w.check('work');
  await reached.promise;
  w.stop();
  release.resolve();
  await checked;
  assert.equal(core.cache.getMeta('sync:work:inbox'), mark, 'the mark did not move');
  assert.equal(core.cache.idsOf('work').length, 1, 'the new mail not added');
  assert.deepEqual(changes, []);
});

test('sync, IMAP: a watcher stopped while the check lists starts no pass', async (t) => {
  const s = syncCore(t, 'imap');
  s.inbox.add();
  const w = await s.watch({ push: false, sync: true });
  t.after(() => w.stop());
  await w.start();
  await until(() => s.core.cache.getMeta('sync:work:inbox'));
  const listed = deferred();
  const release = deferred();
  s.listing = () => { listed.resolve(); return release.promise.then(() => []); };
  const before = s.calls.length;
  const checked = w.check('work');
  await listed.promise;
  w.stop();
  release.resolve();
  await checked;
  await tick(20);
  assert.deepEqual(s.calls.slice(before).map(([m]) => m), ['findInbox'], 'no server call after the listing');
});

test('sync: drafts changes in a burst are one drafts event', async (t) => {
  const s = syncCore(t, 'ews');
  const w = await s.watch({ sync: true, pollSeconds: 3600 });
  t.after(() => w.stop());
  const heard = [];
  w.on('drafts', (e) => heard.push(e));
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await w.start();
  s.hooks.onDraftsChange();
  t.mock.timers.tick(1000);
  s.hooks.onDraftsChange();
  s.hooks.onDraftsChange();
  t.mock.timers.tick(1499);
  assert.deepEqual(heard, []);
  t.mock.timers.tick(1);
  assert.deepEqual(heard, [{ account: 'work' }]);
  s.hooks.onDraftsChange();
  w.stop();
  t.mock.timers.tick(2000);
  assert.deepEqual(heard, [{ account: 'work' }], 'nothing after stop()');
});

for (const provider of ['imap', 'ews']) {
  test(`without sync (the default): no pass, no whole listing, no drafts: ${provider}`, async (t) => {
    const s = syncCore(t, provider);
    const { inbox } = s;
    const a = inbox.add();
    s.listing = () => [a].map(inbox.item);
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
    const w = await s.watch({ pollSeconds: 3600 });
    t.after(() => w.stop());
    const changes = [];
    w.on('mailchanged', (e) => changes.push(e));
    await w.start();
    assert.equal(s.hooks.onDraftsChange, undefined, 'the stream is not asked for drafts changes');
    s.listing = () => [];
    inbox.set(a, { seen: true });
    inbox.add();
    await w.check('work');
    t.mock.timers.tick(20 * 60e3);
    await flush();
    assert.equal(s.count('changesIn'), 0);
    assert.equal(s.count('findInbox', (o) => o.sinceIso), 0);
    assert.deepEqual(changes, []);
    assert.equal(s.core.cache.idsOf('work').length, 1);
    w.stop();
  });
}

// --- the kept connection (keepConnection: true) ---------------------------------------

test('keepConnection: one connection for the checks, looked through anew at each', async (t) => {
  const s = syncCore(t, 'imap');
  s.listing = () => [s.inbox.item(s.inbox.add())];
  const w = await s.watch({ push: false, keepConnection: true });
  t.after(() => w.stop());
  await w.start();
  await w.check('work');
  await w.check('work');
  assert.equal(s.made.length, 1, 'one connection made');
  assert.equal(s.uses, 0, 'no ordinary sign-in');
  assert.equal(s.count('asWatcher'), 1);
  assert.equal(s.count('lookAgain'), 3);
  assert.equal(s.count('findInbox'), 3);
  w.stop();
  await flush();
  assert.deepEqual(s.closed, s.made, 'stop() lets it go');
});

test('keepConnection: a check past its deadline lets the connection go and is done the ordinary way; the next one keeps a new connection', async (t) => {
  const s = syncCore(t, 'imap');
  const a = s.inbox.add();
  let hang = false;
  s.listing = () => { if (hang) { hang = false; return new Promise(() => {}); } return [s.inbox.item(a)]; };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await s.watch({ push: false, keepConnection: true });
  t.after(() => w.stop());
  await w.start();
  hang = true;
  const checked = w.check('work');
  await flush();
  t.mock.timers.tick(19_999);
  await flush();
  assert.equal(s.uses, 0, 'still waiting');
  t.mock.timers.tick(1);
  await checked;
  assert.ok(s.logged.includes('[work] check on the kept connection failed (no answer in 20s): signing in again'));
  assert.deepEqual(s.closed, [s.made[0]], 'the dead connection let go');
  assert.equal(s.uses, 1, 'checked the ordinary way');
  await w.check('work');
  assert.equal(s.made.length, 2, 'a new connection kept');
  assert.equal(s.uses, 1);
});

test('keepConnection with sync: a pass past its deadline lets the connection go, and passes wait ten minutes while checks go on', async (t) => {
  const s = syncCore(t, 'imap');
  s.inbox.add();
  const w = await s.watch({ push: false, sync: true, keepConnection: true, pollSeconds: 3600 });
  t.after(() => w.stop());
  await w.start();
  await until(() => s.core.cache.getMeta('sync:work:inbox') && s.core.cache.getMeta('sync:work:sent'));
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  const differences = () => s.calls.filter(([m, which]) => m === 'changesIn' && which === 'inbox').length;
  s.gate = () => new Promise(() => {}); // the server stops answering the difference
  const checked = w.check('work');
  await flush();
  const asked = differences();
  t.mock.timers.tick(STEP_MS);
  await checked;
  assert.ok(s.logged.includes('[work] the cache was not brought in step (no answer in 30s): trying again in ten minutes'));
  assert.ok(s.closed.includes(s.made[0]), 'the connection let go');
  const listings = s.count('findInbox', (o) => !o.sinceIso);
  await w.check('work');
  t.mock.timers.tick(9 * 60e3);
  await w.check('work');
  assert.equal(s.count('findInbox', (o) => !o.sinceIso), listings + 2, 'the checks go on');
  assert.equal(differences(), asked, 'no pass for ten minutes');
  t.mock.timers.tick(60e3 + 1);
  await w.check('work');
  assert.equal(differences(), asked + 1, 'then passes again');
  w.stop();
});
const STEP_MS = 30_000;

test('keepConnection: a push that says where the new mail starts has the check fetch only that, whole: stored, told, announced, nothing dropped', async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox, core } = s;
  const a = inbox.add();
  s.listing = () => [inbox.item(a)];
  const told = [];
  const w = await s.watch({ keepConnection: true, onBody: (account, m) => { told.push([account, m.id]); } });
  t.after(() => w.stop());
  const heard = [];
  for (const e of ['fresh', 'mail']) w.on(e, ({ items }) => heard.push([e, items.map((i) => i.id)]));
  await w.start();
  const b = inbox.add();
  s.newSince = async () => [{ ...inbox.item(b), body: 'the text', html: '<p>the text</p>' }];
  const listings = s.count('findInbox');
  s.hooks.onNewMail('asked', b);
  await until(() => heard.length === 2);
  assert.deepEqual(s.calls.filter(([m]) => m === 'newSince').map(([, o]) => o), [{ from: b, bodies: true }]);
  assert.equal(s.count('findInbox'), listings, 'no listing of the page');
  assert.equal(s.count('getMessage'), 0, 'no body asked for apart');
  assert.deepEqual(heard, [['fresh', [inbox.item(b).id]], ['mail', [inbox.item(b).id]]]);
  assert.deepEqual(told, [['work', inbox.item(b).id]]);
  const stored = core.cache.getCached(inbox.item(b).id, { bodyType: 'HTML' });
  assert.equal(stored.body, '<p>the text</p>');
  assert.deepEqual(core.cache.idsOf('work').sort(), [a, b].map((u) => inbox.item(u).id).sort(), 'nothing dropped');
  assert.ok(s.logged.includes('[work] [stream] new mail (asked)'));
  assert.ok(s.logged.some((m) => /^\[work\] 1 new, ready .* \(fetched whole in \d+ ms\)$/.test(m)));
  // the starting point is used once
  await w.check('work');
  assert.equal(s.count('newSince'), 1);
  w.stop();
});

test('keepConnection: newSince failing: the check is done the ordinary way, by the page', async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox } = s;
  const a = inbox.add();
  s.listing = () => [inbox.item(a)];
  const w = await s.watch({ keepConnection: true });
  t.after(() => w.stop());
  const mail = [];
  w.on('mail', ({ items }) => mail.push(...items.map((i) => i.id)));
  await w.start();
  const b = inbox.add();
  s.listing = () => [inbox.item(b), inbox.item(a)];
  s.newSince = async () => { throw new Error('connection reset'); };
  s.hooks.onNewMail('asked', b);
  await until(() => mail.length);
  assert.deepEqual(mail, [inbox.item(b).id]);
  assert.equal(s.uses, 1, 'the ordinary way');
  assert.ok(s.logged.includes('[work] check on the kept connection failed (connection reset): signing in again'));
  w.stop();
});

test('keepConnection: a push during a check is not lost: the next check fetches from where it said', async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox } = s;
  const a = inbox.add();
  s.listing = () => [inbox.item(a)];
  const w = await s.watch({ keepConnection: true });
  t.after(() => w.stop());
  await w.start();
  const listed = deferred();
  const release = deferred();
  s.listing = () => { listed.resolve(); return release.promise.then(() => [inbox.item(a)]); };
  const checked = w.check('work');
  await listed.promise;
  const b = inbox.add();
  s.newSince = async () => [inbox.item(b)];
  s.hooks.onNewMail('asked', b);
  release.resolve();
  await checked;
  await until(() => s.count('newSince'));
  assert.deepEqual(s.calls.find(([m]) => m === 'newSince')[1].from, b);
  w.stop();
});

test('keepConnection: stop() during a check on the kept connection: let go, the deadline ends with it, nothing written or reconnected', { timeout: 5000 }, async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox, core } = s;
  const a = inbox.add();
  s.listing = () => [inbox.item(a)];
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const w = await s.watch({ push: false, keepConnection: true });
  t.after(() => w.stop());
  const failures = [];
  w.on('failure', (f) => failures.push(f));
  await w.start();
  const release = deferred();
  const b = inbox.add();
  s.listing = () => release.promise.then(() => [inbox.item(b), inbox.item(a)]);
  const checked = w.check('work');
  await flush();
  w.stop();
  await checked; // (the deadline ended with stop(): the check does not wait 20 s)
  assert.deepEqual(s.closed, [s.made[0]], 'the kept connection let go');
  release.resolve();
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(s.made.length, 1, 'no new connection');
  assert.equal(s.uses, 0, 'no ordinary check either');
  assert.deepEqual(core.cache.idsOf('work'), [inbox.item(a).id], 'nothing written');
  assert.deepEqual(failures, []);
  assert.ok(!s.logged.some((m) => /kept connection failed/.test(m)));
});

test('without keepConnection (the default): no kept connection, and a push with a starting point still lists the page', async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox } = s;
  const a = inbox.add();
  s.listing = () => [inbox.item(a)];
  const w = await s.watch({});
  t.after(() => w.stop());
  await w.start();
  const b = inbox.add();
  s.listing = () => [inbox.item(b), inbox.item(a)];
  const listings = s.count('findInbox');
  s.hooks.onNewMail('asked', b);
  await until(() => s.count('findInbox') > listings);
  await w.check('work');
  assert.equal(s.made.length, 0);
  assert.equal(s.count('newSince'), 0);
  assert.equal(s.count('lookAgain'), 0);
  assert.ok(s.uses >= 3);
  assert.ok(!s.logged.some((m) => /\[stream\] new mail|ready .* after arrival/.test(m)), 'the log as before');
  w.stop();
});

test('keepConnection: stop() while a text body is fetched: the HTML is not asked for, on a connection let go', async (t) => {
  const s = syncCore(t, 'imap');
  const { inbox } = s;
  const a = inbox.add();
  s.listing = () => [inbox.item(a)];
  const w = await s.watch({ push: false, keepConnection: true });
  t.after(() => w.stop());
  await w.start();
  const b = inbox.add();
  s.listing = () => [inbox.item(b), inbox.item(a)];
  const asked = deferred();
  const release = deferred();
  s.bodyGate = () => { asked.resolve(); return release.promise; };
  const checked = w.check('work');
  await asked.promise;
  const calls = s.calls.length;
  w.stop();
  release.resolve();
  await checked;
  await flush();
  assert.deepEqual(s.calls.slice(calls), [], 'no further call on the client');
  assert.deepEqual(s.closed, [s.made[0]], 'the kept connection let go');
});

test('a cache that cannot be opened at start is not turned off: the first check after it writes, the pass runs, the prune timer is on', async (t) => {
  const s = syncCore(t, 'imap');
  const { core, inbox } = s;
  const [a, b] = [inbox.add(), inbox.add()];
  s.listing = () => [b, a].map(inbox.item);
  // the cache file is there (made before), but locked a moment at start
  core.cache.openCache({ create: true });
  core.cache.closeCache();
  const real = core.cache.openCache;
  let opens = 0;
  core.cache.openCache = (o) => { if (++opens === 1) throw new Error('database is locked'); return real(o); };
  const w = await s.watch({ push: false, sync: true, pollSeconds: 3600 });
  t.after(() => w.stop());
  await w.start();
  assert.ok(s.logged.some((m) => /cache not ready at start.*database is locked/.test(m)));
  assert.ok(!s.logged.some((m) => /cache disabled/.test(m)));
  assert.deepEqual(core.cache.idsOf('work').sort(), [a, b].map((u) => inbox.item(u).id).sort(), 'the first check cached what it listed');
  assert.ok(s.count('changesIn') > 0, 'the sync pass ran after the check');
  assert.ok(w.timers.some((/** @type {any} */ x) => x._idleTimeout === 6 * 3600e3), 'the six-hourly prune timer is on');
  w.stop();
});
