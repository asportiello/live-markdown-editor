import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PURGED, conflictPath } from '../src/engine.js';
import { createFolderSync, safeRel } from '../src/files.js';
import { makeWorld, makeDevice, stamp, seeds } from './world.js';

// ---------- in-memory disk ----------

const ROOT = '/Mac/Lore';

function makeDisk(world, initial = {}) {
  const files = new Map();
  const dirs = new Set([ROOT]);
  const links = new Map(); // symlinked folder -> its target
  const disk = { files, dirs, links, fail: null, writes: 0, renames: 0, trashed: new Map() };
  const err = code => Object.assign(new Error(code), { code });
  const real = p => { for (const [from, to] of links) if (p === from || p.startsWith(from + '/')) return to + p.slice(from.length); return p; };
  const isDir = p => dirs.has(p) || [...files.keys()].some(f => f.startsWith(p + '/'));
  const put = (abs, text) => { const f = files.get(abs); files.set(abs, { text, birthtimeMs: f ? f.birthtimeMs : world.now() + 1, mtimeMs: world.now() + 1 }); };
  disk.fs = {
    realpath(p) { const r = real(p); if (files.has(r) || isDir(r)) return r; throw err('ENOENT'); },
    list(root) {
      if (disk.fail) throw err(disk.fail);
      if (!isDir(root)) throw err('ENOENT');
      return [...files.keys()].filter(f => f.startsWith(root + '/')).map(f => f.slice(root.length + 1))
        .filter(r => /\.md$/i.test(r) && !r.split('/').some(s => s.startsWith('.') || s === 'node_modules'));
    },
    read(abs) { if (disk.fail) throw err(disk.fail); const f = files.get(real(abs)); return f ? f.text : null; },
    stat(abs) { const f = files.get(real(abs)); return f ? { mtimeMs: f.mtimeMs, birthtimeMs: f.birthtimeMs } : null; },
    write(abs, text) { disk.writes++; put(real(abs), text); },
    create(abs, text) { const r = real(abs); if (files.has(r)) return false; disk.writes++; put(r, text); return true; },
    rename(from, to) {
      const a = real(from), b = real(to);
      if (!files.has(a)) throw err('ENOENT');
      if (files.has(b) && b !== a) return false;
      const f = files.get(a); files.delete(a); files.set(b, f); disk.renames++;
      return true;
    },
    trash(abs) { const r = real(abs); if (!files.has(r)) return false; disk.trashed.set(r, files.get(r).text); files.delete(r); return true; },
  };
  // What the user does on the Mac (another editor, Finder).
  disk.edit = (rel, text) => put(ROOT + '/' + rel, text);
  disk.remove = rel => files.delete(ROOT + '/' + rel);
  disk.text = rel => files.get(ROOT + '/' + rel)?.text;
  disk.paths = () => [...files.keys()].sort();
  for (const [rel, text] of Object.entries(initial)) put(ROOT + '/' + rel, text);
  return disk;
}

const FOLDERS = [{ id: 'lore', name: 'Lore', path: ROOT }];
let macIds = 0;

// The helper on the Mac: folder sync as the bridge, only its folder's documents.
function makeMac(world, disk, saved = {}) {
  let sync;
  const mac = makeDevice(world, 'Mac', [], {
    bridge: dev => {
      sync = createFolderSync({
        folders: FOLDERS, fs: disk.fs, state: saved.files || {},
        persist: s => { mac.files = s; },
        now: stamp, clock: world.now, newId: () => 'mac-' + (++macIds),
      });
      dev.sync = sync;
      return sync.bridge;
    },
    accepts: d => sync.accepts(d),
    engine: { keepTombstoned: true },
  });
  if (saved.store) mac.store = saved.store;
  mac.files = saved.files || {};
  mac.scan = opts => { if (mac.sync.scan(opts) && mac.engine) mac.engine.schedule(); };
  mac.boot = () => { mac.scan({ startup: true }); mac.start(); };
  mac.saved = () => ({ files: mac.files, store: mac.store });
  return mac;
}

const fileNotes = dev => dev.notes.filter(n => n.src);
const byPath = (dev, path) => fileNotes(dev).find(n => n.src.path === path);
function phoneCreateFile(phone, id, path, md) {
  phone.notes.unshift({ id, md, src: { folder: 'lore', name: 'Lore', path }, pinned: false, archived: false, deleted: false, createdAt: stamp(), updatedAt: stamp() });
  phone.engine.schedule();
}
function phoneRename(phone, path, to, md) {
  const i = phone.notes.findIndex(n => n.src?.path === path);
  const n = phone.notes[i];
  phone.notes[i] = { ...n, md: md ?? n.md, src: { ...n.src, path: to }, updatedAt: stamp() };
  phone.engine.schedule();
  return n.id;
}
function assertFilesMatch(w, mac, phone) {
  const fromDisk = Object.fromEntries([...mac.sync.notes.values()].map(n => [n.src.path, n.md]));
  const onPhone = Object.fromEntries(fileNotes(phone).map(n => [n.src.path, n.md]));
  assert.deepEqual(onPhone, fromDisk, 'phone and Mac disagree');
  for (const [path, md] of Object.entries(fromDisk)) assert.equal(w.diskRef.text(path), md, `file ${path} differs`);
}

async function setup(initial = { 'Mundos.md': '# Mundos\nTerra', 'sub/Heróis.md': 'Aladim' }) {
  const w = makeWorld();
  const disk = makeDisk(w, initial);
  w.diskRef = disk;
  const mac = makeMac(w, disk);
  const phone = makeDevice(w, 'Phone', seeds());
  mac.boot(); phone.start();
  await w.settle();
  return { w, disk, mac, phone };
}

// ---------- scenarios ----------

test('folder files reach the phone and edits flow both ways; personal notes never become files', async () => {
  const { w, disk, mac, phone } = await setup({
    'Mundos.md': '# Mundos\nTerra', 'sub/Heróis.md': 'Aladim',
    '.obsidian/workspace.md': 'interno', 'notas.txt': 'não é markdown',
  });
  assert.deepEqual(fileNotes(phone).map(n => n.src.path).sort(), ['Mundos.md', 'sub/Heróis.md']);
  assert.equal(phone.notes.length, 4, 'two demo notes + two files');
  assert.equal(mac.sync.notes.size, 2, 'the Mac holds only its folder');

  phone.edit(byPath(phone, 'Mundos.md').id, '# Mundos\nTerra e mar');
  await w.settle();
  assert.equal(disk.text('Mundos.md'), '# Mundos\nTerra e mar');

  disk.edit('sub/Heróis.md', 'Aladim e a lâmpada');
  mac.scan();
  await w.settle();
  assert.equal(byPath(phone, 'sub/Heróis.md').md, 'Aladim e a lâmpada');

  assert.equal(disk.paths().length, 4, 'no extra files');
  const commits = w.commits, writes = disk.writes;
  mac.scan(); await w.settle(); mac.scan(); await w.settle();
  assert.equal(w.commits, commits, 'quiet once in sync');
  assert.equal(disk.writes, writes, 'no rewrites of unchanged files');
  assertFilesMatch(w, mac, phone);
});

test('a file created on the phone is written into the folder, never over an existing file', async () => {
  const { w, disk, mac, phone } = await setup();
  phoneCreateFile(phone, 'p1', 'Novo.md', 'criado no iPhone');
  phoneCreateFile(phone, 'p2', 'Mundos.md', 'outro Mundos');
  await w.settle();
  assert.equal(disk.text('Novo.md'), 'criado no iPhone');
  assert.equal(disk.text('Mundos.md'), '# Mundos\nTerra', 'existing file untouched');
  assert.equal(disk.text('Mundos 2.md'), 'outro Mundos');
  assert.equal(phone.notes.find(n => n.id === 'p2').src.path, 'Mundos 2.md', 'the phone learns the new name');
  assertFilesMatch(w, mac, phone);
});

test('unsafe paths from the server are never written', async () => {
  const { w, disk, phone } = await setup();
  disk.links.set(ROOT + '/atalho', '/Outro'); disk.dirs.add('/Outro');
  const before = disk.paths();
  phoneCreateFile(phone, 'x1', '../fora.md', 'a');
  phoneCreateFile(phone, 'x2', '.obsidian/x.md', 'b');
  phoneCreateFile(phone, 'x3', 'script.sh', 'c');
  phoneCreateFile(phone, 'x4', 'atalho/escape.md', 'd');
  phoneCreateFile(phone, 'x5', '/etc/abs.md', 'e');
  await w.settle();
  assert.deepEqual(disk.paths(), before);
  assert.ok(![...disk.files.keys()].some(p => p.startsWith('/Outro')));
});

test('a new name from the phone renames the file on the Mac, keeping its text and identity', async () => {
  const { w, disk, mac, phone } = await setup();
  const id = phoneRename(phone, 'Mundos.md', 'Planetas.md');
  await w.settle();
  assert.equal(disk.text('Mundos.md'), undefined, 'old name is gone');
  assert.equal(disk.text('Planetas.md'), '# Mundos\nTerra', 'text moved with the file');
  assert.equal(disk.renames, 1);
  assert.equal(mac.sync.notes.get(id).src.path, 'Planetas.md');
  assert.equal(fileNotes(phone).length, 2, 'no duplicate note');

  // Rescanning neither deletes nor recreates it; edits keep flowing to the new file.
  await w.advance(4000); mac.scan(); await w.settle();
  assert.equal(byPath(phone, 'Planetas.md').id, id);
  phone.edit(id, '# Mundos\nTerra e céu');
  await w.settle();
  assert.equal(disk.text('Planetas.md'), '# Mundos\nTerra e céu');
  disk.edit('Planetas.md', 'editado no Mac');
  mac.scan(); await w.settle();
  assert.equal(byPath(phone, 'Planetas.md').md, 'editado no Mac');
  assertFilesMatch(w, mac, phone);
});

test('a rename and an edit made together both reach the file; subfolders stay put', async () => {
  const { w, disk, mac, phone } = await setup();
  phoneRename(phone, 'sub/Heróis.md', 'sub/Vilões.md', 'Jafar');
  await w.settle();
  assert.equal(disk.text('sub/Heróis.md'), undefined);
  assert.equal(disk.text('sub/Vilões.md'), 'Jafar');
  assertFilesMatch(w, mac, phone);
});

test('a rename onto an existing file is refused: both files stay and the phone gets the old name back', async () => {
  const { w, disk, mac, phone } = await setup({ 'Mundos.md': 'mundos', 'Planetas.md': 'planetas' });
  const id = phoneRename(phone, 'Mundos.md', 'Planetas.md');
  await w.settle();
  assert.equal(disk.text('Mundos.md'), 'mundos');
  assert.equal(disk.text('Planetas.md'), 'planetas');
  assert.equal(disk.renames, 0);
  assert.equal(phone.notes.find(n => n.id === id).src.path, 'Mundos.md', 'the phone learns the name was kept');
  assertFilesMatch(w, mac, phone);
});

test('a rename to an unsafe path is never applied', async () => {
  const { w, disk, mac, phone } = await setup();
  const before = disk.paths();
  phoneRename(phone, 'Mundos.md', '../fora.md');
  await w.settle();
  assert.deepEqual(disk.paths(), before);
  assert.equal(disk.renames, 0);
});

test('a file deleted on the Mac disappears from the phone after the grace period', async () => {
  const { w, disk, mac, phone } = await setup();
  disk.remove('Mundos.md');
  mac.scan(); await w.settle();
  assert.ok(byPath(phone, 'Mundos.md'), 'not yet: an editor may be replacing the file');
  await w.advance(4000);
  mac.scan(); await w.settle();
  assert.equal(byPath(phone, 'Mundos.md'), undefined);
  assert.ok([...w.server.values()].some(v => v._purged));
  assertFilesMatch(w, mac, phone);
});

function phoneTrash(phone, path) {
  const i = phone.notes.findIndex(n => n.src?.path === path);
  phone.notes[i] = { ...phone.notes[i], deleted: true, updatedAt: stamp() };
  phone.engine.schedule();
  return phone.notes[i].id;
}

test('a file moved to the trash in the app goes to the Mac Trash and disappears everywhere', async () => {
  const { w, disk, mac, phone } = await setup();
  phoneTrash(phone, 'Mundos.md');
  await w.settle();
  assert.equal(disk.text('Mundos.md'), undefined, 'no longer in the folder');
  assert.equal(disk.trashed.get(ROOT + '/Mundos.md'), '# Mundos\nTerra', 'in the Trash, text intact');
  mac.scan(); await w.settle();               // the folder watcher notices the file is gone
  await w.advance(4000); mac.scan(); await w.settle();
  assert.equal(byPath(phone, 'Mundos.md'), undefined);
  assert.equal(disk.text('sub/Heróis.md'), 'Aladim', 'other files untouched');
  mac.scan(); await w.settle();
  assert.equal(disk.text('Mundos.md'), undefined, 'never recreated');
  assertFilesMatch(w, mac, phone);
});

test('a file edited on the Mac is not trashed: the note comes back with the Mac text', async () => {
  const { w, disk, mac, phone } = await setup();
  disk.edit('Mundos.md', 'editado no Mac');
  phoneTrash(phone, 'Mundos.md');
  await w.settle();
  assert.equal(disk.text('Mundos.md'), 'editado no Mac');
  assert.equal(disk.trashed.size, 0);
  mac.scan(); await w.settle();
  const n = byPath(phone, 'Mundos.md');
  assert.equal(n.md, 'editado no Mac');
  assert.equal(n.deleted, false);
  assertFilesMatch(w, mac, phone);
});

test('an unreadable, empty or missing folder deletes nothing', async () => {
  const { w, disk, mac, phone } = await setup();
  const scanLater = async () => { mac.scan(); await w.advance(4000); mac.scan(); await w.settle(); };

  disk.fail = 'EPERM';
  await scanLater();
  disk.fail = null;
  const saved = new Map(disk.files);
  disk.files.clear();               // folder suddenly empty
  await scanLater();
  disk.dirs.clear();                // folder gone (unmounted, moved)
  await scanLater();
  assert.equal(fileNotes(phone).length, 2);
  assert.ok(![...w.server.values()].some(v => v._purged));

  disk.dirs.add(ROOT); for (const [k, v] of saved) disk.files.set(k, v);
  await scanLater();
  assertFilesMatch(w, mac, phone);
});

test('a file deleted while the helper was stopped is deleted at startup, not restored', async () => {
  const { w, disk, mac, phone } = await setup();
  mac.engine.stop();
  disk.remove('Mundos.md');
  const mac2 = makeMac(w, disk, mac.saved());
  mac2.boot();
  await w.settle();
  assert.equal(disk.text('Mundos.md'), undefined, 'not recreated');
  assert.equal(byPath(phone, 'Mundos.md'), undefined);
  assertFilesMatch(w, mac2, phone);
});

test('a restarted helper does not re-push or duplicate', async () => {
  const { w, disk, mac, phone } = await setup();
  mac.engine.stop();
  const commits = w.commits, writes = disk.writes;
  const mac2 = makeMac(w, disk, mac.saved());
  mac2.boot();
  await w.settle();
  assert.equal(w.commits, commits);
  assert.equal(disk.writes, writes);
  assert.equal(mac2.sync.notes.size, 2);
  assertFilesMatch(w, mac2, phone);
});

test('a phone edit arriving before the Mac noticed its own edit keeps both versions', async () => {
  const { w, disk, mac, phone } = await setup();
  disk.edit('Mundos.md', '# Mundos\nversão do Mac');    // not scanned yet
  phone.edit(byPath(phone, 'Mundos.md').id, '# Mundos\nversão do iPhone');
  await w.settle();
  assert.equal(disk.text('Mundos.md'), '# Mundos\nversão do Mac', 'the file is not overwritten');
  assert.equal(disk.text('Mundos (conflito).md'), '# Mundos\nversão do iPhone');
  mac.scan(); await w.settle();
  assertFilesMatch(w, mac, phone);
});

test('offline edits on both sides: the older one becomes a "(conflito)" file with its text intact', async () => {
  const { w, disk, mac, phone } = await setup();
  mac.goOffline();
  phone.edit(byPath(phone, 'Mundos.md').id, '# Mundos\nfeito no iPhone');
  await w.settle();
  disk.edit('Mundos.md', '# Mundos\nfeito no Mac');      // newer
  mac.scan();
  await w.settle();
  mac.goOnline();
  await w.settle();
  assert.equal(disk.text('Mundos.md'), '# Mundos\nfeito no Mac');
  assert.equal(disk.text('Mundos (conflito).md'), '# Mundos\nfeito no iPhone');
  assertFilesMatch(w, mac, phone);
});

test('a tombstone from another device never deletes a file', async () => {
  const { w, disk, mac, phone } = await setup();
  const id = byPath(phone, 'Mundos.md').id;
  const cur = w.server.get(id);
  w.server.set(id, { _purged: true, _h: PURGED, _rev: cur._rev + 1 });
  w.broadcast(id);
  await w.settle();
  assert.equal(disk.text('Mundos.md'), '# Mundos\nTerra');
  assert.ok(!w.server.get(id)._purged, 'the Mac puts the file back on the server');
  assert.equal(byPath(phone, 'Mundos.md').md, '# Mundos\nTerra');
  assertFilesMatch(w, mac, phone);
});

test('paths', () => {
  assert.equal(conflictPath('a/Nome.md'), 'a/Nome (conflito).md');
  assert.equal(conflictPath('Nome'), 'Nome (conflito).md');
  assert.equal(safeRel('Heróis.md'), 'Heróis.md');
  assert.equal(safeRel('Heróis.md'.normalize('NFD')), 'Heróis.md'.normalize('NFC'));
  for (const bad of ['../x.md', '/abs.md', 'a//b.md', '.hidden.md', 'a/.git/x.md', 'x.txt', 'node_modules/a.md', 'a\\b.md', '']) assert.equal(safeRel(bad), null, bad);
});

test('a device upgraded from key-order hashes neither retries forever nor loses its pending edit', async () => {
  const { w, disk, mac, phone } = await setup();
  // The phone as the old version left it: bases of file notes in the old,
  // key-order-dependent format, and an edit still waiting to be pushed.
  phone.engine.stop();
  const saved = phone.store.load();
  const fileIds = fileNotes(phone).map(n => n.id);
  const legacy = { base: { ...saved.base }, rev: saved.rev };
  for (const id of fileIds) legacy.base[id] = 'legacy-' + id;
  phone.store.save(legacy);
  const n = byPath(phone, 'Mundos.md');
  n.md = '# Mundos\nTerra (editado antes de atualizar)'; n.updatedAt = stamp();

  const commits = w.commits;
  phone.start();
  await w.settle();
  assert.ok(w.commits - commits < 10, `bounded retries (${w.commits - commits} commits)`);
  const onDisk = [...disk.files.values()].map(f => f.text);
  assert.ok(onDisk.includes('# Mundos\nTerra (editado antes de atualizar)'), 'the pending edit reached the Mac');
  assert.equal(phone.notes.filter(x => !x.src).length, 2, 'personal notes untouched (no conflict copies)');
  assertFilesMatch(w, mac, phone);
});

test('documents whose stored _h is in the old format still accept edits', async () => {
  const { w, disk, mac, phone } = await setup();
  for (const [id, data] of w.server) if (data.src) w.server.set(id, { ...data, _h: 'old-format-' + id });
  const commits = w.commits;
  phone.edit(byPath(phone, 'Mundos.md').id, '# Mundos\nTerra nova');
  disk.edit('sub/Heróis.md', 'Aladim editado no Mac');
  mac.scan();
  await w.settle();
  assert.equal(disk.text('Mundos.md'), '# Mundos\nTerra nova');
  assert.equal(byPath(phone, 'sub/Heróis.md').md, 'Aladim editado no Mac');
  assert.ok(w.commits - commits < 6, `bounded commits (${w.commits - commits})`);
  assertFilesMatch(w, mac, phone);
});
