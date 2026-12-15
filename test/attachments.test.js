import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMailcore } from '../src/index.js';

const ACCOUNTS = { work: { provider: 'ews', host: 'https://mail.example.org', username: 'me', email: 'me@example.org' } };

/** A mailcore whose message `id` carries these attachments ([name, content]), no server involved. */
function stubbed(files, { delay = 0 } = {}) {
  const mc = createMailcore({ accounts: ACCOUNTS, credentials: { getPassword: async () => ({ password: 'x' }) } });
  mc.read = async () => ({ attachments: files.map(([name], i) => ({ id: 'A' + i, name })) });
  mc.getAttachment = async (id, attId) => {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    const [name, content] = files[Number(attId.slice(1))];
    return { name, contentType: 'application/octet-stream', content: Buffer.from(content) };
  };
  return mc;
}

function tempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mailcore-att-'));
  const dest = path.join(root, 'Downloads');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(dest);
  fs.mkdirSync(outside);
  return { root, dest, outside, done: () => fs.rmSync(root, { recursive: true, force: true }) };
}

const listing = (dir) => fs.readdirSync(dir).sort();

test('saveAttachments: the ordinary case keeps its names and returns the same shape', async () => {
  const t = tempDirs();
  try {
    const saved = await stubbed([['report.pdf', 'pdf'], ['Photo 1.JPG', 'jpg'], ['notes', 'n']]).saveAttachments('work:M1', t.dest);
    assert.deepEqual(saved, [
      { name: 'report.pdf', path: path.join(t.dest, 'report.pdf'), size: 3, contentType: 'application/octet-stream' },
      { name: 'Photo 1.JPG', path: path.join(t.dest, 'Photo 1.JPG'), size: 3, contentType: 'application/octet-stream' },
      { name: 'notes', path: path.join(t.dest, 'notes'), size: 1, contentType: 'application/octet-stream' }
    ]);
    assert.equal(fs.statSync(saved[0].path).mode & 0o777, 0o600);
    // saved again: the next free names, the first ones untouched
    const again = await stubbed([['report.pdf', 'second']]).saveAttachments('work:M1', t.dest);
    assert.equal(again[0].name, 'report (2).pdf');
    assert.equal(fs.readFileSync(path.join(t.dest, 'report.pdf'), 'utf8'), 'pdf');
    assert.equal(fs.readFileSync(again[0].path, 'utf8'), 'second');
  } finally { t.done(); }
});

test('saveAttachments: a dangling symlink at the target name is not followed', async () => {
  const t = tempDirs();
  try {
    const victim = path.join(t.outside, 'report.txt');
    fs.symlinkSync(victim, path.join(t.dest, 'report.txt'));
    const saved = await stubbed([['report.txt', 'from the sender']]).saveAttachments('work:M1', t.dest);
    assert.equal(fs.existsSync(victim), false, 'nothing created outside the folder');
    assert.deepEqual(listing(t.outside), []);
    assert.equal(saved[0].name, 'report (2).txt');
    assert.equal(fs.readFileSync(saved[0].path, 'utf8'), 'from the sender');
    assert.ok(fs.lstatSync(path.join(t.dest, 'report.txt')).isSymbolicLink(), 'the link itself is left alone');
  } finally { t.done(); }
});

test('saveAttachments: a symlink to an existing file is neither followed nor truncated', async () => {
  const t = tempDirs();
  try {
    const victim = path.join(t.outside, 'keep.txt');
    fs.writeFileSync(victim, 'precious');
    fs.symlinkSync(victim, path.join(t.dest, 'report.txt'));
    fs.mkdirSync(path.join(t.dest, 'report (2).txt')); // a directory under the next name: skipped too
    const saved = await stubbed([['report.txt', 'from the sender']]).saveAttachments('work:M1', t.dest);
    assert.equal(fs.readFileSync(victim, 'utf8'), 'precious');
    assert.deepEqual(listing(t.outside), ['keep.txt']);
    assert.equal(saved[0].name, 'report (3).txt');
    assert.equal(fs.readFileSync(saved[0].path, 'utf8'), 'from the sender');
  } finally { t.done(); }
});

test('saveAttachments: an existing regular file is not overwritten', async () => {
  const t = tempDirs();
  try {
    fs.writeFileSync(path.join(t.dest, 'a.txt'), 'mine');
    const saved = await stubbed([['a.txt', 'theirs']]).saveAttachments('work:M1', t.dest);
    assert.equal(fs.readFileSync(path.join(t.dest, 'a.txt'), 'utf8'), 'mine');
    assert.equal(saved[0].name, 'a (2).txt');
  } finally { t.done(); }
});

test('saveAttachments: hostile names land inside the folder under safe names', async () => {
  const t = tempDirs();
  try {
    const names = ['../escape.txt', '../../etc/passwd', '/tmp/abs.txt', 'a/b\\c:d.txt', 'bad\nname\x1b[31m.txt', 'rtl‮txt.exe',
      '..', '.', '...', '', '   ', '.bashrc', '-rf', 'CON.txt', 'x'.repeat(300) + '.pdf', 'é'.repeat(200) + '.txt'];
    const saved = await stubbed(names.map((n, i) => [n, 'c' + i])).saveAttachments('work:M1', t.dest);
    assert.equal(saved.length, names.length);
    assert.deepEqual(listing(t.root), ['Downloads', 'outside']);
    assert.deepEqual(listing(t.outside), []);
    saved.forEach((s, i) => {
      assert.equal(path.dirname(s.path), t.dest, `${JSON.stringify(names[i])} → ${s.name}`);
      assert.equal(path.basename(s.path), s.name);
      assert.doesNotMatch(s.name, /[\/\\:\x00-\x1f‮]|^[.-]/);
      assert.ok(Buffer.byteLength(s.name) <= 210, s.name);
      assert.equal(fs.readFileSync(s.path, 'utf8'), 'c' + i);
    });
    const byName = Object.fromEntries(names.map((n, i) => [n, saved[i].name]));
    assert.equal(byName['../escape.txt'], '__escape.txt');
    assert.equal(byName['/tmp/abs.txt'], '_tmp_abs.txt');
    assert.equal(byName['-rf'], '_rf');
    assert.equal(byName['.bashrc'], '_bashrc');
    assert.equal(byName['CON.txt'], '_CON.txt');
    assert.match(byName['..'], /^attachment( \(\d+\))?$/);
    assert.match(byName[''], /^attachment( \(\d+\))?$/);
    assert.match(byName['x'.repeat(300) + '.pdf'], /^x+\.pdf$/);
  } finally { t.done(); }
});

test('saveAttachments: two attachments of one message with the same name are both saved', async () => {
  const t = tempDirs();
  try {
    const saved = await stubbed([['scan.pdf', 'one'], ['scan.pdf', 'two']]).saveAttachments('work:M1', t.dest);
    assert.deepEqual(saved.map((s) => s.name), ['scan.pdf', 'scan (2).pdf']);
    assert.deepEqual(saved.map((s) => fs.readFileSync(s.path, 'utf8')), ['one', 'two']);
  } finally { t.done(); }
});

test('saveAttachments: two saves racing for one name both keep their own file', async () => {
  const t = tempDirs();
  try {
    const runs = await Promise.all(['first', 'second', 'third'].map((c) => stubbed([['same.txt', c]], { delay: 5 }).saveAttachments('work:M1', t.dest)));
    const paths = runs.map((r) => r[0].path);
    assert.equal(new Set(paths).size, 3);
    assert.deepEqual(runs.map((r) => fs.readFileSync(r[0].path, 'utf8')), ['first', 'second', 'third']);
    assert.deepEqual(listing(t.dest), ['same (2).txt', 'same (3).txt', 'same.txt']);
  } finally { t.done(); }
});

test('saveAttachments: the destination folder itself may be a symlink', async () => {
  const t = tempDirs();
  try {
    const link = path.join(t.root, 'linked');
    fs.symlinkSync(t.outside, link);
    const saved = await stubbed([['a.txt', 'here']]).saveAttachments('work:M1', link);
    assert.equal(saved[0].path, path.join(link, 'a.txt'));
    assert.equal(fs.readFileSync(path.join(t.outside, 'a.txt'), 'utf8'), 'here');
  } finally { t.done(); }
});
