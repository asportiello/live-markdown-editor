// Firebase sync for the editor. Loaded as a separate module (sync.js) so the
// editor keeps working when this file fails to load or nobody is signed in.
import { initializeApp } from 'firebase/app';
import {
  initializeAuth, indexedDBLocalPersistence, browserLocalPersistence,
  onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword,
  sendPasswordResetEmail, signOut,
} from 'firebase/auth';
import { initializeFirestore, memoryLocalCache, persistentLocalCache, persistentMultipleTabManager } from 'firebase/firestore';
import { createEngine } from './engine.js';
import { firebaseConfig, firestoreTransport } from './firestore.js';
import { imageSync } from './images.js';

const bridge = window.__notesBridge;

function start() {
  const app = initializeApp(firebaseConfig);
  const auth = initializeAuth(app, { persistence: [indexedDBLocalPersistence, browserLocalPersistence] });
  // Keep the server's documents in IndexedDB: reopening the app then reads only the notes that
  // changed since (within about half an hour), not all of them, which spares the daily quota.
  // Firestore falls back to memory by itself when the browser refuses IndexedDB.
  const db = initializeFirestore(app, {
    localCache: typeof indexedDB === 'undefined' ? memoryLocalCache()
      : persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
  });
  const ui = createUi();
  let engine = null, images = null;

  function localBaseStore(uid) {
    const key = 'live-md-sync-v1:' + uid;
    return {
      load() { try { return JSON.parse(localStorage.getItem(key)); } catch { return null; } },
      save(base) { try { localStorage.setItem(key, JSON.stringify(base)); } catch {} },
    };
  }

  onAuthStateChanged(auth, user => {
    if (engine) { engine.stop(); engine = null; }
    if (images) { images.stop(); images = null; }
    if (bridge.images) { bridge.images.fetch = null; bridge.images.upload = null; }
    bridge.onPersist = null;
    ui.setUser(user);
    if (!user) return;
    // First sync of this account on this device: keep a copy of the local notes
    // in this browser before anything is merged into them.
    const store = localBaseStore(user.uid);
    if (!store.load()) {
      try {
        const backupKey = 'live-md-backup-before-sync:' + user.uid;
        if (!localStorage.getItem(backupKey)) localStorage.setItem(backupKey, JSON.stringify({ at: new Date().toISOString(), notes: bridge.getNotes() }));
      } catch {}
    }
    engine = createEngine({
      bridge,
      transport: firestoreTransport(db, user.uid),
      store,
      onStatus: s => ui.setStatus(s),
    });
    bridge.onPersist = () => engine && engine.schedule();
    // Pasted images: send the ones only this device has, and let the editor download the others.
    if (bridge.images) {
      images = imageSync(db, user.uid, bridge.images);
      bridge.images.fetch = images.fetch;
      bridge.images.upload = images.upload;
      images.upload();
      bridge.images.ready();
    }
  });

  addEventListener('online', () => { if (engine) engine.pushNow(); if (images) images.upload(); });
  document.addEventListener('visibilitychange', () => engine && engine.pushNow());
  addEventListener('pagehide', () => engine && engine.pushNow());

  ui.onSignIn = (email, pass) => signInWithEmailAndPassword(auth, email, pass);
  ui.onSignUp = (email, pass) => createUserWithEmailAndPassword(auth, email, pass);
  ui.onReset = email => sendPasswordResetEmail(auth, email);
  ui.onSignOut = () => signOut(auth);
  ui.onSyncNow = () => engine && engine.retryNow();
}

// ---------------------------------------------------------------- UI

const ERRORS = {
  'auth/invalid-credential': 'E-mail ou senha incorretos.',
  'auth/wrong-password': 'E-mail ou senha incorretos.',
  'auth/user-not-found': 'E-mail ou senha incorretos.',
  'auth/invalid-email': 'E-mail inválido.',
  'auth/missing-password': 'Digite a senha.',
  'auth/email-already-in-use': 'Já existe uma conta com este e-mail. Use “Entrar”.',
  'auth/weak-password': 'A senha precisa ter pelo menos 6 caracteres.',
  'auth/network-request-failed': 'Sem conexão com a internet.',
  'auth/too-many-requests': 'Muitas tentativas. Tente de novo em alguns minutos.',
  'auth/admin-restricted-operation': 'O cadastro de novas contas está fechado. Use “Entrar” com a conta existente.',
};
const errorText = e => ERRORS[e && e.code] || 'Não foi possível concluir. ' + ((e && e.code) || '');

const LABELS = {
  off: 'Sincronização desligada',
  synced: 'Sincronizado',
  syncing: 'Sincronizando…',
  offline: 'Offline',
  error: 'Erro ao sincronizar',
};

function createUi() {
  const css = document.createElement('style');
  css.textContent = `
.sync-entry{margin-top:6px}
.sync-entry .sync-dot{width:8px;height:8px;border-radius:50%;margin:0 4.5px;flex:none;background:var(--navdim)}
.sync-entry[data-state=synced] .sync-dot{background:#5fb37c}
.sync-entry[data-state=syncing] .sync-dot{background:#e0a64a}
.sync-entry[data-state=error] .sync-dot{background:#e0604a}
.sync-entry .count{font-size:11px}
.sync-dialog{border:1px solid var(--line);border-radius:14px;padding:0;width:min(380px,calc(100vw - 32px));background:var(--panel);color:var(--ink);box-shadow:var(--shadow)}
.sync-dialog::backdrop{background:rgba(20,20,24,.35)}
.sync-dialog form{padding:22px 22px 18px;display:flex;flex-direction:column;gap:12px}
.sync-dialog h3{margin:0;font-size:17px}
.sync-dialog p{margin:0;font-size:13px;color:var(--muted);line-height:1.45}
.sync-dialog label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--muted)}
.sync-dialog input{border:1px solid var(--line);border-radius:9px;padding:9px 11px;background:var(--bg);color:var(--ink);font-size:16px}
.sync-dialog .row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.sync-dialog button{border:1px solid var(--line);border-radius:9px;padding:8px 14px;background:var(--panel2);color:var(--ink);font-size:13px}
.sync-dialog button.primary{background:var(--accent);border-color:var(--accent);color:#fff;font-weight:600}
.sync-dialog button.link{border:0;background:none;padding:4px 0;color:var(--accent)}
.sync-dialog .spacer{flex:1}
.sync-dialog .msg{font-size:12.5px;min-height:1em;color:var(--accent)}
.sync-dialog .msg.ok{color:#4f9a6a}
.sync-dialog [hidden]{display:none!important}
`;
  document.head.appendChild(css);

  // Status button in the sidebar, in place of the "saved on this device" note.
  const entry = document.createElement('button');
  entry.type = 'button';
  entry.className = 'nav-item sync-entry';
  entry.dataset.state = 'off';
  entry.innerHTML = '<span class="sync-dot"></span><span class="label"></span><span class="count"></span>';
  const indicator = document.querySelector('.local-indicator');
  if (indicator) indicator.replaceWith(entry);
  else (document.querySelector('.nav-bottom') || document.body).appendChild(entry);
  const label = entry.querySelector('.label'), count = entry.querySelector('.count');

  const dlg = document.createElement('dialog');
  dlg.className = 'sync-dialog';
  dlg.innerHTML = `
<form method="dialog" data-view="out">
  <h3>Sincronizar notas</h3>
  <p>Entre com a mesma conta no Mac e no iPhone para manter as notas iguais nos dois. As notas continuam salvas neste aparelho e funcionam offline.</p>
  <label>E-mail<input name="email" type="email" autocomplete="username" required></label>
  <label>Senha<input name="password" type="password" autocomplete="current-password" minlength="6"></label>
  <div class="msg" role="status"></div>
  <div class="row">
    <button type="button" class="link" data-act="reset">Esqueci a senha</button><span class="spacer"></span>
    <button type="button" data-act="signup">Criar conta</button>
    <button type="submit" class="primary" data-act="signin">Entrar</button>
  </div>
</form>
<form method="dialog" data-view="in" hidden>
  <h3>Sincronização</h3>
  <p class="who"></p>
  <p class="state"></p>
  <div class="msg" role="status"></div>
  <div class="row">
    <button type="button" class="link" data-act="signout">Sair desta conta</button><span class="spacer"></span>
    <button type="button" data-act="sync">Sincronizar agora</button>
    <button type="button" class="primary" data-act="close">Fechar</button>
  </div>
</form>`;
  document.body.appendChild(dlg);
  const outForm = dlg.querySelector('[data-view=out]'), inForm = dlg.querySelector('[data-view=in]');
  const say = (form, text, ok = false) => { const m = form.querySelector('.msg'); m.textContent = text || ''; m.classList.toggle('ok', ok); };

  const ui = { onSignIn: null, onSignUp: null, onReset: null, onSignOut: null, onSyncNow: null };
  let user = null, status = { state: 'off', pending: 0 };

  function render() {
    const state = user ? status.state : 'off';
    entry.dataset.state = state;
    const quota = state === 'error' && /resource-exhausted/.test(String(status.error && status.error.code));
    label.textContent = quota ? 'Cota do servidor esgotada' : LABELS[state] || LABELS.off;
    count.textContent = user && status.pending ? String(status.pending) : '';
    entry.title = user ? `${LABELS[state]} · ${user.email}` : 'Entrar para sincronizar entre dispositivos';
    outForm.hidden = !!user; inForm.hidden = !user;
    if (user) {
      inForm.querySelector('.who').textContent = 'Conectado como ' + user.email;
      const pend = status.pending ? ` · ${status.pending} ${status.pending === 1 ? 'nota pendente' : 'notas pendentes'}` : '';
      inForm.querySelector('.state').textContent = (LABELS[state] || '') + pend +
        (state === 'offline' ? '. As alterações serão enviadas quando a conexão voltar.' : '') +
        (quota ? '. O limite diário gratuito do Firebase acabou; as notas ficam salvas aqui e sobem sozinhas quando ele renovar.' : '');
    }
  }

  entry.addEventListener('click', () => {
    say(outForm, ''); say(inForm, '');
    render();
    if (!dlg.open) dlg.showModal();
  });

  async function run(form, fn, okText) {
    const buttons = form.querySelectorAll('button');
    buttons.forEach(b => b.disabled = true);
    say(form, '');
    try { await fn(); if (okText) say(form, okText, true); return true; }
    catch (e) { say(form, errorText(e)); return false; }
    finally { buttons.forEach(b => b.disabled = false); }
  }
  const creds = () => [outForm.email.value.trim(), outForm.password.value];

  outForm.addEventListener('submit', async e => {
    e.preventDefault();
    const [email, pass] = creds();
    if (await run(outForm, () => ui.onSignIn(email, pass))) { outForm.password.value = ''; dlg.close(); }
  });
  outForm.addEventListener('click', async e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    const [email, pass] = creds();
    if (act === 'signup') {
      if (!outForm.reportValidity()) return;
      if (await run(outForm, () => ui.onSignUp(email, pass))) { outForm.password.value = ''; dlg.close(); }
    } else if (act === 'reset') {
      if (!email) { say(outForm, 'Digite o e-mail primeiro.'); return; }
      await run(outForm, () => ui.onReset(email), 'Enviamos um link para redefinir a senha.');
    }
  });
  inForm.addEventListener('click', async e => {
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'close') dlg.close();
    else if (act === 'sync') { ui.onSyncNow && ui.onSyncNow(); say(inForm, 'Sincronizando…', true); }
    else if (act === 'signout') {
      if (await run(inForm, () => ui.onSignOut())) dlg.close();
    }
  });

  ui.setUser = u => { user = u ? { email: u.email, uid: u.uid } : null; status = { state: 'syncing', pending: 0 }; render(); };
  ui.setStatus = s => { status = s; render(); };
  render();
  return ui;
}

// Last, so every module-level constant above is initialised first.
if (bridge) start();
