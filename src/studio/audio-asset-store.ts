import { AUDIO_PROJECT_MAX_BYTES, AUDIO_PROJECT_MAX_TAKES, inspectAudioTake, type AudioAsset } from "./audio-assets";

/** Separate, versioned asset vault. Never mutate the existing MIDI project database.
 * Each record includes immutable PCM and its metadata in one committed transaction.
 * Asset keys are scoped to project identity; only append is currently exposed. */
export function createAudioAssetStore(factory: IDBFactory = indexedDB, dbName = "mowj-audio-assets-v1") {
  let opened: Promise<IDBDatabase> | undefined;
  const open = () => opened ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(dbName, 1);
    let blocked = false;
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore("takes", { keyPath: ["projectId", "id"] });
      store.createIndex("project", "projectId");
    };
    request.onerror = () => { opened = undefined; reject(request.error); };
    request.onblocked = () => { blocked = true; opened = undefined; reject(Error("Audio asset vault blocked")); };
    request.onsuccess = () => {
      const db = request.result;
      if (blocked) { db.close(); return; }
      db.onversionchange = () => { db.close(); opened = undefined; };
      resolve(db);
    };
  });

  async function add(asset: AudioAsset, isCurrent = () => true): Promise<void> {
    // Snapshot metadata before any await. The Blob itself is immutable.
    const record = { ...asset, peaks: await inspectAudioTake(asset) };
    if (!record.projectId || !record.id || record.projectId.length > 128 || record.id.length > 128) throw Error("Invalid asset identity");
    if (!isCurrent()) throw Error("Audio save superseded");
    const db = await open();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction("takes", "readwrite");
      const store = tx.objectStore("takes");
      const cursor = store.index("project").openCursor(IDBKeyRange.only(record.projectId));
      let bytes = record.wav.size, count = 1, failure: Error | undefined;
      const abort = (error: Error) => { failure = error; tx.abort(); };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? Error("Audio asset save aborted"));
      cursor.onsuccess = () => {
        try {
          if (!isCurrent()) { abort(Error("Audio save superseded")); return; }
          const entry = cursor.result;
          if (entry) {
            const size = entry.value.wav?.size;
            if (!Number.isSafeInteger(size) || size < 44) { abort(Error("Damaged audio vault")); return; }
            bytes += size; count++;
            if (bytes > AUDIO_PROJECT_MAX_BYTES || count > AUDIO_PROJECT_MAX_TAKES) { abort(Error("Audio project storage budget exceeded")); return; }
            entry.continue();
          } else {
            // add, not put: concurrent duplicate IDs cannot overwrite a take.
            const request = store.add(record);
            request.onsuccess = () => { if (!isCurrent()) abort(Error("Audio save superseded")); };
          }
        } catch (error) { abort(error instanceof Error ? error : Error(String(error))); }
      };
    });
  }

  async function read<T>(request: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await open();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("takes", "readonly");
      const req = request(tx.objectStore("takes"));
      tx.oncomplete = () => resolve(req.result);
      tx.onabort = () => reject(tx.error ?? Error("Audio asset read aborted"));
    });
  }
  return {
    add,
    async list(projectId: string): Promise<AudioAsset[]> {
      const records = await read<AudioAsset[]>(store => store.index("project").getAll(IDBKeyRange.only(projectId)));
      if (records.length > AUDIO_PROJECT_MAX_TAKES) throw Error("Damaged audio vault");
      return records.sort((a,b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
    },
    async get(projectId: string, id: string): Promise<AudioAsset | undefined> {
      const record = await read<AudioAsset | undefined>(store => store.get([projectId, id]));
      if (record) {
        const peaks = await inspectAudioTake(record);
        return { ...record, peaks };
      }
    },
    async close() { const db = await opened; db?.close(); opened = undefined; }
  };
}
