// Pasted images in Firestore: users/{uid}/images/{id} = { data: bytes, type, w, h, at }.
// The editor keeps them in IndexedDB and reaches this through __notesBridge.images:
// pending() lists the images not uploaded yet, markUploaded(id) records an upload.
// An image never changes after it is pasted, so a plain write is enough (no compare-and-set).
import { doc, getDoc, setDoc, Bytes, serverTimestamp } from 'firebase/firestore';

export function imageSync(db, uid, store) {
  const ref = id => doc(db, 'users', uid, 'images', id);
  let running = false, again = false, stopped = false;

  async function upload() {
    if (running) { again = true; return; }
    running = true;
    try {
      do {
        again = false;
        for (const r of await store.pending()) {
          if (stopped) return;
          try {
            const data = Bytes.fromUint8Array(new Uint8Array(await r.blob.arrayBuffer()));
            await setDoc(ref(r.id), { data, type: r.blob.type || 'image/webp', w: r.w || 0, h: r.h || 0, at: serverTimestamp() });
            await store.markUploaded(r.id);
          } catch (e) {
            console.warn('imagem não enviada:', r.id, e && e.code || e);
          }
        }
      } while (again && !stopped);
    } finally { running = false; }
  }

  async function fetch(id) {
    const snap = await getDoc(ref(id));
    if (!snap.exists()) return null;
    const d = snap.data();
    return new Blob([d.data.toUint8Array()], { type: d.type || 'image/webp' });
  }

  return { upload, fetch, stop() { stopped = true; } };
}
