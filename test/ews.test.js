import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EwsClient, parseEws } from '../src/ews.js';
import { esc, textOf, decodeEntities, assertSuccess, envelope } from '../src/ews-util.js';

const FIND_RESPONSE = `<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
<m:FindItemResponse xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">
<m:ResponseMessages><m:FindItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>
<m:RootFolder TotalItemsInView="1" IncludesLastItemInRange="true"><t:Items>
<t:Message>
  <t:ItemId Id="AAMkAD1" ChangeKey="CQAAAB"/>
  <t:Subject>Q3 &amp;lt;draft&amp;gt; &amp; notes</t:Subject>
  <t:DateTimeReceived>2026-10-24T08:30:00Z</t:DateTimeReceived>
  <t:HasAttachments>true</t:HasAttachments>
  <t:DisplayTo>Me</t:DisplayTo>
  <t:ConversationId Id="CONV1"/>
  <t:IsRead>false</t:IsRead>
  <t:From><t:Mailbox><t:Name>Ann</t:Name><t:EmailAddress>ann@x.org</t:EmailAddress></t:Mailbox></t:From>
  <t:InternetMessageId>&lt;m1@x.org&gt;</t:InternetMessageId>
</t:Message>
</t:Items></m:RootFolder></m:FindItemResponseMessage></m:ResponseMessages></m:FindItemResponse></s:Body></s:Envelope>`;

function stubbed(response) {
  const c = new EwsClient({ host: 'https://mail.example.org/', username: 'me', password: 'x', email: 'me@x.org' });
  c.sent = [];
  c.post = async (xml) => { c.sent.push(xml); return parseEws(response); };
  return c;
}

test('findInbox builds a restriction and parses the listing', async () => {
  const c = stubbed(FIND_RESPONSE);
  const items = await c.findInbox({ limit: 5, unreadOnly: true, subjectContains: 'a&b' });
  const xml = c.sent[0];
  assert.match(xml, /<m:FindItem Traversal="Shallow">/);
  assert.match(xml, /MaxEntriesReturned="5"/);
  assert.match(xml, /<t:And>.*FieldURI="item:Subject"\/><t:Constant Value="a&amp;b"\/>/s);
  assert.match(xml, /FieldURI="message:IsRead"/);
  assert.match(xml, /<t:DistinguishedFolderId Id="inbox"\/>/);
  assert.match(xml, /<m:SortOrder>/);
  assert.deepEqual(items, [{
    id: 'AAMkAD1', changeKey: 'CQAAAB', subject: 'Q3 &lt;draft&gt; & notes', fromName: 'Ann', fromEmail: 'ann@x.org',
    displayTo: 'Me', isRead: false, isFlagged: false, hasAttachments: true, received: '2026-10-24T08:30:00Z',
    conversationId: 'CONV1', messageId: '<m1@x.org>', inReplyTo: ''
  }]);
});

test('text search goes through an AQS query string without a sort order', async () => {
  const c = stubbed(FIND_RESPONSE);
  await c.findInbox({ text: ['invoice', 'q"3'], folder: 'sent' });
  const xml = c.sent[0];
  assert.match(xml, /<m:QueryString>\(subject:&quot;invoice&quot; OR body:&quot;invoice&quot;\) AND \(subject:&quot;q 3&quot;/);
  assert.doesNotMatch(xml, /<m:SortOrder>/);
  assert.match(xml, /Id="sentitems"/);
});

test('an unknown folder is refused before any request', async () => {
  const c = stubbed(FIND_RESPONSE);
  await assert.rejects(c.findInbox({ folder: 'nowhere' }), /unknown folder/);
  assert.equal(c.sent.length, 0);
});

test('EWS errors carry the response code', () => {
  assert.throws(() => assertSuccess({ '@ResponseClass': 'Error', ResponseCode: 'ErrorItemNotFound', MessageText: 'gone' }, 'GetItem'),
    (e) => e.ewsCode === 'ErrorItemNotFound' && /GetItem: Error — gone/.test(e.message));
});

test('escaping and decoding happen exactly once', () => {
  assert.equal(esc(`<'&">`), '&lt;&apos;&amp;&quot;&gt;');
  assert.equal(decodeEntities('&amp;lt; &#38;lt; &#x41;'), '&lt; &lt; A');
  assert.equal(textOf({ '#text': 'a &amp; b' }), 'a & b');
  assert.equal(textOf(undefined), '');
  assert.match(envelope('<x/>'), /<soap:Body><x\/><\/soap:Body>/);
});

test('an Exchange sign-in that is sent elsewhere is not followed', async () => {
  const { default: httpntlm } = await import('../src/ntlm-guard.js');
  const options = { url: 'https://mail.example.invalid/EWS/Exchange.asmx', username: 'a', password: 'secret', body: '' };
  // the first request of a handshake goes out (here: to nowhere); httpntlm follows a redirect by calling itself again with the same options
  await new Promise((resolve) => httpntlm.post(options, () => resolve()));
  for (const elsewhere of ['http://mail.example.invalid/EWS/Exchange.asmx', 'https://evil.example.invalid/EWS/Exchange.asmx']) {
    options.url = elsewhere;
    const err = await new Promise((resolve) => httpntlm.post(options, (e) => resolve(e)));
    assert.equal(err?.code, 'EWS_REDIRECT', elsewhere);
  }
  options.url = 'https://mail.example.invalid/owa/EWS/Exchange.asmx'; // the same server: followed
  const same = await new Promise((resolve) => httpntlm.post(options, (e) => resolve(e)));
  assert.notEqual(same?.code, 'EWS_REDIRECT');
}, { timeout: 30_000 });

test('getMessage asks for Reply-To and hands it out', async () => {
  const c = stubbed(`<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
<m:GetItemResponse xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types">
<m:ResponseMessages><m:GetItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items>
<t:Message>
  <t:ItemId Id="AAMkAD1" ChangeKey="CQAAAB"/>
  <t:Subject>Lunch</t:Subject>
  <t:Body BodyType="Text">Friday?</t:Body>
  <t:DateTimeReceived>2026-10-24T08:30:00Z</t:DateTimeReceived>
  <t:From><t:Mailbox><t:Name>Ann</t:Name><t:EmailAddress>ann@x.org</t:EmailAddress></t:Mailbox></t:From>
  <t:ToRecipients><t:Mailbox><t:Name>Me</t:Name><t:EmailAddress>me@x.org</t:EmailAddress></t:Mailbox></t:ToRecipients>
  <t:ReplyTo><t:Mailbox><t:Name>Ann at home</t:Name><t:EmailAddress>ann@home.example</t:EmailAddress></t:Mailbox></t:ReplyTo>
</t:Message>
</m:Items></m:GetItemResponseMessage></m:ResponseMessages></m:GetItemResponse></s:Body></s:Envelope>`);
  const m = await c.getMessage('AAMkAD1');
  assert.match(c.sent[0], /FieldURI="message:ReplyTo"/);
  assert.deepEqual(m.replyTo.map((p) => p.email), ['ann@home.example']);
  assert.equal(m.replyTo[0].name, 'Ann at home');
});

const NS = 'xmlns:m="http://schemas.microsoft.com/exchange/services/2006/messages" xmlns:t="http://schemas.microsoft.com/exchange/services/2006/types"';
const soap = (inner) => `<?xml version="1.0" encoding="utf-8"?><s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>${inner}</s:Body></s:Envelope>`;

test('a mail attached to a mail is listed as an .eml, and downloaded as a mail of its own; a file as it is', async () => {
  const listed = stubbed(soap(`<m:GetItemResponse ${NS}><m:ResponseMessages><m:GetItemResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Items><t:Message>
    <t:ItemId Id="AAMk1" ChangeKey="CK"/><t:Subject>Run this</t:Subject>
    <t:Attachments>
      <t:FileAttachment><t:AttachmentId Id="F1"/><t:Name>results.txt</t:Name><t:ContentType>text/plain</t:ContentType><t:Size>10</t:Size><t:IsInline>false</t:IsInline></t:FileAttachment>
      <t:ItemAttachment><t:AttachmentId Id="I1"/><t:Name>RE: Buyout_Rates_Update.xlsx</t:Name><t:Size>43000</t:Size><t:IsInline>false</t:IsInline></t:ItemAttachment>
    </t:Attachments></t:Message></m:Items></m:GetItemResponseMessage></m:ResponseMessages></m:GetItemResponse>`));
  const got = await listed.attachmentsOf(['AAMk1']);
  assert.deepEqual(got.get('AAMk1').map((a) => [a.id, a.name, a.contentType, a.mail === true]), [['F1', 'results.txt', 'text/plain', false], ['I1', 'RE: Buyout_Rates_Update.xlsx.eml', 'message/rfc822', true]]);

  const eml = 'From: a@x.org\r\nSubject: RE: Buyout\r\n\r\nSee attached.';
  const mail = stubbed(soap(`<m:GetAttachmentResponse ${NS}><m:ResponseMessages><m:GetAttachmentResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Attachments>
    <t:ItemAttachment><t:AttachmentId Id="I1"/><t:Name>RE: Buyout_Rates_Update.xlsx</t:Name><t:Message><t:MimeContent CharacterSet="UTF-8">${Buffer.from(eml).toString('base64')}</t:MimeContent><t:Subject>RE: Buyout</t:Subject></t:Message></t:ItemAttachment>
  </m:Attachments></m:GetAttachmentResponseMessage></m:ResponseMessages></m:GetAttachmentResponse>`));
  const file = await mail.getAttachment('I1');
  assert.match(mail.sent[0], /<m:AttachmentShape><t:IncludeMimeContent>true<\/t:IncludeMimeContent><\/m:AttachmentShape>\s*<m:AttachmentIds>/);
  assert.equal(file.name, 'RE: Buyout_Rates_Update.xlsx.eml');
  assert.equal(file.contentType, 'message/rfc822');
  assert.equal(file.content.toString(), eml);

  const plain = stubbed(soap(`<m:GetAttachmentResponse ${NS}><m:ResponseMessages><m:GetAttachmentResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Attachments>
    <t:FileAttachment><t:AttachmentId Id="F1"/><t:Name>results.txt</t:Name><t:ContentType>text/plain</t:ContentType><t:Content>${Buffer.from('ten bytes!').toString('base64')}</t:Content></t:FileAttachment>
  </m:Attachments></m:GetAttachmentResponseMessage></m:ResponseMessages></m:GetAttachmentResponse>`));
  assert.equal((await plain.getAttachment('F1')).content.toString(), 'ten bytes!');

  // an item Exchange does not write out as a mail: said plainly
  const contact = stubbed(soap(`<m:GetAttachmentResponse ${NS}><m:ResponseMessages><m:GetAttachmentResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Attachments>
    <t:ItemAttachment><t:AttachmentId Id="I2"/><t:Name>Someone</t:Name><t:Contact><t:DisplayName>Someone</t:DisplayName></t:Contact></t:ItemAttachment>
  </m:Attachments></m:GetAttachmentResponseMessage></m:ResponseMessages></m:GetAttachmentResponse>`));
  await assert.rejects(contact.getAttachment('I2'), /cannot be downloaded/);
});

test('findInbox withAny goes through the content index: from, to or cc, any of the addresses', async () => {
  const c = stubbed(FIND_RESPONSE);
  await c.findInbox({ withAny: ['a@x.org', 'b@y.org'], limit: 5 });
  assert.match(c.sent[0], /<m:QueryString>\(from:&quot;a@x\.org&quot; OR to:&quot;a@x\.org&quot; OR cc:&quot;a@x\.org&quot; OR from:&quot;b@y\.org&quot; OR to:&quot;b@y\.org&quot; OR cc:&quot;b@y\.org&quot;\)<\/m:QueryString>/);
});

test('an attached item is named as what Exchange hands out: an event as .ics, a contact as .vcf, anything else as a mail', async () => {
  const one = (name, inner) => soap(`<m:GetAttachmentResponse ${NS}><m:ResponseMessages><m:GetAttachmentResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode><m:Attachments><t:ItemAttachment><t:AttachmentId Id="I9"/><t:Name>${name}</t:Name>${inner}</t:ItemAttachment></m:Attachments></m:GetAttachmentResponseMessage></m:ResponseMessages></m:GetAttachmentResponse>`);
  const mime = (text) => `<t:MimeContent CharacterSet="UTF-8">${Buffer.from(text).toString('base64')}</t:MimeContent>`;
  const ics = await stubbed(one('Budget review', `<t:CalendarItem>${mime('BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR\r\n')}</t:CalendarItem>`)).getAttachment('I9');
  assert.deepEqual([ics.name, ics.contentType], ['Budget review.ics', 'text/calendar']);
  const vcf = await stubbed(one('Someone', `<t:Contact>${mime('BEGIN:VCARD\r\nFN:Someone\r\nEND:VCARD\r\n')}</t:Contact>`)).getAttachment('I9');
  assert.deepEqual([vcf.name, vcf.contentType], ['Someone.vcf', 'text/vcard']);
  const eml = await stubbed(one('RE: The lease', `<t:Message>${mime('From: a@x.org\r\nSubject: RE: The lease\r\n\r\nHello\r\n')}</t:Message>`)).getAttachment('I9');
  assert.deepEqual([eml.name, eml.contentType], ['RE: The lease.eml', 'message/rfc822']);
});


// --- drafts only: in Drafts and IsDraft, changed under the change key read with that check ---------------------------

/**
 * An EwsClient over a fake Exchange: items with their folder, IsDraft and change key. `asked` records every request
 * that would change, send or delete something; `done` those carried out. A change key that is not the item's
 * current one is refused as Exchange refuses it. `afterGet(id)` runs after a GetItem (another client's doing).
 */
function exchange() {
  const items = {
    DRAFT1: { parent: 'DRAFTS', isDraft: true, ck: 'CKD', atts: ['ATT1'] },
    INBOX1: { parent: 'INBOXF', isDraft: false, ck: 'CKI', atts: ['ATTI'] },
    FILED: { parent: 'INBOXF', isDraft: true, ck: 'CKF', atts: [] }, // an unsent draft filed elsewhere
    ODD: { parent: 'DRAFTS', isDraft: false, ck: 'CKO', atts: [] } // a received mail moved into Drafts
  };
  const asked = [];
  const done = [];
  const c = new EwsClient({ host: 'https://mail.example.org/', username: 'me', password: 'x', email: 'me@x.org' });
  c.afterGet = null;
  const ok = (op, inner = '') => soap(`<m:${op}Response ${NS}><m:ResponseMessages><m:${op}ResponseMessage ResponseClass="Success"><m:ResponseCode>NoError</m:ResponseCode>${inner}</m:${op}ResponseMessage></m:ResponseMessages></m:${op}Response>`);
  const err = (op, code) => soap(`<m:${op}Response ${NS}><m:ResponseMessages><m:${op}ResponseMessage ResponseClass="Error"><m:MessageText>${code}</m:MessageText><m:ResponseCode>${code}</m:ResponseCode></m:${op}ResponseMessage></m:ResponseMessages></m:${op}Response>`);
  c.sentXml = [];
  c.post = async (xml) => {
    c.sentXml.push(xml);
    const op = /<m:(\w+)[\s>]/.exec(xml.slice(xml.indexOf('<soap:Body>')))[1];
    if (op === 'GetFolder') return parseEws(ok('GetFolder', '<m:Folders><t:Folder><t:FolderId Id="DRAFTS" ChangeKey="f"/></t:Folder></m:Folders>'));
    const target = op === 'DeleteAttachment' ? /<t:AttachmentId Id="([^"]*)"/.exec(xml)[1] : /<(?:t:ItemId|m:ParentItemId) Id="([^"]*)"(?: ChangeKey="([^"]*)")?/.exec(xml);
    if (op === 'GetItem') {
      const it = items[target[1]];
      if (!it) return parseEws(err('GetItem', 'ErrorItemNotFound'));
      const out = ok('GetItem', `<m:Items><t:Message><t:ItemId Id="${target[1]}" ChangeKey="${it.ck}"/><t:ParentFolderId Id="${it.parent}" ChangeKey="f"/><t:Attachments>${it.atts.map((a) => `<t:FileAttachment><t:AttachmentId Id="${a}"/><t:Name>${a}.txt</t:Name></t:FileAttachment>`).join('')}</t:Attachments><t:IsDraft>${it.isDraft}</t:IsDraft></t:Message></m:Items>`);
      c.afterGet?.(target[1]);
      return parseEws(out);
    }
    if (op === 'DeleteAttachment') {
      asked.push([op, target]);
      done.push([op, target]);
      return parseEws(ok(op, '<m:RootItemId RootItemId="DRAFT1" RootItemChangeKey="CK2"/>'));
    }
    const [, id, ck] = target;
    asked.push([op, id, ck]);
    const it = items[id];
    if (!it) return parseEws(err(op, 'ErrorItemNotFound'));
    if (ck !== undefined && ck !== it.ck) return parseEws(err(op, op === 'UpdateItem' ? 'ErrorIrresolvableConflict' : 'ErrorStaleObject'));
    done.push([op, id, ck]);
    it.ck = `${it.ck}+`;
    if (op === 'UpdateItem') return parseEws(ok(op, `<m:Items><t:Message><t:ItemId Id="${id}" ChangeKey="${it.ck}"/></t:Message></m:Items>`));
    if (op === 'CreateAttachment') return parseEws(ok(op, `<m:Attachments><t:FileAttachment><t:AttachmentId Id="NEWATT" RootItemId="${id}" RootItemChangeKey="${it.ck}"/></t:FileAttachment></m:Attachments>`));
    return parseEws(ok(op));
  };
  return { c, items, asked, done };
}

async function ewsDraftTools(client) {
  const { createMailcore } = await import('../src/index.js');
  const { AccountClient } = await import('../src/client.js');
  const { mailTools } = await import('../src/tools.js');
  const mc = createMailcore({ accounts: { work: { provider: 'ews', host: 'https://mail.example.org', email: 'me@x.org' } }, credentials: { getPassword: async () => ({ password: 'x' }) } });
  mc.withClient = async (_, fn) => fn(new AccountClient('work', client));
  const by = Object.fromEntries(mailTools({ allowSend: true, readAttachment: async () => Buffer.from('a file') }).map((t) => [t.name, t]));
  return {
    mc,
    call: {
      update_draft: (id, changeKey) => by.update_draft.run(mc, { id, changeKey, subject: 'changed' }),
      add_attachment: (id, changeKey) => by.add_attachment.run(mc, { id, changeKey, path: '/nowhere/a.txt' }),
      delete_draft: (id, changeKey) => by.delete_draft.run(mc, { id, changeKey }),
      send_draft: (id, changeKey) => by.send_draft.run(mc, { id, changeKey })
    }
  };
}
const EWS_OP = { update_draft: 'UpdateItem', add_attachment: 'CreateAttachment', delete_draft: 'DeleteItem', send_draft: 'SendItem' };
const notADraftEws = (e) => e.code === 'NOT_A_DRAFT' && /not a draft/.test(e.message);

test('drafts only (EWS tools): an inbox message, a draft filed elsewhere, a received mail in Drafts, or an unknown id is refused; nothing asked to change', async () => {
  for (const name of Object.keys(EWS_OP)) {
    for (const [id, changeKey] of [['work:INBOX1'], ['work:INBOX1', 'CKI'], ['work:INBOX1', 'work:DRAFT1'], ['work:FILED'], ['work:ODD'], ['work:GONE']]) {
      const x = exchange();
      const { call } = await ewsDraftTools(x.c);
      await assert.rejects(call[name](id, changeKey), notADraftEws, `${name} ${id} ${changeKey}`);
      assert.deepEqual(x.asked, [], `${name} ${id}: no change, no send, no delete asked`);
    }
  }
});

test('drafts only (EWS tools): a real draft works as before, under the change key read with the check (never one handed in)', async () => {
  for (const name of Object.keys(EWS_OP)) {
    for (const changeKey of [undefined, 'CKD', 'work:INBOX1', 'stale']) {
      const x = exchange();
      const { call } = await ewsDraftTools(x.c);
      await call[name]('work:DRAFT1', changeKey);
      assert.deepEqual(x.done, [[EWS_OP[name], 'DRAFT1', 'CKD']], `${name} ${changeKey}`);
      // an edit is refused by Exchange, not overwritten, when the change key is no longer the item's
      if (name === 'update_draft') assert.match(x.c.sentXml.at(-1), /<m:UpdateItem ConflictResolution="NeverOverwrite"/);
    }
  }
});

test('drafts only (EWS): an item changed or moved between the check and the change is refused by Exchange (its change key); nothing done', async () => {
  for (const name of Object.keys(EWS_OP)) {
    const x = exchange();
    x.c.afterGet = (id) => { if (id === 'DRAFT1') { x.items.DRAFT1.ck = 'CKD-moved'; x.c.afterGet = null; } };
    const { call } = await ewsDraftTools(x.c);
    await assert.rejects(call[name]('work:DRAFT1'), (e) => notADraftEws(e) && !/may still have been sent/.test(e.message), name);
    assert.deepEqual(x.asked, [[EWS_OP[name], 'DRAFT1', 'CKD']], `${name}: asked once, under the key read`);
    assert.deepEqual(x.done, [], `${name}: refused, nothing done`);
  }
});

test('drafts only (EWS core): the core\'s draft methods called directly refuse a non-draft; removeAttachment only a draft\'s own', async () => {
  const x = exchange();
  const { mc } = await ewsDraftTools(x.c);
  await assert.rejects(mc.updateDraft({ id: 'work:INBOX1', changeKey: 'CKI', subject: 'x' }), notADraftEws);
  await assert.rejects(mc.addAttachment('work:INBOX1', 'CKI', { name: 'a.txt', contentBase64: 'eA==' }), notADraftEws);
  await assert.rejects(mc.removeAttachment('work:INBOX1', 'CKI', 'ATTI'), notADraftEws);
  await assert.rejects(mc.deleteDraft('work:INBOX1'), notADraftEws);
  await assert.rejects(mc.send('work:INBOX1'), notADraftEws);
  await assert.rejects(mc.removeAttachment('work:DRAFT1', '', 'ATTI'), /not found on this draft/); // the inbox mail's attachment, through a draft
  assert.deepEqual(x.asked, []);
  await mc.removeAttachment('work:DRAFT1', '', 'ATT1');
  assert.deepEqual(x.done, [['DeleteAttachment', 'ATT1']]);
  // deleteItem stays what a trash command uses: any message
  await mc.deleteItem('work:INBOX1');
  assert.deepEqual(x.done.at(-1), ['DeleteItem', 'INBOX1', undefined]);
});

test('EWS send failures without an answer: SEND_UNKNOWN when it may have been taken, sentNothing when nothing reached Exchange; the message never changed', async () => {
  const sys = (code, message = code) => Object.assign(new Error(message), { code });
  // [what post threw, the marker expected]
  const table = [
    [new Error('EWS HTTP 503: Service Unavailable'), 'SEND_UNKNOWN'],
    [new Error('EWS HTTP 500: <soap:Fault>…'), 'SEND_UNKNOWN'],
    [sys('ECONNRESET', 'socket hang up'), 'SEND_UNKNOWN'],
    [sys('ETIMEDOUT'), 'SEND_UNKNOWN'],
    [new Error('socket hang up'), 'SEND_UNKNOWN'],
    [sys('EWS_AUTH', 'EWS authentication failed (401) — the cached password is likely stale.'), 'sentNothing'],
    [sys('EWS_REDIRECT', 'the server sent the sign-in elsewhere'), 'sentNothing'],
    [sys('ECONNREFUSED'), 'sentNothing'],
    [sys('ENOTFOUND'), 'sentNothing'],
    [sys('CERT_HAS_EXPIRED'), 'sentNothing'],
    [new Error('EWS HTTP 400: Bad Request'), 'refused']
  ];
  for (const [thrown, want] of table) {
    for (const how of ['sendItem', 'createMessage']) {
      const x = exchange();
      const real = x.c.post;
      const message = thrown.message;
      const failing = Object.assign(Object.create(Object.getPrototypeOf(thrown)), thrown, { message, code: thrown.code });
      x.c.post = async (xml) => { if (/<m:SendItem |MessageDisposition="SendAndSaveCopy"/.test(xml)) throw failing; return real(xml); };
      const e = await (how === 'sendItem' ? x.c.sendItem('DRAFT1') : x.c.createMessage({ to: ['a@x.org'], subject: 's', body: 'b', send: true })).then(() => null, (err) => err);
      const got = e?.code === 'SEND_UNKNOWN' ? 'SEND_UNKNOWN' : e?.sentNothing ? 'sentNothing' : 'refused';
      assert.equal(got, want, `${how}: ${message}`);
      assert.equal(e.message, message, 'the message is unchanged');
    }
  }
  // a draft check that fails before the send: nothing sent
  const x = exchange();
  await assert.rejects(x.c.sendItem('INBOX1'), (e) => e.code === 'NOT_A_DRAFT' && e.sentNothing === true);
});

test('EWS send: a failure of the GetItem guard before SendItem is sentNothing', async () => {
  const x = exchange();
  const real = x.c.post;
  x.c.post = async (xml) => { if (/<m:GetItem>/.test(xml)) throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); return real(xml); };
  await assert.rejects(x.c.sendItem('DRAFT1'), (e) => e.sentNothing === true && e.code === 'ECONNRESET');
  assert.deepEqual(x.asked, []);
});
