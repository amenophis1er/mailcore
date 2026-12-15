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
//               { account, read, flagged, gone, added }   (sync: true, IMAP) what the pass after a check changed
//   'drafts'    { account }              (sync: true) the drafts changed: one event per burst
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
//
// sync (optional, default false): the cache is also kept in step with the
// server beyond what a check lists (see sync.js). On IMAP, after each check,
// on the same connection, by the difference since the last look (read,
// flagged, gone, and mail no check saw, whose bodies are fetched and told to
// onBody); a push cuts that pass short. Whole listings, one at a time, a few
// seconds after the first check and then every RECONCILE_MINUTES (on IMAP only
// where there is no difference to take, or once every WHOLE_HOURS). And the
// stream's drafts changes become 'drafts' events (with sync alone: the cache on or off).
//
// keepConnection (optional, default false): IMAP, one signed-in connection
// per account kept across checks, instead of a sign-in for each. A check on it
// has KEPT_DEADLINE_MS, the sync pass after it STEP_DEADLINE_MS (missed, passes
// wait STEP_PAUSE_MS); on any failure the connection is let go and the check is
// done the ordinary way. A push that said where the new mail starts has the
// next check fetch only that mail, whole (newSince), instead of the page.

import { EventEmitter } from 'node:events';
import { calendarProvider, hasMail } from './accounts.js';
import { isAuthError } from './client.js';
import { syncFolder, reconcileCache, reconcileSent } from './sync.js';

const SEEN_MAX = 4000;
/** How long a check waits for an onBody hook before it goes on without it. */
const ON_BODY_MS = 5000;
const LATE = Symbol('late');
/** sync: how long after an account's first check the cache is first settled by whole listings. */
const SETTLE_FIRST_MS = 5000;
/** sync: how often it is settled again; on IMAP also how often sent mail and every flag are asked about. */
const RECONCILE_MINUTES = 15;
/** sync, IMAP: how often the cache is settled by a whole listing, on top of being kept in step by differences. */
const WHOLE_HOURS = 24;
/** sync: a burst of drafts changes is one 'drafts' event, this long after the last. */
const DRAFTS_BURST_MS = 1500;
/** keepConnection: how long a check on a kept connection may take before the connection is given up for dead. */
const KEPT_DEADLINE_MS = 20_000;
/** keepConnection: and how long bringing the cache in step may take after it (differences are small; a server can still be slow). */
const STEP_DEADLINE_MS = 30_000;
/** keepConnection: after a pass that did not finish in time, the next ones wait this long instead of failing at every check. */
const STEP_PAUSE_MS = 10 * 60e3;
/** What a check's use of its connection ends with when a push cut its pass short: not a failure, and the connection is not kept. */
const CUT_SHORT = Symbol('cut short');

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
   * @param {{ accounts?: string[], pollSeconds?: number, push?: boolean, calendar?: boolean, cache?: boolean, sync?: boolean, keepConnection?: boolean, log?: Function, calendarSnapshot?: (account: string) => { load(): any, save(o: any): void }, authGate?: (account: string) => { blocked(): boolean, ok(): void, failed(e: Error): void }, onBody?: (account: string, message: any) => any }} [o]
   */
  constructor(core, { accounts, pollSeconds, push = true, calendar = true, cache = true, sync = false, keepConnection = false, log, calendarSnapshot, authGate, onBody } = {}) {
    super();
    this.core = core;
    this.names = accounts || null;
    this.pollSeconds = pollSeconds;
    this.push = push;
    this.calendar = calendar;
    this.useCache = cache;
    this.sync = sync;
    this.keepConnection = keepConnection;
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
  // keepConnection, per account: what lets its kept connection go (stop() lets every one go)
  #kept = new Map();
  // the deadlines running ({ timer, reject }): stop() clears them, and what waited on one ends
  #deadlines = new Set();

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
      // A cache that cannot be opened or pruned now (a lock held a moment) is not turned off: each check, sync pass
      // and prune opens it on demand and so tries again; a failure there costs that one operation.
      try {
        core.cache.openCache({ create: true });
        const removed = core.cache.prune();
        this.log(`cache: ${cached.join(', ')} → ${core.cache.path}${removed ? ` (pruned ${removed} old rows)` : ''}`);
      } catch (e) {
        this.log('cache not ready at start (tried again at each check): ' + e.message);
      }
      this.#every(gen, () => { try { core.cache.prune(); } catch (e) { this.log('cache prune failed: ' + e.message); } }, 6 * 3600e3);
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
    for (const letGo of this.#kept.values()) letGo();
    this.#kept.clear();
    for (const d of this.#deadlines) { clearTimeout(d.timer); d.reject(new Error('stopped')); }
    this.#deadlines.clear();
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

  /**
   * `work`, or a rejection once `ms` passed without it (a connection that stopped answering and never hung up would
   * otherwise hold every check behind it). The timer goes with the work, or with stop().
   */
  #within(work, ms) {
    work.catch(() => {}); // when the deadline wins, its own failure is expected
    let d;
    const late = new Promise((_, reject) => { d = { reject, timer: setTimeout(() => reject(new Error(`no answer in ${ms / 1000}s`)), ms) }; });
    this.#deadlines.add(d);
    return Promise.race([work, late]).finally(() => { clearTimeout(d.timer); this.#deadlines.delete(d); });
  }

  /**
   * keepConnection, one IMAP account: its checks on one signed-in connection, kept, instead of a sign-in for each (a
   * second on Gmail, every time). When it fails for any reason (dropped, a sign-in gone stale, past its deadline),
   * the check is done the usual way, which knows how to sign in again, and a new connection is kept from the next
   * one on. check(): one check (and the sync pass after it); letGo(): the connection let go.
   */
  #connection(acct, gen, keeper, usual) {
    const core = this.core;
    const name = acct.name;
    let kept = null;
    // let go without waiting for the server's goodbye: a connection given up for dead would not answer it
    const letGo = async () => { const c = kept; kept = null; if (c) Promise.resolve().then(() => c.close()).catch(() => {}); };
    this.#kept.set(name, letGo);
    const check = async () => {
      try {
        if (!kept) { kept = await core.client(name); kept.backend?.asWatcher?.(); }
        if (!this.#alive(gen)) { await letGo(); return; }
        kept.backend?.lookAgain?.();
        // where a push said the new mail starts: taken by this check (a push meanwhile says it again for the next)
        const from = this.#newFrom.has(name) ? this.#newFrom.get(name) : null;
        this.#newFrom.delete(name);
        await this.#within(this.#poll(kept, name, gen, { newFrom: from }), KEPT_DEADLINE_MS);
        // The cache is then brought in step, on its own time: it is not what tells of new mail, and on a slow server
        // it may take longer than a check may. When it does not finish, the connection is let go all the same (it is
        // busy with an answer nobody waits for), and the next passes wait a while instead of failing at every check.
        if (keeper && this.#alive(gen)) {
          try {
            await this.#within(keeper.pass(kept, letGo).catch((e) => { if (e !== CUT_SHORT) throw e; }), STEP_DEADLINE_MS);
          } catch (e) {
            if (!this.#alive(gen)) return;
            keeper.pause(STEP_PAUSE_MS);
            this.log(`[${name}] the cache was not brought in step (${e.message}): trying again in ten minutes`);
            await letGo();
          }
        }
      } catch (e) {
        if (!this.#alive(gen)) { await letGo(); return; }
        // said, whatever it was: a check that fails here and then passes the usual way would otherwise leave no trace
        this.log(`[${name}] check on the kept connection failed (${e.message}): signing in again`);
        await letGo();
        return usual();
      }
    };
    return { check, letGo };
  }

  /** Collapse a burst of calls into one, `ms` after the last (nothing after stop()). */
  #burst(gen, fn, ms) {
    let timer = null;
    return () => { if (timer) { clearTimeout(timer); this.timeouts.delete(timer); } timer = this.#later(gen, fn, ms); };
  }

  // (from a timer: a listener that throws would otherwise end the process)
  #emitSafely(event, payload) {
    try { this.emit(event, payload); } catch (e) { this.log(`[${payload.account}] ${event} listener failed: ${e?.message || e}`); }
  }

  /**
   * sync, one account: the cache kept in step with the server beyond what a check lists. pass(client): IMAP, after
   * each check, on its connection, the difference since the last look (read, flagged, gone, and mail no check saw);
   * it ends with CUT_SHORT when cut() (a push) cut it short. settle(): the whole listings, on connections of their own.
   */
  #keeper(acct, gen, authGate) {
    const core = this.core;
    const name = acct.name;
    const log = this.log;
    const alive = () => this.#alive(gen);
    let sentLookedAt = 0;
    let allFlagsAt = 0;
    // Whole listings run on a connection of their own, one after the other, each folder asked for at most once at
    // a time. A difference is never taken of a folder while its whole listing runs, nor a whole listing begun while
    // a difference is being applied: two writers with two marks could leave the older one's view behind the newer mark.
    const wholes = new Map(); // folder → its whole listing, in progress or waiting
    let wholeQueue = Promise.resolve();
    let stepping = Promise.resolve(); // the difference pass in progress, if any
    let inFlight = null; // and its { client, cut, letGo }
    let pausedUntil = 0; // keepConnection: after a pass that did not finish in time, not at every check again
    const whole = (folder) => {
      if (!alive()) return Promise.resolve();
      if (!wholes.has(folder)) {
        const run = async () => {
          try {
            await stepping.catch(() => {});
            if (!alive()) return;
            // where the folder stands is taken first: what changes during the listing is then in the next difference
            const stand = await core.withClient(name, (client) => client.changesIn(folder, { mark: null }));
            if (!alive()) return;
            if (folder === 'inbox') await core.withClient(name, (client) => reconcileCache(core, client, name, { log, alive }));
            else await core.withClient(name, (client) => reconcileSent(core, client, name, { log, alive }));
            if (!alive()) return;
            if (stand?.mark) { core.cache.setMeta(`sync:${name}:${folder}`, JSON.stringify(stand.mark)); core.cache.setMeta(`sync:${name}:${folder}:whole`, String(Date.now())); }
          } catch (e) {
            if (alive()) log(`[${name}] ${folder === 'inbox' ? 'cache reconcile' : 'sent threads'} failed: ${e.message}`);
          } finally {
            wholes.delete(folder);
          }
        };
        const queued = wholeQueue.then(run);
        wholeQueue = queued;
        wholes.set(folder, queued);
      }
      return wholes.get(folder);
    };
    const step = async (client, run) => {
      if (Date.now() < pausedUntil) return;
      try {
        if (acct.cache?.enabled === false || core.cache.openCache() === null) return;
        // a server that keeps no change counter is asked for every flag of the cached span, at the old pace
        const allFlags = Date.now() - allFlagsAt > RECONCILE_MINUTES * 60e3;
        const r = wholes.has('inbox') ? null : await syncFolder(core, client, name, 'inbox', { allFlags, alive });
        if (!alive()) return;
        if (r?.reset) whole('inbox');
        else if (r) {
          if (allFlags) allFlagsAt = Date.now();
          // a mail the difference saw before a check did: the check will not take it for new, so its body is fetched here
          if (r.items?.length && acct.cache?.bodies !== false) await this.#cacheBodies(client, name, r.items, gen);
          if (!alive()) return;
          if (r.read || r.flagged || r.gone || r.added) {
            log(`[${name}] in step: ${[r.read && `${r.read} read state`, r.flagged && `${r.flagged} flag`, r.gone && `${r.gone} gone`, r.added && `${r.added} added`].filter(Boolean).join(', ')}`);
            this.#mailChanged({ account: name, read: r.read, flagged: r.flagged, gone: r.gone, added: r.added });
          }
        }
        if (alive() && Date.now() - sentLookedAt > RECONCILE_MINUTES * 60e3 && !wholes.has('sent')) {
          sentLookedAt = Date.now();
          const sent = await syncFolder(core, client, name, 'sent', { alive }).catch((e) => { if (!/no "sent" folder/.test(e.message)) throw e; return null; });
          if (!alive()) return;
          if (sent?.reset) whole('sent');
          else if (sent && (sent.added || sent.gone)) log(`[${name}] sent threads: ${sent.added} added, ${sent.gone} gone`);
        }
      } catch (e) {
        // the next check tries again; the daily listing settles what is left
        if (!run.cut && alive()) log(`[${name}] could not bring the cache in step: ${e.message}`);
      }
    };
    return {
      // letGo (a kept connection): what a cut calls, instead of closing the client
      async pass(client, letGo = null) {
        if (!alive()) return; // (stopped while the check listed)
        const run = { client, cut: false, letGo };
        inFlight = run;
        stepping = step(client, run).finally(() => { if (inFlight === run) inFlight = null; });
        await stepping;
        if (run.cut) throw CUT_SHORT;
      },
      // its connection let go, which ends what was waiting on it (the use then ends with CUT_SHORT: not kept)
      cut() {
        if (!inFlight || inFlight.cut) return;
        inFlight.cut = true;
        if (inFlight.letGo) { inFlight.letGo(); return; }
        const c = inFlight.client;
        Promise.resolve().then(() => c.close?.()).catch(() => {});
      },
      pause(ms) { pausedUntil = Date.now() + ms; },
      settle: async () => {
        if (!alive() || authGate?.blocked()) return;
        if (acct.provider === 'imap') {
          // kept in step by differences (pass): the whole listing only when there is no mark yet, or once a day
          try {
            if (acct.cache?.enabled === false || core.cache.openCache() === null) return;
            for (const folder of ['inbox', 'sent']) {
              const last = Number(core.cache.getMeta(`sync:${name}:${folder}:whole`)) || 0;
              if (!core.cache.getMeta(`sync:${name}:${folder}`) || Date.now() - last > WHOLE_HOURS * 3600e3) await whole(folder);
            }
          } catch (e) {
            log(`[${name}] cache reconcile failed: ${e.message}`); // a cache that cannot be opened is no reason for the watcher to stop
          }
          return;
        }
        try { await core.withClient(name, (client) => reconcileCache(core, client, name, { log, alive })); } catch (e) { if (alive()) log(`[${name}] cache reconcile failed: ${e.message}`); }
        if (!alive()) return;
        try { await core.withClient(name, (client) => reconcileSent(core, client, name, { log, alive })); } catch (e) { if (alive()) log(`[${name}] sent threads not refreshed: ${e.message}`); }
      }
    };
  }

  async #watchAccount(acct, gen) {
    const core = this.core;
    const name = acct.name;
    const mail = hasMail(acct);
    let failures = 0;
    let ticking = false;
    let again = false; // a push arrived mid-poll: run once more right after
    const authGate = this.authGate?.(name) || undefined;
    // sync: the cache kept in step beyond what a check lists (with the cache on)
    const keeper = mail && this.sync && this.useCache ? this.#keeper(acct, gen, authGate) : null;
    let connection = null; // keepConnection, IMAP: the kept connection's checks
    const usual = () => core.withClient(name, async (client) => {
      await this.#poll(client, name, gen);
      // IMAP: the cache is then brought in step, on the same connection (on a kept one when there is one: not here)
      if (keeper && acct.provider === 'imap' && !connection && this.#alive(gen)) await keeper.pass(client);
    }, {
      onRefresh: () => this.log(`[${name}] password rejected — asking for fresh credentials…`)
    }).catch((e) => { if (e !== CUT_SHORT) throw e; });
    if (mail && this.keepConnection && acct.provider === 'imap') connection = this.#connection(acct, gen, keeper, usual);
    const tick = async () => {
      if (!mail || !this.#alive(gen) || authGate?.blocked()) return;
      if (ticking) { again = true; return; }
      ticking = true;
      const began = Date.now();
      try {
        await (connection ? connection.check() : usual());
        // a check is a sign-in, a listing and at most a few bodies: seconds. Longer is worth knowing about
        if (this.keepConnection && this.#alive(gen) && Date.now() - began > 5000) this.log(`[${name}] a check took ${((Date.now() - began) / 1000).toFixed(1)}s`);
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
      // the check only looks at the newest mail; this settles the rest of the cached span
      if (keeper) {
        this.#later(gen, keeper.settle, SETTLE_FIRST_MS);
        this.#every(gen, keeper.settle, RECONCILE_MINUTES * 60e3);
      }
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
          if (this.keepConnection) this.log(`[${name}] [stream] new mail (${how})`);
          if (from != null) this.#newFrom.set(name, this.#newFrom.has(name) ? Math.min(this.#newFrom.get(name), from) : from);
          // new mail does not wait behind the cache being brought in step: that pass is cut short (its connection is
          // let go, which ends it; the difference is taken again at a later check) and the mail is looked for now
          keeper?.cut();
          this.#later(gen, tick, how === 'asked' ? 0 : 500);
        },
        onCalendarChange: calendar ? () => calendar.refresh() : undefined,
        // sync: a client that shows drafts reloads them. One event per burst: a draft being typed elsewhere is
        // saved every few seconds, each save several notifications
        onDraftsChange: this.sync ? this.#burst(gen, () => this.#emitSafely('drafts', { account: name }), DRAFTS_BURST_MS) : undefined,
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

  /**
   * Look at an account's inbox and act on what is new. `newFrom` (IMAP, a kept connection): new mail is known to
   * start at that message number, so only those messages are fetched, whole, instead of the newest page being listed.
   */
  async #poll(client, account, gen, { newFrom = null } = {}) {
    const core = this.core;
    const acct = core.accounts[account];
    let caching = false;
    try { caching = this.useCache && acct?.cache?.enabled !== false && core.cache.openCache() !== null; } catch (e) { this.log(`[${account}] cache write failed: ${e.message}`); }
    // first poll with a cache: backfill a deeper slice of headers
    const backfill = caching && !(this.#state().baselinedAccounts || {})[account];
    const startedAt = Date.now();
    // only what is new, where that is known; else the newest page, as ever
    // (only on an account whose inbox is already known: the first look has to be the listing, which sets what counts as old)
    const settled = !!(this.#state().baselinedAccounts || {})[account];
    const whole = newFrom != null && !backfill && settled ? await client.newSince(newFrom, { bodies: caching && acct.cache?.bodies !== false }) : null;
    if (!this.#alive(gen)) return;
    const items = whole ?? await client.findInbox({ limit: backfill ? 100 : 25 });
    const listedAt = Date.now();
    // the account's usual page of the inbox, newest first: the only listing that may drop what it does not hold
    // (not the deeper first one; any other listing, such as one of the new mail only, must leave this false)
    const usualPage = !backfill && !whole;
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
        if (acct.cache.bodies !== false && !backfill) {
          // fetched whole: the bodies are here already
          if (whole) {
            for (const m of whole.filter((i) => newIds.includes(i.id) && i.body !== undefined)) {
              if (!this.#alive(gen)) return;
              core.cache.upsertBody(account, m, { text: m.body, html: m.html ?? '' });
              if (this.onBody) await this.#told(account, m, m.subject);
            }
          } else await this.#cacheBodies(client, account, items.filter((i) => newIds.includes(i.id)), gen);
        }
        // where the time went for mail that is new: what a listing shows only from now on
        if (this.keepConnection && newIds.length && !backfill && this.#alive(gen)) {
          const newest = Math.max(...items.filter((i) => newIds.includes(i.id)).map((i) => Date.parse(i.received)).filter(Number.isFinite));
          this.log(`[${account}] ${newIds.length} new, ready ${Number.isFinite(newest) ? ((Date.now() - newest) / 1000).toFixed(1) + 's after arrival' : ''} (${whole ? 'fetched whole in' : 'listing'} ${listedAt - startedAt} ms${whole ? '' : `, bodies ${Date.now() - listedAt} ms`})`);
        }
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
        // (stopped meanwhile: its client may have been let go, and asking it again would sign it in anew, for no one)
        if (!this.#alive(gen)) return;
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
