// Folder sync for the Mac helper: the .md files of the configured folders
// become notes (with `src: {folder, name, path}`), and remote versions of
// those notes are written back to the files. It plugs into the same engine as
// the web app, as its bridge. Pure logic over a small synchronous filesystem
// interface, so the tests can run it against an in-memory disk.
//
// Rules that protect the files:
// - Nothing that comes from the server deletes a file. Remote tombstones are
//   refused by the engine (keepTombstoned) and removals are ignored here.
//   The one exception is a note the app moved to its trash (`deleted: true`):
//   its file goes to the Mac's Trash (recoverable there), and only if it
//   still holds the last known text. The scan then turns the missing file
//   into a deletion, as when it is deleted in Finder.
// - A new name from the app moves the file (rename), never over another
//   file: if the name is taken, the file keeps its name and the app learns it.
// - A tracked file that is missing becomes a deletion only if its folder was
//   listed successfully, the folder is not suddenly empty, and the file is
//   still missing after a grace period. Any listing error deletes nothing.
// - Local edits are detected by comparing the file's text with the text last
//   read from or written to it, never by modification time.
// - A remote version is written only if the file still holds that last known
//   text. Otherwise the file is kept and the remote text becomes a
//   "(conflito)" file next to it.
// - Paths from the server are checked: .md only, no dot segments, and the
//   file must resolve inside the folder.
//
// fs interface (all synchronous, paths with "/"):
//   realpath(p) -> string (throws if missing)
//   list(root) -> relative paths of .md files (skips dot entries, node_modules)
//   read(abs) -> string | null when missing
//   stat(abs) -> { mtimeMs, birthtimeMs } | null
//   write(abs, text)   atomic replace, creates parent folders
//   create(abs, text) -> boolean   exclusive create (false if it exists)
//   rename(from, to) -> boolean    move, false if `to` is another existing file
//   trash(abs) -> boolean          move to the Mac's Trash, false if it could not

import { conflictPath, hashString } from './engine.js';

const NFC = s => String(s).normalize('NFC');
const iso = ms => new Date(Number.isFinite(ms) && ms > 0 ? ms : Date.now()).toISOString();

export function fileNoteId(folderId, rel) {
  return 'f' + hashString(folderId + '\0' + NFC(rel));
}

// A relative path from the server, made safe, or null.
export function safeRel(rel) {
  if (typeof rel !== 'string') return null;
  rel = NFC(rel);
  if (!/\.md$/i.test(rel) || rel.length > 400) return null;
  const parts = rel.split('/');
  if (parts.some(p => !p || p.startsWith('.') || p === 'node_modules' || /[\\\0:]/.test(p))) return null;
  return rel;
}

export function createFolderSync({
  folders, fs,
  state = {},
  persist = () => {},
  now = () => new Date().toISOString(),
  clock = () => Date.now(),
  newId = () => 'f' + Math.random().toString(36).slice(2, 12),
  log = () => {},
  missingGrace = 3000,
}) {
  const byId = new Map(folders.map(f => [f.id, f]));
  const notes = new Map(Object.entries(state.notes || {}));
  const disk = new Map(Object.entries(state.disk || {}));     // id -> text last read from / written to its file
  const purged = new Set(state.purged || []);                  // deleted on the Mac, tombstone not acked yet
  const known = new Set(state.known || []);                    // ids that belong to these folders
  const pending = new Set(state.pending || []);                // remote versions not written yet
  const missing = new Map();                                   // id -> clock when first seen missing

  const save = () => persist({
    notes: Object.fromEntries(notes), disk: Object.fromEntries(disk),
    purged: [...purged], known: [...known], pending: [...pending],
  });

  function rootOf(folder) {
    try { return fs.realpath(folder.path); } catch { return null; }
  }

  // The file must resolve inside the root, also through symlinked folders.
  function inside(root, abs) {
    const ok = p => p === root || p.startsWith(root + '/');
    try { return ok(fs.realpath(abs)); } catch {}
    let p = abs.slice(0, abs.lastIndexOf('/'));
    while (p.length >= root.length) {
      try { return ok(fs.realpath(p)); } catch { p = p.slice(0, p.lastIndexOf('/')); }
    }
    return false;
  }

  const trackedPaths = folderId => new Map(
    [...notes.values()].filter(n => n.src.folder === folderId).map(n => [n.src.path, n.id]));

  // Put a note's text in its file. A note that has no file yet gets a free
  // name (exclusive create, "Nome 2.md"...). Returns false if it must wait.
  function place(note) {
    const folder = byId.get(note.src.folder);
    const root = folder && rootOf(folder);
    if (!root) return false;
    try {
      if (disk.has(note.id)) {
        const abs = root + '/' + note.src.path;
        if (!inside(root, abs)) { log(`caminho fora da pasta recusado: ${note.src.path}`); return false; }
        fs.write(abs, note.md);
        disk.set(note.id, note.md);
        return true;
      }
      const taken = trackedPaths(folder.id);
      const base = note.src.path.replace(/\.md$/i, '');
      for (let i = 1; i <= 50; i++) {
        const rel = i === 1 ? note.src.path : `${base} ${i}.md`;
        if (taken.has(rel) && taken.get(rel) !== note.id) continue;
        const abs = root + '/' + rel;
        if (!inside(root, abs)) { log(`caminho fora da pasta recusado: ${rel}`); return false; }
        if (!fs.create(abs, note.md)) {
          if (fs.read(abs) !== note.md) continue;       // someone else's file: next name
        }
        if (rel !== note.src.path) notes.set(note.id, { ...note, src: { ...note.src, path: rel } });
        disk.set(note.id, note.md);
        log(`criado: ${rel}`);
        return true;
      }
      log(`sem nome livre para ${note.src.path}`);
      return false;
    } catch (e) {
      log(`falha ao gravar ${note.src.path}: ${e.code || e.message}`);
      return false;
    }
  }

  // Rename a tracked file to `rel` (a name chosen in the app). Never replaces
  // another file. Returns true when the file now lives at `rel`.
  function move(folder, cur, rel) {
    const root = rootOf(folder);
    if (!root || !disk.has(cur.id)) return false;
    const owner = trackedPaths(folder.id).get(rel);
    if (owner && owner !== cur.id) { log(`renomear recusado, já existe: ${rel}`); return false; }
    const to = root + '/' + rel;
    if (!inside(root, to)) { log(`caminho fora da pasta recusado: ${rel}`); return false; }
    try {
      if (!fs.rename(root + '/' + cur.src.path, to)) { log(`renomear recusado, já existe: ${rel}`); return false; }
    } catch (e) {
      log(`falha ao renomear ${cur.src.path}: ${e.code || e.message}`);
      return false;
    }
    notes.set(cur.id, { ...cur, src: { ...cur.src, path: rel } });
    missing.delete(cur.id);
    log(`renomeado: ${cur.src.path} → ${rel}`);
    return true;
  }

  function flushPending() {
    for (const id of [...pending]) {
      const note = notes.get(id);
      if (!note) { pending.delete(id); continue; }
      if (place(note)) pending.delete(id);
    }
  }

  // Read the folders. Returns true when a note changed (the engine should push).
  // startup: files deleted while the helper was stopped are deletions right
  // away (otherwise the first server snapshot would restore them).
  function scan({ startup = false } = {}) {
    let changed = false;
    flushPending();
    for (const folder of folders) {
      try {
        if (scanFolder(folder, startup)) changed = true;
      } catch (e) {
        log(`erro ao ler ${folder.path}, nada será apagado (${e.code || e.message})`);
      }
    }
    save();
    return changed;
  }

  function scanFolder(folder, startup) {
    let changed = false;
    const t = clock();
    const root = rootOf(folder);
    if (!root) { log(`pasta não encontrada, nada será apagado: ${folder.path}`); return false; }
    const rels = fs.list(root);
    {
      const tracked = [...notes.values()].filter(n => n.src.folder === folder.id);
      if (!rels.length && tracked.length) {
        log(`pasta vazia, nada será apagado: ${folder.path}`);
        return false;
      }
      const byPath = trackedPaths(folder.id);
      const seen = new Set();
      for (const raw of rels) {
        const rel = safeRel(raw);
        if (!rel) continue;
        const abs = root + '/' + raw;
        let id = byPath.get(rel);
        if (id) seen.add(id);
        if (id && pending.has(id)) continue;
        const text = fs.read(abs);
        if (text === null) continue;
        if (!id) {
          id = fileNoteId(folder.id, rel);
          if (notes.has(id)) id = newId();
          const st = fs.stat(abs) || {};
          notes.set(id, {
            id, md: text, src: { folder: folder.id, name: folder.name, path: rel },
            pinned: false, archived: false, deleted: false,
            createdAt: iso(st.birthtimeMs), updatedAt: iso(st.mtimeMs),
          });
          disk.set(id, text); known.add(id); purged.delete(id); seen.add(id);
          changed = true;
          continue;
        }
        if (text !== disk.get(id)) {
          notes.set(id, { ...notes.get(id), md: text, updatedAt: now() });
          disk.set(id, text);
          changed = true;
        }
      }
      for (const n of tracked) {
        if (seen.has(n.id) || pending.has(n.id)) { missing.delete(n.id); continue; }
        if (!missing.has(n.id)) missing.set(n.id, t);
        if (!startup && t - missing.get(n.id) < missingGrace) continue;
        if (fs.read(root + '/' + n.src.path) !== null) { missing.delete(n.id); continue; }
        notes.delete(n.id); disk.delete(n.id); missing.delete(n.id);
        purged.add(n.id);
        changed = true;
        log(`apagado no Mac: ${n.src.path}`);
      }
    }
    return changed;
  }

  function apply({ upserts = [], removals = [] }) {
    for (const id of removals) log(`exclusão remota ignorada: ${notes.get(id)?.src.path || id}`);
    for (const u of upserts) {
      const folder = u.src && byId.get(u.src.folder);
      if (!folder) { log(`nota sem pasta ignorada: ${u.id}`); continue; }
      known.add(u.id);
      missing.delete(u.id);
      const cur = notes.get(u.id);
      if (cur && u.deleted && !cur.deleted) {
        // Moved to the app's trash: the file goes to the Mac's Trash, unless it
        // was edited here and not scanned yet (then the next scan brings the
        // note back, with the Mac's text).
        const root = rootOf(folder), abs = root && root + '/' + cur.src.path;
        const onDisk = root && disk.has(u.id) ? fs.read(abs) : null;
        let gone = onDisk === null;
        if (!gone && onDisk === disk.get(u.id) && inside(root, abs)) {
          try { gone = !!fs.trash?.(abs); } catch (e) { log(`falha ao mover para o Lixo ${cur.src.path}: ${e.code || e.message}`); }
        }
        if (gone) { notes.set(u.id, { ...u, src: { ...u.src, path: cur.src.path } }); pending.delete(u.id); log(`movido para o Lixo: ${cur.src.path}`); }
        else log(`exclusão recusada, o arquivo mudou no Mac: ${cur.src.path}`);
        continue;
      }
      if (cur) {
        // A new name from the app renames the file; if that is refused, the
        // file keeps its path and this version (with that path) goes back.
        let path = cur.src.path;
        const want = safeRel(u.src.path);
        if (want && want !== path && move(folder, cur, want)) path = want;
        const next = { ...u, src: { ...u.src, path } };
        const root = rootOf(folder);
        const onDisk = root && disk.has(u.id) ? fs.read(root + '/' + path) : null;
        if (onDisk !== null && onDisk !== disk.get(u.id)) {
          // Edited here and not scanned yet: the file stays, the remote text
          // gets its own "(conflito)" file.
          notes.set(u.id, { ...cur, src: { ...cur.src, path }, md: onDisk, updatedAt: now() });
          disk.set(u.id, onDisk);
          const copy = { ...next, id: newId(), src: { ...next.src, path: conflictPath(path) }, updatedAt: now() };
          notes.set(copy.id, copy); known.add(copy.id);
          if (!place(copy)) pending.add(copy.id);
          log(`conflito: ${path}`);
          continue;
        }
        if (path !== u.src.path) next.updatedAt = now();
        notes.set(u.id, next);
        if (place(next)) pending.delete(u.id); else pending.add(u.id);
        continue;
      }
      const rel = safeRel(u.src.path);
      if (!rel) { log(`caminho recusado: ${JSON.stringify(u.src.path)}`); continue; }
      const note = { ...u, src: { ...u.src, path: rel } };
      notes.set(u.id, note);
      if (!place(note)) pending.add(u.id);
    }
    save();
  }

  const bridge = {
    getNotes: () => [...notes.values()],
    apply,
    newId,
    seedMd: {},
    getPurged: () => [...purged],
    clearPurged: id => { if (purged.delete(id)) save(); },
  };

  // Which server documents this helper handles: its folders' notes, and
  // tombstones of notes it knows.
  const accepts = doc => doc.purged
    ? known.has(doc.id)
    : !!(doc.note && doc.note.src && byId.has(doc.note.src.folder));

  return { bridge, scan, accepts, hasMissing: () => missing.size > 0, notes };
}
