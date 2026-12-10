// Firestore side of the sync, shared by the web app (src/main.js) and the Mac
// folder helper (mac-sync/helper.js).
import {
  collection, doc, onSnapshot, query, where, runTransaction, serverTimestamp,
} from 'firebase/firestore';
import { fromDoc, hashData } from './engine.js';

// Public web config: access is controlled by the Firestore security rules.
export const firebaseConfig = {
  apiKey: 'AIzaSyDuNsD48PSt-nnae60xTjkMLtgvVK0rXLk',
  authDomain: 'notas-markdown-f37e6.firebaseapp.com',
  projectId: 'notas-markdown-f37e6',
  storageBucket: 'notas-markdown-f37e6.firebasestorage.app',
  messagingSenderId: '938962794718',
  appId: '1:938962794718:web:3fabb87dfe2f38e8b32a4f',
};

// Transport for the engine over users/{uid}/notes.
// folders: listen only to the notes of these folders (the Mac helper).
// accepts(doc): drop documents this client does not handle.
export function firestoreTransport(db, uid, { folders, accepts = () => true } = {}) {
  const notesCol = collection(db, 'users', uid, 'notes');
  const source = folders ? query(notesCol, where('src.folder', 'in', folders)) : notesCol;
  return {
    subscribe(onDocs, onError) {
      return onSnapshot(source, { includeMetadataChanges: true }, snap => {
        const docs = snap.docChanges()
          .filter(c => c.type !== 'removed' && !c.doc.metadata.hasPendingWrites)
          .map(c => {
            const data = c.doc.data();
            const rev = typeof data._rev === 'number' ? data._rev : undefined;
            return data._purged ? { id: c.doc.id, rev, purged: true } : { id: c.doc.id, rev, purged: false, note: fromDoc(c.doc.id, data) };
          })
          .filter(d => accepts(d));
        onDocs(docs, { fromCache: snap.metadata.fromCache });
      }, onError);
    },
    // Compare-and-set: write only if the server still holds the version we
    // based this edit on (or already holds exactly this version). Every
    // write bumps _rev so late, older snapshots can be told apart.
    commit(id, expected, data, hash) {
      const ref = doc(notesCol, id);
      return runTransaction(db, async tx => {
        const snap = await tx.get(ref);
        const cur = snap.exists() ? snap.data() : null;
        // Compare by the content's own hash, not the stored _h (older clients
        // computed _h in a key-order-dependent way).
        const curH = cur ? hashData(id, cur) : undefined;
        if (cur && curH !== expected && curH !== hash) return { ok: false };
        const rev = ((cur && typeof cur._rev === 'number') ? cur._rev : 0) + 1;
        tx.set(ref, { ...data, _h: hash, _rev: rev, _srv: serverTimestamp() });
        return { ok: true, rev };
      }, { maxAttempts: 3 });
    },
  };
}
