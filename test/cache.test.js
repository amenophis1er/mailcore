// The encrypted cache (src/cache.js) as an app grew it: the HTML a mail
// does or does not have, flags, sent threads, differences applied, people.
// Each test gets a throwaway data directory and key.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMailcore, memoryStore } from '../src/index.js';

const ACCOUNTS = { home: { provider: 'imap', email: 'me@home.invalid', imap: { host: '127.0.0.1' }, cache: { days: 30 } } };
const noCreds = { getPassword: async () => ({ password: 'secret' }) };

function cacheFor(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-cache-'));
  const state = memoryStore();
  const mc = createMailcore({ accounts: ACCOUNTS, credentials: noCreds, dataDir: dir, cacheKey: 'k'.repeat(64), state });
  t.after(() => { mc.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  let n = 0;
  const mail = (extra = {}) => {
    const item = { id: `home:INBOX/7/${++n}`, account: 'home', subject: `mail ${n}`, fromName: 'Ann', fromEmail: 'ann@example.com', received: new Date(Date.now() - 3600e3).toISOString(), isRead: false, isFlagged: false, conversationId: `T${n}`, messageId: `<${n}@x>`, ...extra };
    mc.cache.upsertItems('home', [item]);
    return item;
  };
  return { mc, cache: mc.cache, state, mail };
}

const shape = (m) => m && { bodyType: m.bodyType, body: m.body };

test('a mail whose text alone was read is not an answer for its HTML', (t) => {
  const { cache, mail } = cacheFor(t);
  const m = mail();
  assert.equal(cache.getCached(m.id, { bodyType: 'HTML' }), null); // no body yet
  cache.upsertBody('home', m, { text: 'Your code is 123456', html: null }); // read as text: whether it has HTML is not known
  assert.equal(cache.getCached(m.id, { bodyType: 'Text' }).body, 'Your code is 123456');
  assert.equal(cache.getCached(m.id, { bodyType: 'HTML' }), null); // so the server is asked, and the HTML shown
  cache.upsertBody('home', m, { text: 'Your code is 123456', html: '<p>Your code is <b>123456</b></p>' });
  assert.deepEqual(shape(cache.getCached(m.id, { bodyType: 'HTML' })), { bodyType: 'HTML', body: '<p>Your code is <b>123456</b></p>' });
  cache.upsertBody('home', m, { text: 'Your code is 123456', html: null }); // read as text again: the HTML stays
  assert.equal(cache.getCached(m.id, { bodyType: 'HTML' }).bodyType, 'HTML');
});

test('a mail known to have no HTML answers with its text', (t) => {
  const { cache, mail } = cacheFor(t);
  const m = mail();
  cache.upsertBody('home', m, { text: 'plain words', html: '' });
  assert.deepEqual(shape(cache.getCached(m.id, { bodyType: 'HTML' })), { bodyType: 'Text', body: 'plain words' });
  assert.equal(cache.getCached(m.id, { bodyType: 'Text' }).body, 'plain words');
});

test('a body for a message with no inbox row makes no row', (t) => {
  const { cache } = cacheFor(t);
  cache.upsertItems('home', []); // the database exists
  cache.upsertBody('home', { id: 'home:Sent/1/1', subject: 'mine', received: new Date().toISOString() }, { text: 'x' });
  assert.equal(cache.getCached('home:Sent/1/1'), null);
  assert.deepEqual(cache.idsOf('home'), []);
});

test('flagged mail only: the cache keeps the flagged rows, and never answers such a listing itself', (t) => {
  const { cache, state, mail } = cacheFor(t);
  const a = mail(); const b = mail();
  const report = {};
  cache.upsertItems('home', [{ ...a, isFlagged: true }, b], report);
  assert.equal(report.changed, 1);
  assert.deepEqual(cache.findCached(['home'], { flaggedOnly: true }).map((i) => i.id), [a.id]);
  assert.equal(cache.findCached(['home'], { flaggedOnly: true })[0].isFlagged, true);
  state.save({ lastPollAt: Date.now() });
  assert.equal(cache.cacheUsable(['home']), true);
  assert.equal(cache.cacheUsable(['home'], { flaggedOnly: true }), false); // older flagged mail is only on the server
  // a listing that does not say whether a mail is flagged leaves what is known
  cache.upsertItems('home', [{ ...a, isFlagged: undefined }]);
  assert.equal(cache.findCached(['home'], { flaggedOnly: true }).length, 1);
});

test('differences applied: read and flag state, messages gone; dropUnlisted and reconcile', (t) => {
  const { cache, mail } = cacheFor(t);
  const a = mail(); const b = mail(); const c = mail();
  assert.deepEqual(cache.applyChanges({ flags: [{ id: a.id, isRead: true, isFlagged: false }, { id: b.id, isRead: false, isFlagged: true }], gone: [c.id] }), { read: 1, flagged: 1, gone: 1 });
  assert.deepEqual(cache.idsOf('home').sort(), [a.id, b.id].sort());
  assert.equal(cache.dropUnlisted('home', [a], new Date(Date.now() - 86400e3).toISOString()), 1);
  assert.deepEqual(cache.idsOf('home'), [a.id]);
  const d = { ...b, id: 'home:INBOX/7/99' };
  assert.deepEqual(cache.reconcile('home', [d], new Date(Date.now() - 86400e3).toISOString()), { added: 1, removed: 1 });
  assert.deepEqual(cache.idsOf('home'), [d.id]);
  cache.setMeta('sync:home:inbox', '{"next":5}');
  assert.equal(cache.getMeta('sync:home:inbox'), '{"next":5}');
  assert.equal(cache.getMeta('nothing'), null);
});

test('sent threads count toward a thread, once per message', (t) => {
  const { cache, mail } = cacheFor(t);
  const a = mail({ conversationId: 'TX', messageId: '<a@x>' });
  const sent = [
    { id: 'home:Sent/1/1', conversationId: 'TX', messageId: '<s1@x>', received: new Date().toISOString() },
    { id: 'home:Sent/1/2', conversationId: 'TX', messageId: '<a@x>', received: new Date().toISOString() }, // mail to myself: also in the inbox
    { id: 'home:Sent/1/3', conversationId: '', received: new Date().toISOString() } // no thread id: skipped
  ];
  assert.deepEqual(cache.noteSent('home', sent), { added: 2, removed: 0 });
  assert.equal(cache.threadCounts([a]).get('home|TX'), 2);
  assert.deepEqual(cache.noteSent('home', [sent[0]], new Date(Date.now() - 86400e3).toISOString()), { added: 0, removed: 1 });
  assert.deepEqual(cache.idsOf('home', 'sent'), ['home:Sent/1/1']);
});

test('snippets and people come from what is cached', (t) => {
  const { mc, cache, mail } = cacheFor(t);
  const a = mail({ fromName: 'Ann Lee', fromEmail: 'ann@example.com' });
  mail({ fromName: 'Robot', fromEmail: 'no-reply@example.com' });
  cache.upsertBody('home', { ...a, to: [{ name: 'Bob', email: 'bob@example.com' }], cc: [] }, { text: '<p>Hello [https://x.example/track] there</p>', html: null });
  assert.equal(cache.snippets([a.id]).get(a.id), 'Hello there');
  assert.deepEqual(cache.texts([a.id]).get(a.id), '<p>Hello [https://x.example/track] there</p>');
  const people = mc.people('');
  assert.deepEqual(people.map((p) => p.email), ['ann@example.com', 'bob@example.com']);
  assert.deepEqual(mc.people('bo').map((p) => p.email), ['bob@example.com']);
  assert.equal(people[0].last, a.received, 'when they last wrote');
  assert.equal(people[1].last, a.received, 'when they were last written to');
});

test('Reply-To is kept with the body, an empty one too', (t) => {
  const { cache, mail } = cacheFor(t);
  const m = mail();
  cache.upsertBody('home', { ...m, to: [], cc: [], replyTo: [{ name: 'Ann at home', email: 'ann@home.example' }] }, { text: 'hi', html: '' });
  assert.deepEqual(cache.getCached(m.id).replyTo, [{ name: 'Ann at home', email: 'ann@home.example' }]);
  const none = mail();
  cache.upsertBody('home', { ...none, to: [], cc: [] }, { text: 'hi', html: '' });
  assert.deepEqual(cache.getCached(none.id).replyTo, []);
  assert.equal(cache.getCached(none.id, { stale: true }).body, 'hi');
});

test('findCached withAny: mail from, to or copied to any of the addresses; an underscore or a percent in an address is itself', (t) => {
  const { cache, mail } = cacheFor(t);
  const from = mail({ fromEmail: 'first_last@example.org', fromName: 'First Last' });
  const near = mail({ fromEmail: 'firstXlast@example.org', fromName: 'Near Miss' }); // (what "_" would also match, were it a wildcard)
  const to = mail({ fromEmail: 'boss@example.org', displayTo: 'first_last@example.org' });
  const cc = mail({ fromEmail: '100%real@example.org' });
  mail({ fromEmail: 'someone@else.example' });
  const ids = (opts) => cache.findCached(['home'], opts).map((i) => i.id).sort();
  assert.deepEqual(ids({ withAny: ['first_last@example.org'] }), [from.id, to.id].sort());
  assert.deepEqual(ids({ withAny: ['first_last@example.org', '100%real@example.org'] }), [from.id, to.id, cc.id].sort());
  assert.deepEqual(ids({ senderContains: 'first_last' }), [from.id]);
  assert.deepEqual(ids({ senderContains: 'firstXlast' }), [near.id]);
  assert.deepEqual(ids({ withAny: [] }).length, 5);
  // with toContains too: both hold
  assert.deepEqual(ids({ withAny: ['boss@example.org'], toContains: 'first_last@example.org' }), [to.id]);
});


test('prune drops mail older than the days kept, but not what the checks still list: a check would only put it back', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T12:00:00Z') });
  const hours = (n) => t.mock.timers.tick(n * 3600e3);
  const ago = (days) => new Date(Date.now() - days * 86400e3).toISOString();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-cache-'));
  const accounts = {
    quiet: { provider: 'imap', email: 'me@quiet.invalid', imap: { host: '127.0.0.1' }, cache: { days: 30 } },
    busy: { provider: 'imap', email: 'me@busy.invalid', imap: { host: '127.0.0.1' }, cache: { days: 30 } },
    off: { provider: 'imap', email: 'me@off.invalid', imap: { host: '127.0.0.1' }, cache: { enabled: false } }
  };
  const mc = createMailcore({ accounts, credentials: noCreds, dataDir: dir, cacheKey: 'k'.repeat(64), state: memoryStore() });
  t.after(() => { mc.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const { cache } = mc;
  const item = (account, n, received) => ({ id: `${account}:INBOX/7/${n}`, account, subject: `mail ${n}`, fromName: 'Ann', fromEmail: 'ann@example.com', received, isRead: false, conversationId: `T${n}`, messageId: `<${account}.${n}@x>` });
  const held = (account) => cache.idsOf(account, 'messages').sort();
  const ids = (items) => items.map((i) => i.id).sort();

  // a quiet inbox: one recent mail, and four older than the thirty days kept. The first look lists all five (the
  // backfill); the checks after it list the newest three only. One of those is dated older than a mail the checks
  // do not list (put back in the inbox lately: an IMAP listing is by arrival, not by date).
  const recent = item('quiet', 5, ago(1));
  const back = item('quiet', 4, ago(300));
  const old = [item('quiet', 3, ago(40)), item('quiet', 2, ago(50)), item('quiet', 1, ago(60))];
  const page = [recent, back, old[0]];
  cache.upsertItems('quiet', [...page, old[1], old[2]]);
  // a busy one, whose mail of the same age is not kept on the quiet one's account, nor the other way round
  const stale = item('busy', 1, ago(45));
  cache.upsertItems('busy', [stale, item('busy', 2, ago(1))]);
  // an account whose cache was switched off since: what it left is not kept
  cache.upsertItems('off', [item('off', 1, ago(1))]);

  hours(6);
  cache.upsertItems('quiet', page); // (the checks, since)
  cache.upsertItems('busy', [item('busy', 2, ago(1)), item('busy', 3, ago(0))]);
  assert.equal(cache.prune(), 4); // quiet: the two the checks no longer list; busy: its old one; off: its row
  assert.deepEqual(held('quiet'), ids(page));
  assert.deepEqual(held('busy'), ['busy:INBOX/7/2', 'busy:INBOX/7/3']);
  assert.deepEqual(held('off'), []);
  // nothing is new to the next check, and the next prune finds nothing
  assert.deepEqual(cache.upsertItems('quiet', page), []);
  assert.equal(cache.prune(), 0);

  // the mail put back is archived again in another mail app: the checks list the other two, and it goes
  hours(6);
  cache.upsertItems('quiet', [recent, old[0]]);
  assert.equal(cache.prune(), 1);
  assert.deepEqual(held('quiet'), ids([recent, old[0]]));

  // the watcher stopped for a week: at its start, before any check, nothing it would put back is dropped
  hours(7 * 24);
  assert.equal(cache.prune(), 0);
  assert.deepEqual(held('quiet'), ids([recent, old[0]]));
  // nor when the inbox was listed a moment before the last sync (a check that fetched only the new mail came after)
  cache.upsertItems('quiet', [recent, old[0]]);
  t.mock.timers.tick(5 * 60e3);
  cache.upsertItems('quiet', [item('quiet', 6, ago(0))]);
  assert.equal(cache.prune(), 0);
});
