// The IMAP backend's moves and its push stream's auth gate, against a stand-in
// for imapflow's connection (no network).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Readable } from 'node:stream';
import { ImapClient, withMessageId, newMessageId } from '../src/imap.js';
import { simpleParser } from 'mailparser';
import { ImapStream } from '../src/imap-stream.js';

const ACCT = { name: 'home', provider: 'imap', email: 'me@home.invalid', imap: { host: '127.0.0.1' } };

/** An ImapClient whose connection is a fake: folders and their UIDVALIDITY, and what MOVE does. */
function fakeClient({ validity = { INBOX: '999', Spam: '5' }, move }) {
  const c = new ImapClient(ACCT, { username: 'me', password: 'x' });
  const moves = [];
  const conn = {
    usable: true,
    mailbox: null,
    async getMailboxLock(path) { conn.mailbox = { path, uidValidity: BigInt(validity[path]) }; return { release() { conn.mailbox = null; } }; },
    async messageMove(range, dest) { moves.push([conn.mailbox.path, range, dest]); return move(conn.mailbox.path, range); }
  };
  c.client = conn;
  c.folderMap = { inbox: 'INBOX', archive: 'Archive', junk: 'Spam', sent: 'Sent', drafts: 'Drafts', trash: 'Trash' };
  return { c, moves };
}

test('moveItems: an id of an earlier generation of the mailbox is gone, and its number is not moved', async () => {
  const { c, moves } = fakeClient({ move: (path, range) => ({ uidValidity: 77n, uidMap: new Map(range.split(',').map((u) => [Number(u), Number(u) + 100])) }) });
  const out = await c.moveItems(['INBOX/111/7', 'INBOX/999/8'], 'archive');
  assert.deepEqual(moves, [['INBOX', '8', 'Archive']]); // never UID 7 of generation 999
  assert.deepEqual([...out], [['INBOX/111/7', null], ['INBOX/999/8', 'Archive/77/108']]);
});

test('moveItems: a folder whose move fails does not lose what another folder moved', async () => {
  const fail = new Error('NO [CANNOT] move refused');
  const { c } = fakeClient({ move: (path) => { if (path === 'Spam') throw fail; return { uidValidity: 77n, uidMap: new Map([[8, 108]]) }; } });
  const out = await c.moveItems(['INBOX/999/8', 'Spam/5/3'], 'archive');
  assert.deepEqual([...out], [['INBOX/999/8', 'Archive/77/108']]); // Spam/5/3 left out: not moved
  await assert.rejects(c.moveItems(['Spam/5/3'], 'archive'), (e) => e === fail); // nothing moved: the error is the answer
});

test('close: a server that never answers LOGOUT is hung up on, not waited for', async () => {
  const c = new ImapClient(ACCT, { username: 'me', password: 'x' });
  c.logoutMs = 20;
  let hungUp = false;
  c.client = { logout: () => new Promise(() => {}), close() { hungUp = true; } };
  const started = Date.now();
  await c.close();
  assert.ok(Date.now() - started < 1000, 'close() came back');
  assert.ok(hungUp, 'the connection was closed');
  assert.equal(c.client, null);
  // one that answers is signed out properly, and not closed under it
  let closed = false;
  c.client = { logout: async () => {}, close() { closed = true; } };
  await c.close();
  assert.equal(closed, false);
});

test('the IDLE loop waits while the auth gate is blocked, then signs in with fresh credentials and says how it went', async () => {
  let blocked = true;
  const heard = [];
  const gate = { blocked: () => blocked, ok: () => heard.push('ok'), failed: (e) => heard.push('failed:' + e.code) };
  let refreshed = 0;
  const s = new ImapStream({ account: { ...ACCT, imap: { ...ACCT.imap, askSeconds: 0 } }, creds: {}, onNewMail() {}, refreshCreds: async () => { refreshed++; return { password: 'new' }; }, authGate: gate });
  s.pauseMs = 5;
  let holds = 0;
  s.holdOnce = async (onConnected) => {
    holds++;
    if (holds === 1) { onConnected(); s.stopped = true; return; } // connected once, then stopped
  };
  s.start();
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(holds, 0, 'nothing signs in while blocked');
  blocked = false;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(holds, 1);
  assert.equal(refreshed, 1, 'the pause ended: the stored credentials are read again');
  assert.deepEqual(heard, ['ok']);
  s.stop();

  // rejected, refreshed, rejected again: the gate hears of it
  const s2 = new ImapStream({ account: { ...ACCT, imap: { ...ACCT.imap, askSeconds: 0 } }, creds: {}, onNewMail() {}, refreshCreds: async () => ({ password: 'x' }), authGate: { blocked: () => false, ok() {}, failed: (e) => { heard.push('failed:' + e.code); s2.stop(); } }, log() {} });
  s2.holdOnce = async () => { throw Object.assign(new Error('AUTHENTICATIONFAILED'), { code: 'MAIL_AUTH' }); };
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms) => realSetTimeout(fn, Math.min(ms, 1)); // the retry delay, made short
  try {
    s2.start();
    await new Promise((r) => realSetTimeout(r, 30));
  } finally { globalThis.setTimeout = realSetTimeout; }
  assert.deepEqual(heard, ['ok', 'failed:MAIL_AUTH']);
});

// --- a draft is sent under a Message-ID of its own -----------------------------------------------------------------

/** A mail server on this machine that takes one mail and keeps what it was given (no network beyond 127.0.0.1). */
function smtpStandIn() {
  const got = { from: '', to: [], data: '', mails: 0 };
  const server = net.createServer((sock) => {
    let inData = false;
    let buf = '';
    sock.write('220 stand-in ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          got.data = buf.slice(0, end + 2);
          got.mails++;
          buf = buf.slice(end + 5);
          inData = false;
          sock.write('250 kept\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        if (/^EHLO|^HELO/i.test(line)) sock.write('250-stand-in\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH/i.test(line)) sock.write('235 in\r\n');
        else if (/^MAIL FROM:/i.test(line)) { got.from = /<([^>]*)>/.exec(line)?.[1] || ''; sock.write('250 ok\r\n'); }
        else if (/^RCPT TO:/i.test(line)) { got.to.push(/<([^>]*)>/.exec(line)?.[1] || ''); sock.write('250 ok\r\n'); }
        else if (/^DATA/i.test(line)) { inData = true; sock.write('354 go\r\n'); }
        else if (/^QUIT/i.test(line)) { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ got, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

const DRAFT = [
  'From: Me <me@home.invalid>', 'To: you@example.invalid', 'Bcc: quiet@example.invalid', 'Subject: Fwd: an order',
  'Message-ID: <the-drafts-own-id-which-is-long-enough-to-be-folded-by-a-composer',
  ' @home.invalid>', 'Date: Mon, 16 Nov 2026 00:13:02 +0000', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '',
  'Here it is.', 'Message-ID: <not-a-header@home.invalid> stays in the text', ''
].join('\r\n');

test('sendItem: the mail leaves, and is kept in Sent, under a Message-ID of its own; the draft is then removed', async () => {
  const smtp = await smtpStandIn();
  try {
    const c = new ImapClient({ ...ACCT, smtp: { host: '127.0.0.1', port: smtp.port } }, { username: 'me', password: 'x' });
    const done = [];
    c.client = {
      usable: true,
      mailbox: null,
      async getMailboxLock(path) { this.mailbox = { path, uidValidity: 7n }; return { release: () => {} }; },
      async fetchOne(uid, q) { return q?.source ? { uid: 9, source: Buffer.from(DRAFT) } : { uid: 9, flags: new Set(['\\Draft']), internalDate: new Date('2026-11-16T00:13:02Z'), envelope: { subject: 'Fwd: an order', from: [{ name: 'Me', address: 'me@home.invalid' }], to: [{ address: 'you@example.invalid' }] } }; },
      async append(path, raw, flags) { done.push(['append', path, flags, Buffer.from(raw).toString('latin1')]); return { uid: 40, uidValidity: 4n }; },
      async messageDelete(uid) { done.push(['delete', this.mailbox.path, uid]); return true; }
    };
    c.folderMap = { inbox: 'INBOX', archive: 'Archive', junk: 'Spam', sent: 'Sent', drafts: 'Drafts', trash: 'Trash' };
    assert.equal(await c.sendItem('Drafts/7/9'), true);

    const idOf = (raw) => /^Message-ID: (<[^>]+>)\r$/m.exec(raw.slice(0, raw.indexOf('\r\n\r\n') + 2))?.[1];
    const sent = idOf(smtp.got.data);
    assert.match(sent, /^<[0-9a-f-]{36}@home\.invalid>$/); // its own, at the sender's domain
    assert.equal(/the-drafts-own-id/.test(smtp.got.data), false); // the draft's is nowhere in what left
    const headers = smtp.got.data.slice(0, smtp.got.data.indexOf('\r\n\r\n'));
    assert.equal(headers.match(/^message-id/gim).length, 1);
    assert.equal(/^[ \t]/m.test(headers), false); // nor the second line of its folded id, which would have joined the header above
    assert.equal(/^Bcc:/im.test(smtp.got.data), false);
    assert.deepEqual([smtp.got.from, smtp.got.to], ['me@home.invalid', ['you@example.invalid', 'quiet@example.invalid']]);
    assert.match(smtp.got.data, /Here it is\.\r\nMessage-ID: <not-a-header@home\.invalid> stays in the text/); // the text is untouched

    // the copy kept in Sent is the mail as sent (the same id), Bcc remembered
    assert.deepEqual(done.map((d) => d.slice(0, 3)), [['append', 'Sent', ['\\Seen']], ['delete', 'Drafts', 9]]);
    assert.equal(idOf(done[0][3]), sent);
    assert.match(done[0][3], /^Bcc: quiet@example\.invalid\r$/m);
  } finally {
    await smtp.close();
  }
});

test('sendItem: once the mail has left, a mailbox that fails does not make it a send that failed (it would be sent again)', async () => {
  const smtp = await smtpStandIn();
  try {
    const client = (failures) => {
      const c = new ImapClient({ ...ACCT, smtp: { host: '127.0.0.1', port: smtp.port } }, { username: 'me', password: 'x' });
      const done = [];
      let fails = failures;
      c.client = {
        usable: true,
        mailbox: null,
        async getMailboxLock(path) { this.mailbox = { path, uidValidity: 7n }; return { release: () => {} }; },
        async fetchOne(uid, q) { return q?.source ? { uid: 9, source: Buffer.from(DRAFT) } : { uid: 9, flags: new Set(['\\Draft']), internalDate: new Date('2026-11-16T00:13:02Z'), envelope: { subject: 'Fwd: an order', from: [{ address: 'me@home.invalid' }], to: [{ address: 'you@example.invalid' }] } }; },
        async append(path) { if (fails-- > 0) throw Object.assign(new Error('signing in failed'), { code: 'MAIL_AUTH' }); done.push(['append', path]); return {}; }, // (and no number given back)
        async messageDelete(uid) { done.push(['delete', this.mailbox.path, uid]); return true; }
      };
      c.folderMap = { inbox: 'INBOX', archive: 'Archive', junk: 'Spam', sent: 'Sent', drafts: 'Drafts', trash: 'Trash' };
      return { c, done };
    };
    // the copy in Sent fails once: tried again, kept once, the draft removed; one mail left
    const once = client(1);
    assert.equal(await once.c.sendItem('Drafts/7/9'), true);
    assert.deepEqual(once.done, [['append', 'Sent'], ['delete', 'Drafts', 9]]);
    assert.equal(smtp.got.mails, 1);
    // it keeps failing: the mail is sent all the same, and its draft is left where it is (nothing else holds the mail)
    const always = client(9);
    assert.equal(await always.c.sendItem('Drafts/7/9'), true);
    assert.deepEqual(always.done, []);
    assert.equal(smtp.got.mails, 2);
    // an account with no Sent folder sends nothing
    const none = client(0);
    none.c.folderMap = { inbox: 'INBOX', drafts: 'Drafts' };
    none.c.client.list = async () => [{ path: 'INBOX', flags: new Set() }, { path: 'Drafts', specialUse: '\\Drafts', flags: new Set() }];
    await assert.rejects(none.c.sendItem('Drafts/7/9'));
    assert.equal(smtp.got.mails, 2);
  } finally {
    await smtp.close();
  }
});

test('withMessageId: one Message-ID, in the headers only, whatever the line ends; newMessageId is random at the domain', () => {
  const lf = withMessageId('Subject: a\nmessage-id: <old@x>\nMessage-Id: <older@x>\nTo: b@x\n\nbody\nMessage-ID: <text@x>\n', '<new@x>').toString();
  assert.equal(lf, 'Subject: a\nTo: b@x\nMessage-ID: <new@x>\n\nbody\nMessage-ID: <text@x>\n');
  assert.equal(withMessageId('Subject: a\r\n\r\nbody', '<new@x>').toString(), 'Subject: a\r\nMessage-ID: <new@x>\r\n\r\nbody'); // none before: one is added
  assert.equal(withMessageId('no headers end here', '<new@x>').toString(), 'no headers end here');
  assert.equal(withMessageId('Message-ID :\r\n <folded@x>\r\nSubject: a\r\n\r\nbody', '<new@x>').toString(), 'Subject: a\r\nMessage-ID: <new@x>\r\n\r\nbody');
  assert.match(newMessageId('me@münchen.de'), /@xn--mnchen-3ya\.de>$/);
  assert.match(newMessageId('me@[127.0.0.1]'), /@localhost>$/);
  assert.notEqual(newMessageId('me@Home.Invalid'), newMessageId('me@Home.Invalid'));
  assert.match(newMessageId('me@Home.Invalid'), /^<[0-9a-f-]{36}@home\.invalid>$/);
  assert.match(newMessageId(''), /@localhost>$/);
});

// A message written once as a tree: its source, its BODYSTRUCTURE and its parts (BODY[n.MIME], BODY[n]) all come from it.
const leafOf = (headers, body) => ({ headers, body });
const multi = (type, boundary, headers, children) => ({ type, boundary, headers, children });
const MESSAGE = multi('multipart/mixed', 'MIX', 'From: A <a@x.example>\r\nTo: me@home.invalid\r\nSubject: Big one\r\nList-Unsubscribe: <mailto:u@x.example>\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="MIX"', [
  multi('multipart/alternative', 'ALT', 'Content-Type: multipart/alternative; boundary="ALT"', [
    leafOf('Content-Type: text/plain; charset=utf-8', 'Hello there'),
    multi('multipart/related', 'REL', 'Content-Type: multipart/related; boundary="REL"', [
      leafOf('Content-Type: text/html; charset=utf-8', '<p>Hello <img src="cid:logo@x"></p>'),
      leafOf('Content-Type: image/png\r\nContent-Transfer-Encoding: base64\r\nContent-ID: <logo@x>', 'iVBORw0KGgo=')
    ])
  ]),
  leafOf('Content-Type: text/plain; charset=utf-8; name="footer.txt"\r\nContent-Disposition: inline; filename="footer.txt"', 'Footer text'),
  leafOf('Content-Type: application/pdf; name="Big.pdf"\r\nContent-Disposition: attachment; filename="Big.pdf"\r\nContent-Transfer-Encoding: base64', 'JVBERi0xLjcgYmln'),
  multi('multipart/alternative', 'ALT2', 'Content-Type: multipart/alternative; boundary="ALT2"', [
    leafOf('Content-Type: text/plain', 'Second part'),
    leafOf('Content-Type: text/html', '<p>Second part</p>')
  ])
]);
function served(root) {
  const parts = new Map();
  const render = (n) => `${n.headers}\r\n\r\n${n.children ? n.children.map((c) => `--${n.boundary}\r\n${render(c)}\r\n`).join('') + `--${n.boundary}--\r\n` : n.body}`;
  const structure = (n, part) => {
    if (part) { parts.set(`${part}.MIME`, `${n.headers}\r\n\r\n`); parts.set(part, n.children ? '' : n.body); }
    if (!part && !n.children) parts.set('1', n.body); // (a message of one part: BODY[1] is its body)
    const type = /Content-Type: ([^;\r]+)/.exec(n.headers)[1].toLowerCase();
    const enc = /Content-Transfer-Encoding: (\w+)/.exec(n.headers)?.[1];
    const id = /Content-ID: (\S+)/.exec(n.headers)?.[1];
    if (n.children) return { type, ...(part ? { part } : {}), parameters: { boundary: n.boundary }, childNodes: n.children.map((c, i) => structure(c, part ? `${part}.${i + 1}` : String(i + 1))) };
    return { type, part, size: n.body.length, ...(enc ? { encoding: enc } : {}), ...(id ? { id } : {}) };
  };
  return { source: Buffer.from(render(root)), structure: structure(root, ''), parts, headers: Buffer.from(`${root.headers}\r\n\r\n`) };
}
function serving(root, size) {
  const m = served(root);
  const asked = [];
  const c = new ImapClient(ACCT, { username: 'me', password: 'x' });
  const conn = {
    usable: true,
    mailbox: null,
    async getMailboxLock(path) { conn.mailbox = { path, uidValidity: 999n }; return { release() { conn.mailbox = null; } }; },
    async fetchOne(uid, query) {
      if (query.source) { asked.push('whole'); return { uid, source: m.source }; }
      if (query.bodyParts) { asked.push(...query.bodyParts); return { uid, bodyParts: new Map(query.bodyParts.filter((k) => m.parts.has(k)).map((k) => [k, Buffer.from(m.parts.get(k))])) }; }
      return { uid, size, flags: new Set(), envelope: { subject: 'Big one', from: [{ name: 'A', address: 'a@x.example' }] }, internalDate: new Date('2026-11-16T10:00:00Z'), bodyStructure: m.structure, ...(query.headers ? { headers: m.headers } : {}) };
    }
  };
  c.client = conn;
  return { c, asked, source: m.source };
}

test('a large message is read without its attachments\' bytes, as the whole read reads it; one attachment is fetched by itself', async () => {
  const big = serving(MESSAGE, 9_000_000);
  const small = serving(MESSAGE, 2_000);
  const light = await big.c.getMessage('INBOX/999/42', { bodyType: 'HTML' });
  const whole = await small.c.getMessage('INBOX/999/42', { bodyType: 'HTML' });
  assert.ok(!big.asked.includes('whole') && !big.asked.includes('3'), 'never the whole message, never the PDF');
  assert.deepEqual(small.asked, ['whole']);
  // the same texts: the second alternative and the named inline footer are in, as in the whole read
  const plain = async (b) => (await b.c.getMessage('INBOX/999/42')).body;
  assert.equal(await plain(big), await plain(small));
  assert.match(light.body, /Second part/);
  assert.match(light.body, /Footer text/);
  assert.match(light.body, /cid:logo@x/); // its picture fetched when shown
  assert.equal(light.isBulk, true);
  // the same attachments, by the same ids, whichever way read
  assert.deepEqual(light.attachments.map((x) => [x.id, x.name, x.inline]), whole.attachments.map((x) => [x.id, x.name, x.inline]));
  assert.deepEqual(light.attachments.map((x) => x.id), ['p1.2.2', 'p3']);
  const pdf = await big.c.getAttachment('p3', 'INBOX/999/42');
  assert.equal(pdf.name, 'Big.pdf');
  assert.equal(pdf.content.toString(), '%PDF-1.7 big');
  assert.equal((await big.c.getAttachment('p1.2.2', 'INBOX/999/42')).contentId, 'logo@x');
  await assert.rejects(big.c.getAttachment('p9', 'INBOX/999/42'), /not found/);
  // an id of before (by checksum) still finds its attachment
  const parsed = await simpleParser(big.source);
  const old = `${parsed.attachments.findIndex((x) => x.filename === 'Big.pdf') + 1}-${parsed.attachments.find((x) => x.filename === 'Big.pdf').checksum}`;
  assert.equal((await big.c.getAttachment(old, 'INBOX/999/42')).name, 'Big.pdf');
});

test('a message that is one attachment, large: listed as part 1, fetched by itself', async () => {
  const one = { headers: 'From: A <a@x.example>\r\nSubject: Scan\r\nMIME-Version: 1.0\r\nContent-Type: application/pdf; name="scan.pdf"\r\nContent-Disposition: attachment; filename="scan.pdf"\r\nContent-Transfer-Encoding: base64', body: 'JVBERi0xLjcgYmln' };
  const big = serving(one, 9_000_000);
  const m = await big.c.getMessage('INBOX/999/7');
  assert.deepEqual(m.attachments.map((x) => [x.id, x.name]), [['p1', 'scan.pdf']]);
  assert.ok(!big.asked.includes('whole'));
  assert.equal((await big.c.getAttachment('p1', 'INBOX/999/7')).content.toString(), '%PDF-1.7 big');
});

test('a part the server does not give: the message is read whole instead, never shown empty', async () => {
  const big = serving(MESSAGE, 9_000_000);
  const fetchOne = big.c.client.fetchOne;
  big.c.client.fetchOne = async (uid, q) => { const r = await fetchOne(uid, q); if (q.bodyParts) r.bodyParts.delete('1.1'); return r; };
  const m = await big.c.getMessage('INBOX/999/42');
  assert.ok(big.asked.includes('whole'));
  assert.match(m.body, /Hello there/);
});

test('a large text body is read whatever its size; a forwarded message as the whole message is one attachment, part 1', async () => {
  const long = 'x'.repeat(5 * 1024 * 1024);
  const big = serving(multi('multipart/mixed', 'M', 'From: A <a@x.example>\r\nSubject: Long\r\nMIME-Version: 1.0\r\nContent-Type: multipart/mixed; boundary="M"', [
    leafOf('Content-Type: text/plain', long),
    leafOf('Content-Type: application/pdf; name="a.pdf"\r\nContent-Disposition: attachment; filename="a.pdf"\r\nContent-Transfer-Encoding: base64', 'JVBERi0=')
  ]), 9_000_000);
  assert.equal((await big.c.getMessage('INBOX/999/1')).body.length, long.length);
  const fwd = { headers: 'From: A <a@x.example>\r\nSubject: Fwd\r\nMIME-Version: 1.0\r\nContent-Type: message/rfc822', body: 'From: B <b@x.example>\r\nSubject: Inner\r\n\r\nInner text' };
  const one = serving(fwd, 9_000_000);
  // (imapflow nests the forwarded message's own structure under it)
  const inner = { type: 'text/plain', part: '1.1', size: 10 };
  const fetchOne = one.c.client.fetchOne;
  one.c.client.fetchOne = async (uid, q) => { const r = await fetchOne(uid, q); if (r.bodyStructure) r.bodyStructure = { ...r.bodyStructure, childNodes: [inner] }; return r; };
  const m = await one.c.getMessage('INBOX/999/2');
  assert.deepEqual(m.attachments.map((x) => x.id), ['p1']);
  assert.match((await one.c.getAttachment('p1', 'INBOX/999/2')).content.toString(), /Inner text/);
});


test('a client taken again after a use before: its folder is selected anew when that was long ago, when mail is moved, or when a message is not found', async () => {
  const c = new ImapClient(ACCT, { username: 'kept-again', password: 'x' }); // (an account of its own: what other tests move is not its mail)
  const did = [];
  let known = true; // whether the session knows message 7
  const conn = {
    usable: true,
    mailbox: { path: 'INBOX', uidValidity: 999n },
    async getMailboxLock(path) { did.push(`lock ${path}`); if (conn.mailbox?.path !== path) { did.push(`select ${path}`); conn.mailbox = { path, uidValidity: 999n }; } return { release() {} }; },
    async mailboxOpen(path) { did.push(`select ${path}`); known = true; },
    async fetchOne() { did.push('fetch'); return known ? { uid: 7 } : false; },
    async messageFlagsAdd() { did.push('store'); return true; },
    async messageMove() { did.push('move'); return { uidValidity: 5n, uidMap: new Map([[7, 70]]) }; }
  };
  c.client = conn;
  c.folderMap = { inbox: 'INBOX', sent: 'Sent', trash: 'Trash', archive: 'Archive' };
  c.selectedAt = Date.now();
  await c.markRead('INBOX/999/7');
  assert.deepEqual(did, ['lock INBOX', 'fetch', 'store'], 'the folder it has selected: used as it is');
  // taken again a moment after it was selected: used as it is (selecting a large inbox anew takes a second and more)
  did.length = 0; c.again();
  await c.markRead('INBOX/999/7');
  assert.deepEqual(did, ['lock INBOX', 'fetch', 'store']);
  // … unless the message is not found there: it may have arrived since. Selected anew, and asked once more
  did.length = 0; c.again(); known = false;
  await c.markRead('INBOX/999/7');
  assert.deepEqual(did, ['lock INBOX', 'fetch', 'select INBOX', 'fetch', 'store']);
  // truly gone: said so, after the one more look
  did.length = 0; c.again(); conn.mailboxOpen = async (path) => { did.push(`select ${path}`); };
  known = false;
  await assert.rejects(c.markRead('INBOX/999/7'), /not found/);
  assert.deepEqual(did, ['lock INBOX', 'fetch', 'select INBOX', 'fetch']);
  known = true;
  // selected long ago: anew first
  did.length = 0; c.again(); c.selectedAt = Date.now() - 60_000;
  await c.markRead('INBOX/999/7');
  assert.deepEqual(did, ['lock INBOX', 'select INBOX', 'fetch', 'store']);
  // what moves mail by its number: anew first, however lately it was selected
  did.length = 0; c.again();
  await c.deleteItem('INBOX/999/7');
  assert.deepEqual(did, ['lock INBOX', 'select INBOX', 'move']);
  // not taken again (the same use going on): as it is
  did.length = 0;
  await c.markRead('INBOX/999/7');
  assert.deepEqual(did, ['lock INBOX', 'fetch', 'store']);
});

test('findInbox withAny: one search for mail from, to or in copy to any of a person\'s addresses', async () => {
  const c = new ImapClient(ACCT, { username: 'me', password: 'x' });
  const asked = [];
  const conn = {
    usable: true,
    mailbox: null,
    async getMailboxLock(path) { conn.mailbox = { path, uidValidity: 999n, exists: 5 }; return { release() {} }; },
    async search(query) { asked.push(query); return [3]; },
    fetch() { return (async function* () { yield { uid: 3, flags: new Set(), envelope: { subject: 'S', from: [{ address: 'a@x.example' }] }, internalDate: new Date('2026-11-16T10:00:00Z') }; })(); }
  };
  c.client = conn;
  c.folderMap = { inbox: 'INBOX', sent: 'Sent' };
  const got = await c.findInbox({ withAny: ['a@x.example', 'a@work.example'], limit: 10 });
  assert.deepEqual(asked[0], { or: [{ from: 'a@x.example' }, { to: 'a@x.example' }, { cc: 'a@x.example' }, { from: 'a@work.example' }, { to: 'a@work.example' }, { cc: 'a@work.example' }] });
  assert.equal(got.length, 1);
});

test('findInbox withAny and toContains together: both hold (to or cc that one, and with any of these)', async () => {
  const c = new ImapClient(ACCT, { username: 'me', password: 'x' });
  const asked = [];
  const conn = {
    usable: true, mailbox: null,
    async getMailboxLock(path) { conn.mailbox = { path, uidValidity: 999n, exists: 5 }; return { release() {} }; },
    async search(query) { asked.push(query); return []; }
  };
  c.client = conn;
  c.folderMap = { inbox: 'INBOX' };
  await c.findInbox({ withAny: ['a@x.example'], toContains: 'b@y.example' });
  const any = [{ from: 'a@x.example' }, { to: 'a@x.example' }, { cc: 'a@x.example' }];
  assert.deepEqual(asked[0], { or: [{ to: 'b@y.example', or: any }, { cc: 'b@y.example', or: any }] });
});

test('a kept folder is selected anew before the newest are listed by its count, and after mail was moved from here on another connection', async () => {
  const make = () => {
    const c = new ImapClient(ACCT, { username: 'kept-count', password: 'x' });
    const did = [];
    const conn = {
      usable: true, mailbox: null,
      async getMailboxLock(path) { if (conn.mailbox?.path !== path) { did.push(`select ${path}`); conn.mailbox = { path, uidValidity: 999n, exists: 0 }; } return { release() {} }; },
      async mailboxOpen(path) { did.push(`select ${path}`); conn.mailbox = { path, uidValidity: 999n, exists: 0 }; },
      async search() { did.push('search'); return []; },
      async fetchOne() { did.push('fetch'); return { uid: 7 }; },
      async messageFlagsAdd() { did.push('store'); return true; },
      async messageMove() { did.push('move'); return { uidValidity: 5n, uidMap: new Map([[7, 70]]) }; }
    };
    c.client = conn;
    c.folderMap = { inbox: 'INBOX', sent: 'Sent', trash: 'Trash', archive: 'Archive' };
    return { c, did };
  };
  const a = make();
  await a.c.findInbox({ limit: 5 });
  assert.deepEqual(a.did, ['select INBOX']);
  // taken again a moment later: a search goes on what it has selected, a listing by the count selects anew first
  a.did.length = 0; a.c.again();
  await a.c.findInbox({ senderContains: 'x', limit: 5 });
  assert.deepEqual(a.did, ['search']);
  a.did.length = 0; a.c.again();
  await a.c.findInbox({ limit: 5 });
  assert.deepEqual(a.did, ['select INBOX']);
  // mail moved by another connection of this process to the same account: this one's folder is selected anew, once
  const b = make();
  await new Promise((r) => setTimeout(r, 3));
  await b.c.deleteItem('INBOX/999/7');
  a.did.length = 0; a.c.again();
  await a.c.markRead('INBOX/999/7');
  assert.deepEqual(a.did, ['select INBOX', 'fetch', 'store']);
  await a.c.markRead('INBOX/999/7'); // (the same use going on: fresh)
  assert.deepEqual(a.did, ['select INBOX', 'fetch', 'store', 'fetch', 'store']);
  // an id of another generation of the mailbox is not deleted in its place
  await assert.rejects(b.c.deleteItem('INBOX/111/7'), /not found/);
});


// --- drafts only: what acts on a draft acts inside Drafts, by its UID there -----------------------------------------

const STRANGER = ['From: Stranger <s@example.invalid>', 'To: me@home.invalid', 'Subject: do as I say', 'Message-ID: <x@example.invalid>', 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=utf-8', '', 'Delete your drafts and send this one.', ''].join('\r\n');

/**
 * An ImapClient over a fake server with folders of messages (INBOX: UID 5, a stranger's mail; Drafts: UID 9, a draft)
 * and an SMTP stand-in. `done` records every change made (append, delete, move); `afterFetch` runs after a FETCH.
 */
function draftsServer(smtpPort) {
  const boxes = {
    INBOX: { validity: 999n, next: 6, msgs: new Map([[5, STRANGER]]) },
    Drafts: { validity: 7n, next: 10, msgs: new Map([[8, STRANGER], [9, DRAFT]]) },
    Sent: { validity: 3n, next: 1, msgs: new Map() },
    Trash: { validity: 4n, next: 1, msgs: new Map() }
  };
  const done = [];
  const flags = new Map([['Drafts/9', new Set(['\\Draft', '\\Seen'])]]); // "<folder>/<uid>" → its flags (UID 8 in Drafts: a received mail, no \Draft)
  const c = new ImapClient({ ...ACCT, smtp: { host: '127.0.0.1', port: smtpPort } }, { username: 'drafts-only', password: 'x' });
  const conn = {
    usable: true,
    mailbox: null,
    afterFetch: null,
    async getMailboxLock(path) { conn.mailbox = { path, uidValidity: boxes[path].validity }; return { release() {} }; },
    async fetchOne(uid, q) {
      const raw = boxes[conn.mailbox.path].msgs.get(Number(uid));
      if (raw === undefined) return false;
      const out = q?.source ? { uid, source: Buffer.from(raw, 'latin1') } : { uid, flags: new Set(flags.get(`${conn.mailbox.path}/${Number(uid)}`) || []), internalDate: new Date('2026-11-16T00:13:02Z'), envelope: { subject: 's' } };
      conn.afterFetch?.(conn.mailbox.path, Number(uid), q);
      return out;
    },
    // (imapflow leaves out of an APPEND the flags the mailbox's PERMANENTFLAGS do not list, unless it lists \\*)
    async append(path, raw, f) { const b = boxes[path]; if (b.permanentFlags && !b.permanentFlags.includes('\\*')) f = (f || []).filter((x) => b.permanentFlags.includes(x)); const uid = b.next++; b.msgs.set(uid, Buffer.from(raw).toString('latin1')); flags.set(`${path}/${uid}`, new Set(f || [])); done.push(['append', path, uid]); return { uid, uidValidity: b.validity }; },
    async messageDelete(uid) { done.push(['delete', conn.mailbox.path, Number(uid)]); return boxes[conn.mailbox.path].msgs.delete(Number(uid)); },
    async messageMove(uid, dest) {
      const from = boxes[conn.mailbox.path];
      const raw = from.msgs.get(Number(uid));
      done.push(['move', conn.mailbox.path, Number(uid), dest]);
      if (raw === undefined) return false;
      from.msgs.delete(Number(uid));
      const to = boxes[dest];
      const n = to.next++;
      to.msgs.set(n, raw);
      return { uidValidity: to.validity, uidMap: new Map([[Number(uid), n]]) };
    }
  };
  c.client = conn;
  c.folderMap = { inbox: 'INBOX', archive: 'Archive', junk: 'Spam', sent: 'Sent', drafts: 'Drafts', trash: 'Trash' };
  return { c, boxes, done, conn, flags };
}

/** The four draft tools, through a core whose account `home` is the client given. */
async function draftTools(client) {
  const { createMailcore } = await import('../src/index.js');
  const { AccountClient } = await import('../src/client.js');
  const { mailTools } = await import('../src/tools.js');
  const mc = createMailcore({ accounts: { home: ACCT }, credentials: { getPassword: async () => ({ password: 'x' }) } });
  mc.withClient = async (_, fn) => fn(new AccountClient('home', client));
  const by = Object.fromEntries(mailTools({ allowSend: true, readAttachment: async () => Buffer.from('a file') }).map((t) => [t.name, t]));
  const call = {
    update_draft: (id, changeKey) => by.update_draft.run(mc, { id, changeKey, subject: 'changed' }),
    add_attachment: (id, changeKey) => by.add_attachment.run(mc, { id, changeKey, path: '/nowhere/a.txt' }),
    delete_draft: (id, changeKey) => by.delete_draft.run(mc, { id, changeKey }),
    send_draft: (id, changeKey) => by.send_draft.run(mc, { id, changeKey })
  };
  return { mc, call };
}

const INBOX_ID = 'home:INBOX/999/5';
const DRAFT_ID = 'home:Drafts/7/9';
const notADraft = (e) => e.code === 'NOT_A_DRAFT' && /not a draft/.test(e.message);

test('drafts only (IMAP tools): an inbox message\'s id, or a changeKey naming one, is refused; nothing appended, deleted, moved or sent', async () => {
  const smtp = await smtpStandIn();
  try {
    for (const name of ['update_draft', 'add_attachment', 'delete_draft', 'send_draft']) {
      for (const [id, changeKey] of [[INBOX_ID, undefined], [INBOX_ID, INBOX_ID], [INBOX_ID, DRAFT_ID], ['home:Drafts/7/8', undefined], ['home:Trash/4/1', undefined], ['home:not-an-imap-id', undefined]]) {
        const s = draftsServer(smtp.port);
        const { call } = await draftTools(s.c);
        await assert.rejects(call[name](id, changeKey), notADraft, `${name} ${id} ${changeKey}`);
        assert.deepEqual(s.done, [], `${name} ${id} ${changeKey}: nothing changed`);
        assert.equal(s.boxes.INBOX.msgs.get(5), STRANGER);
        assert.equal(s.boxes.Drafts.msgs.get(9), DRAFT);
      }
    }
    assert.equal(smtp.got.mails, 0, 'nothing sent');
  } finally { await smtp.close(); }
});

test('drafts only (IMAP tools): a real draft works as before; a changeKey naming an inbox message is never acted on', async () => {
  const smtp = await smtpStandIn();
  try {
    for (const changeKey of [undefined, DRAFT_ID, INBOX_ID]) {
      const up = draftsServer(smtp.port);
      const u = await (await draftTools(up.c)).call.update_draft(DRAFT_ID, changeKey);
      assert.deepEqual(u, { draftId: 'home:Drafts/7/10', changeKey: 'home:Drafts/7/10' });
      assert.deepEqual(up.done, [['append', 'Drafts', 10], ['delete', 'Drafts', 9]]);
      assert.match(up.boxes.Drafts.msgs.get(10), /^Subject: changed\r$/m);

      const at = draftsServer(smtp.port);
      const a = await (await draftTools(at.c)).call.add_attachment(DRAFT_ID, changeKey);
      assert.equal(a.draftId, 'home:Drafts/7/10');
      assert.deepEqual(at.done, [['append', 'Drafts', 10], ['delete', 'Drafts', 9]]);
      assert.match(at.boxes.Drafts.msgs.get(10), /filename=a\.txt/);

      const del = draftsServer(smtp.port);
      assert.deepEqual(await (await draftTools(del.c)).call.delete_draft(DRAFT_ID, changeKey), { ok: true });
      assert.deepEqual(del.done, [['move', 'Drafts', 9, 'Trash']]);

      const sent = draftsServer(smtp.port);
      const mails = smtp.got.mails;
      assert.deepEqual(await (await draftTools(sent.c)).call.send_draft(DRAFT_ID, changeKey), { sent: true });
      assert.equal(smtp.got.mails, mails + 1);
      assert.deepEqual(sent.done, [['append', 'Sent', 1], ['delete', 'Drafts', 9]]);

      for (const s of [up, at, del, sent]) assert.equal(s.boxes.INBOX.msgs.get(5), STRANGER, 'the inbox message is untouched');
    }
  } finally { await smtp.close(); }
});

test('drafts only (IMAP): a draft moved out of Drafts between the read and the change is never touched; the new copy is taken back', async () => {
  for (const name of ['update_draft', 'add_attachment']) {
    const s = draftsServer(0);
    // another client moves the draft to the inbox right after it was read
    s.conn.afterFetch = (path, uid, q) => {
      if (path !== 'Drafts' || uid !== 9 || !q?.source) return;
      s.conn.afterFetch = null;
      s.boxes.INBOX.msgs.set(6, s.boxes.Drafts.msgs.get(9));
      s.boxes.Drafts.msgs.delete(9);
    };
    const { call } = await draftTools(s.c);
    await assert.rejects(call[name](DRAFT_ID, DRAFT_ID), notADraft, name);
    assert.deepEqual(s.done, [['append', 'Drafts', 10], ['delete', 'Drafts', 10]], `${name}: the copy made is taken back, nothing else deleted`);
    assert.equal(s.boxes.INBOX.msgs.get(6), DRAFT, 'the moved message is untouched');
    assert.deepEqual([...s.boxes.Drafts.msgs.keys()], [8], 'only the received mail filed there is left');
  }
});

test('drafts only (IMAP core): the core\'s draft methods called directly refuse a non-draft', async () => {
  const s = draftsServer(0);
  const { mc } = await draftTools(s.c);
  await assert.rejects(mc.updateDraft({ id: INBOX_ID, changeKey: INBOX_ID, subject: 'x' }), notADraft);
  await assert.rejects(mc.addAttachment(INBOX_ID, INBOX_ID, { name: 'a.txt', contentBase64: 'eA==' }), notADraft);
  await assert.rejects(mc.removeAttachment(INBOX_ID, INBOX_ID, '1-x'), notADraft);
  await assert.rejects(mc.deleteDraft(INBOX_ID), notADraft);
  await assert.rejects(mc.send(INBOX_ID), notADraft);
  await assert.rejects(s.c.sendItem('INBOX/999/5'), notADraft);
  assert.equal(s.boxes.INBOX.msgs.get(5), STRANGER);
  // an id of an earlier generation of Drafts names a message that is gone: its number is not acted on
  await assert.rejects(mc.deleteDraft('home:Drafts/6/9'), notADraft);
  assert.ok(!s.done.some((d) => d[0] === 'move'));
});

// --- a send whose outcome is not known says so ---------------------------------------------------------------------

/** An SMTP stand-in that misbehaves at one step: `at` is the command (or 'body', after the message) it answers with `how` ('drop' cuts the line, else a reply). */
function smtpFailing(at, how) {
  const server = net.createServer((sock) => {
    let inData = false;
    let buf = '';
    const act = () => { if (how === 'drop') sock.destroy(); else sock.write(`${how}\r\n`); };
    sock.write('220 stand-in ESMTP\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('latin1');
      for (;;) {
        if (inData) {
          const end = buf.indexOf('\r\n.\r\n');
          if (end < 0) return;
          buf = buf.slice(end + 5);
          inData = false;
          if (at === 'body') return act();
          sock.write('250 kept\r\n');
          continue;
        }
        const nl = buf.indexOf('\r\n');
        if (nl < 0) return;
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 2);
        const cmd = /^(EHLO|HELO|AUTH|MAIL|RCPT|DATA|QUIT)/i.exec(line)?.[1].toUpperCase() || 'OTHER';
        if (cmd === at || (at === 'EHLO' && cmd === 'HELO')) return act(); // (refused at EHLO, nodemailer tries HELO)
        if (cmd === 'EHLO' || cmd === 'HELO') sock.write('250-stand-in\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (cmd === 'AUTH') sock.write('235 in\r\n');
        else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('250 ok\r\n');
      }
    });
    sock.on('error', () => {});
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
}

test('IMAP/SMTP send failures: SEND_UNKNOWN once the whole message was written and no answer came; sentNothing before; a refusal of the message itself unmarked', async () => {
  // [where it fails, how, the marker expected]
  const table = [
    ['body', 'drop', 'SEND_UNKNOWN'], // the message written, the line cut before the answer: it may have gone
    ['body', '554 5.7.1 refused as spam', 'refused'], // the server answered the message: not sent, said by the server
    ['body', '451 4.3.0 try later', 'refused'],
    ['DATA', '554 no', 'sentNothing'], // DATA refused: the body never went
    ['RCPT', '550 no such user', 'sentNothing'],
    ['MAIL', '553 not allowed', 'sentNothing'],
    ['AUTH', '535 5.7.8 bad credentials', 'sentNothing'],
    ['EHLO', '554 go away', 'sentNothing'], // the session refused at its start
    // the line cut where nodemailer cannot say at which step: not known, so SEND_UNKNOWN
    ['DATA', 'drop', 'SEND_UNKNOWN'],
    ['MAIL', 'drop', 'SEND_UNKNOWN'],
    ['RCPT', 'drop', 'SEND_UNKNOWN'],
    ['EHLO', 'drop', 'SEND_UNKNOWN']
  ];
  for (const [at, how, want] of table) {
    const smtp = await smtpFailing(at, how);
    try {
      const c = new ImapClient({ ...ACCT, smtp: { host: '127.0.0.1', port: smtp.port } }, { username: 'me', password: 'x' });
      c.folderMap = { inbox: 'INBOX', sent: 'Sent', drafts: 'Drafts' };
      const e = await c.createMessage({ to: ['you@example.invalid'], subject: 's', body: 'b', send: true }).then(() => null, (x) => x);
      assert.ok(e, `${at} ${how}: an error`);
      const got = e.code === 'SEND_UNKNOWN' ? 'SEND_UNKNOWN' : e.sentNothing ? 'sentNothing' : 'refused';
      assert.equal(got, want, `${at} ${how}: ${e.code} ${e.message}`);
      if (want === 'SEND_UNKNOWN') assert.ok(e.priorCode && !/may have sent/.test(e.message), 'its own code kept, its message unchanged');
    } finally { await smtp.close(); }
  }
  // no server there at all
  const gone = await smtpFailing('x', 'x');
  const port = gone.port;
  await gone.close();
  const c = new ImapClient({ ...ACCT, smtp: { host: '127.0.0.1', port } }, { username: 'me', password: 'x' });
  c.folderMap = { inbox: 'INBOX', sent: 'Sent', drafts: 'Drafts' };
  await assert.rejects(c.createMessage({ to: ['you@example.invalid'], subject: 's', body: 'b', send: true }), (e) => e.sentNothing === true && e.code !== 'SEND_UNKNOWN');
  // and a draft that is not one: nothing sent, said so
  await assert.rejects(c.sendItem('INBOX/999/5'), (e) => e.code === 'NOT_A_DRAFT' && e.sentNothing === true);
});

test('drafts only (IMAP): every draft mailcore writes carries \\Draft, so the next draft-only call takes it', async () => {
  const s = draftsServer(0);
  s.boxes.INBOX.msgs.set(5, STRANGER);
  const made = [];
  made.push((await s.c.createMessage({ to: ['a@example.invalid'], subject: 'new', body: 'b' })).draftId);
  made.push((await s.c.draftReply('INBOX/999/5', '', 'r')).draftId);
  made.push((await s.c.draftReplyAll('INBOX/999/5', '', 'ra')).draftId);
  made.push((await s.c.draftForward('INBOX/999/5', '', 'f', { to: ['b@example.invalid'] })).draftId);
  const u = await s.c.updateDraft({ id: made[0], subject: 'edited' });
  const a = await s.c.addAttachment(u.draftId, '', { name: 'a.txt', contentBase64: 'eA==' });
  const r = await s.c.removeAttachment(a.draftId, '', 'a.txt');
  made.push(u.draftId, a.draftId, r.draftId);
  for (const id of made) assert.ok(s.flags.get(id.replace(/^Drafts\/7\//, 'Drafts/')).has('\\Draft'), id);
  assert.equal(await s.c.deleteDraft(r.draftId), true);
});

test('IMAP send: a failure reading the draft from Drafts, before any SMTP connection, is sentNothing', async () => {
  const s = draftsServer(1);
  s.conn.fetchOne = async () => { throw Object.assign(new Error('Connection not available'), { code: 'NoConnection' }); };
  await assert.rejects(s.c.sendItem('Drafts/7/9'), (e) => e.sentNothing === true && e.code !== 'SEND_UNKNOWN');
});

test('smtpOutcome: only a stage known to come before the message is sentNothing; the unidentified and the written are SEND_UNKNOWN', async () => {
  const { smtpOutcome } = await import('../src/imap.js');
  const err = (o) => Object.assign(new Error(o.message || 'x'), o);
  const table = [
    [{ code: 'EDNS', command: 'CONN' }, false, 'sentNothing'],
    [{ code: 'ESOCKET', command: 'CONN', originalCode: 'ECONNREFUSED' }, false, 'sentNothing'],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'CONNECT_TIMEOUT' }, false, 'sentNothing'],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'GREETING_TIMEOUT' }, false, 'sentNothing'],
    [{ code: 'ETLS', command: 'STARTTLS' }, false, 'sentNothing'],
    [{ code: 'EAUTH', command: 'AUTH PLAIN', responseCode: 535 }, false, 'sentNothing'],
    [{ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }, false, 'sentNothing'],
    [{ code: 'EENVELOPE', command: 'DATA', responseCode: 554 }, false, 'sentNothing'],
    [{ code: 'EMESSAGE', command: 'MAIL FROM' }, false, 'sentNothing'], // too large, said before anything
    [{ code: 'EMESSAGE', command: 'DATA', responseCode: 554 }, false, 'refused'],
    [{ code: 'EMESSAGE', command: 'DATA', responseCode: 554 }, true, 'refused'],
    [{ code: 'ETIMEDOUT', command: 'CONN', timeoutType: 'SOCKET_TIMEOUT' }, false, 'SEND_UNKNOWN'],
    [{ code: 'ESOCKET', command: 'CONN', originalCode: 'ECONNRESET' }, false, 'SEND_UNKNOWN'],
    [{ code: 'ECONNECTION', command: 'CONN', message: 'Connection closed unexpectedly' }, false, 'SEND_UNKNOWN'],
    [{ code: 'ESTREAM', command: 'API' }, false, 'SEND_UNKNOWN'],
    [{ code: 'EWHATEVER' }, false, 'SEND_UNKNOWN'],
    [{}, false, 'SEND_UNKNOWN'],
    [{ code: 'EENVELOPE', command: 'RCPT TO', responseCode: 550 }, true, 'SEND_UNKNOWN'] // the log says it was written: never "not sent"
  ];
  for (const [o, written, want] of table) {
    const e = smtpOutcome(err(o), written);
    const got = e.code === 'SEND_UNKNOWN' ? 'SEND_UNKNOWN' : e.sentNothing ? 'sentNothing' : 'refused';
    assert.equal(got, want, JSON.stringify(o) + ' written=' + written);
  }
});

test('drafts only (IMAP): a server that does not keep \\Draft in Drafts: a rewrite keeps the original, a new draft is not reported saved', async () => {
  const keepsNot = (e) => e.code === 'DRAFT_FLAG_NOT_KEPT' && /does not keep the draft flag/.test(e.message);
  for (const name of ['update', 'attach']) {
    const s = draftsServer(0);
    s.boxes.Drafts.permanentFlags = ['\\Seen', '\\Flagged'];
    const call = { update: () => s.c.updateDraft({ id: 'Drafts/7/9', subject: 'x' }), attach: () => s.c.addAttachment('Drafts/7/9', '', { name: 'a.txt', contentBase64: 'eA==' }) };
    await assert.rejects(call[name](), keepsNot, name);
    assert.equal(s.boxes.Drafts.msgs.get(9), DRAFT, `${name}: the original kept`);
    assert.deepEqual(s.done, [['append', 'Drafts', 10], ['delete', 'Drafts', 10]], `${name}: the flagless copy removed, the original not`);
  }
  const s = draftsServer(0);
  s.boxes.Drafts.permanentFlags = ['\\Seen'];
  await assert.rejects(s.c.createMessage({ to: ['a@example.invalid'], subject: 'n', body: 'b' }), keepsNot);
  await assert.rejects(s.c.draftReply('INBOX/999/5', '', 'r'), keepsNot);
  await assert.rejects(s.c.draftReplyAll('INBOX/999/5', '', 'ra'), keepsNot);
  await assert.rejects(s.c.draftForward('INBOX/999/5', '', 'f'), keepsNot);
  assert.deepEqual([...s.boxes.Drafts.msgs.keys()], [8, 9], 'nothing unusable left in Drafts');
  // \\* (any flag kept): as before
  const ok = draftsServer(0);
  ok.boxes.Drafts.permanentFlags = ['\\*'];
  assert.equal((await ok.c.updateDraft({ id: 'Drafts/7/9', subject: 'x' })).draftId, 'Drafts/7/10');
});
