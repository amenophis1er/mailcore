import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { createMailcore } from '../src/index.js';
import { mailTools, mailInstructions, MAIL_INSTRUCTIONS, EFFECTS } from '@amenophis1er/mailcore/tools';

// tools/list of an app's MCP server (allowSend on) serving these tools
const FIXTURE = JSON.parse(fs.readFileSync(new URL('./fixtures/mcp-tools.json', import.meta.url), 'utf8'));
const core = () => createMailcore({ accounts: { work: { provider: 'ews', host: 'https://x', email: 'me@x' } }, credentials: { getPassword: async () => ({ password: 'x' }) }, dataDir: '/nonexistent/mailcore' });

const EXPECTED = {
  list_unread: 'read', search_mail: 'read', read_message: 'read', save_attachments: 'local', get_thread: 'read', awaiting_reply: 'read',
  draft_reply_all: 'draft', draft_reply: 'draft', compose_draft: 'draft', add_attachment: 'draft', update_draft: 'draft', delete_draft: 'draft',
  mark_read: 'local', send_draft: 'others', list_accounts: 'read',
  list_calendars: 'read', list_events: 'read', get_event: 'read', free_busy: 'read', find_free_slots: 'read',
  create_event: 'others', update_event: 'others', delete_event: 'others', respond_to_event: 'others'
};

test('the tools are static: built without a core, the core comes with each call', async () => {
  const tools = mailTools({ allowSend: false });
  const a = core();
  const b = createMailcore({ accounts: { home: { provider: 'imap', email: 'me@home', imap: { host: 'imap.home' } } }, credentials: { getPassword: async () => ({ password: 'x' }) } });
  const list = tools.find((t) => t.name === 'list_accounts');
  assert.deepEqual((await list.run(a, {})).map((x) => x.name), ['work']);
  assert.deepEqual((await list.run(b, {})).map((x) => x.name), ['home']);
  await assert.rejects(tools.find((t) => t.name === 'save_attachments').run(b, { id: 'home:1' }), /no attachments directory is configured/);
});

test('every tool has a name, a description, a zod object schema, an effect and run()', () => {
  const tools = mailTools({ allowSend: true });
  assert.deepEqual(tools.map((t) => t.name), Object.keys(EXPECTED));
  for (const t of tools) {
    assert.match(t.name, /^[a-z_]+$/, t.name);
    assert.ok(t.description.length > 10, t.name);
    assert.ok(t.input instanceof z.ZodObject, t.name);
    assert.ok(EFFECTS.includes(t.effect), t.name);
    assert.equal(t.effect, EXPECTED[t.name], t.name);
    assert.equal(typeof t.run, 'function', t.name);
  }
});

test('names, descriptions and schemas match the MCP server they came from', () => {
  const tools = mailTools({ allowSend: true, attachmentsLabel: '~/.app/attachments' });
  assert.deepEqual(tools.map((t) => t.name), FIXTURE.map((t) => t.name));
  for (const [i, t] of tools.entries()) {
    const f = FIXTURE[i];
    assert.equal(t.description, f.description, t.name);
    const schema = z.toJSONSchema(t.input);
    assert.deepEqual(Object.keys(schema.properties || {}), Object.keys(f.inputSchema.properties || {}), t.name);
    assert.deepEqual(schema.required || [], f.inputSchema.required || [], t.name);
    for (const [k, v] of Object.entries(schema.properties || {})) assert.equal(v.description, f.inputSchema.properties[k].description, `${t.name}.${k}`);
  }
});

test('without allowSend there is no send_draft, and the instructions say sending is off', () => {
  const names = mailTools({ allowSend: false }).map((t) => t.name);
  assert.ok(!names.includes('send_draft'));
  assert.equal(names.length, Object.keys(EXPECTED).length - 1);
  assert.match(mailInstructions({ allowSend: false }), /disabled here \(mcp\.allowSend is off\)/);
  assert.match(mailInstructions({ allowSend: true }), /^mailcore: the user's mailboxes/);
  assert.match(mailInstructions({ allowSend: true, name: 'an-app' }), /^an-app: /);
  assert.equal(MAIL_INSTRUCTIONS, mailInstructions({ allowSend: false }));
});

test('effectFor: appointments without attendees are own-calendar; meetings are others', async () => {
  const mc = core();
  let meeting = false;
  mc.calendar.readEvent = async () => ({ isMeeting: meeting });
  const by = Object.fromEntries(mailTools({ allowSend: false }).map((t) => [t.name, t]));
  assert.equal(by.create_event.effectFor(mc, { subject: 's', start: 'now' }), 'own-calendar');
  assert.equal(by.create_event.effectFor(mc, { subject: 's', start: 'now', attendees: ['a@x'] }), 'others');
  assert.equal(by.create_event.effectFor(mc, { subject: 's', start: 'now', optionalAttendees: ['a@x'] }), 'others');
  assert.equal(await by.update_event.effectFor(mc, { id: 'work:1' }), 'own-calendar');
  assert.equal(await by.update_event.effectFor(mc, { id: 'work:1', attendees: ['a@x'] }), 'others');
  assert.equal(await by.delete_event.effectFor(mc, { id: 'work:1' }), 'own-calendar');
  meeting = true;
  assert.equal(await by.update_event.effectFor(mc, { id: 'work:1' }), 'others');
  assert.equal(await by.delete_event.effectFor(mc, { id: 'work:1' }), 'others');
  assert.equal(by.respond_to_event.effectFor, undefined, 'responding always concerns a meeting with others');
});

test('without allowSend, calendar tools refuse before mailing anyone', async () => {
  const mc = core();
  mc.calendar.readEvent = async () => ({ isMeeting: true });
  mc.calendar.createEvent = async () => { throw new Error('must not be reached'); };
  mc.calendar.updateEvent = mc.calendar.deleteEvent = mc.calendar.respondToEvent = mc.calendar.createEvent;
  const by = Object.fromEntries(mailTools({ allowSend: false, sendDisabledHint: 'ask the owner' }).map((t) => [t.name, t]));
  await assert.rejects(by.create_event.run(mc, { subject: 's', start: '2026-11-02 10:00', attendees: ['a@x'] }), /would send mail to other people — disabled: ask the owner/);
  await assert.rejects(by.update_event.run(mc, { id: 'work:1', subject: 'x' }), /would send mail/);
  await assert.rejects(by.delete_event.run(mc, { id: 'work:1' }), /would send mail/);
  await assert.rejects(by.respond_to_event.run(mc, { id: 'work:1', response: 'accept' }), /would send mail/);
});

test('run() returns data; drafts go through the core with prepared bodies', async () => {
  const mc = core();
  const calls = [];
  mc.withClient = async (account, fn) => fn({ draftReply: async (...a) => { calls.push(a); return { draftId: 'work:D', changeKey: 'CK' }; } });
  const by = Object.fromEntries(mailTools().map((t) => [t.name, t]));
  const r = await by.draft_reply.run(mc, { id: 'work:1', body: '**hi**', format: 'markdown' });
  assert.deepEqual(r, { draftId: 'work:D', changeKey: 'CK' });
  assert.equal(calls[0][0], 'work:1');
  assert.match(calls[0][2], /<strong>hi<\/strong>/);
  assert.deepEqual(calls[0][3], { bodyType: 'HTML' });
  const accounts = await by.list_accounts.run(mc, {});
  assert.deepEqual(accounts, [{ name: 'work', provider: 'ews', mail: true, calendar: 'ews', server: 'https://x', email: 'me@x' }]);
});

// a core whose calendar and send are stubs that record every mutation and send
const recordingCore = () => {
  const mc = core();
  const done = [];
  mc.calendar.readEvent = async () => ({ isMeeting: true });
  mc.calendar.createEvent = async () => { done.push('createEvent'); return { id: 'work:E' }; };
  mc.calendar.updateEvent = async () => { done.push('updateEvent'); return { ok: true }; };
  mc.calendar.deleteEvent = async () => { done.push('deleteEvent'); return true; };
  mc.calendar.respondToEvent = async () => { done.push('respondToEvent'); return true; };
  mc.send = async () => { done.push('send'); return true; };
  return { mc, done };
};
const CALLS = {
  send_draft: { id: 'work:D' },
  create_event: { subject: 's', start: '2026-11-02 10:00', attendees: ['a@x'] },
  update_event: { id: 'work:1', subject: 'x' },
  delete_event: { id: 'work:1' },
  respond_to_event: { id: 'work:1', response: 'accept' }
};

test('allowSend as a function is asked live: off refuses, switched on allows, with no rebuild', async () => {
  const { mc, done } = recordingCore();
  let on = false;
  const by = Object.fromEntries(mailTools({ allowSend: () => on, sendDisabledHint: 'ask the owner' }).map((t) => [t.name, t]));
  assert.ok(by.send_draft, 'with a function, send_draft is in the set (it refuses while off)');
  for (const [name, args] of Object.entries(CALLS)) {
    await assert.rejects(by[name].run(mc, args), new RegExp(`^Error: ${name}.* would send mail to other people — disabled: ask the owner$`), name);
  }
  assert.deepEqual(done, []);
  on = true;
  for (const [name, args] of Object.entries(CALLS)) await by[name].run(mc, args);
  assert.deepEqual(done, ['send', 'createEvent', 'updateEvent', 'deleteEvent', 'respondToEvent']);
  on = false;
  await assert.rejects(by.send_draft.run(mc, CALLS.send_draft), /would send mail/);
  assert.equal(done.length, 5);
});

test('allowSend as a function: switched off while the event is being read, update/delete_event refuse and touch nothing', async () => {
  for (const name of ['update_event', 'delete_event']) {
    const { mc, done } = recordingCore();
    let on = true;
    let asked = 0;
    // the read resolves only after sending was switched off meanwhile
    mc.calendar.readEvent = async () => { await new Promise((r) => setTimeout(r, 5)); on = false; return { isMeeting: true }; };
    const by = Object.fromEntries(mailTools({ allowSend: () => { asked++; return on; } }).map((t) => [t.name, t]));
    await assert.rejects(by[name].run(mc, CALLS[name]), /would send mail to other people/, name);
    assert.deepEqual(done, [], `${name}: no mutation, no send`);
    assert.ok(asked >= 1, name);
  }
});

test('allowSend as a function that throws counts as not allowed', async () => {
  const { mc, done } = recordingCore();
  const by = Object.fromEntries(mailTools({ allowSend: () => { throw new Error('config unreadable'); } }).map((t) => [t.name, t]));
  for (const [name, args] of Object.entries(CALLS)) await assert.rejects(by[name].run(mc, args), /would send mail to other people — disabled/, name);
  assert.deepEqual(done, []);
  // and anything but true (a truthy non-boolean, a promise) is not a yes
  const by2 = Object.fromEntries(mailTools({ allowSend: () => Promise.resolve(true) }).map((t) => [t.name, t]));
  await assert.rejects(by2.send_draft.run(mc, CALLS.send_draft), /would send mail/);
  assert.deepEqual(done, []);
});

test('allowSend true (a boolean) still sends a draft through the core', async () => {
  const { mc, done } = recordingCore();
  const by = Object.fromEntries(mailTools({ allowSend: true }).map((t) => [t.name, t]));
  assert.deepEqual(await by.send_draft.run(mc, CALLS.send_draft), { sent: true });
  assert.deepEqual(done, ['send']);
});

// A core whose calendar functions are the real ones, over a fake backend. The tool's own reading
// of the event is the first getEvent; the calendar function's reading is every later one. The
// backend records the notify it was given as is; it would mail unless that is exactly false
// (a backend's default, notify = true, applies to anything left out).
const twoReadings = (first, later = first, { onFirstRead } = {}) => {
  const mc = core();
  const provider = [];
  const mails = [];
  let reads = 0;
  const call = (op, notify) => { provider.push([op, notify]); if (notify !== false) mails.push(op); };
  const fake = {
    getEvent: async () => { reads++; if (reads === 1) onFirstRead?.(); return { changeKey: 'k', ...(reads === 1 ? first : later) }; },
    createEvent: async (o) => { call('createEvent', o.notify); return { id: 'work:E' }; },
    updateEvent: async (o) => { call('updateEvent', o.notify); return { id: o.id }; },
    deleteEvent: async (id, ck, o = {}) => { call('deleteEvent', o.notify); return true; },
    respondToEvent: async (id, ck, r, o = {}) => { call('respondToEvent', o.notify); return true; }
  };
  mc.withClient = async (account, fn) => fn(fake);
  return { mc, provider, mails };
};
const APPOINTMENT = { isMeeting: false };
const MEETING = { isMeeting: true };
const CHANGES = { update_event: { id: 'work:1', subject: 'x' }, delete_event: { id: 'work:1' }, respond_to_event: { id: 'work:1', response: 'accept' } };
const OP = { update_event: 'updateEvent', delete_event: 'deleteEvent', respond_to_event: 'respondToEvent' };

test('the tool decides once: read as an appointment, sending off, the calendar\'s own reading of a meeting mails nobody', async () => {
  for (const allowSend of [false, () => false]) {
    for (const [name, args] of Object.entries(CHANGES)) {
      const { mc, provider, mails } = twoReadings(APPOINTMENT, MEETING);
      const by = Object.fromEntries(mailTools({ allowSend }).map((t) => [t.name, t]));
      await by[name].run(mc, args);
      assert.deepEqual(provider, [[OP[name], false]], `${name}: the provider is told notify: false explicitly`);
      assert.deepEqual(mails, [], name);
    }
  }
});

test('read as a meeting with sending on, the provider is told to notify', async () => {
  for (const allowSend of [true, () => true]) {
    for (const [name, args] of Object.entries(CHANGES)) {
      const { mc, provider } = twoReadings(MEETING);
      const by = Object.fromEntries(mailTools({ allowSend }).map((t) => [t.name, t]));
      await by[name].run(mc, args);
      assert.deepEqual(provider, [[OP[name], true]], name);
    }
  }
});

test('read as a meeting with sending off: refused, no provider call', async () => {
  for (const allowSend of [false, () => false]) {
    for (const [name, args] of Object.entries(CHANGES)) {
      const { mc, provider } = twoReadings(MEETING);
      const by = Object.fromEntries(mailTools({ allowSend }).map((t) => [t.name, t]));
      await assert.rejects(by[name].run(mc, args), /would send mail to other people/, name);
      assert.deepEqual(provider, [], name);
    }
  }
});

test('respond_to_event: sending switched off while the event is read is refused, the provider never asked to notify', async () => {
  let on = true;
  const { mc, provider } = twoReadings(MEETING, MEETING, { onFirstRead: () => { on = false; } });
  const by = Object.fromEntries(mailTools({ allowSend: () => on }).map((t) => [t.name, t]));
  await assert.rejects(by.respond_to_event.run(mc, CHANGES.respond_to_event), /would send mail to other people/);
  assert.deepEqual(provider, []);
});

test('respond_to_event with notify: false records the answer silently, sending off or on', async () => {
  for (const allowSend of [false, true]) {
    const { mc, provider } = twoReadings(MEETING);
    const by = Object.fromEntries(mailTools({ allowSend }).map((t) => [t.name, t]));
    await by.respond_to_event.run(mc, { ...CHANGES.respond_to_event, notify: false });
    assert.deepEqual(provider, [['respondToEvent', false]]);
  }
});

test('create_event without attendees passes an explicit no-notify; with attendees and sending on, notify', async () => {
  for (const allowSend of [false, true]) {
    const { mc, provider } = twoReadings(APPOINTMENT);
    const by = Object.fromEntries(mailTools({ allowSend }).map((t) => [t.name, t]));
    await by.create_event.run(mc, { subject: 's', start: '2026-11-02 10:00' });
    assert.deepEqual(provider, [['createEvent', false]]);
  }
  const { mc, provider } = twoReadings(APPOINTMENT);
  await Object.fromEntries(mailTools({ allowSend: true }).map((t) => [t.name, t])).create_event.run(mc, { subject: 's', start: '2026-11-02 10:00', attendees: ['a@x'] });
  assert.deepEqual(provider, [['createEvent', true]]);
});

test('the calendar functions hand the backend a boolean: a reading without isMeeting never falls back to its default', async () => {
  const { mc, provider, mails } = twoReadings(MEETING, {});
  const by = Object.fromEntries(mailTools({ allowSend: true }).map((t) => [t.name, t]));
  await by.update_event.run(mc, CHANGES.update_event);
  await by.delete_event.run(mc, CHANGES.delete_event);
  assert.deepEqual(provider, [['updateEvent', false], ['deleteEvent', false]]);
  assert.deepEqual(mails, []);
});

// add_attachment: a core whose addAttachment records what it was given
const attachingCore = () => {
  const mc = core();
  const added = [];
  mc.addAttachment = async (id, ck, att) => { added.push(att); return { changeKey: 'CK2' }; };
  return { mc, added };
};

test('add_attachment with readAttachment: exactly its bytes, the path never opened, its throw is the tool\'s error', async () => {
  const missing = path.join(os.tmpdir(), 'mailcore-no-such-dir-' + process.pid, 'report.pdf');
  const asked = [];
  for (const bytes of [Buffer.from('%PDF-1 hello'), new Uint8Array([1, 2, 3, 250])]) {
    const { mc, added } = attachingCore();
    const by = Object.fromEntries(mailTools({ readAttachment: async (p) => { asked.push(p); return bytes; } }).map((t) => [t.name, t]));
    assert.deepEqual(await by.add_attachment.run(mc, { id: 'work:D', path: missing }), { changeKey: 'CK2' });
    assert.equal(added[0].contentBase64, Buffer.from(bytes).toString('base64'));
    assert.equal(added[0].name, 'report.pdf');
    assert.equal(added[0].contentId, 'report.pdf');
    assert.equal(added[0].contentType, 'application/pdf');
  }
  assert.deepEqual(asked, [missing, missing]);
  assert.ok(!fs.existsSync(path.dirname(missing)));
  const { mc, added } = attachingCore();
  const refusing = Object.fromEntries(mailTools({ readAttachment: () => { throw new Error('not a file you may attach'); } }).map((t) => [t.name, t]));
  await assert.rejects(refusing.add_attachment.run(mc, { id: 'work:D', path: missing }), { message: 'not a file you may attach' });
  const sync = Object.fromEntries(mailTools({ readAttachment: () => 'text' }).map((t) => [t.name, t]));
  await assert.rejects(sync.add_attachment.run(mc, { id: 'work:D', path: missing }), /Buffer or a Uint8Array/);
  assert.deepEqual(added, []);
});

test('add_attachment without readAttachment reads the file itself, as before', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-att-'));
  try {
    const file = path.join(dir, 'note.txt');
    fs.writeFileSync(file, 'bonjour');
    const { mc, added } = attachingCore();
    const by = Object.fromEntries(mailTools().map((t) => [t.name, t]));
    await by.add_attachment.run(mc, { id: 'work:D', path: file });
    assert.equal(Buffer.from(added[0].contentBase64, 'base64').toString(), 'bonjour');
    assert.equal(added[0].name, 'note.txt');
    await assert.rejects(by.add_attachment.run(mc, { id: 'work:D', path: path.join(dir, 'gone.txt') }), /ENOENT/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// save_attachments: a core with one message holding one attachment, saved for real into a temp folder
const savingCore = () => {
  const mc = core();
  mc.read = async () => ({ attachments: [{ id: 'a1', name: 'f.txt' }] });
  mc.getAttachment = async () => ({ name: 'f.txt', content: Buffer.from('x'), contentType: 'text/plain' });
  return mc;
};
const withTemp = async (fn) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-save-')));
  try { await fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
};

test('save_attachments: a link inside the attachments folder that leads out is refused, nothing written outside', async () => {
  await withTemp(async (tmp) => {
    const root = path.join(tmp, 'attachments');
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(root); fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(root, 'export'));
    fs.symlinkSync(path.join(tmp, 'nowhere'), path.join(root, 'dangling'));
    const by = Object.fromEntries(mailTools({ attachmentsDir: root }).map((t) => [t.name, t]));
    for (const dir of ['export', 'export/deeper', 'dangling', 'dangling/x']) {
      await assert.rejects(by.save_attachments.run(savingCore(), { id: 'work:1', dir }), /dir must be a folder inside the attachments directory/, dir);
    }
    assert.deepEqual(fs.readdirSync(outside), []);
    assert.ok(!fs.existsSync(path.join(tmp, 'nowhere')));
    // absolute, .. and the like are refused on their text, before anything is made
    for (const dir of [outside, '../outside', 'a/../../outside', 'a/..', '..']) {
      await assert.rejects(by.save_attachments.run(savingCore(), { id: 'work:1', dir }), /dir must be a folder inside/, dir);
    }
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

test('save_attachments: a plain sub-folder works, and so does the default one', async () => {
  await withTemp(async (tmp) => {
    const root = path.join(tmp, 'attachments');
    const by = Object.fromEntries(mailTools({ attachmentsDir: root }).map((t) => [t.name, t]));
    const saved = await by.save_attachments.run(savingCore(), { id: 'work:1', dir: 'sub/inner' });
    assert.deepEqual(saved.map((s) => s.path), [path.join(root, 'sub', 'inner', 'f.txt')]);
    assert.equal(fs.readFileSync(saved[0].path, 'utf8'), 'x');
    const def = await by.save_attachments.run(savingCore(), { id: 'work:1' });
    assert.deepEqual(def.map((s) => s.path), [path.join(root, 'work_1', 'f.txt')]);
  });
});

test('save_attachments: attachmentsDir itself a link works, compared resolved against resolved', async () => {
  await withTemp(async (tmp) => {
    const real = path.join(tmp, 'real-attachments');
    fs.mkdirSync(real);
    const link = path.join(tmp, 'attachments');
    fs.symlinkSync(real, link);
    const by = Object.fromEntries(mailTools({ attachmentsDir: link }).map((t) => [t.name, t]));
    const saved = await by.save_attachments.run(savingCore(), { id: 'work:1', dir: 'sub' });
    assert.ok(fs.existsSync(path.join(real, 'sub', 'f.txt')));
    assert.equal(saved[0].path, path.join(link, 'sub', 'f.txt'), 'named from attachmentsDir as given');
    const def = await by.save_attachments.run(savingCore(), { id: 'work:1' });
    assert.ok(fs.existsSync(path.join(real, 'work_1', 'f.txt')), def[0].path);
    assert.equal(def[0].path, path.join(link, 'work_1', 'f.txt'));
  });
});

test('save_attachments: through a symlinked parent, the saved paths start with attachmentsDir exactly as given', async () => {
  await withTemp(async (tmp) => {
    fs.mkdirSync(path.join(tmp, 'real-parent'));
    fs.symlinkSync(path.join(tmp, 'real-parent'), path.join(tmp, 'parent'));
    const given = path.join(tmp, 'parent', 'attachments');
    const by = Object.fromEntries(mailTools({ attachmentsDir: given }).map((t) => [t.name, t]));
    const saved = await by.save_attachments.run(savingCore(), { id: 'work:1', dir: 'sub' });
    assert.equal(saved.length, 1);
    assert.ok(saved[0].path.startsWith(given + path.sep), saved[0].path);
    assert.equal(saved[0].path, path.join(given, 'sub', 'f.txt'));
    assert.equal(fs.readFileSync(saved[0].path, 'utf8'), 'x');
    assert.ok(fs.existsSync(path.join(tmp, 'real-parent', 'attachments', 'sub', 'f.txt')));
  });
});

test('the draft tools go through the core\'s draft-only methods: delete_draft is deleteDraft, never the generic deleteItem; a refusal is the tool\'s error', async () => {
  const mc = core();
  const asked = [];
  const refuse = (what) => async (...a) => { asked.push([what, ...a]); throw Object.assign(new Error(`not a draft: ${a[0]?.id ?? a[0]}`), { code: 'NOT_A_DRAFT' }); };
  mc.deleteItem = async () => { throw new Error('the generic delete must not be reached'); };
  mc.deleteDraft = refuse('deleteDraft');
  mc.updateDraft = refuse('updateDraft');
  mc.addAttachment = refuse('addAttachment');
  mc.send = refuse('send');
  const by = Object.fromEntries(mailTools({ allowSend: true, readAttachment: async () => Buffer.from('x') }).map((t) => [t.name, t]));
  const id = 'work:INBOX-MESSAGE';
  await assert.rejects(by.delete_draft.run(mc, { id }), { code: 'NOT_A_DRAFT', message: `not a draft: ${id}` });
  await assert.rejects(by.update_draft.run(mc, { id, changeKey: 'k', subject: 's' }), { code: 'NOT_A_DRAFT' });
  await assert.rejects(by.add_attachment.run(mc, { id, path: '/x/a.txt' }), { code: 'NOT_A_DRAFT' });
  await assert.rejects(by.send_draft.run(mc, { id }), { code: 'NOT_A_DRAFT' });
  assert.deepEqual(asked.map((a) => a[0]), ['deleteDraft', 'updateDraft', 'addAttachment', 'send']);
});
