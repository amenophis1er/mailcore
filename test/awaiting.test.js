import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSubject, askedSomething, unquoted, snippet, groupThreads, looksBulk } from '../src/index.js';

test('normalizeSubject strips reply/forward prefixes in several languages', () => {
  assert.equal(normalizeSubject('RE: Fwd: TR:  Budget   2027'), 'budget 2027');
  assert.equal(normalizeSubject('AW: WG: Hallo'), 'hallo');
});

test('unquoted drops the quoted thread and signature', () => {
  const t = 'Can you send it?\n\nOn Tue, Oct 20, 2026 at 9:00 Bob wrote:\n> earlier';
  assert.equal(unquoted(t), 'Can you send it?');
  assert.equal(unquoted('Hi\n-- \nAnn'), 'Hi');
  assert.equal(unquoted('Merci\nDe : Paul <p@x.fr>\nold'), 'Merci');
});

test('askedSomething looks only above the quote', () => {
  assert.equal(askedSomething('Could you review this'), true);
  assert.equal(askedSomething('Merci de valider'), true);
  assert.equal(askedSomething('Thanks, done.\n\nOn Mon, Bob wrote:\n> can you do it?'), false);
  // a question ends a sentence; French sets a space before the mark; marks pile up, quotes close it
  for (const q of ['Hello, how are you doing?', 'Tu viens demain ?', 'He asked "are we done?" and left.', 'Are you coming??', 'Is this correct?!', 'Are you coming?”', 'Ready? Then go.',
    'Tu as vu https://example.com/doc ?', 'Le marche\u0301?', '15 % ?', 'Really...?', 'Any news?🙂', '*Are we on?*']) {
    assert.equal(askedSomething(q), true, q);
  }
  // a link's "?" is part of its address, however the body carries it
  for (const n of [
    'See the details about this purchase https://example.com/a?id=42&x=1',
    'American Express Logo [https://cdn.example.com/logo.png?v=3] Today is your due date.',
    'Open <https://example.com/track?u=1> or www.example.com/?q=1 now.',
    'Files are at ftp://example.com/urgent/please and mailto:help@example.com?subject=x',
    'Stray marks: ? ?? ---?', 'a?b and x?y=1'
  ]) assert.equal(askedSomething(n), false, n);
  // but the one that ends a sentence about a link is a question
  assert.equal(askedSomething('Is this the right site: https://example.com?'), true);
  assert.equal(askedSomething('Did you see https://example.com/page?'), true);
  // the words of a notice are not a request; the words of a request are, wrapped or not
  for (const n of ['Payment reminder. Please do not reply to this message. Please visit our site.', 'Please note that your statement is ready. Please see below.', 'Relance recouvrement amiable',
    'Please verify your identity.', 'Please use the code 123456.', 'Please try again later.', 'Merci de votre confiance.', 'Merci de votre commande.']) {
    assert.equal(askedSomething(n), false, n);
  }
  for (const y of ['Please confirm.', 'Please\nsend the file', 'Please bring the keys', 'A reply, please.', 'Remind me to book the room', 'Je vous relance au sujet du devis', 'Just following up on the invoice', 'Could\nyou look at it',
    'Please keep me posted', 'Please don’t forget to send me the file', 'Please see my questions and answer them', 'Please seek approval first', 'Just a gentle reminder about the numbers', 'Friendly reminder: I still need them',
    'Petite relance concernant ma demande', 'Relance : devis en attente', 'Je me permets de vous relancer', 'Merci de valider', 'Merci de me rappeler']) {
    assert.equal(askedSomething(y), true, y);
  }
  // a body of unclosed brackets is read in the time its length takes
  const started = Date.now();
  assert.equal(askedSomething('[a://'.repeat(20000)), false);
  // and so is a link followed by a run of marks, or a body of megabytes
  askedSomething('http://a' + '?'.repeat(200000) + 'x');
  askedSomething('http://a' + '?.'.repeat(100000) + 'x');
  askedSomething('word '.repeat(2_000_000));
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

test('snippet is one line, bounded', () => {
  assert.equal(snippet('a\n\nb  c', 200), 'a b c');
  assert.equal(snippet('x'.repeat(300), 10), 'x'.repeat(9) + '…');
});

test('looksBulk: header flag, sender patterns, unsubscribe footers', () => {
  assert.equal(looksBulk({ isBulk: true, fromEmail: 'ann@x.org' }), true);
  assert.equal(looksBulk({ fromEmail: 'no-reply@shop.example' }), true);
  assert.equal(looksBulk({ fromEmail: 'ann@news.example.com' }), true);
  assert.equal(looksBulk({ fromEmail: 'ann@x.org', bodyText: 'Click here to unsubscribe' }), true);
  assert.equal(looksBulk({ fromEmail: 'ann@x.org', bodyText: 'See you tomorrow' }), false);
});

test('groupThreads: conversation id, then the In-Reply-To chain, then the subject', () => {
  const m = (o) => ({ received: '2026-10-20T10:00:00Z', ...o });
  const msgs = [
    m({ id: '1', conversationId: 'C', subject: 'A' }),
    m({ id: '2', conversationId: 'C', subject: 'Re: A', received: '2026-10-21T10:00:00Z' }),
    m({ id: '3', messageId: '<r@x>', subject: 'Plan' }),
    m({ id: '4', messageId: '<s@x>', inReplyTo: '<r@x>', subject: 'Re: Plan', received: '2026-10-22T10:00:00Z' }),
    m({ id: '5', subject: 'Lunch' }),
    m({ id: '6', subject: 'RE: lunch', received: '2026-10-23T10:00:00Z' })
  ];
  const threads = [...groupThreads(msgs).values()].map((l) => l.map((x) => x.id));
  assert.deepEqual(threads.sort(), [['1', '2'], ['3', '4'], ['5', '6']]);
});

const at = (h) => new Date(Date.UTC(2026, 10, 10, h)).toISOString();

test('my answer to a mail older than the window, and the answer to mine: one thread', () => {
  // <bob1> is not here (older than the window); mine answers it, and Bob's answers mine
  const mine = { id: 's1', subject: 'Re: Contract', messageId: '<me2@x>', inReplyTo: '<bob1@x>', received: at(9), fromMe: true };
  const bob = { id: 'i1', subject: 'Re: Contract', messageId: '<bob3@x>', inReplyTo: '<me2@x>', received: at(11), fromMe: false };
  for (const order of [[bob, mine], [mine, bob]]) {
    const threads = [...groupThreads(order).values()];
    assert.equal(threads.length, 1);
    assert.deepEqual(threads[0].map((m) => m.id), ['s1', 'i1']); // oldest first: the last is Bob's, so nobody waits on Bob
  }
});

test('the server\'s own thread id wins; unrelated mail with the same subject stays apart only without one', () => {
  const a = { id: 'a', subject: 'Hello', conversationId: 'T1', received: at(1) };
  const b = { id: 'b', subject: 'Re: Hello', conversationId: 'T1', received: at(2) };
  const c = { id: 'c', subject: 'Hello', conversationId: 'T2', received: at(3) };
  const threads = [...groupThreads([a, b, c]).values()].map((l) => l.map((m) => m.id));
  assert.deepEqual(threads.sort(), [['a', 'b'], ['c']]);
});
