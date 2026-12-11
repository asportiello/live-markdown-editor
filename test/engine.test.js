import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve, hashNote, canonical, fromDoc, PURGED } from '../src/engine.js';
import { makeWorld, makeDevice, stamp, seeds, view, assertConverged, titles, LATENCY, SEED_MD } from './world.js';

const tickIO = () => new Promise(r => setImmediate(r));

// ---------- scenarios ----------

test('fresh second device takes the edited demo note instead of its untouched copy', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds());
  a.start(); await w.settle();
  a.edit('welcome', '# Bem-vindo\n\nminhas notas reais');
  await w.settle();

  const b = makeDevice(w, 'B', seeds()); // newer timestamps than A's copy
  b.start(); await w.settle();
  assert.equal(b.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\n\nminhas notas reais');
  assert.equal(b.notes.length, 2, 'no conflict copies');
  assertConverged(w);
});

test('edits, creation and pin flow between devices', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.create('n1', '# Compras');
  await w.settle();
  b.edit('n1', '# Compras\n- pão');
  await w.settle();
  const n = a.notes.find(x => x.id === 'tasks'); n.pinned = true; a.engine.schedule(); // no updatedAt bump
  await w.settle();
  assert.equal(a.notes.find(x => x.id === 'n1').md, '# Compras\n- pão');
  assert.equal(b.notes.find(x => x.id === 'tasks').pinned, true);
  assertConverged(w);
});

test('both devices edit the same note offline: newer keeps it, older becomes a conflict copy', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.create('n1', '# Plano');
  await w.settle();

  a.goOffline(); b.goOffline();
  a.edit('n1', '# Plano\nversão A');
  b.edit('n1', '# Plano\nversão B'); // later timestamp
  await w.settle();
  a.goOnline(); await w.settle();
  b.goOnline(); await w.settle();

  const mds = a.notes.filter(n => n.md.startsWith('# Plano')).map(n => n.md).sort();
  assert.deepEqual(mds, ['# Plano\nversão B', '# Plano (conflito)\nversão A']);
  assertConverged(w);
});

test('an app left open offline cannot overwrite a newer remote edit', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.online = false; // connection lost, listener has not noticed yet
  a.edit('welcome', '# Bem-vindo\nde A');
  await w.settle();
  b.edit('welcome', '# Bem-vindo\nde B');
  await w.settle();
  a.goOnline(); await w.settle();
  assert.ok(titles(a).includes('# Bem-vindo (conflito)'), 'conflict copy exists');
  assert.ok(a.notes.some(n => n.md.endsWith('de A')) && a.notes.some(n => n.md.endsWith('de B')), 'both texts kept');
  assertConverged(w);
});

test('permanent delete propagates, including to a fresh device holding the demo note', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.purge('welcome');
  await w.settle();
  assert.ok(!b.notes.some(n => n.id === 'welcome'));
  assert.equal(w.server.get('welcome')._purged, true, 'tombstone kept on server');
  assert.deepEqual(a.purged, [], 'purge record cleared once the tombstone is stored');

  const c = makeDevice(w, 'C', seeds());
  c.start(); await w.settle();
  assert.ok(!c.notes.some(n => n.id === 'welcome'));
  assertConverged(w);
});

test('delete on one device while the other edits: the edit survives', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.create('n1', '# Ideia'); await w.settle();
  a.goOffline();
  a.purge('n1');
  b.edit('n1', '# Ideia\nimportante');
  await w.settle();
  a.goOnline(); await w.settle();
  assert.equal(a.notes.find(n => n.id === 'n1')?.md, '# Ideia\nimportante');
  assertConverged(w);
});

test('edit after the other device deleted it: the edit is kept and re-uploaded', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  b.goOffline();
  a.purge('tasks'); await w.settle();
  b.edit('tasks', '# Tarefas\n- nova');
  b.goOnline(); await w.settle();
  assert.equal(a.notes.find(n => n.id === 'tasks')?.md, '# Tarefas\n- nova');
  assertConverged(w);
});

test('typing while commits are in flight never creates a conflict copy', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  for (let i = 1; i <= 30; i++) {
    a.edit('welcome', '# Bem-vindo\n' + 'x'.repeat(i));
    a.engine.pushNow();
    await tickIO();
  }
  await w.settle();
  assert.ok(!titles(a).some(t => t.includes('conflito')), 'no conflicts');
  assert.equal(b.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\n' + 'x'.repeat(30));
  assertConverged(w);
});

test('state survives a reload: a restarted device does not re-push or duplicate', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds());
  a.start(); await w.settle();
  const before = w.commits;
  a.engine.stop();
  a.start(); await w.settle();
  assert.equal(w.commits, before, 'no writes after reload');
  assert.equal(a.engine.pending, 0);
  assert.equal(a.notes.length, 2);
});

// --- the three review findings ---

test('continuous typing pushes about once per delay, not once per round trip', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds());
  a.start(); await w.settle();
  const before = w.commits;
  // 60 s of typing, one keystroke every 150 ms.
  for (let t = 0; t < 400; t++) {
    a.edit('welcome', '# Bem-vindo\n' + 'y'.repeat(t + 1));
    await w.advance(150);
  }
  await w.settle();
  const writes = w.commits - before;
  assert.ok(writes <= 32, `too many writes for 60 s of typing: ${writes}`);
  assert.ok(writes >= 20, `typing should still sync while it happens: ${writes}`);
  assert.equal(w.server.get('welcome').md, '# Bem-vindo\n' + 'y'.repeat(400));
});

test('a late echo of an older write does not revert the note or create conflicts', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds());
  a.start(); await w.settle();
  a.lagEchoes = true;                 // listener deliveries arrive late
  a.edit('welcome', '# Bem-vindo\nv1'); await w.settle();   // commit 1 resolved, echo held
  a.edit('welcome', '# Bem-vindo\nv2'); await w.settle();   // commit 2 resolved, echo held
  assert.equal(a.held.length, 2);
  a.releaseOne();                     // echo of v1 arrives after v2 was acknowledged
  await w.advance(10);
  assert.equal(a.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\nv2', 'not reverted to v1');
  a.edit('welcome', '# Bem-vindo\nv3'); // user keeps typing before the next echo
  a.lagEchoes = false;
  a.releaseOne();                     // echo of v2
  await w.settle();
  assert.equal(a.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\nv3');
  assert.equal(a.notes.length, 2, 'no conflict copies');
  assert.equal(w.server.get('welcome').md, '# Bem-vindo\nv3');
});

test('notes missing locally (failed load) are restored, never deleted from the server', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.create('n1', '# Diário'); a.create('n2', '# Projetos'); await w.settle();

  // A reloads and its notes come back as just the demo notes (e.g. corrupt storage).
  a.engine.stop();
  a.notes = seeds();
  a.start(); await w.settle();

  assert.ok(!w.server.get('n1')._purged && !w.server.get('n2')._purged, 'no tombstones');
  assert.deepEqual(titles(a), ['# Bem-vindo', '# Diário', '# Projetos', '# Tarefas']);
  assert.ok(b.notes.some(n => n.id === 'n1') && b.notes.some(n => n.id === 'n2'), 'B keeps them');
  assertConverged(w);
});

// ---------- pure resolve() table ----------

test('resolve table', () => {
  const n = (md, extra = {}) => ({ id: 'x', md, updatedAt: '2026-01-01T00:00:00.000Z', ...extra });
  const opts = { seedMd: { x: '# seed' }, newId: () => 'copy', now: () => 'NOW' };
  const R = (local, base, remote, purgedHere = false) => resolve({ local, base, remote, purgedHere, ...opts });
  const live = note => ({ purged: false, note });

  assert.equal(R(n('# seed'), undefined, live(n('# real'))).kind, 'take', 'untouched seed loses');
  assert.equal(R(n('# mine'), undefined, live(n('# mine', { pinned: true }))).kind, 'take', 'same text first contact');
  assert.equal(R(n('# mine'), undefined, live(n('# theirs'))).kind, 'conflict', 'different text first contact');
  assert.equal(R(n('# seed'), undefined, { purged: true }).kind, 'remove', 'tombstone beats fresh seed');
  const synced = n('# a');
  assert.equal(R(synced, hashNote(synced), live(n('# b'))).kind, 'take', 'only remote changed');
  assert.equal(R(n('# a2'), hashNote(synced), live(synced)).kind, 'keep', 'only local changed');
  assert.equal(R(n('# a2'), hashNote(synced), { purged: true }).kind, 'keep', 'local edit beats remote delete');
  assert.equal(R(n('# a2'), hashNote(synced), { purged: true }).base, PURGED);
  assert.equal(R(undefined, hashNote(synced), live(synced), true).kind, 'noop', 'deleted here, push pending');
  assert.equal(R(undefined, hashNote(synced), live(synced), false).kind, 'take', 'missing here: restore');
  assert.equal(R(undefined, hashNote(synced), live(n('# b')), true).kind, 'take', 'remote edit beats local delete');
  const c = R(n('# a2', { updatedAt: '2026-01-02T00:00:00.000Z', generatedFrom: 'p' }), hashNote(synced), live(n('# b')));
  assert.equal(c.kind, 'conflict');
  assert.equal(c.main.md, '# a2', 'newer local wins');
  assert.equal(c.copy.md, '# b (conflito)');
  assert.equal(c.copy.id, 'copy');
  assert.equal(c.copy.generatedFrom, undefined);
});

test('a listener ended by an error is restarted, and edits blocked behind it go up', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.edit('welcome', '# Bem-vindo\n\nA antes');
  await w.settle();
  a.breakListener(Object.assign(new Error('Received RST_STREAM'), { code: 'internal' }));
  b.edit('welcome', '# Bem-vindo\n\nB depois');   // a version A has not seen
  await w.settle();
  a.edit('tasks', '# Tarefas\n- de A');           // must still reach B
  await w.settle();
  assert.equal(b.notes.find(n => n.id === 'tasks').md, '# Tarefas\n- de A');
  assert.equal(a.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\n\nB depois');
  assertConverged(w);
});

test('out of quota: retries back off (edits do not hurry them), the state says error, and it all goes up after', async () => {
  const w = makeWorld();
  let last = null;
  const a = makeDevice(w, 'A', seeds(), { engine: { onStatus: s => { last = s; } } }), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  w.quotaOut = true; w.attempts = 0;
  for (let i = 0; i < 600; i++) {            // ten minutes of typing, one edit a second
    a.edit('welcome', '# Bem-vindo\n\n' + 'x'.repeat(i));
    await w.advance(1000);
  }
  assert.ok(w.attempts <= 20, `attempts while out of quota: ${w.attempts}`);
  assert.equal(last.state, 'error');
  assert.equal(last.error.code, 'resource-exhausted');
  w.quotaOut = false;
  await w.advance(61000);
  assert.equal(last.state, 'synced');
  assert.equal(b.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\n\n' + 'x'.repeat(599));
  assertConverged(w);
});

test('a refused commit (server version not seen yet) is retried with growing waits', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.lagEchoes = true;                          // A never hears about B's edit
  b.edit('welcome', '# Bem-vindo\n\nB'); await w.settle();
  w.attempts = 0;
  a.edit('welcome', '# Bem-vindo\n\nA');
  await w.advance(600000);
  assert.ok(w.attempts <= 20, `refused attempts in ten minutes: ${w.attempts}`);
  a.lagEchoes = false; while (a.held.length) a.releaseOne();
  await w.settle();
  assertConverged(w);
});

test('reopened with a stale persistent cache: old cached versions change nothing, the server ones win, pending edits go up', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  a.snapshotCache();                                  // cache filled, then A closes
  a.engine.stop();
  b.edit('welcome', '# Bem-vindo\n\nde B');          // changes A has not seen
  await w.settle();
  a.notes.find(n => n.id === 'tasks').md = '# Tarefas\n- feita com A fechado';
  a.notes.find(n => n.id === 'tasks').updatedAt = stamp();
  a.start();                                          // cache first, server after
  await w.settle();
  assert.equal(a.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\n\nde B');
  assert.equal(b.notes.find(n => n.id === 'tasks').md, '# Tarefas\n- feita com A fechado');
  assert.ok(!a.notes.some(n => /conflito/.test(n.md)), 'no conflict copies');
  assertConverged(w);
});
