// Carpet library persisted in IndexedDB (falls back to memory if the browser refuses storage,
// which some browsers do for pages opened from file://).
//   store "carpets": metadata records { id, kind, name, lengthCm, widthCm, rotation, offsetCm, points, thumb, ... }
//   store "images":  original image blobs, keyed by carpet id
(function (global) {
  "use strict";

  const DB_NAME = "carpet-simulator";
  const DB_VERSION = 1;
  let db = null;
  const mem = { carpets: new Map(), images: new Map() };

  const wrap = (r) => new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

  const done = (tx) => new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

  async function init() {
    try {
      if (!global.indexedDB) throw new Error("no IndexedDB");
      db = await new Promise((resolve, reject) => {
        const r = indexedDB.open(DB_NAME, DB_VERSION);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains("carpets")) d.createObjectStore("carpets", { keyPath: "id" });
          if (!d.objectStoreNames.contains("images")) d.createObjectStore("images");
        };
        r.onsuccess = () => resolve(r.result);
        r.onerror = () => reject(r.error);
        r.onblocked = () => reject(new Error("IndexedDB blocked"));
      });
    } catch (e) {
      console.warn("Carpet library: IndexedDB unavailable, using memory only.", e);
      db = null;
    }
    return !!db;
  }

  async function list() {
    if (!db) return [...mem.carpets.values()].map((r) => ({ ...r }));
    return wrap(db.transaction("carpets", "readonly").objectStore("carpets").getAll());
  }

  async function put(rec) {
    const copy = JSON.parse(JSON.stringify(rec));
    if (!db) { mem.carpets.set(rec.id, copy); return; }
    const tx = db.transaction("carpets", "readwrite");
    tx.objectStore("carpets").put(copy);
    await done(tx);
  }

  async function putImage(id, blob) {
    if (!db) { mem.images.set(id, blob); return; }
    const tx = db.transaction("images", "readwrite");
    tx.objectStore("images").put(blob, id);
    await done(tx);
  }

  async function getImage(id) {
    if (!db) return mem.images.get(id) || null;
    return (await wrap(db.transaction("images", "readonly").objectStore("images").get(id))) || null;
  }

  async function remove(id) {
    if (!db) { mem.carpets.delete(id); mem.images.delete(id); return; }
    const tx = db.transaction(["carpets", "images"], "readwrite");
    tx.objectStore("carpets").delete(id);
    tx.objectStore("images").delete(id);
    await done(tx);
  }

  global.Library = {
    init, list, put, putImage, getImage, remove,
    get persistent() { return !!db; },
  };
})(window);
