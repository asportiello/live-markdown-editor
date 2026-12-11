import assert from 'node:assert/strict';
import { createEngine, canonical, fromDoc, hashData } from '../src/engine.js';

// ---------- in-memory world: one server, several devices, manual clock ----------

const tickIO = () => new Promise(r => setImmediate(r));

export function makeWorld() {
  const timers = [];
  let clock = 0;
  const server = new Map(); // id -> data (with _h, _rev)
  const devices = [];
  const world = {
    server, devices,
    commits: 0,
    now: () => clock,
    setTimer(fn, ms) { const t = { at: clock + ms, fn }; timers.push(t); return t; },
    clearTimer(t) { const i = timers.indexOf(t); if (i >= 0) timers.splice(i, 1); },
    // Advance fake time by `ms`, running due timers and pending I/O in order.
    async advance(ms) {
      const limit = clock + ms;
      for (let guard = 0; guard < 100000; guard++) {
        await tickIO(); await tickIO();
        timers.sort((a, b) => a.at - b.at);
        if (!timers.length || timers[0].at > limit) break;
        const t = timers.shift();
        clock = Math.max(clock, t.at);
        t.fn();
      }
      clock = Math.max(clock, limit);
      await tickIO(); await tickIO();
    },
    // Run until quiet; timers further than `horizon` away (offline retries) stay pending.
    settle(horizon = 120000) { return world.advance(horizon); },
    broadcast(id) { for (const d of devices) d.deliver([id]); },
  };
  return world;
}

// Firestore does not keep the key order of map fields: hand out nested
// objects with their keys in a different order than they were written.
let shuffleTurn = 0;
function shuffled(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const keys = Object.keys(value);
  const k = keys.length ? ++shuffleTurn % keys.length : 0;
  const order = [...keys.slice(k), ...keys.slice(0, k)].reverse();
  return Object.fromEntries(order.map(key => [key, shuffled(value[key])]));
}

let idCounter = 0;
let fakeTime = Date.parse('2026-12-10T12:00:00Z');
export const stamp = () => new Date(fakeTime += 1000).toISOString();

// opts.bridge(dev, defaultBridge): replace the bridge (the Mac folder helper);
// opts.accepts(doc): which server documents this device's listener receives;
// opts.engine: extra createEngine options.
export function makeDevice(world, name, notes, opts = {}) {
  const dev = {
    name,
    notes: notes.map(n => ({ ...n })),
    purged: [],
    online: true,
    lagEchoes: false,   // hold back listener deliveries (late echoes)
    held: [],
    queued: new Set(),
    engine: null,
  };
  let saved = null;
  dev.store = { load: () => saved, save: b => { saved = b; } };
  let listener = null, errorHandler = null;

  const defaultBridge = {
    getNotes: () => dev.notes,
    newId: () => `${name}-copy-${++idCounter}`,
    seedMd: SEED_MD,
    getPurged: () => dev.purged.slice(),
    clearPurged: id => { dev.purged = dev.purged.filter(x => x !== id); },
    apply({ upserts, removals }) {
      for (const u of upserts) {
        const i = dev.notes.findIndex(n => n.id === u.id);
        if (i >= 0) dev.notes[i] = { ...u }; else dev.notes.unshift({ ...u });
      }
      if (removals.length) dev.notes = dev.notes.filter(n => !removals.includes(n.id));
      dev.engine && dev.engine.schedule();
    },
  };

  const bridge = opts.bridge ? opts.bridge(dev, defaultBridge) : defaultBridge;
  const accepts = opts.accepts || (() => true);
  const transport = {
    subscribe(onDocs, onError) {
      listener = onDocs; errorHandler = onError;
      // A persistent cache answers first, with the documents as they were when it was filled.
      if (dev.cache) { const docs = dev.cache; queueMicrotask(() => listener && listener(docs, { fromCache: true })); }
      queueMicrotask(() => dev.deliver([...world.server.keys()]));
      return () => { listener = null; };
    },
    commit(id, expected, data, h) {
      // Each commit takes LATENCY ms of fake time, like a real round trip.
      return new Promise((resolve, reject) => {
        world.setTimer(() => {
          if (!dev.online) return reject(Object.assign(new Error('offline'), { code: 'unavailable' }));
          world.attempts = (world.attempts || 0) + 1;
          if (world.quotaOut) return reject(Object.assign(new Error('Quota exceeded.'), { code: 'resource-exhausted' }));
          world.commits++;
          const cur = world.server.get(id);
          const curH = cur ? hashData(id, cur) : undefined;   // as src/firestore.js does
          if (curH !== undefined && curH !== expected && curH !== h) return resolve({ ok: false });
          const r = (cur ? cur._rev : 0) + 1;
          world.server.set(id, { ...data, _h: h, _rev: r });
          resolve({ ok: true, rev: r });
          world.broadcast(id);
        }, LATENCY);
      });
    },
  };

  const snapshot = ids => ids.filter(id => world.server.has(id)).map(id => {
    const data = world.server.get(id);
    return data._purged ? { id, rev: data._rev, purged: true } : { id, rev: data._rev, purged: false, note: shuffled(fromDoc(id, data)) };
  }).filter(d => accepts(d));
  dev.deliver = ids => {
    if (!listener) return;
    if (!dev.online) { ids.forEach(i => dev.queued.add(i)); return; }
    const docs = snapshot(ids);
    if (dev.lagEchoes) { dev.held.push(docs); return; } // contents frozen at send time
    listener(docs, { fromCache: false });
  };
  // The server ends this device's listener with an error (Firestore's listeners do not recover).
  dev.breakListener = err => { const h = errorHandler; listener = null; errorHandler = null; h && h(err); };
  // What a persistent cache would hold right now.
  dev.snapshotCache = () => { dev.cache = snapshot([...world.server.keys()]); };
  dev.releaseOne = () => { const docs = dev.held.shift(); if (docs) listener(docs, { fromCache: false }); };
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
  // "Excluir definitivamente" in the trash.
  dev.purge = id => { dev.notes = dev.notes.filter(n => n.id !== id); dev.purged.push(id); dev.engine.schedule(); };
  dev.start = () => {
    dev.engine = createEngine({
      bridge, transport, store: dev.store, now: stamp, ...(opts.engine || {}),
      clock: world.now, setTimer: world.setTimer, clearTimer: world.clearTimer, delay: 2000,
    });
  };
  world.devices.push(dev);
  return dev;
}

export const LATENCY = 300;
export const SEED_MD = { welcome: '# Bem-vindo', tasks: '# Tarefas' };
// Each device makes its own copy of the demo notes with fresh timestamps.
export const seeds = () => Object.entries(SEED_MD).map(([id, md]) => ({ id, md, pinned: false, archived: false, deleted: false, createdAt: stamp(), updatedAt: stamp() }));

export const view = dev => dev.notes.map(n => canonical(n)).sort();
export function assertConverged(world) {
  const [a, ...rest] = world.devices;
  for (const d of rest) assert.deepEqual(view(d), view(a), `${d.name} differs from ${a.name}`);
  const serverView = [...world.server.entries()].filter(([, v]) => !v._purged).map(([id, v]) => canonical(fromDoc(id, v))).sort();
  assert.deepEqual(serverView, view(a), 'server differs');
}
export const titles = dev => dev.notes.map(n => n.md.split('\n')[0]).sort();

