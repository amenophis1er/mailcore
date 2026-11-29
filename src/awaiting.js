// "Who am I keeping waiting?" — threads whose last message is theirs and I
// never answered — and thread lookup by message id.
//
// Threads are keyed by Exchange ConversationId when there is one, else by the
// Message-ID / In-Reply-To chain, else by the normalized subject. Inbound mail
// comes from the encrypted cache (headers, recipients, bulk flag and body
// are there for everything the watcher has seen); my own messages come from
// Sent Items on the server, plus my own mail found in the inbox. Nothing
// here needs a model: the judgment stays with whoever reads the result.


const MAX_BODY_FETCHES = 40; // inbound candidates without a cached body/recipients → one GetItem each, at most
const MAX_RECIPIENT_READS = 25; // sent messages whose recipients are read one by one (Exchange), per account
const SENT_PAGE = 100;
const SENT_MAX = 1000;

const BULK_SENDER = /(^|[.\-_])(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|noreply|notifications?|notify|alerts?|alerting|newsletter|news|marketing|mailer|bounce|mailer-daemon|postmaster|digest|updates?|billing|receipts?|invoices?|orders?|shipping|delivery|informeddelivery|info|hello|team|support|security|service|services|customerservice|customercare|account|accounts|register|verify|verification|member|members|membership|rewards|offers|promotions?|calendar-notification|jira|github|gitlab|slack|zoom|linkedin|automated|robot|bot|system|admin)([.\-_@]|$)/i;
// whom no one answers from: mail I sent to them waits on nobody (support@, team@ and the like do answer)
const ROBOT = /(^|[.\-_])(no[-_.]?reply|do[-_.]?not[-_.]?reply|donotreply|noreply|notifications?|mailer-daemon|postmaster|bounces?|automated|robot)([.\-_@]|$)/i;
const BULK_DOMAIN = /^(e|em|email|mail|news|newsletter|info|notify|notifications?|alerts?|marketing|promo|go|reply|bounce|list|lists|t|click|links?)\./i; // e.pnc.com, email.apple.com, news.x.com…
const BULK_BODY = /\b(unsubscribe|opt[- ]?out|manage (your )?(email )?preferences|se d[ée]sabonner|d[ée]sinscri|ne pas r[ée]pondre|do not reply|don't reply|this is an automated (message|email|notification)|automated message|this mailbox is not monitored|boîte (mail )?non surveillée)\b/i;
const CALENDAR_SUBJECT = /^(invitation|accepted|tentative|declined|cancell?ed|updated invitation|réunion|invitation mise à jour|accepté|refusé)\s*[:(]/i;
// What reads as a request made to the reader. A question mark counts where it ends a sentence (after a word, a
// closing quote or bracket, "…" or a unit; French sets a space before it), not inside a link and not before more of a
// word ("a?b"). "please" counts unless it opens what every notice says ("please do not reply", "please visit",
// "please note"); "merci de" unless it thanks for something ("merci de votre confiance"); "reminder" alone is a
// notice's word ("Payment reminder"), "friendly reminder" and "remind me" a person's. These are words, not
// understanding: a notice's "Need help?" still counts.
const ASK_PATTERNS = [
  /[\p{L}\p{M}\p{N}"'»”’)\]%€$£.…*_][ \u00a0\u202f]{0,2}\?(?![\p{L}\p{N}=&/])/u,
  /\b(can|could|would|will)\s+you\b/i,
  /\bplease\b(?!\s+(do\s+not\s+reply|don['’]?t\s+reply|do\s+not\s+respond|note\b|visit\b|click\b|log\s?in\b|sign\s?in\b|go\s+to\b|allow\b|be\s+(advised|aware|informed|sure)\b|contact\s+us\b|call\s+us\b|find\s+(attached|enclosed|below)\b|see\s+(below|attached|our|the)\b|refer\b|disregard\b|ignore\b|verify\b|use\s+the\b|try\s+again\b|retain\b|keep\s+this\b))/i,
  /\blet\s+me\s+know\b/i, /\bdeadline\b/i, /\bby\s+(eod|end\s+of\s+day|tomorrow|monday|tuesday|wednesday|thursday|friday)\b/i,
  /\bthoughts\??/i, /\bwaiting\s+(for|on)\s+(you|your)\b/i, /\bfollow(ing)?[ -]up\b/i,
  /\bremind\s+(me|us)\b/i, /\b(gentle|friendly|quick|kind|just\s+a)\s+reminder\b/i, /\b(asap|urgent)\b/i,
  /\b(peux|pouvez|pourrais|pourriez)[- ]?(tu|vous)\b/i, /\bmerci\s+de\s+(?!(votre|vos|ton|ta|tes|la|le|les|l['’]|cette?|ces)\b)\S/i, /\bs'il\s+(te|vous)\s+pla[iî]t\b/i, /\bstp\b|\bsvp\b/i,
  /\btiens[- ]moi\s+au\s+courant\b|\btenez[- ]moi\s+au\s+courant\b/i, /\bdate\s+limite\b|\béchéance\b/i, /\bc'est\s+urgent\b|\burgent\b/i,
  /\b(je|nous)\s+(me\s+permets\s+de\s+)?(te|vous)\s+relan[cç](e|er|ons)\b|\b(petite\s+)?relance\s+(concernant|au\s+sujet|pour|sur|:)/i, /\bqu'en\s+(penses|pensez)[- ](tu|vous)\b/i
];
// Links, as a plain-text body carries them: bare, or in <> or []. A link runs to the next space or bracket and no
// further, so a body of a thousand unclosed brackets costs no more than its length.
const LINKS = /[<[]?\b(?:(?:https?|ftp):\/\/|www\.|mailto:)[^\s<>\]]+[>\]]?/gi;
const AFTER_LINK = '.,;:!?)>]\'"';
/** Whether a link is followed by a question mark that ends the sentence, not its own ("…the site: https://x.example?"): read from its end, once. */
function endsQuestion(link) {
  let i = link.length - 1;
  let asked = false;
  while (i >= 0 && AFTER_LINK.includes(link[i])) { if (link[i] === '?') asked = true; i--; }
  return asked && i >= 0 && link[i] !== '=' && link[i] !== '&';
}
/** A link out of a text, keeping the question mark that ends the sentence it closes. */
const unlinked = (text) => text.replace(LINKS, (link) => (endsQuestion(link) ? ' link?' : ' link'));
/** What is read of a body for a request: its start is enough, and a body of megabytes is not read to its end. */
const ASK_READ = 20000;

export function normalizeSubject(s) {
  return String(s || '').replace(/^\s*((re|fw|fwd|tr|aw|wg)\s*:\s*)+/i, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Whether a plain-text body asks its reader something, above what it quotes: a question, or the words of a request. */
export function askedSomething(text) {
  const t = unlinked(unquoted(String(text || '').slice(0, ASK_READ * 4)).slice(0, ASK_READ));
  return ASK_PATTERNS.some((re) => re.test(t));
}

/** Drop quoted replies and signatures from a plain-text body. */
export function unquoted(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (const l of lines) {
    if (/^\s*>/.test(l)) break;
    if (/^\s*(On .{3,200}? wrote:|Le .{3,200}? a écrit\s*:|-{3,}\s*Original Message\s*-{3,}|_{10,}|From:\s.+|De\s?:\s.+)\s*$/i.test(l)) break;
    if (/^\s*--\s*$/.test(l)) break;
    out.push(l);
  }
  return out.join('\n').trim();
}

export function snippet(text, n = 200) {
  const t = unquoted(text).replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

/** Mail from a sender that is a service, not a person (no-reply, newsletters, billing…), or marked bulk. */
export function looksBulk(m) {
  if (m.isBulk === true) return true;
  const e = String(m.fromEmail || '').toLowerCase();
  if (!e) return true;
  const [local, domain = ''] = e.split('@');
  if (BULK_SENDER.test(local) || BULK_SENDER.test(e) || BULK_DOMAIN.test(domain)) return true;
  if (m.bodyText && BULK_BODY.test(unquoted(m.bodyText))) return true;
  return false;
}

function sameAddress(a, b) { return !!a && !!b && String(a).toLowerCase() === String(b).toLowerCase(); }

/** Threads in `messages` (inbound + mine), keyed as described above. */
export function groupThreads(messages) {
  const byMsgId = new Map();
  for (const m of messages) if (m.messageId) byMsgId.set(m.messageId, m);
  const root = (m, seen = new Set()) => { // follow In-Reply-To up to the first message we know
    if (!m.inReplyTo || !byMsgId.has(m.inReplyTo) || seen.has(m.inReplyTo)) return m;
    seen.add(m.inReplyTo);
    return root(byMsgId.get(m.inReplyTo), seen);
  };
  const keyOf = (m) => {
    if (m.conversationId) return 'c:' + m.conversationId;
    const r = root(m);
    if (r.messageId && r !== m) return 'm:' + r.messageId;
    // something here answers it: the chain starts with it (before the subject fallback, or its answer would be a thread apart)
    if (r.messageId && messages.some((o) => o !== m && o.inReplyTo === m.messageId)) return 'm:' + r.messageId;
    if (m.inReplyTo && !byMsgId.has(m.inReplyTo)) return 's:' + normalizeSubject(m.subject); // reply to something we never saw
    return 's:' + normalizeSubject(m.subject);
  };
  const threads = new Map();
  for (const m of messages) {
    const k = keyOf(m);
    if (!threads.has(k)) threads.set(k, []);
    threads.get(k).push(m);
  }
  for (const list of threads.values()) list.sort((a, b) => new Date(a.received) - new Date(b.received));
  return threads;
}

/**
 * awaitingReply, awaitingThem and getThread bound to one mailcore instance
 * (its accounts, clients and cache).
 */
export function awaitingApi(core) {
  const withAuthRetry = (fn, onRefresh, account) => core.withAuthRetry(fn, onRefresh, account);
  const selectAccounts = (account) => core.selectAccounts(account);
  const readMessage = (id, opts) => core.read(id, opts);
  const cache = core.cache;

  /** Sent Items since `sinceIso`, paged, as list items (fromMe: true). */
  async function fetchSent(account, sinceIso, onError) {
    const out = [];
    for (let offset = 0; offset < SENT_MAX; offset += SENT_PAGE) {
      let page;
      try {
        page = await withAuthRetry((c) => c.findInbox({ folder: 'sent', sinceIso, limit: SENT_PAGE, offset }), null, account);
      } catch (e) {
        onError?.(account, e);
        break;
      }
      out.push(...page.map((m) => ({ ...m, fromMe: true })));
      if (page.length < SENT_PAGE) break;
    }
    return out;
  }

  /**
   * One account's mail of the last days as threads, oldest message first in
   * each: what came in (the cache first, complete for what the watcher has
   * seen, else the server) and what I sent (Sent Items). null when the account
   * cannot be read (onError is told).
   */
  async function gather(name, sinceIso, onError) {
    let me = '';
    try { me = await withAuthRetry((c) => c.selfEmail(), null, name); } catch (e) { onError?.(name, e); return null; }
    const aliases = new Set([me, ...(core.accounts[name]?.aliases || []).map((a) => String(a).toLowerCase())]);
    const isMe = (addr) => aliases.has(String(addr || '').toLowerCase());

    let inbound = [];
    if (cache.cachedAccounts().includes(name)) inbound = cache.cachedSince(name, sinceIso);
    if (!inbound.length) {
      for (let offset = 0; offset < 1000; offset += 100) {
        let page = [];
        try { page = await withAuthRetry((c) => c.findInbox({ sinceIso, limit: 100, offset }), null, name); } catch (e) { onError?.(name, e); break; }
        inbound.push(...page);
        if (page.length < 100) break;
      }
    }
    const sent = await fetchSent(name, sinceIso, onError);

    // rows cached before the server's thread id was kept (IMAP) have none, and the sent listing
    // has: half a thread with an id and half without would be two threads. Until the cache has
    // caught up, this account is threaded by its reply chains, as it was.
    const mixed = inbound.some((m) => !m.conversationId);
    const plain = (m) => (mixed ? { ...m, conversationId: '' } : m);
    const all = [...inbound.map((m) => ({ ...plain(m), fromMe: isMe(m.fromEmail) })), ...sent.map(plain)];
    return { me, isMe, all, threads: groupThreads(all), inbound: inbound.length, sent: sent.length };
  }

  /**
   * The accounts' gathered mail, read for all of them at once (each account on its own: one slow server does not
   * hold the others back), and once per call: `memo` shares it between awaitingReply and awaitingThem.
   * Also says whether an address is mine on any account (mail between my own accounts waits on no one).
   */
  async function gatherAll(names, sinceIso, onError, memo) {
    const one = (name) => {
      const key = `${name}|${sinceIso}`;
      if (memo?.has(key)) return memo.get(key);
      const p = gather(name, sinceIso, onError);
      memo?.set(key, p);
      return p;
    };
    const got = await Promise.all(names.map(one));
    const mine = new Set();
    for (const a of Object.values(core.accounts)) {
      for (const v of [a.email, a.username, ...(a.aliases || [])]) if (typeof v === 'string' && v.includes('@')) mine.add(v.toLowerCase());
    }
    for (const g of got) if (g?.me) mine.add(g.me.toLowerCase());
    // me+anything@example.com is me@example.com
    const plain = (addr) => String(addr || '').toLowerCase().replace(/\+[^@]*@/, '@');
    for (const a of [...mine]) mine.add(plain(a));
    return { got, anyMine: (addr) => mine.has(String(addr || '').toLowerCase()) || mine.has(plain(addr)) };
  }

  /**
   * awaitingThem({ account?, days = 14, limit = 50, olderThanHours = 0 }) →
   * { threads }: the other way round from awaitingReply, "who am I waiting
   * on?": threads whose last message is mine, sent to someone else, with no
   * answer since. Calendar answers and mail to myself alone are left out.
   */
  async function awaitingThem({ account, days = 14, limit = 50, olderThanHours = 0, onError, memo, sinceIso: from } = {}) {
    const names = selectAccounts(account);
    const sinceIso = from || new Date(Date.now() - Math.max(1, days) * 86400e3).toISOString();
    const before = Date.now() - Math.max(0, olderThanHours) * 3600e3;
    const results = [];
    const all = await gatherAll(names, sinceIso, onError, memo);
    for (const [k, name] of names.entries()) {
      const got = all.got[k];
      if (!got) continue;
      const isMe = all.anyMine; // to my own other account is to no one
      // an answer read and archived (or filed away by a rule) is an answer: the archive of the window counts too
      let threads = got.threads;
      try {
        const archived = await withAuthRetry((c) => c.findInbox({ folder: 'archive', sinceIso, limit: 100 }), null, name);
        if (archived.length) {
          const seen = new Set(got.all.map((m) => m.messageId).filter(Boolean));
          const more = archived.filter((m) => !m.messageId || !seen.has(m.messageId)).map((m) => ({ ...m, fromMe: got.isMe(m.fromEmail) || isMe(m.fromEmail), ...(got.all.some((x) => !x.conversationId) ? { conversationId: '' } : {}) }));
          if (more.length) threads = groupThreads([...got.all, ...more]);
        }
      } catch { /* no archive folder: the inbox and Sent are what there is */ }
      let reads = 0;
      for (const list of threads.values()) {
        const last = list[list.length - 1];
        if (!last.fromMe || CALENDAR_SUBJECT.test(last.subject || '')) continue;
        if (new Date(last.received).getTime() > before) continue;
        // Whom it went to (To and Cc), other than me, by address: from the listing (IMAP gives them), else read from the
        // message (Exchange's listing shows names only, and To only), a bounded number of times; past that, the names shown
        let to = Array.isArray(last.toPeople) ? last.toPeople : last.to || last.cc ? [...(last.to || []), ...(last.cc || [])] : null;
        if (!to && reads < MAX_RECIPIENT_READS) {
          reads++;
          try { const full = await readMessage(last.id, { bodyType: 'Text' }); to = [...(full.to || []), ...(full.cc || [])]; } catch (e) { onError?.(name, e); }
        }
        let people;
        // a robot (no-reply, notifications…) answers no one: mail to it waits on nobody
        if (to) people = to.filter((r) => r.email && !isMe(r.email) && !ROBOT.test(String(r.email).split('@')[0])).map((r) => r.name || r.email);
        else {
          // names only: those that are my own address, or my own name written another way round, are left out
          const words = (n) => String(n).toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
          const myName = words(last.fromName || '');
          people = String(last.displayTo || '').split(/;\s*/).filter((n) => n && !isMe(n) && (!myName || words(n) !== myName));
        }
        if (!people.length) continue;
        const theirs = list.filter((m) => !m.fromMe);
        results.push({
          account: name,
          threadId: last.conversationId || list[0].messageId || normalizeSubject(last.subject),
          subject: last.subject || '(no subject)',
          lastMessageId: last.id,
          to: people.slice(0, 6),
          sent: last.received,
          messages: list.length,
          lastTheirsAt: theirs.length ? theirs[theirs.length - 1].received : null
        });
      }
    }
    results.sort((a, b) => new Date(b.sent) - new Date(a.sent));
    return { threads: results.slice(0, Math.max(1, limit)) };
  }

  /**
   * awaitingReply({ account?, days = 28, limit = 50, includeCc = true, since? })
   * → { threads: [...], scanned: { inbound, sent }, cursor }
   */
  async function awaitingReply({ account, days = 28, limit = 50, includeCc = true, since, onError, memo, sinceIso: from } = {}) {
    const names = selectAccounts(account);
    const sinceIso = from || new Date(Date.now() - Math.max(1, days) * 86400e3).toISOString();
    const results = [];
    let scannedInbound = 0;
    let scannedSent = 0;
    const all = await gatherAll(names, sinceIso, onError, memo);
    for (const [k, name] of names.entries()) {
      const got = all.got[k];
      if (!got) continue;
      const { isMe, threads } = got;
      scannedInbound += got.inbound;
      scannedSent += got.sent;
      const candidates = [];
      for (const [key, list] of threads) {
        const last = list[list.length - 1];
        if (last.fromMe || all.anyMine(last.fromEmail)) continue; // from me, here or on another of my accounts
        if (CALENDAR_SUBJECT.test(last.subject || '')) continue;
        if (looksBulk(last)) continue; // headers prove bulk; the sender/body heuristics catch the automated mail that carries none
        if (since && new Date(last.received) <= new Date(since)) continue;
        candidates.push({ key, list, last });
      }
      // bulk flag from the headers for candidates the cache has not judged yet (one batched call, persisted)
      const unjudged = candidates.map((c) => c.last).filter((m) => m.isBulk == null && m.id);
      if (unjudged.length) {
        try {
          const flags = await withAuthRetry((c) => c.bulkFlags(unjudged.map((m) => m.id)), null, name);
          for (const m of unjudged) if (flags.has(m.id)) { m.isBulk = flags.get(m.id); try { cache.setBulk(m.id, m.isBulk); } catch {} }
        } catch (e) { onError?.(name, e); }
      }
      // recipients + body for the rest the cache has no body for (bounded)
      let fetches = 0;
      for (const c of candidates) {
        const m = c.last;
        if (m.isBulk === true || (m.to && m.cc) || fetches >= MAX_BODY_FETCHES) continue;
        fetches++;
        try {
          const full = await readMessage(m.id, { bodyType: 'Text' });
          Object.assign(m, { to: full.to || [], cc: full.cc || [], isBulk: full.isBulk ?? m.isBulk, bodyText: full.body });
        } catch (e) { onError?.(name, e); }
      }
      for (const { list, last } of candidates) {
        if (looksBulk(last)) continue; // re-check: the body may have arrived with the fetch
        const inTo = (last.to || []).some((r) => isMe(r.email));
        const inCc = (last.cc || []).some((r) => isMe(r.email));
        let addressed = inTo ? 'to' : inCc ? 'cc' : null;
        if (!addressed && last.to == null) addressed = 'unknown'; // recipients never fetched (budget) — keep, flagged
        if (!addressed) continue; // a list or a bulk sender: I am not a recipient
        if (addressed === 'cc' && !includeCc) continue;
        const mine = list.filter((m) => m.fromMe);
        const others = new Map();
        for (const m of list) {
          if (!m.fromMe && m.fromEmail && !isMe(m.fromEmail)) others.set(m.fromEmail.toLowerCase(), m.fromName || m.fromEmail);
          for (const r of [...(m.to || []), ...(m.cc || [])]) if (r.email && !isMe(r.email)) others.set(r.email.toLowerCase(), r.name || r.email);
        }
        const body = last.bodyText || '';
        results.push({
          account: name,
          threadId: last.conversationId || list[0].messageId || normalizeSubject(last.subject),
          subject: last.subject || '(no subject)',
          lastMessageId: last.id,
          changeKey: last.changeKey || '',
          from: last.fromName || last.fromEmail,
          fromEmail: last.fromEmail,
          received: last.received,
          addressed,
          participants: [...others].map(([email, name]) => ({ name, email })).slice(0, 12),
          messages: list.length,
          theirsSinceMyLast: list.slice(mine.length ? list.lastIndexOf(mine[mine.length - 1]) + 1 : 0).filter((m) => !m.fromMe).length,
          myLastReplyAt: mine.length ? mine[mine.length - 1].received : null,
          isRead: last.isRead,
          askedSomething: askedSomething(body),
          snippet: snippet(body)
        });
      }
    }
    results.sort((a, b) => new Date(b.received) - new Date(a.received));
    const threads = results.slice(0, Math.max(1, limit));
    return {
      threads,
      scanned: { inbound: scannedInbound, sent: scannedSent, days },
      cursor: results.length ? results[0].received : since || sinceIso
    };
  }

  /**
   * getThread({ id?, subject?, days = 14, account?, limit = 50 }) → messages of
   * one thread across Inbox and Sent, oldest first. With `id`, the thread is the
   * message's ConversationId (Exchange) or Message-ID chain (IMAP); subject
   * matching is the fallback and the only option without an id.
   */
  async function getThread({ id, subject, days = 14, account, limit = 50, onError } = {}) {
    const span = Math.min(90, Math.max(1, days));
    let seed = null;
    if (id) {
      seed = await readMessage(id, { bodyType: 'Text' });
      subject = seed.subject;
      account = seed.account || account || id.split(':')[0];
    }
    if (!subject) throw new Error('getThread: pass id or subject');
    const normalized = normalizeSubject(subject);
    const sinceIso = new Date(Date.now() - span * 86400e3).toISOString();
    const names = selectAccounts(account);
    const found = [];
    // every account and folder at once: each search is a round trip (a login, on IMAP)
    await Promise.all(names.flatMap((name) => ['inbox', 'sent'].map(async (folder) => {
      try {
        // The server's own thread, where it keeps one and can be asked by it (Gmail): looked up at once, whatever its
        // age. Else by subject (live, inbox too: cached rows may predate the server's thread id): months of mail read through.
        const byThread = seed?.conversationId ? await withAuthRetry((c) => (typeof c.findThread === 'function' ? c.findThread({ folder, threadId: seed.conversationId, limit: 100 }) : null), null, name) : null;
        const items = byThread ?? await withAuthRetry((c) => c.findInbox({ folder, subjectContains: normalized, sinceIso, limit: 100, live: true }), null, name);
        found.push(...items.map((m) => ({ ...m, folder })));
      } catch (e) { onError?.(name, e); }
    })));
    // (what the server's own thread holds is its thread, whatever a message of it is titled)
    let items = found.filter((m) => normalizeSubject(m.subject) === normalized || (!!seed?.conversationId && m.conversationId === seed.conversationId));
    if (seed) {
      // a cached copy from before the server's thread id was kept: the search found the message too
      if (!seed.conversationId) seed.conversationId = items.find((m) => m.id === seed.id)?.conversationId || '';
      if (seed.conversationId) {
        // the server's thread, and nothing else: when none of it is in these folders (a mail opened
        // from the archive), a shared subject is not a reason to show other mail
        items = items.filter((m) => m.conversationId === seed.conversationId);
      } else {
        // no thread id (plain IMAP): the messages tied to the opened one by In-Reply-To, directly or
        // through each other. A shared subject alone is no thread: notifications all read "You have
        // 1 new message".
        const self = items.find((m) => m.id === seed.id) || seed;
        const ids = new Set([self.messageId || seed.messageId].filter(Boolean)); // Message-IDs in the thread
        const parents = new Set([self.inReplyTo || seed.inReplyTo].filter(Boolean)); // what its messages answer
        const chain = new Set([seed.id]);
        for (let grew = true; grew;) {
          grew = false;
          for (const m of items) {
            if (chain.has(m.id)) continue;
            if (!(m.messageId && parents.has(m.messageId)) && !(m.inReplyTo && (ids.has(m.inReplyTo) || parents.has(m.inReplyTo)))) continue;
            chain.add(m.id);
            if (m.messageId) ids.add(m.messageId);
            if (m.inReplyTo) parents.add(m.inReplyTo);
            grew = true;
          }
        }
        items = items.filter((m) => chain.has(m.id));
      }
      if (!items.some((m) => m.id === seed.id)) items.push({ ...seed, folder: 'inbox' });
    }
    const seen = new Set();
    items = items.filter((m) => !seen.has(m.id) && seen.add(m.id));
    items.sort((a, b) => new Date(a.received) - new Date(b.received));
    return items.slice(-limit);
  }

  return { awaitingReply, awaitingThem, getThread };
}
