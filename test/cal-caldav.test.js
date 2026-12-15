import test from 'node:test';
import assert from 'node:assert/strict';
import { CaldavCalendar } from '../src/cal-caldav.js';
import { unfold } from '../src/ical.js';

// an invitation in my calendar (someone else organises), with one moved occurrence
const INVITE = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:test',
  'BEGIN:VEVENT', 'UID:u1', 'DTSTAMP:20261001T000000Z', 'SEQUENCE:1',
  'DTSTART:20261026T090000Z', 'DTEND:20261026T100000Z', 'RRULE:FREQ=WEEKLY;COUNT=3',
  'SUMMARY:Standup', 'ORGANIZER;CN=Al:mailto:al@x.org', 'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@x.org',
  'END:VEVENT',
  'BEGIN:VEVENT', 'UID:u1', 'DTSTAMP:20261001T000000Z', 'RECURRENCE-ID:20261102T090000Z',
  'DTSTART:20261102T100000Z', 'DTEND:20261102T110000Z',
  'SUMMARY:Standup (moved)', 'ORGANIZER;CN=Al:mailto:al@x.org', 'ATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@x.org',
  'END:VEVENT', 'END:VCALENDAR', ''
].join('\r\n');

const HREF = 'https://dav.x.org/cal/me/u1.ics';

function calendar(data = INVITE) {
  const cal = new CaldavCalendar({ server: 'https://dav.x.org/', username: 'me', password: 'pw', email: 'me@x.org', timeZone: 'UTC', account: 'home' });
  const sent = [];
  cal.discover = async () => ({ addresses: [] });
  cal.send = async (req) => {
    sent.push(req);
    if (req.method === 'GET') return { status: 200, url: req.url, etag: '"1"', body: data };
    return { status: 204, url: req.url, etag: '"2"', body: '' };
  };
  return { cal, sent, id: cal.eventId(HREF) };
}
const organizers = (body) => unfold(body).filter((l) => /^ORGANIZER/i.test(l));

test('caldav: a silent delete by an invited attendee marks the organizer too and sends Schedule-Reply: F', async () => {
  const { cal, sent, id } = calendar();
  await cal.deleteEvent(id, '"1"', { notify: false });
  const put = sent.find((r) => r.method === 'PUT');
  assert.ok(put, 'the object is marked silent before the DELETE');
  for (const l of organizers(put.body)) assert.match(l, /SCHEDULE-AGENT=CLIENT/);
  const del = sent.find((r) => r.method === 'DELETE');
  assert.equal(del.headers['schedule-reply'], 'F');
});

test('caldav: a notifying delete keeps the server scheduling (no Schedule-Reply: F, no marking)', async () => {
  const { cal, sent, id } = calendar();
  await cal.deleteEvent(id, '"1"', { notify: true });
  assert.deepEqual(sent.map((r) => r.method), ['DELETE']);
  assert.equal(sent[0].headers['schedule-reply'], undefined);
});

test('caldav: a silent delete of one occurrence marks the organizer in every block', async () => {
  const { cal, sent } = calendar();
  await cal.deleteEvent(cal.eventId(HREF, new Date('2026-10-26T09:00:00Z')), '"1"', { notify: false });
  const put = sent.find((r) => r.method === 'PUT');
  assert.ok(organizers(put.body).length >= 1);
  for (const l of organizers(put.body)) assert.match(l, /SCHEDULE-AGENT=CLIENT/);
});

test('caldav: a silent reply marks the organizer of the moved occurrences too; a notifying one clears it', async () => {
  const { cal, sent, id } = calendar();
  await cal.respondToEvent(id, '"1"', 'accept', { notify: false });
  const silent = organizers(sent.find((r) => r.method === 'PUT').body);
  assert.equal(silent.length, 2);
  for (const l of silent) assert.match(l, /SCHEDULE-AGENT=CLIENT/);
  const marked = calendar(INVITE.replace(/ORGANIZER;CN=Al/g, 'ORGANIZER;SCHEDULE-AGENT=CLIENT;CN=Al'));
  await marked.cal.respondToEvent(marked.id, '"1"', 'accept', { notify: true });
  for (const l of organizers(marked.sent.find((r) => r.method === 'PUT').body)) assert.doesNotMatch(l, /SCHEDULE-AGENT/);
});
