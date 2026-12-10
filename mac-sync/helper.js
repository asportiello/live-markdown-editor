#!/usr/bin/env node
// Mac folder sync: keeps the .md files of chosen folders in sync with the
// notes app (same account, same Firestore collection as the web app).
//
//   node mac-sync/helper.js login          e-mail + password (stored in the macOS Keychain)
//   node mac-sync/helper.js add <folder>   sync this folder (a backup copy is made first)
//   node mac-sync/helper.js dry-run        show what would be uploaded; changes nothing
//   node mac-sync/helper.js run            sync until stopped (what launchd runs)
//   node mac-sync/helper.js install        start at login, in the background (launchd)
//   node mac-sync/helper.js uninstall      stop and remove from login
//   node mac-sync/helper.js status         configuration, service state, recent log
//
// Settings, state and backups live in ~/Library/Application Support/notas-sync,
// the log in ~/Library/Logs/notas-sync.log. Nothing personal is kept in the repo.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword } from 'firebase/auth';
import { initializeFirestore, memoryLocalCache, collection, query, where, getDocs } from 'firebase/firestore';
import { createEngine, hashString } from '../src/engine.js';
import { createFolderSync } from '../src/files.js';
import { firebaseConfig, firestoreTransport } from '../src/firestore.js';
import { nodeFs } from './nodefs.js';

const HOME = os.homedir();
const DIR = path.join(HOME, 'Library/Application Support/notas-sync');
const CONFIG = path.join(DIR, 'config.json');
const STATE = path.join(DIR, 'state.json');
const LOG = path.join(HOME, 'Library/Logs/notas-sync.log');
const LABEL = 'com.notas.sync';
const PLIST = path.join(HOME, 'Library/LaunchAgents', LABEL + '.plist');
const KEYCHAIN_SERVICE = 'notas-sync';
const SELF = fileURLToPath(import.meta.url);

const log = msg => console.log(`${new Date().toISOString()} ${msg}`);

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const loadConfig = () => readJson(CONFIG, { email: null, folders: [] });

function password(email) {
  try {
    return execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', email, '-w'], { encoding: 'utf8' }).replace(/\n$/, '');
  } catch {
    throw new Error('senha não encontrada no Keychain; rode: node mac-sync/helper.js login');
  }
}

async function connect(cfg) {
  if (!cfg.email) throw new Error('nenhuma conta configurada; rode: node mac-sync/helper.js login');
  const app = initializeApp(firebaseConfig);
  const auth = getAuth(app);
  const cred = await signInWithEmailAndPassword(auth, cfg.email, password(cfg.email));
  const db = initializeFirestore(app, { localCache: memoryLocalCache() });
  return { db, uid: cred.user.uid };
}

// ------------------------------------------------------------------ commands

async function login() {
  const cfg = loadConfig();
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const email = (await rl.question(`E-mail da conta do app${cfg.email ? ` [${cfg.email}]` : ''}: `)).trim() || cfg.email;
  rl.close();
  if (!email) { console.log('Nada alterado.'); return; }
  console.log('Agora digite a senha da conta (ela fica no Keychain do macOS, não em arquivo).');
  const r = spawnSync('security', ['add-generic-password', '-U', '-s', KEYCHAIN_SERVICE, '-a', email, '-l', 'Notas: sync de pastas', '-w'], { stdio: 'inherit' });
  if (r.status !== 0) { console.log('A senha não foi salva.'); process.exitCode = 1; return; }
  writeJson(CONFIG, { ...cfg, email });
  try {
    await connect({ ...cfg, email });
    console.log('Pronto: a conta entrou com sucesso.');
  } catch (e) {
    console.log('Não foi possível entrar: ' + (e.code || e.message));
    process.exitCode = 1;
  }
  process.exit();
}

function add(folderArg) {
  if (!folderArg) { console.log('Uso: node mac-sync/helper.js add "/caminho/da/pasta"'); process.exitCode = 1; return; }
  const cfg = loadConfig();
  const real = fs.realpathSync.native(path.resolve(folderArg));
  if (!fs.statSync(real).isDirectory()) throw new Error('não é uma pasta: ' + real);
  if (cfg.folders.some(f => f.path === real)) { console.log('Essa pasta já está sincronizada.'); return; }
  const name = path.basename(real);
  const id = name.normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 24) + '-' + hashString(real).slice(0, 6);
  const backup = path.join(DIR, 'backups', `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.cpSync(real, backup, { recursive: true });
  writeJson(CONFIG, { ...cfg, folders: [...cfg.folders, { id, name, path: real }] });
  console.log(`Pasta adicionada: ${real}\nCópia de segurança: ${backup}`);
}

async function dryRun() {
  const cfg = loadConfig();
  if (!cfg.folders.length) { console.log('Nenhuma pasta configurada.'); return; }
  const sync = createFolderSync({ folders: cfg.folders, fs: nodeFs, state: readJson(STATE, {}).files || {}, log: m => console.log('  ' + m) });
  sync.scan({ startup: true });
  const local = [...sync.notes.values()];
  const { db, uid } = await connect(cfg);
  const snap = await getDocs(query(collection(db, 'users', uid, 'notes'), where('src.folder', 'in', cfg.folders.map(f => f.id))));
  const remote = new Set(snap.docs.map(d => d.id));
  for (const f of cfg.folders) {
    const mine = local.filter(n => n.src.folder === f.id);
    console.log(`\n${f.name} (${f.path})`);
    console.log(`  ${mine.length} arquivos .md; ${snap.docs.filter(d => d.data().src?.folder === f.id).length} já na nuvem`);
    for (const n of mine) console.log(`  ${remote.has(n.id) ? '=' : '+'} ${n.src.path}  (${n.md.length} caracteres)`);
  }
  console.log('\n+ seria enviado   = já existe na nuvem\nNada foi alterado.');
  process.exit();
}

async function run() {
  const cfg = loadConfig();
  if (!cfg.folders.length) throw new Error('nenhuma pasta configurada');
  let state = readJson(STATE, {});
  let saveTimer = null;
  const flush = () => { clearTimeout(saveTimer); saveTimer = null; writeJson(STATE, state); };
  const save = () => { if (!saveTimer) saveTimer = setTimeout(flush, 300); };

  let conn;
  for (let wait = 5000; ; wait = Math.min(wait * 2, 300000)) {
    try { conn = await connect(cfg); break; }
    catch (e) {
      log(`não foi possível entrar (${e.code || e.message}); nova tentativa em ${wait / 1000}s`);
      if (/Keychain|nenhuma conta|invalid-credential|wrong-password|user-disabled/.test(String(e.code || e.message))) process.exit(1);
      await new Promise(r => setTimeout(r, wait));
    }
  }
  log(`conectado; pastas: ${cfg.folders.map(f => f.path).join(', ')}`);

  const sync = createFolderSync({
    folders: cfg.folders, fs: nodeFs, state: state.files || {},
    persist: s => { state.files = s; save(); }, log,
  });
  sync.scan({ startup: true });

  let last = '';
  const engine = createEngine({
    bridge: sync.bridge,
    transport: firestoreTransport(conn.db, conn.uid, { folders: cfg.folders.map(f => f.id), accepts: sync.accepts }),
    store: { load: () => state.engine || null, save: b => { state.engine = b; save(); } },
    keepTombstoned: true,
    onStatus: s => {
      const line = s.error ? `erro: ${s.error.code || s.error.message}` : s.state + (s.pending ? ` (${s.pending} pendentes)` : '');
      if (line !== last) log(line);
      last = line;
    },
  });

  let rescanTimer = null;
  const rescan = () => {
    clearTimeout(rescanTimer); rescanTimer = null;
    if (sync.scan()) engine.schedule();
    if (sync.hasMissing()) rescanTimer = setTimeout(rescan, 3500);
  };
  const soon = () => { clearTimeout(rescanTimer); rescanTimer = setTimeout(rescan, 500); };

  const watchers = new Map();
  const watch = () => {
    for (const f of cfg.folders) {
      if (watchers.has(f.id)) continue;
      try {
        const w = fs.watch(f.path, { recursive: true }, (ev, name) => {
          if (name && String(name).split('/').some(s => s.startsWith('.'))) return; // temp files, .obsidian, .git
          soon();
        });
        w.on('error', () => { watchers.delete(f.id); try { w.close(); } catch {} });
        watchers.set(f.id, w);
      } catch (e) {
        log(`não foi possível observar ${f.path} (${e.code || e.message})`);
      }
    }
  };
  watch();
  setInterval(() => { watch(); rescan(); }, 30000);

  const stop = () => { engine.stop(); flush(); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

function install() {
  const cfg = loadConfig();
  if (!cfg.email || !cfg.folders.length) throw new Error('rode login e add antes de install');
  const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${esc(process.execPath)}</string><string>${esc(SELF)}</string><string>run</string></array>
  <key>WorkingDirectory</key><string>${esc(path.dirname(path.dirname(SELF)))}</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>60</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${esc(LOG)}</string>
  <key>StandardErrorPath</key><string>${esc(LOG)}</string>
</dict>
</plist>
`;
  fs.mkdirSync(path.dirname(PLIST), { recursive: true });
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  const domain = `gui/${process.getuid()}`;
  spawnSync('launchctl', ['bootout', `${domain}/${LABEL}`], { stdio: 'ignore' });
  fs.writeFileSync(PLIST, plist);
  const r = spawnSync('launchctl', ['bootstrap', domain, PLIST], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('launchctl: ' + (r.stderr || r.status));
  console.log(`Instalado: roda em segundo plano e ao entrar no Mac.\nLog: ${LOG}`);
}

function uninstall() {
  spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${LABEL}`], { stdio: 'ignore' });
  try { fs.unlinkSync(PLIST); } catch {}
  console.log('Removido do login. Configuração e cópias de segurança continuam em ' + DIR);
}

function status() {
  const cfg = loadConfig();
  console.log(`Conta: ${cfg.email || '(nenhuma)'}`);
  for (const f of cfg.folders) console.log(`Pasta: ${f.path}`);
  const r = spawnSync('launchctl', ['print', `gui/${process.getuid()}/${LABEL}`], { encoding: 'utf8' });
  const st = r.status === 0 ? (r.stdout.match(/state = (\w+)/)?.[1] || 'carregado') : 'não instalado';
  console.log(`Serviço: ${st}`);
  try { console.log('\nÚltimas linhas do log:\n' + fs.readFileSync(LOG, 'utf8').trim().split('\n').slice(-12).join('\n')); } catch {}
}

const [cmd, arg] = process.argv.slice(2);
const commands = { login, add: () => add(arg), 'dry-run': dryRun, run, install, uninstall, status };
if (!commands[cmd]) {
  console.log(fs.readFileSync(SELF, 'utf8').split('\n').slice(1, 12).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
  process.exitCode = cmd ? 1 : 0;
} else {
  Promise.resolve().then(commands[cmd]).catch(e => { log('erro: ' + (e.message || e)); process.exit(1); });
}
