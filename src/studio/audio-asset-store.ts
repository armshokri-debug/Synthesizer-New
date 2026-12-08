import { AUDIO_PROJECT_MAX_BYTES, AUDIO_PROJECT_MAX_TAKES, inspectAudioTake, type AudioAsset } from "./audio-assets";

type StoredAudioAsset = Omit<AudioAsset, "wav"> & { wav?: Blob; pcm?: ArrayBuffer[]; byteLength?: number };
const CHUNK_BYTES = 1024 * 1024;
async function pack(asset: AudioAsset): Promise<StoredAudioAsset> {
  const { wav, ...metadata } = asset;
  const pcm: ArrayBuffer[] = [];
  for (let offset = 0; offset < wav.size; offset += CHUNK_BYTES) {
    pcm.push(await wav.slice(offset, offset + CHUNK_BYTES).arrayBuffer());
  }
  return { ...metadata, pcm, byteLength: wav.size };
}
function unpack(record: StoredAudioAsset): AudioAsset {
  const { pcm, byteLength, wav, ...metadata } = record;
  if (wav instanceof Blob && pcm === undefined) return { ...metadata, wav };
  if (!Array.isArray(pcm) || !pcm.length || !Number.isSafeInteger(byteLength) ||
      byteLength !== 44 + metadata.frames * 6 || byteLength! > AUDIO_PROJECT_MAX_BYTES ||
      pcm.some((chunk, index) => !(chunk instanceof ArrayBuffer) || !chunk.byteLength ||
        chunk.byteLength > CHUNK_BYTES || (index < pcm.length - 1 && chunk.byteLength !== CHUNK_BYTES)) ||
      pcm.reduce((sum, chunk) => sum + chunk.byteLength, 0) !== byteLength)
    throw Error("Damaged audio vault PCM");
  return { ...metadata, wav: new Blob(pcm, { type: "audio/wav" }) };
}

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
    const snapshot = { ...asset };
    const record = await pack({ ...snapshot, peaks: await inspectAudioTake(snapshot) });
    if (!record.projectId || !record.id || record.projectId.length > 128 || record.id.length > 128) throw Error("Invalid asset identity");
    if (!isCurrent()) throw Error("Audio save superseded");
    const db = await open();
    return new Promise<void>((resolve, reject) => {
      const tx = db.transaction("takes", "readwrite");
      const store = tx.objectStore("takes");
      const cursor = store.index("project").openCursor(IDBKeyRange.only(record.projectId));
      let bytes = record.byteLength!, count = 1, failure: Error | undefined;
      const abort = (error: Error) => { failure = error; tx.abort(); };
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(failure ?? tx.error ?? Error("Audio asset save aborted"));
      cursor.onsuccess = () => {
        try {
          if (!isCurrent()) { abort(Error("Audio save superseded")); return; }
          const entry = cursor.result;
          if (entry) {
            const size = entry.value.byteLength ?? entry.value.wav?.size;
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
      const records = await read<StoredAudioAsset[]>(store => store.index("project").getAll(IDBKeyRange.only(projectId)));
      if (records.length > AUDIO_PROJECT_MAX_TAKES) throw Error("Damaged audio vault");
      const assets: AudioAsset[] = [];
      for (const record of records.sort((a,b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))) {
        const asset = unpack(record);
        assets.push({ ...asset, peaks: await inspectAudioTake(asset) });
      }
      return assets;
    },
    async get(projectId: string, id: string): Promise<AudioAsset | undefined> {
      const record = await read<StoredAudioAsset | undefined>(store => store.get([projectId, id]));
      if (record) {
        const asset = unpack(record);
        const peaks = await inspectAudioTake(asset);
        return { ...asset, peaks };
      }
    },
    async close() { const db = await opened; db?.close(); opened = undefined; }
  };
}
