// Keeping the cache in step with the server, beyond what a check lists: the
// whole cached span of the inbox listed again (reconcileCache), the threads of
// sent mail (reconcileSent), and on IMAP the difference since a folder was
// last looked at (syncFolder). A watcher with `sync: true` runs them (see
// watch.js); an app with a watcher of its own may call them itself.
//
// Each takes the mailcore (its cache and its accounts' cache settings) and a
// client of the account. `alive` (optional): () => boolean, asked after each
// answer of the server; false, nothing more is written and null is returned
// (a watcher stopped meanwhile).

import { splitId, idParts } from './client.js';

const always = () => true;

/**
 * The poll refreshes only the newest mail, so older rows drift: a mail read,
 * moved or deleted in another client stays unread, or stays at all, in the
 * cache. This lists the whole cached span of the inbox and makes the cache
 * match it.
 */
export async function reconcileCache(core, client, account, { dryRun = false, log = core.log, alive = always } = {}) {
  const cache = core.cache;
  const acct = core.accounts[account];
  if (acct?.cache?.enabled === false || cache.openCache() === null) return null;
  const sinceIso = new Date(Date.now() - Number(acct.cache?.days || 30) * 86400e3).toISOString();
  const items = [];
  let complete = false;
  for (let page = 0; page < 50; page++) {
    const batch = await client.findInbox({ limit: 100, offset: page * 100, sinceIso });
    if (!alive()) return null;
    // only an empty page is the end: a page can come back short (items that are not messages are skipped)
    if (!batch.length) { complete = true; break; }
    items.push(...batch);
  }
  // an inbox larger than what was listed: only the span actually listed is settled
  const span = complete ? sinceIso : items.length ? items[items.length - 1].received : null;
  if (!span) return null;
  if (dryRun) return { listed: items.length, complete, span, items };
  const r = cache.reconcile(account, items, span);
  if (r.removed || r.added) log(`[${account}] cache reconciled: ${r.removed} no longer in the inbox, ${r.added} added`);
  return r;
}

/**
 * IMAP: bring what the cache holds of a folder in step with the server, by the difference since the folder was
 * last looked at (ImapClient.changesIn) instead of by listing it again. Inbox: read and flag state, messages that
 * left, messages that came and the checks did not see (no watcher was running). Sent: which thread each new
 * message belongs to, and which are gone. Returns { read, flagged, gone, added }, { reset: true } when there is
 * no difference to take (no mark yet, a mailbox rebuilt: the whole listing is due), or null where it does not apply.
 */
export async function syncFolder(core, client, account, folder, { allFlags = false, alive = always } = {}) {
  const cache = core.cache;
  const key = `sync:${account}:${folder}`;
  let mark = null;
  try { mark = JSON.parse(cache.getMeta(key) || 'null'); } catch { mark = null; }
  // what the cache holds of this folder, by message number (rows of an earlier generation of the mailbox are not its)
  const held = new Map();
  if (mark) {
    for (const id of cache.idsOf(account, folder === 'sent' ? 'sent' : 'messages')) {
      const p = idParts(splitId(id).rawId);
      if (p && p.path === mark.path && p.validity === mark.validity) held.set(p.uid, id);
    }
  }
  // from the lowest message held, and never above where the folder stood: what came since is asked about too,
  // even when the checks have cached the newest of it (and so raised the lowest number held)
  const from = Math.min(held.size ? Math.min(...held.keys()) : Infinity, mark?.next ?? 1);
  const r = await client.changesIn(folder, { mark, from, flags: folder === 'sent' ? false : allFlags ? 'all' : 'changed' });
  if (!alive()) return null;
  if (!r) return null;
  if (r.reset) return { reset: true };
  const out = { read: 0, flagged: 0, gone: 0, added: 0 };
  const addedItems = []; // inbox rows put in here, not by a check: their bodies are still to fetch (see the watcher's pass)
  if (!r.same) {
    const gone = r.uids ? [...held].filter(([uid]) => uid >= from && !r.uids.has(uid)).map(([, id]) => id) : [];
    const done = cache.applyChanges({ flags: (r.flags || []).filter((f) => held.has(f.uid)), ...(folder === 'sent' ? { goneSent: gone } : { gone }) });
    Object.assign(out, { read: done.read, flagged: done.flagged, gone: folder === 'sent' ? gone.length : done.gone });
    // there and not held, numbered after the last look: came while nothing was looking. All of them, a couple of
    // hundred at a time, before the mark moves on: what is skipped here would wait for the whole listing.
    const fresh = r.uids ? [...r.uids].filter((uid) => uid >= mark.next && !held.has(uid)).sort((a, b) => b - a) : [];
    const sinceIso = new Date(Date.now() - Number(core.accounts[account]?.cache?.days || 30) * 86400e3).toISOString();
    for (let at = 0; at < fresh.length; at += 200) {
      const items = await client.listByUids(folder, fresh.slice(at, at + 200));
      if (!alive()) return null;
      if (folder === 'sent') out.added += cache.noteSent(account, items).added;
      else {
        const ids = new Set(cache.upsertItems(account, items.filter((i) => i.received >= sinceIso)));
        out.added += ids.size;
        addedItems.push(...items.filter((i) => ids.has(i.id)));
      }
    }
  }
  cache.setMeta(key, JSON.stringify(r.mark));
  if (addedItems.length) Object.defineProperty(out, 'items', { value: addedItems, enumerable: false });
  return out;
}

/**
 * Which thread each sent message of the cached span belongs to (see
 * cache.noteSent): what lets a listing count a thread's messages, the ones
 * you wrote included. Mail sent from another client shows up here at the next
 * pass.
 */
export async function reconcileSent(core, client, account, { log = core.log, alive = always } = {}) {
  const cache = core.cache;
  const acct = core.accounts[account];
  if (acct?.cache?.enabled === false || cache.openCache() === null) return null;
  const sinceIso = new Date(Date.now() - Number(acct.cache?.days || 30) * 86400e3).toISOString();
  const items = [];
  let complete = false;
  for (let page = 0; page < 20; page++) {
    const batch = await client.findInbox({ folder: 'sent', limit: 100, offset: page * 100, sinceIso });
    if (!alive()) return null;
    if (!batch.length) { complete = true; break; }
    // a server without thread ids (plain IMAP): nothing here to keep, on this page or the next
    if (!page && !batch.some((m) => m.conversationId)) return null;
    items.push(...batch);
  }
  // more sent mail than was listed: only the span actually listed is settled
  const span = complete ? sinceIso : items[items.length - 1].received;
  const r = cache.noteSent(account, items, span);
  if (r.added || r.removed) log(`[${account}] sent threads: ${r.added} added, ${r.removed} gone`);
  return r;
}
