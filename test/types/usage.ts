// Compiled (not run) by `npm run typecheck`: the public API as a strict
// NodeNext TypeScript consumer sees it.
import { createMailcore, summarize, syncFolder, reconcileCache, reconcileSent, EventLog, matchRule, parseWhen, googleContacts, googleContactOf, type Mailcore, type ListItem, type CredentialsProvider, type GoogleContact, type GoogleContactsResult } from '@amenophis1er/mailcore';

const credentials: CredentialsProvider = {
  async getPassword(account, { refresh }) {
    return { username: account.username, password: refresh ? 'fresh' : 'cached' };
  },
  google: { get: async () => null, set: async () => {} }
};

const mc: Mailcore = createMailcore({
  accounts: { work: { provider: 'ews', host: 'https://mail.example.org', email: 'me@example.org' }, fm: { provider: 'jmap', email: 'me@example.org', jmap: { session: 'https://api.fastmail.com/jmap/session' } } },
  credentials,
  dataDir: '/tmp/mailcore-types',
  cacheKey: ({ create }) => (create ? 'k' : null),
  log: (m) => console.log(m)
});

async function main(): Promise<void> {
  const items: ListItem[] = await mc.find(undefined, { unreadOnly: true, limit: 10 }, (account, e) => console.error(account, e.message));
  const msg = await mc.read(items[0]!.id);
  const body: string = msg.body;
  const draft = await mc.reply(msg.id, 'Thanks', { all: true });
  const id: string | null = draft.draftId;
  const events = await mc.calendar.listEvents({ start: parseWhen('today'), end: '+7d' });
  const slots = await mc.calendar.findFreeSlots({ emails: ['a@example.org'], durationMinutes: 30 });
  const count: number = mc.client.length + events.length + slots.slots.length + body.length + (id ? 1 : 0);
  const w = await mc.watch({ pollSeconds: 30 });
  w.on('mail', ({ account, items }) => {
    const rule = matchRule([{ name: 'boss', senders: 'boss@' }], items[0]!, account);
    console.log(rule?.name, count);
  });
  w.on('calendar', ({ changes }) => changes.filter((c) => c.loud));
  await w.start();
  const log = new EventLog();
  log.append('newmail', { account: 'work', rule: 'boss' });
  const r = await log.wait({ after: 0, timeout: 10, filter: { match: 'all' } });
  for await (const e of log.events({ after: r.cursor })) {
    if (e.gap) console.log('resync, lost', e.lost);
    else console.log(e.seq);
  }
  const cached = mc.cache.findCached(['work'], { fromMe: 'me@example.org', unreadOnly: true });
  const c = await mc.client('work');
  const closed: Promise<void> = c.close();
  await closed;
  console.log(cached.length);
  // what an app's daemon and panel use
  const flagged = await mc.find('work', { flaggedOnly: true });
  const moved: Map<string, string | null> = await mc.moveItems(flagged.map((i) => i.id), 'archive', { onError: (a, e) => console.error(a, e.message) });
  await mc.setFlag(flagged[0]!.id, false);
  const them = await mc.awaitingThem({ days: 7, memo: new Map(), olderThanHours: 24 });
  const all = await mc.calendar.listAllEvents({ start: new Date(), end: '+7d' });
  const counts: Map<string, number> = mc.cache.threadCounts(flagged);
  const people = mc.people('ann', { limit: 5 });
  const changes = await c.changesIn('inbox', { mark: null });
  const gate = { blocked: () => false, ok: () => {}, failed: (e: Error) => console.error(e.message) };
  const gated = await mc.watch({ authGate: () => gate, onBody: (account, m) => console.log(account, m.authHeaders?.results.length) });
  gated.on('stream', ({ account, state, streaming }) => console.log(account, state, streaming === summarize({ [account]: { state } })));
  gated.on('mailchanged', (c) => console.log(c.account, 'gone' in c ? c.gone : c.changed, 'added' in c ? c.added + c.read + c.flagged : 0));
  const synced = await mc.watch({ sync: true, keepConnection: true });
  synced.on('drafts', ({ account }) => console.log(account));
  const step = await syncFolder(mc, c, 'work', 'inbox', { allFlags: true, alive: () => true });
  const settled = await reconcileCache(mc, c, 'work', { dryRun: true });
  const sentThreads = await reconcileSent(mc, c, 'work');
  console.log(step && 'reset' in step ? step.reset : step?.items?.length, settled?.complete, sentThreads?.added);
  gated.on('fresh', ({ account, items }) => console.log(account, items.filter((i) => i.isRead).length));
  await mc.stream('work', { onNewMail: (how) => console.log(how), onDraftsChange: () => {}, authGate: gate });
  console.log(moved.size, them.threads[0]?.to, all.calendars[0]?.writable, counts.size, people[0]?.n, changes?.reset);
  const g: GoogleContactsResult = await mc.google.contacts('g', { lists: ['saved'] });
  const first: GoogleContact | undefined = g.saved?.[0];
  const direct = await googleContacts('g', { accessToken: mc.google.accessToken, maxPages: 2 });
  console.log(first?.photo, first?.kind === 'saved', direct.errors[0]?.code, googleContactOf({}, 'other'));
}
void main;

import { mailTools, mailInstructions, MAIL_INSTRUCTIONS, type MailTool, type MailToolEffect } from '@amenophis1er/mailcore/tools';
const manifest: MailTool[] = mailTools({ allowSend: false }); // no core needed
const text: string = MAIL_INSTRUCTIONS;
let sendingOn = false;
const live: MailTool[] = mailTools({ allowSend: () => sendingOn, sendDisabledHint: 'turn it on' }); // asked at each call
const checked: MailTool[] = mailTools({ attachmentsDir: '/data/attachments', readAttachment: async (p: string) => new Uint8Array(p.length) }); // bytes from the product's own read
void checked;
sendingOn = true;
void manifest; void text; void live;
async function tools(core: Mailcore): Promise<void> {
  const list: MailTool[] = mailTools({ allowSend: false });
  for (const t of list) {
    const parsed = t.input.parse({});
    const effect: MailToolEffect = t.effectFor ? await t.effectFor(core, parsed) : t.effect;
    if (effect !== 'others') console.log(t.name, await t.run(core, parsed, { signal: AbortSignal.timeout(1000) }));
  }
  console.log(mailInstructions({ allowSend: false, name: 'an-app' }));
}
void tools;

// a draft-changing call may hand back a new id (IMAP and JMAP write the draft again): the next call uses it
async function removeThenSend(core: Mailcore, id: string, ck: string | null): Promise<boolean> {
  const added = await core.addAttachment(id, ck, { name: 'a.txt', contentBase64: 'eA==' });
  const afterAdd: string = added.draftId ?? id;
  const removed = await core.removeAttachment(afterAdd, added.changeKey, 'a.txt');
  const next: string = removed.draftId ?? afterAdd;
  const edited = await core.updateDraft({ id: next, changeKey: removed.changeKey ?? '', subject: 's' });
  return core.send(edited.draftId ?? next, edited.changeKey);
}
void removeThenSend;
