// Watching mail accounts: one poll ticker and one push stream (EWS streaming
// notifications, IMAP IDLE or a JMAP event source) per account; the interval stays as a safety
// net for both. New mail is detected against a seen-set kept in the core's
// state store, and headers (plus bodies of new mail) go to the cache.
//
//   const w = await core.watch({ pollSeconds: 30 });
//   w.on('mail', ({ account, items }) => …)   // new unread mail of one poll
//   w.start();
//
// Events:
//   'fresh'     { account, items }       all new mail of a poll, read or not (after the baseline, before 'mail')
//   'mail'      { account, items }       new, unread mail (after the first poll, which only sets the baseline)
//   'baseline'  { account, count }       first poll of an account
//   'poll'      { account, items }       every successful poll (all items listed)
//   'mailchanged' { account, changed } | { account, gone }   cached rows a poll found read/flagged elsewhere, or dropped
//   'failure'   { account, error, failures }   a poll failed (failures in a row)
//   'stream'    { account, state, streaming }   push state: connected | reconnecting | off; streaming: summarize() of all
//   'calendar'  { account, changes }     calendar changes (with calendar: true), see calendar-watch.js
//   'reminder'  { account, minutes, …event }
//
// Rules, alerts and actions are the caller's: see rules.js for matching.
//
// authGate (optional): (account) => { blocked(), ok(), failed(err) }, one
// per account, shared by its poll, push stream and calendar watcher, so a
// sign-in the server rejects is not retried at every poll (which can lock
// the account out). While blocked() the account is not polled, its stream
// does not reconnect and its calendar is not refreshed.
//
// onBody (optional): (account, message) => void, told of each body the
// watcher fetched and stored in the cache (the message as fetched: its
// authHeaders among the rest). A hook that throws is logged, nothing more.

import { EventEmitter } from 'node:events';
import { calendarProvider, hasMail } from './accounts.js';
import { isAuthError } from './client.js';

const SEEN_MAX = 4000;
/** How long a check waits for an onBody hook before it goes on without it. */
const ON_BODY_MS = 5000;
const LATE = Symbol('late');

/**
 * What is known as seen (a Set, oldest first), with what a check just listed moved to its end; the newest `max`
 * of it, as a list. Moved, not only added: the list is one for all the accounts and is cut at its old end, so the
 * mail of a quiet inbox, listed at every check, must not be what a busier account pushes out. It would be taken
 * as new again, and announced.
 */
export function seenWith(known, listed, max = SEEN_MAX) {
  for (const v of listed) { if (!v) continue; known.delete(v); known.add(v); }
  const all = Array.from(known);
  return all.length > max ? all.slice(all.length - max) : all;
}

/** Push across the accounts, in one word (what a status line says): 'connected' when every stream is, 'reconnecting' when one is finding its way back, else 'off' (no stream at all included). */
export function summarize(streams) {
  const states = Object.values(streams || {}).map((s) => s.state);
  if (states.length && states.every((s) => s === 'connected')) return 'connected';
  if (states.some((s) => s === 'reconnecting')) return 'reconnecting';
  return 'off';
}

/**
 * The state as a run starts: the push states of the run before are let go. They say nothing of this one, and may
 * name an account removed since: one left "reconnecting" there held the whole line at reconnecting for good, every
 * account connected or not. Each stream says its own as it starts.
 */
export function withoutStreams(state) {
  return { ...state, streams: {}, streaming: 'off', streamingAt: Date.now() };
}

export class MailWatch extends EventEmitter {
  /**
   * @param {import('./core.js').Mailcore} core
   * @param {{ accounts?: string[], pollSeconds?: number, push?: boolean, calendar?: boolean, cache?: boolean, log?: Function, calendarSnapshot?: (account: string) => { load(): any, save(o: any): void }, authGate?: (account: string) => { blocked(): boolean, ok(): void, failed(e: Error): void }, onBody?: (account: string, message: any) => any }} [o]
   */
  constructor(core, { accounts, pollSeconds, push = true, calendar = true, cache = true, log, calendarSnapshot, authGate, onBody } = {}) {
    super();
    this.core = core;
    this.names = accounts || null;
    this.pollSeconds = pollSeconds;
    this.push = push;
    this.calendar = calendar;
    this.useCache = cache;
    this.log = log || core.log;
    this.calendarSnapshot = calendarSnapshot;
    this.authGate = authGate;
    this.onBody = onBody;
    this.timers = [];
    this.timeouts = new Set();
    this.streams = [];
    this.calendars = new Map();
    this.ticks = new Map();
    this.started = false;
    // stop() bumps the generation; anything begun under an older one checks
    // it after each await and installs nothing (intervals, streams, watchers)
    this.gen = 0;
  }

  // IMAP, per account: where a push said new mail starts (the first new UID), kept for a check that fetches only that
  #newFrom = new Map();
  // the push states this watcher last saw, for a stream event when the state cannot be read
  #streams = {};

  #alive(gen) { return this.started && this.gen === gen; }
  #state() { return this.core.state.load() ?? {}; }

  /** Start every account; resolves once each account's first poll ran (at once with no account). */
  async start() {
    if (this.started) return this;
    this.started = true;
    const gen = ++this.gen;
    const core = this.core;
    const names = this.names || core.accountNames();
    // (the run before left its push states behind: let go before a stream says its own)
    this.#streams = {};
    try { core.state.save(withoutStreams(this.#state())); } catch (e) { this.log('push states not reset: ' + e.message); }

    const cached = this.useCache ? core.cache.cachedAccounts() : [];
    if (cached.length) {
      try {
        core.cache.openCache({ create: true });
        const removed = core.cache.prune();
        this.log(`cache: ${cached.join(', ')} → ${core.cache.path}${removed ? ` (pruned ${removed} old rows)` : ''}`);
        this.#every(gen, () => { try { core.cache.prune(); } catch (e) { this.log('cache prune failed: ' + e.message); } }, 6 * 3600e3);
      } catch (e) {
        this.log('cache disabled: ' + e.message);
        this.useCache = false;
      }
    } else if (this.useCache) {
      // no account is cached any more: what a cache still holds of them goes (a cache there is: none is made)
      try {
        const removed = core.cache.openCache() ? core.cache.prune() : 0;
        if (removed) this.log(`cache: ${removed} rows of accounts no longer cached removed`);
      } catch (e) { this.log('cache prune failed: ' + e.message); }
    }
    if (names.length === 0) { this.log('no accounts to watch'); return this; }
    await Promise.all(names.map((n) => this.#watchAccount(core.account(n), gen)));
    return this;
  }

  stop() {
    this.gen++;
    this.started = false;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    for (const t of this.timeouts) clearTimeout(t);
    this.timeouts.clear();
    this.ticks.clear();
    this.#newFrom.clear();
    for (const s of this.streams) { try { s.stop?.(); } catch {} }
    this.streams = [];
    for (const c of this.calendars.values()) c.stop();
    this.calendars.clear();
  }

  /** Poll one account now (also what a push triggers). */
  check(account) { return this.ticks.get(account)?.(); }

  #every(gen, fn, ms) {
    if (!this.#alive(gen)) return null;
    const t = setInterval(fn, ms);
    this.timers.push(t);
    return t;
  }

  #later(gen, fn, ms) {
    if (!this.#alive(gen)) return null;
    const t = setTimeout(() => { this.timeouts.delete(t); if (this.#alive(gen)) fn(); }, ms);
    this.timeouts.add(t);
    return t;
  }

  async #watchAccount(acct, gen) {
    const core = this.core;
    const name = acct.name;
    const mail = hasMail(acct);
    let failures = 0;
    let ticking = false;
    let again = false; // a push arrived mid-poll: run once more right after
    const authGate = this.authGate?.(name) || undefined;
    const tick = async () => {
      if (!mail || !this.#alive(gen) || authGate?.blocked()) return;
      if (ticking) { again = true; return; }
      ticking = true;
      try {
        await core.withClient(name, (client) => this.#poll(client, name, gen), {
          onRefresh: () => this.log(`[${name}] password rejected — asking for fresh credentials…`)
        });
        failures = 0;
        authGate?.ok();
      } catch (e) {
        if (!this.#alive(gen)) return;
        failures++;
        this.log(`[${name}] poll failed (${failures}): ${e.message}`);
        if (isAuthError(e)) authGate?.failed(e);
        this.emit('failure', { account: name, error: e, failures });
      } finally {
        ticking = false;
        if (again) { again = false; this.#later(gen, tick, 250); }
      }
    };
    this.ticks.set(name, tick);
    if (mail) {
      await tick();
      this.#every(gen, tick, Math.max(15, this.pollSeconds || core.pollSeconds) * 1000);
    }
    if (!this.#alive(gen)) return;

    // Calendar: snapshot + reminders, refreshed on push (Exchange) or by polling
    let calendar = null;
    if (this.calendar && calendarProvider(acct) && acct.calendar && acct.calendar.watch !== false) {
      try {
        const { watchCalendar } = await import('./calendar-watch.js');
        if (!this.#alive(gen)) return;
        calendar = watchCalendar(core, { account: name, log: this.log, snapshot: this.calendarSnapshot?.(name), start: false, authGate });
        calendar.on('changes', (changes) => this.emit('calendar', { account: name, changes }));
        calendar.on('reminder', (r) => this.emit('reminder', r));
        calendar.start();
        this.calendars.set(name, calendar);
        this.log(`[${name}] calendar watch on (reminders ${[].concat(acct.calendar.remindMinutes).join('/')} min before)`);
      } catch (e) {
        this.log(`[${name}] calendar watch not started: ${e.message}`);
      }
    }

    // Push: the server tells us the instant mail arrives; each event triggers an immediate check.
    if (!mail || !this.push || acct.streaming === false) return;
    try {
      const stream = await core.stream(name, {
        // how: 'told' by the server's push, or 'asked' (IMAP's own look). What was asked for is there already;
        // what the server tells of gets a moment to settle. from (IMAP): the first new UID, when known
        onNewMail: (how = 'told', from = null) => {
          if (!this.#alive(gen)) return;
          if (from != null) this.#newFrom.set(name, this.#newFrom.has(name) ? Math.min(this.#newFrom.get(name), from) : from);
          this.#later(gen, tick, how === 'asked' ? 0 : 500);
        },
        onCalendarChange: calendar ? () => calendar.refresh() : undefined,
        authGate,
        onState: (s) => {
          if (!this.#alive(gen)) return;
          // a state that cannot be read is not saved over (it holds the seen lists): the event says what is known
          let state = null;
          try { state = this.#state(); } catch {}
          const at = Date.now();
          const streams = { ...(state ? state.streams || {} : this.#streams), [name]: { state: s, at } };
          this.#streams = streams;
          const streaming = summarize(streams);
          if (state) { try { core.state.save({ ...state, streams, streaming, streamingAt: at }); } catch {} }
          this.emit('stream', { account: name, state: s, streaming });
        },
        log: (m) => this.log(`[${name}] [stream] ` + m)
      });
      if (!this.#alive(gen)) return; // stopped while connecting: never start it
      this.streams.push(stream);
      stream.start();
    } catch (e) {
      if (!this.#alive(gen)) return;
      this.log(`[${name}] push stream not started: ${e.message} — polling only`);
    }
  }

  async #poll(client, account, gen) {
    const core = this.core;
    const acct = core.accounts[account];
    const caching = this.useCache && acct?.cache?.enabled !== false && core.cache.openCache() !== null;
    // first poll with a cache: backfill a deeper slice of headers
    const backfill = caching && !(this.#state().baselinedAccounts || {})[account];
    const items = await client.findInbox({ limit: backfill ? 100 : 25 });
    // the account's usual page of the inbox, newest first: the only listing that may drop what it does not hold
    // (not the deeper first one; any other listing, such as one of the new mail only, must leave this false)
    const usualPage = !backfill;
    if (!this.#alive(gen)) return;
    if (caching) {
      try {
        const report = {};
        const newIds = core.cache.upsertItems(account, items, report);
        // read or flagged in another mail client, among the mail just listed: a list on screen should follow
        if (report.changed && !backfill) this.#mailChanged({ account, changed: report.changed });
        if (!this.#alive(gen)) return;
        // What the server lists is the inbox down to its oldest row: a cached row newer than that and not
        // listed has left the inbox (archived or deleted here or in another client), and goes now rather
        // than at the next full reconciliation. A second is left at the edge: mail of the same second as
        // the last row listed may be the row after it.
        const oldest = items.length ? Date.parse(items[items.length - 1].received) : NaN;
        // (Exchange and JMAP list by date received, exactly; an IMAP listing is by arrival, which may not be the same order)
        if ((acct.provider === 'ews' || acct.provider === 'jmap') && usualPage && !Number.isNaN(oldest)) {
          const dropped = core.cache.dropUnlisted(account, items, new Date(oldest + 1000).toISOString());
          if (dropped && this.#alive(gen)) { this.log(`[${account}] cache: ${dropped} no longer in the inbox`); this.#mailChanged({ account, gone: dropped }); }
        }
        if (acct.cache.bodies !== false && !backfill) await this.#cacheBodies(client, account, items.filter((i) => newIds.includes(i.id)), gen);
      } catch (e) {
        this.log(`[${account}] cache write failed: ${e.message}`);
      }
    }
    if (!this.#alive(gen)) return;
    const state = this.#state();
    const seen = new Set(state.seenIds || []);
    // ids are "<account>:<raw>"; an older seen-set may hold raw ids for the
    // account named "default" — honour those too so nothing re-alerts.
    const known = (id) => seen.has(id) || seen.has(id.slice(account.length + 1));
    // A mail moved out of the inbox and back (an archive taken back, a restore from the trash) comes back
    // under a new id. It is the same mail, by its Message-ID: not new, and not to be alerted about again.
    // The set is shared by all accounts on purpose: one mail delivered to two of my
    // accounts is announced once, by whichever account polls first.
    const seenMail = new Set(state.seenMessageIds || []);
    const fresh = items.filter((i) => i.id && !known(i.id) && !(i.messageId && seenMail.has(i.messageId)));
    const ids = seenWith(seen, items.map((i) => i.id));
    const mailIds = seenWith(seenMail, items.map((i) => i.messageId));

    const baselined = { ...(state.baselinedAccounts || {}) };
    const wasBaselined = baselined[account] || (account === 'default' && state.baselined);
    baselined[account] = true;
    core.state.save({ ...state, seenIds: ids, seenMessageIds: mailIds, baselined: true, baselinedAccounts: baselined, lastPollAt: Date.now() });
    this.emit('poll', { account, items });

    if (!wasBaselined) {
      this.log(`[${account}] baseline set: ${items.length} items`);
      this.emit('baseline', { account, count: items.length });
      return;
    }
    if (fresh.length) this.emit('fresh', { account, items: fresh });
    const unread = fresh.filter((i) => !i.isRead);
    if (unread.length) this.emit('mail', { account, items: unread });
  }

  // Fetch and store the text + HTML bodies of newly seen mail (two calls per
  // mail; new-mail volume is low). Failures only cost the cached body.
  // A listener's failure costs a log line, not the rest of the check (the drop, the bodies, 'fresh' and 'mail').
  #mailChanged(payload) {
    try { this.emit('mailchanged', payload); } catch (e) { this.log(`[${payload.account}] mailchanged listener failed: ${e?.message || e}`); }
  }

  // Stopped meanwhile: the loop ends, nothing more is stored or told.
  async #cacheBodies(client, account, items, gen) {
    for (const item of items.slice(0, 10)) {
      if (!this.#alive(gen)) return;
      try {
        const text = await client.getMessage(item.id, { bodyType: 'Text' });
        let html = null;
        try { html = await client.getMessage(item.id, { bodyType: 'HTML' }); } catch {}
        if (!this.#alive(gen)) return;
        // '': no HTML in this mail; null: it could not be asked
        this.core.cache.upsertBody(account, text, { text: text.body, html: html ? (html.bodyType === 'HTML' ? html.body : '') : null });
        if (this.onBody) await this.#told(account, text, item.subject);
      } catch (e) {
        this.log(`[${account}] body cache failed for ${item.subject}: ${e.message}`);
      }
    }
  }

  // The onBody hook, waited for at most ON_BODY_MS: one that never settles must not hold the account's checks for
  // good. (Its timer is unref'd, not one of this.timeouts: stop() clearing it would leave the check waiting forever.)
  async #told(account, message, subject) {
    let timer;
    const late = new Promise((r) => { timer = setTimeout(() => r(LATE), ON_BODY_MS); timer.unref?.(); });
    try {
      if (await Promise.race([Promise.resolve().then(() => this.onBody(account, message)), late]) === LATE) this.log(`[${account}] onBody took too long for ${subject}`);
    } catch (e) {
      this.log(`[${account}] onBody failed for ${subject}: ${e?.message || e}`);
    } finally {
      clearTimeout(timer);
    }
  }
}
