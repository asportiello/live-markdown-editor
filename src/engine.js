// Sync engine. The app's local notes (localStorage) stay the source of truth;
// the remote store is only a transport between devices.
//
// For every note id we remember `base`: the hash of the version this device
// last agreed on with the server. A note whose hash differs from its base was
// changed here and must be pushed; a remote version whose hash differs from
// the base was changed elsewhere. When both happened, the newer edit keeps the
// note and the other becomes a "(conflito)" copy, so no text is ever lost.
//
// Pushes are conditional (compare-and-set on the stored hash, done in a
// transaction by the Firestore transport), so an edit made offline can never
// silently overwrite a newer edit from another device.

export const PURGED = 'purged';
const isMeta = k => k.startsWith('_');

export function canonical(note) {
  const o = {};
  for (const k of Object.keys(note).sort()) {
    if (isMeta(k) || note[k] === undefined) continue;
    o[k] = note[k];
  }
  return JSON.stringify(o);
}

// cyrb53: small, fast 53-bit string hash.
function cyrb53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

export const hashNote = note => cyrb53(canonical(note));

// Remote document data -> note object (drops _meta fields, restores id).
export function fromDoc(id, data) {
  const n = {};
  for (const k of Object.keys(data)) if (!isMeta(k)) n[k] = data[k];
  n.id = id;
  return n;
}

// Note -> plain data for the remote store (Firestore rejects undefined).
export function toDoc(note) {
  const d = {};
  for (const k of Object.keys(note)) if (!isMeta(k) && note[k] !== undefined) d[k] = note[k];
  return d;
}

export function markConflict(md) {
  const lines = String(md || '').split('\n');
  const i = lines.findIndex(l => l.trim());
  if (i < 0) return '(conflito)';
  lines[i] = lines[i].replace(/\s+$/, '') + ' (conflito)';
  return lines.join('\n');
}

// Decide what one remote document means for this device. Pure function.
// remote: { purged: boolean, note?: object }
// Returns { kind, base, note?, main?, copy? } where kind is
//   noop     nothing to change locally (base may move)
//   take     replace/add the local note with remote.note
//   remove   delete the local note (remote tombstone)
//   keep     local version wins; it will be pushed
//   conflict both changed: main stays under the id, copy is a new note
export function resolve({ local, base, remote, seedMd = {}, newId, now }) {
  const hl = local ? hashNote(local) : undefined;

  if (remote.purged) {
    if (!local) return { kind: 'noop', base: undefined };
    // Untouched here (or never synced, e.g. a demo note): the deletion wins.
    if (base === undefined || hl === base) return { kind: 'remove', base: undefined };
    // Edited here after another device deleted it: keep the edit.
    return { kind: 'keep', base: PURGED };
  }

  const rn = remote.note;
  const hr = hashNote(rn);

  if (!local) {
    // Never seen, or changed elsewhere after we deleted it here: take it.
    if (base === undefined || hr !== base) return { kind: 'take', note: rn, base: hr };
    return { kind: 'noop', base }; // deleted here; the tombstone push is pending
  }
  if (hl === hr) return { kind: 'noop', base: hr };

  if (base === undefined) {
    // First contact for this id on this device (fresh device, demo notes).
    const untouchedSeed = seedMd[local.id] !== undefined && local.md === seedMd[local.id];
    if (local.md === rn.md || untouchedSeed) return { kind: 'take', note: rn, base: hr };
    return conflict(local, rn, hr, newId, now);
  }

  if (hl === base) return { kind: 'take', note: rn, base: hr };   // only remote changed
  if (hr === base) return { kind: 'keep', base };                  // only local changed

  // Both changed.
  if (local.md === rn.md) {
    // Same text, different flags (pin, archive...): the newer one wins.
    return (rn.updatedAt || '') >= (local.updatedAt || '')
      ? { kind: 'take', note: rn, base: hr }
      : { kind: 'keep', base: hr };
  }
  return conflict(local, rn, hr, newId, now);
}

function conflict(local, rn, hr, newId, now) {
  const remoteWins = (rn.updatedAt || '') >= (local.updatedAt || '');
  const main = remoteWins ? rn : local;
  const loser = remoteWins ? local : rn;
  const copy = { ...loser, id: newId(), md: markConflict(loser.md), updatedAt: now() };
  delete copy.generatedFrom;
  // base = remote hash: if the local version is main it now counts as changed
  // and gets pushed over the remote one.
  return { kind: 'conflict', main, copy, base: hr };
}

// bridge:    { getNotes(), apply({upserts, removals}), newId(), seedMd }
// transport: { subscribe(onDocs, onError) -> unsubscribe,
//              commit(id, expectedHash, data, newHash) -> Promise<'ok'|'conflict'> }
//            onDocs(docs, { fromCache }) with docs = [{ id, purged, note }]
// store:     { load() -> base map | null, save(base) }
export function createEngine({
  bridge, transport, store,
  onStatus = () => {},
  now = () => new Date().toISOString(),
  delay = 1200,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = t => clearTimeout(t),
}) {
  const base = Object.assign(Object.create(null), store.load() || {});
  const inflight = new Map(); // id -> hash being committed
  let ready = false, connected = false, stopped = false, timer = null, failures = 0, error = null;

  const save = () => store.save({ ...base });

  function dirtyCount() {
    const notes = bridge.getNotes();
    const ids = new Set();
    let n = 0;
    for (const note of notes) {
      ids.add(note.id);
      if (hashNote(note) !== base[note.id]) n++;
    }
    for (const id of Object.keys(base)) if (!ids.has(id)) n++;
    return n;
  }

  function report() {
    if (stopped) return;
    const pending = dirtyCount();
    let state;
    if (error) state = 'error';
    else if (!connected) state = 'offline';
    else if (!ready || pending || inflight.size) state = 'syncing';
    else state = 'synced';
    onStatus({ state, pending, error });
  }

  function onDocs(docs, meta = {}) {
    if (stopped) return;
    const byId = new Map(bridge.getNotes().map(n => [n.id, n]));
    const upserts = [], removals = [];
    for (const d of docs) {
      const remoteHash = d.purged ? PURGED : hashNote(d.note);
      if (inflight.get(d.id) === remoteHash) { // echo of our own write
        if (d.purged) delete base[d.id]; else base[d.id] = remoteHash;
        continue;
      }
      const local = byId.get(d.id);
      const r = resolve({ local, base: base[d.id], remote: d, seedMd: bridge.seedMd || {}, newId: bridge.newId, now });
      if (r.kind === 'take') upserts.push(r.note);
      else if (r.kind === 'remove') removals.push(d.id);
      else if (r.kind === 'conflict') {
        if (r.main !== local) upserts.push(r.main);
        upserts.push(r.copy);
      }
      if (r.base === undefined) delete base[d.id]; else base[d.id] = r.base;
    }
    save();
    if (upserts.length || removals.length) bridge.apply({ upserts, removals });
    if (meta.fromCache !== undefined) {
      connected = !meta.fromCache;
      if (connected) { ready = true; error = null; }
    }
    report();
    if (connected) schedule(0);
  }

  function onError(err) {
    error = err;
    report();
  }

  function schedule(ms = delay) {
    if (stopped) return;
    if (timer !== null) clearTimer(timer);
    timer = setTimer(() => { timer = null; push(); }, ms);
  }

  function push() {
    if (stopped) return;
    if (!ready || !connected) { report(); return; }
    const notes = bridge.getNotes();
    const ids = new Set();
    for (const note of notes) {
      ids.add(note.id);
      if (inflight.has(note.id)) continue; // one commit per note at a time
      const h = hashNote(note);
      if (h !== base[note.id]) commit(note.id, base[note.id], toDoc(note), h);
    }
    for (const id of Object.keys(base)) {
      if (!ids.has(id) && !inflight.has(id) && base[id] !== PURGED) commit(id, base[id], { _purged: true }, PURGED);
    }
    report();
  }

  function commit(id, expected, data, h) {
    inflight.set(id, h);
    transport.commit(id, expected, data, h).then(res => {
      if (stopped) return;
      inflight.delete(id);
      if (res === 'ok') {
        failures = 0;
        if (h === PURGED) {
          if (!bridge.getNotes().some(n => n.id === id)) delete base[id];
        } else base[id] = h;
        save();
        schedule(0); // pick up edits made while this commit was in flight
      } else {
        // The server holds a version we have not seen yet; the listener
        // delivers it, resolves it, and the retry pushes the result.
        schedule(2000);
      }
      report();
    }, err => {
      if (stopped) return;
      inflight.delete(id);
      failures++;
      if (err && /permission|unauthenticated/i.test(String(err.code || err.message))) error = err;
      report();
      schedule(Math.min(60000, 2000 * 2 ** Math.min(failures, 5)));
    });
  }

  const unsubscribe = transport.subscribe(onDocs, onError);
  report();

  return {
    schedule,
    pushNow: () => schedule(0),
    setConnected(v) { if (!v) { connected = false; report(); } },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      if (unsubscribe) unsubscribe();
    },
    get pending() { return dirtyCount(); },
  };
}
