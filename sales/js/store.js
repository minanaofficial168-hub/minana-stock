// Storage layer. Everything the app saves goes through this file,
// so it can later be swapped for a shared backend (e.g. Supabase)
// without touching the rest of the app.

const DB_NAME = 'minana-field';
const DB_VERSION = 1;
let dbp = null;
const memory = { kv: new Map(), photos: new Map() };

function open() {
  if (dbp) return dbp;
  dbp = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
        if (!db.objectStoreNames.contains('photos')) db.createObjectStore('photos');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch (e) {
      resolve(null);
    }
  });
  return dbp;
}

async function tx(store, mode, fn) {
  const db = await open();
  if (!db) return fn(null);
  return new Promise((resolve) => {
    try {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      const r = fn(s);
      t.oncomplete = () => resolve(r && 'result' in r ? r.result : undefined);
      t.onerror = () => resolve(undefined);
    } catch (e) {
      resolve(undefined);
    }
  });
}

export async function get(key, fallback) {
  const db = await open();
  if (!db) return memory.kv.has(key) ? memory.kv.get(key) : fallback;
  const v = await tx('kv', 'readonly', (s) => s.get(key));
  return v === undefined ? fallback : v;
}

export async function set(key, value) {
  const db = await open();
  if (!db) { memory.kv.set(key, value); return; }
  await tx('kv', 'readwrite', (s) => s.put(value, key));
}

export async function getPhoto(id) {
  const db = await open();
  if (!db) return memory.photos.get(id);
  return tx('photos', 'readonly', (s) => s.get(id));
}

export async function setPhoto(id, dataUrl) {
  const db = await open();
  if (!db) { memory.photos.set(id, dataUrl); return; }
  await tx('photos', 'readwrite', (s) => s.put(dataUrl, id));
}

export async function delPhoto(id) {
  const db = await open();
  if (!db) { memory.photos.delete(id); return; }
  await tx('photos', 'readwrite', (s) => s.delete(id));
}

export async function persistent() {
  return !!(await open());
}
