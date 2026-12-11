// Sync engine. The app's local notes (localStorage) stay the source of truth;
// the remote store is only a transport between devices.
//
// For every note id we remember `base`: the hash of the version this device
// last agreed on with the server, and `rev`: that version's revision number
// (the server increments it on every write). A note whose hash differs from
// its base was changed here and must be pushed; a remote version whose hash
// differs from the base was changed elsewhere. When both happened, the newer
// edit keeps the note and the other becomes a "(conflito)" copy, so no text
// is ever lost. Remote versions older than the known revision are ignored.
//
// Pushes are conditional (compare-and-set on the stored hash, done in a
// transaction by the Firestore transport), so an edit made offline can never
// silently overwrite a newer edit from another device.
//
// Only notes the user deleted for good (bridge.getPurged) become deletions on
// the server. A synced note that is merely missing locally is restored.

export const PURGED = 'purged';
const isMeta = k => k.startsWith('_');

// Stable text of a note: keys sorted at every level, because Firestore hands
// back map fields (like src) in any key order.
export function canonical(note) {
  const o = {};
  for (const k of Object.keys(note).sort()) {
    if (isMeta(k) || note[k] === undefined) continue;
    o[k] = sortKeys(note[k]);
  }
  return JSON.stringify(o);
}
function sortKeys(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
  const o = {};
  for (const k of Object.keys(v).sort()) if (v[k] !== undefined) o[k] = sortKeys(v[k]);
  return o;
}
// Hash of a server document's data, the way the transports compare versions.
export const hashData = (id, data) => data._purged ? PURGED : hashNote(fromDoc(id, data));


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
export const hashString = cyrb53;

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

// "Pasta/Nome.md" -> "Pasta/Nome (conflito).md" (file notes keep their text
// and get a file of their own instead).
export function conflictPath(path) {
  const m = String(path).match(/^(.*?)(\.md)?$/i);
  return m[1] + ' (conflito)' + (m[2] || '.md');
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
// purgedHere: the user deleted this note for good on this device.
// Returns { kind, base, note?, main?, copy? } where kind is
//   noop     nothing to change locally (base may move)
//   take     replace/add the local note with remote.note
//   remove   delete the local note (remote tombstone)
//   keep     local version wins; it will be pushed
//   conflict both changed: main stays under the id, copy is a new note
// keepTombstoned: never delete a local note because of a remote tombstone
// (the Mac folder helper: files are deleted only on the Mac itself).
export function resolve({ local, base, remote, purgedHere = false, seedMd = {}, newId, now, keepTombstoned = false }) {
  const hl = local ? hashNote(local) : undefined;

  if (remote.purged) {
    if (!local) return { kind: 'noop', base: undefined };
    if (keepTombstoned) return { kind: 'keep', base: PURGED };
    // Untouched here (or never synced, e.g. a demo note): the deletion wins.
    if (base === undefined || hl === base) return { kind: 'remove', base: undefined };
    // Edited here after another device deleted it: keep the edit.
    return { kind: 'keep', base: PURGED };
  }

  const rn = remote.note;
  const hr = hashNote(rn);

  if (!local) {
    // Deleted here and unchanged elsewhere since: the tombstone push is pending.
    if (purgedHere && base !== undefined && hr === base) return { kind: 'noop', base };
    // New to this device, missing locally, or edited elsewhere after we deleted it.
    return { kind: 'take', note: rn, base: hr };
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
  if (loser.src) copy.src = { ...loser.src, path: conflictPath(loser.src.path) }, copy.md = loser.md;
  delete copy.generatedFrom;
  // base = remote hash: if the local version is main it now counts as changed
  // and gets pushed over the remote one.
  return { kind: 'conflict', main, copy, base: hr };
}

// bridge:    { getNotes(), apply({upserts, removals}), newId(), seedMd,
//              getPurged() -> ids deleted for good here, clearPurged(id) }
// transport: { subscribe(onDocs, onError) -> unsubscribe,
//              commit(id, expectedHash, data, newHash) -> Promise<{ok:true, rev} | {ok:false}> }
//            onDocs(docs, { fromCache }) with docs = [{ id, rev, purged, note }]
// store:     { load() -> {base, rev} | null, save({base, rev}) }
export function createEngine({
  bridge, transport, store,
  onStatus = () => {},
  now = () => new Date().toISOString(),
  clock = () => Date.now(),
  delay = 2000,
  keepTombstoned = false,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = t => clearTimeout(t),
}) {
  const saved = store.load() || {};
  const base = Object.assign(Object.create(null), saved.base || {});
  const rev = Object.assign(Object.create(null), saved.rev || {});
  const inflight = new Map(); // id -> hash being committed
  let ready = false, connected = false, stopped = false;
  let timer = null, timerAt = 0, failures = 0, error = null, commitError = null;
  // After a failed or refused commit nothing is pushed before holdUntil, whoever asks (each
  // attempt costs the server a read, and edits, snapshots and tab switches ask all the time).
  let holdUntil = 0;
  let unsubscribe = null, relisten = null, listenFailures = 0;

  const save = () => store.save({ base: { ...base }, rev: { ...rev } });
  const purgedIds = () => new Set(bridge.getPurged ? bridge.getPurged() : []);
  const clearPurged = id => bridge.clearPurged && bridge.clearPurged(id);

  function dirtyCount() {
    let n = 0;
    const ids = new Set();
    for (const note of bridge.getNotes()) {
      ids.add(note.id);
      if (hashNote(note) !== base[note.id]) n++;
    }
    for (const id of purgedIds()) if (!ids.has(id) && base[id] !== undefined) n++;
    return n;
  }

  function report() {
    if (stopped) return;
    const pending = dirtyCount();
    let state;
    if (error || commitError) state = 'error';
    else if (!connected) state = 'offline';
    else if (!ready || pending || inflight.size) state = 'syncing';
    else state = 'synced';
    onStatus({ state, pending, error: error || commitError });
  }

  function onDocs(docs, meta = {}) {
    if (stopped) return;
    const byId = new Map(bridge.getNotes().map(n => [n.id, n]));
    const purged = purgedIds();
    const upserts = [], removals = [];
    for (const d of docs) {
      // Older than a version we already know (late echo of our own earlier write).
      if (d.rev !== undefined && rev[d.id] !== undefined && d.rev < rev[d.id]) continue;
      if (d.rev !== undefined) rev[d.id] = d.rev;
      const remoteHash = d.purged ? PURGED : hashNote(d.note);
      if (inflight.get(d.id) === remoteHash) { // echo of the write in flight
        if (d.purged) delete base[d.id]; else base[d.id] = remoteHash;
        continue;
      }
      const local = byId.get(d.id);
      const r = resolve({
        local, base: base[d.id], remote: d, purgedHere: purged.has(d.id),
        seedMd: bridge.seedMd || {}, newId: bridge.newId, now, keepTombstoned,
      });
      if (r.kind === 'take') { upserts.push(r.note); if (purged.has(d.id)) clearPurged(d.id); }
      else if (r.kind === 'remove') removals.push(d.id);
      else if (r.kind === 'conflict') {
        if (r.main !== local) upserts.push(r.main);
        upserts.push(r.copy);
      }
      if (d.purged && !local) clearPurged(d.id);
      if (r.base === undefined) delete base[d.id]; else base[d.id] = r.base;
    }
    save();
    if (upserts.length || removals.length) bridge.apply({ upserts, removals });
    let justConnected = false;
    if (meta.fromCache !== undefined) {
      justConnected = !connected && !meta.fromCache;
      connected = !meta.fromCache;
      if (connected) { ready = true; error = null; listenFailures = 0; }
      if (justConnected) { failures = 0; holdUntil = 0; }
    }
    report();
    if (connected) schedule(justConnected ? 0 : delay);
  }

  // A listener that fails is over (Firestore does not restart it). Without one, a commit that meets
  // a server version this device has not seen waits forever for it: listen again, waiting longer
  // after each failure in a row.
  function onError(err) {
    error = err;
    connected = false;
    report();
    if (stopped || relisten !== null) return;
    try { if (unsubscribe) unsubscribe(); } catch {}
    unsubscribe = null;
    relisten = setTimer(() => { relisten = null; if (!stopped) listen(); }, Math.min(60000, 2000 * 2 ** Math.min(listenFailures++, 5)));
  }
  function listen() { unsubscribe = transport.subscribe(onDocs, onError); }

  // Never postpones an earlier pending run, so continuous typing still pushes
  // about once per `delay` instead of waiting for a pause.
  function schedule(ms = delay) {
    if (stopped) return;
    const at = Math.max(clock() + ms, holdUntil);
    ms = at - clock();
    if (timer !== null) {
      if (timerAt <= at) return;
      clearTimer(timer);
    }
    timerAt = at;
    timer = setTimer(() => { timer = null; push(); }, ms);
  }

  function push() {
    if (stopped) return;
    if (!ready || !connected) { report(); return; }
    if (clock() < holdUntil) { schedule(0); return; } // a timer set before the back-off
    const ids = new Set();
    for (const note of bridge.getNotes()) {
      ids.add(note.id);
      if (inflight.has(note.id)) continue; // one commit per note at a time
      const h = hashNote(note);
      if (h !== base[note.id]) commit(note.id, base[note.id], toDoc(note), h);
    }
    for (const id of purgedIds()) {
      if (ids.has(id)) { clearPurged(id); continue; }        // restored since
      if (base[id] === undefined) { clearPurged(id); continue; } // never synced: nothing to delete remotely
      if (!inflight.has(id) && base[id] !== PURGED) commit(id, base[id], { _purged: true }, PURGED);
    }
    report();
  }

  // Waits delay, 2×, 4×… up to a minute after failures in a row.
  function backOff() {
    failures++;
    holdUntil = clock() + Math.min(60000, delay * 2 ** Math.min(failures - 1, 5));
    schedule(0);
  }

  function commit(id, expected, data, h) {
    inflight.set(id, h);
    transport.commit(id, expected, data, h).then(res => {
      if (stopped) return;
      inflight.delete(id);
      if (res && res.ok) {
        failures = 0; holdUntil = 0; commitError = null;
        if (res.rev !== undefined) rev[id] = Math.max(rev[id] ?? 0, res.rev);
        if (h === PURGED) {
          if (!bridge.getNotes().some(n => n.id === id)) { delete base[id]; clearPurged(id); }
        } else base[id] = h;
        save();
        schedule(delay); // edits made while this commit was in flight
      } else {
        // The server holds a version we have not seen yet; the listener
        // delivers it, resolves it, and the retry pushes the result.
        backOff();
      }
      report();
    }, err => {
      if (stopped) return;
      inflight.delete(id);
      // Out of quota, or not allowed: say so instead of "syncing" forever.
      if (err && /permission|unauthenticated|resource-exhausted|quota/i.test(String(err.code || err.message))) commitError = err;
      backOff();
      report();
    });
  }

  listen();
  report();

  return {
    schedule,
    pushNow: () => schedule(0),
    // The user asked: try now, even during a back-off.
    retryNow() { holdUntil = 0; schedule(0); },
    stop() {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      if (relisten !== null) clearTimer(relisten);
      if (unsubscribe) unsubscribe();
    },
    get pending() { return dirtyCount(); },
  };
}
