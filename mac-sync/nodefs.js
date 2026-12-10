// The filesystem interface src/files.js expects, over node:fs.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const skip = name => name.startsWith('.') || name === 'node_modules';

export const nodeFs = {
  realpath: p => fs.realpathSync.native(p),

  list(root) {
    const out = [];
    (function walk(rel) {
      for (const e of fs.readdirSync(rel ? path.join(root, rel) : root, { withFileTypes: true })) {
        if (skip(e.name)) continue;
        const r = rel ? rel + '/' + e.name : e.name;
        if (e.isDirectory()) walk(r);
        else if (e.isFile() && /\.md$/i.test(e.name)) out.push(r);
      }
    })('');
    return out;
  },

  read(abs) {
    try { return fs.readFileSync(abs, 'utf8'); }
    catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  },

  stat(abs) {
    try { const s = fs.statSync(abs); return { mtimeMs: s.mtimeMs, birthtimeMs: s.birthtimeMs }; }
    catch { return null; }
  },

  // Atomic replace: a temporary dot-file (never listed) renamed over the file.
  write(abs, text) {
    const dir = path.dirname(abs);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, '.' + path.basename(abs) + '.notas-tmp');
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, abs);
  },

  // Move without replacing another file. A change of case only (the same file
  // on a case-insensitive disk) is allowed.
  rename(from, to) {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    let same = false;
    try { same = fs.realpathSync.native(to) === fs.realpathSync.native(from); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    if (!same && fs.existsSync(to)) return false;
    fs.renameSync(from, to);
    return true;
  },

  // To the Mac's Trash (Finder's "Put Back" works), with macOS's own trash tool.
  trash(abs) {
    try { execFileSync('/usr/bin/trash', [abs], { stdio: 'ignore', timeout: 15000 }); } catch {}
    return !fs.existsSync(abs);
  },

  create(abs, text) {
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    try { fs.writeFileSync(abs, text, { flag: 'wx' }); return true; }
    catch (e) { if (e.code === 'EEXIST') return false; throw e; }
  },
};
