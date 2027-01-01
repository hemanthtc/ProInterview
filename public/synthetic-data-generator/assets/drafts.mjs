import * as manager from "./requests.mjs";
const url = "/api/synthetic/draft";
let scope,
  sync = Promise.resolve();
function local(key, value) {
  return new Promise((resolve, reject) => {
    const db = indexedDB.open("studio-resume", 1);
    db.onupgradeneeded = () => db.result.createObjectStore("draft");
    db.onerror = () => reject(db.error);
    db.onsuccess = () => {
      const tx = db.result.transaction(
        "draft",
        value ? "readwrite" : "readonly",
      );
      const store = tx.objectStore("draft");
      const req = value ? store.put(value, key) : store.get(key);
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error);
      db.result.close();
    };
  });
}
async function account() {
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(4000),
  });
  if (response.status === 401) return { owner: null };
  const info = await response.json();
  if (!info.owner) throw Error("Cannot determine draft owner");
  return info;
}
function guest() {
  let id = sessionStorage.getItem("studio-session");
  if (!id) {
    id = crypto.randomUUID();
    sessionStorage.setItem("studio-session", id);
  }
  return "guest:" + id;
}
export async function restore() {
  const { owner, draft } = await account().catch(() => ({ owner: null }));
  const copy = await local(owner || guest()).catch(() => null);
  return !draft || copy?.updated > draft.updated ? copy : draft;
}
export function start(log) {
  if (!manager.begin(log)) return false;
  scope = account()
    .then((x) => x.owner)
    .catch(() => null);
  return true;
}
export async function save(data, log) {
  const owner = await scope;
  const draft = { ...data, depth: manager.mode, updated: Date.now() };
  try {
    await local(owner || guest(), draft);
  } catch {
    log("warn", "Browser storage unavailable. Keep this tab open.");
  }
  if (owner) {
    sync = sync
      .then(async () => {
        const response = await fetch(url, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ owner, draft }),
          signal: AbortSignal.timeout(8000),
        });
        if (!response.ok) throw Error();
      })
      .catch(() => log("warn", "Cloud draft sync failed. Keep this tab open."));
  }
}
