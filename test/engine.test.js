import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEngine, resolve, hashNote, canonical, fromDoc, PURGED } from '../src/engine.js';

// ---------- in-memory world: one server, several devices, manual clock ----------

function makeWorld() {
  const timers = [];
  let clock = 0;
  const server = new Map(); // id -> data (with _h)
  const devices = [];
  const world = {
    server, devices,
    tick: 0,
    setTimer(fn, ms) { const t = { at: clock + ms, fn }; timers.push(t); return t; },
    clearTimer(t) { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    // Run timers and promise callbacks until nothing is left to do.
    // Timers further than `horizon` ms of fake time away (offline retries) are left pending.
    async settle(horizon = 120000) {
      const limit = clock + horizon;
      for (let guard = 0; guard < 10000; guard++) {
        await new Promise(r => setImmediate(r));
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > limit) {
          await new Promise(r => setImmediate(r));
          timers.sort((a, b) => a.at - b.at);
          if (!timers.length || timers[0].at > limit) return;
        }
        const t = timers.shift();
        clock = Math.max(clock, t.at);
        t.fn();
      }
      throw new Error('did not settle');
    },
    broadcast(id) {
      for (const d of devices) d.deliver([id]);
    },
  };
  return world;
}

let idCounter = 0;
let fakeTime = Date.parse('2026-12-10T12:00:00Z');
const stamp = () => new Date(fakeTime += 1000).toISOString();

function makeDevice(world, name, notes) {
  const dev = {
    name,
    notes: notes.map(n => ({ ...n })),
    online: true,
    queued: new Set(),
    store: null,
    engine: null,
  };
  let saved = null;
  dev.store = { load: () => saved, save: b => { saved = b; } };
  let listener = null;

  const bridge = {
    getNotes: () => dev.notes,
    newId: () => `${name}-copy-${++idCounter}`,
    seedMd: SEED_MD,
    apply({ upserts, removals }) {
      for (const u of upserts) {
        const i = dev.notes.findIndex(n => n.id === u.id);
        if (i >= 0) dev.notes[i] = { ...u }; else dev.notes.unshift({ ...u });
      }
      if (removals.length) dev.notes = dev.notes.filter(n => !removals.includes(n.id));
      dev.engine && dev.engine.schedule();
    },
  };

  const transport = {
    subscribe(onDocs) {
      listener = onDocs;
      // First snapshot: everything on the server.
      queueMicrotask(() => dev.deliver([...world.server.keys()], true));
      return () => { listener = null; };
    },
    commit(id, expected, data, h) {
      return new Promise((resolve, reject) => {
        setImmediate(() => {
          if (!dev.online) return reject(Object.assign(new Error('offline'), { code: 'unavailable' }));
          const cur = world.server.get(id);
          const curH = cur ? cur._h : undefined;
          if (curH !== undefined && curH !== expected && curH !== h) return resolve('conflict');
          world.server.set(id, { ...data, _h: h });
          resolve('ok');
          world.broadcast(id);
        });
      });
    },
  };

  dev.deliver = (ids, first = false) => {
    if (!listener) return;
    if (!dev.online) { ids.forEach(i => dev.queued.add(i)); return; }
    const docs = ids.filter(id => world.server.has(id)).map(id => {
      const data = world.server.get(id);
      return data._purged ? { id, purged: true } : { id, purged: false, note: fromDoc(id, data) };
    });
    listener(docs, { fromCache: false });
  };
  dev.goOffline = () => { dev.online = false; listener && listener([], { fromCache: true }); };
  dev.goOnline = () => {
    dev.online = true;
    const ids = [...dev.queued]; dev.queued.clear();
    dev.deliver(ids);
  };
  dev.edit = (id, md) => {
    const n = dev.notes.find(x => x.id === id);
    n.md = md; n.updatedAt = stamp();
    dev.engine.schedule();
  };
  dev.create = (id, md) => {
    dev.notes.unshift({ id, md, pinned: false, archived: false, deleted: false, createdAt: stamp(), updatedAt: stamp() });
    dev.engine.schedule();
  };
  dev.purge = id => { dev.notes = dev.notes.filter(n => n.id !== id); dev.engine.schedule(); };
  dev.start = () => {
    dev.engine = createEngine({ bridge, transport, store: dev.store, setTimer: world.setTimer, clearTimer: world.clearTimer, now: stamp, delay: 1000 });
  };
  world.devices.push(dev);
  return dev;
}

const SEED_MD = { welcome: '# Bem-vindo', tasks: '# Tarefas' };
// Each device makes its own copy of the demo notes with fresh timestamps.
const seeds = () => Object.entries(SEED_MD).map(([id, md]) => ({ id, md, pinned: false, archived: false, deleted: false, createdAt: stamp(), updatedAt: stamp() }));

const view = dev => dev.notes.map(n => canonical(n)).sort();
function assertConverged(world) {
  const [a, ...rest] = world.devices;
  for (const d of rest) assert.deepEqual(view(d), view(a), `${d.name} differs from ${a.name}`);
  // and the server agrees with every device
  const serverView = [...world.server.entries()].filter(([, v]) => !v._purged).map(([id, v]) => canonical(fromDoc(id, v))).sort();
  assert.deepEqual(serverView, view(a), 'server differs');
}
const titles = dev => dev.notes.map(n => n.md.split('\n')[0]).sort();

// ---------- tests ----------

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
  // A loses connection but its listener has not noticed yet (no fromCache event).
  a.online = false;
  a.edit('welcome', '# Bem-vindo\nde A');
  await w.settle();            // A's commits fail and back off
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

test('typing while a commit is in flight never creates a conflict copy', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds()), b = makeDevice(w, 'B', seeds());
  a.start(); b.start(); await w.settle();
  for (let i = 1; i <= 30; i++) {
    a.edit('welcome', '# Bem-vindo\n' + 'x'.repeat(i));
    a.engine.pushNow();
    await new Promise(r => setImmediate(r)); // interleave with in-flight commits
  }
  await w.settle();
  assert.ok(!titles(a).some(t => t.includes('conflito')), 'no conflicts');
  assert.equal(b.notes.find(n => n.id === 'welcome').md, '# Bem-vindo\n' + 'x'.repeat(30));
  assertConverged(w);
});

test('base survives a reload: a restarted device does not re-push or duplicate', async () => {
  const w = makeWorld();
  const a = makeDevice(w, 'A', seeds());
  a.start(); await w.settle();
  const writes = [...w.server.values()].length;
  a.engine.stop();
  a.start(); await w.settle();
  assert.equal([...w.server.values()].length, writes);
  assert.equal(a.engine.pending, 0);
  assert.equal(a.notes.length, 2);
});

// ---------- pure resolve() table ----------

test('resolve table', () => {
  const n = (md, extra = {}) => ({ id: 'x', md, updatedAt: '2026-01-01T00:00:00.000Z', ...extra });
  const opts = { seedMd: { x: '# seed' }, newId: () => 'copy', now: () => 'NOW' };
  const R = (local, base, remote) => resolve({ local, base, remote, ...opts });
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
  assert.equal(R(undefined, hashNote(synced), live(synced)).kind, 'noop', 'local delete pending');
  assert.equal(R(undefined, hashNote(synced), live(n('# b'))).kind, 'take', 'remote edit beats local delete');
  const c = R(n('# a2', { updatedAt: '2026-01-02T00:00:00.000Z', generatedFrom: 'p' }), hashNote(synced), live(n('# b')));
  assert.equal(c.kind, 'conflict');
  assert.equal(c.main.md, '# a2', 'newer local wins');
  assert.equal(c.copy.md, '# b (conflito)');
  assert.equal(c.copy.id, 'copy');
});
