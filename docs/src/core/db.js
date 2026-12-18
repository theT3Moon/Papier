// Couche IndexedDB minimale, promisifiée.
// Stores :
//   projects : { id, name, updated, doc }            — document léger (JSON)
//   assets   : { id, projectId, kind, ... }          — blobs PNG, maillages (TypedArrays), audio, masques
//   history  : { projectId, stack: string[], index }  — pile d'annulation persistée
const DB_NAME = 'papier-studio';
const DB_VERSION = 1;
let dbPromise = null;

function req(r) {
  return new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
}

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, DB_VERSION);
    r.onupgradeneeded = () => {
      const db = r.result;
      if (!db.objectStoreNames.contains('projects')) db.createObjectStore('projects', { keyPath: 'id' });
      if (!db.objectStoreNames.contains('assets')) {
        const s = db.createObjectStore('assets', { keyPath: 'id' });
        s.createIndex('projectId', 'projectId', { unique: false });
      }
      if (!db.objectStoreNames.contains('history')) db.createObjectStore('history', { keyPath: 'projectId' });
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.onblocked = () => reject(new Error('IndexedDB bloquée par un autre onglet'));
  });
  return dbPromise;
}

async function store(name, mode) {
  const db = await openDB();
  return db.transaction(name, mode).objectStore(name);
}

export async function put(name, value) { return req((await store(name, 'readwrite')).put(value)); }
export async function get(name, key) { return req((await store(name, 'readonly')).get(key)); }
export async function del(name, key) { return req((await store(name, 'readwrite')).delete(key)); }
export async function getAll(name) { return req((await store(name, 'readonly')).getAll()); }
export async function getAllByProject(projectId) {
  return req((await store('assets', 'readonly')).index('projectId').getAll(projectId));
}
export async function keysByProject(projectId) {
  return req((await store('assets', 'readonly')).index('projectId').getAllKeys(projectId));
}

/** Écrit plusieurs enregistrements dans une seule transaction (atomique). */
export async function putMany(name, values) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(name, 'readwrite');
    const s = tx.objectStore(name);
    for (const v of values) s.put(v);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

/** Supprime un projet et tous ses assets/historique. */
export async function deleteProject(projectId) {
  const keys = await keysByProject(projectId);
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['projects', 'assets', 'history'], 'readwrite');
    tx.objectStore('projects').delete(projectId);
    tx.objectStore('history').delete(projectId);
    const a = tx.objectStore('assets');
    for (const k of keys) a.delete(k);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Demande la persistance du stockage (évite l'éviction sur mobile). */
export async function requestPersistence() {
  try { if (navigator.storage && navigator.storage.persist) return await navigator.storage.persist(); } catch { /* non supporté */ }
  return false;
}
