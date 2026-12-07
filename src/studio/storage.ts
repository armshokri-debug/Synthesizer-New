/**
 * SY-1 Studio — IndexedDB Persistence, Autosave & Crash Recovery
 *
 * Stores user-saved projects and a dedicated rolling autosave slot in IndexedDB
 * without ever touching standalone SY-1 localStorage keys. Classifies and handles
 * QuotaExceededError, SecurityError/unavailable storage, and corrupted records
 * gracefully with zero unhandled rejections.
 */

import { createProjectId, sanitizeProjectName, summarizeProjectMeta, validateStudioProject } from "./project-io";
import type { StorageErrorKind, StudioProjectData, StudioSavedProjectMeta } from "./types";

export const STUDIO_DB_NAME = import.meta.env?.VITE_MOWJ_IPAD_PREVIEW === "1" ? "mowj-ipad-preview-db" : "sy1-studio-db";
export const STUDIO_DB_VERSION = 1;
const STORE_PROJECTS = "projects";
const STORE_AUTOSAVE = "autosave";
const AUTOSAVE_SLOT = "latest";

export type StorageResult<T> =
  | { ok: true; data: T }
  | { ok: false; kind: StorageErrorKind; message: string };

interface AutosaveRecord {
  slot: string;
  updatedAt: number;
  project?: StudioProjectData;
  revision?: string;
  discarded?: true;
}

export interface StudioStorageAdapter {
  isAvailable(): boolean;
  saveProject(project: StudioProjectData, isCurrent?: () => boolean): Promise<StorageResult<StudioSavedProjectMeta>>;
  loadProject(id: string): Promise<StorageResult<StudioProjectData | null>>;
  listProjects(): Promise<StorageResult<StudioSavedProjectMeta[]>>;
  deleteProject(id: string): Promise<StorageResult<void>>;
  renameProject(id: string, name: string): Promise<StorageResult<StudioSavedProjectMeta>>;
  duplicateProject(sourceId: string, newName?: string): Promise<StorageResult<StudioSavedProjectMeta>>;
  saveAutosave(project: StudioProjectData, isCurrent?: () => boolean): Promise<StorageResult<number>>;
  loadAutosave(): Promise<StorageResult<{ project: StudioProjectData; updatedAt: number } | null>>;
  exportCorruptedAutosave(): Promise<StorageResult<Blob>>;
  discardCorruptedAutosave(): Promise<StorageResult<void>>;
  clearAutosave(): Promise<StorageResult<void>>;
}

export function classifyStorageError(err: unknown): { kind: StorageErrorKind; message: string } {
  const e = err as { name?: string; message?: string; code?: number } | null;
  const name = String(e?.name || "");
  const msg = String(e?.message || "");
  const code = Number(e?.code || 0);

  if (
    name === "QuotaExceededError" ||
    name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    code === 22 ||
    code === 1014 ||
    /quota|storage.*full|disk.*full/i.test(msg)
  ) {
    return {
      kind: "quota",
      message: "Browser storage quota exceeded. Export a .sy1studio backup or delete old saved projects."
    };
  }
  if (
    name === "SecurityError" ||
    name === "InvalidStateError" ||
    /indexeddb.*disabled|not allowed|private/i.test(msg)
  ) {
    return {
      kind: "unavailable",
      message: "Local browser storage (IndexedDB) is unavailable in this browsing context."
    };
  }
  return {
    kind: "io",
    message: msg ? `Storage error: ${msg}` : "Local storage operation failed."
  };
}

export function createStudioStorage(opts: {
  indexedDB?: IDBFactory | null;
  dbName?: string;
} = {}): StudioStorageAdapter {
  const dbName = opts.dbName || STUDIO_DB_NAME;

  const getFactory = (): IDBFactory | null => {
    if (opts.indexedDB !== undefined) return opts.indexedDB;
    if (typeof indexedDB !== "undefined") return indexedDB;
    return null;
  };

  let dbPromise: Promise<IDBDatabase> | null = null;

  const openDb = (): Promise<IDBDatabase> => {
    const factory = getFactory();
    if (!factory) {
      return Promise.reject(Object.assign(new Error("IndexedDB unavailable"), { name: "SecurityError" }));
    }
    if (dbPromise) return dbPromise;

    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      let req: IDBOpenDBRequest;
      try {
        req = factory.open(dbName, STUDIO_DB_VERSION);
      } catch (err) {
        dbPromise = null;
        reject(err);
        return;
      }

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
          db.createObjectStore(STORE_PROJECTS, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_AUTOSAVE)) {
          db.createObjectStore(STORE_AUTOSAVE, { keyPath: "slot" });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          dbPromise = null;
        };
        resolve(db);
      };

      req.onerror = () => {
        dbPromise = null;
        reject(req.error || new Error("Failed to open IndexedDB"));
      };

      req.onblocked = () => {
        dbPromise = null;
        reject(new Error("IndexedDB open blocked by another tab"));
      };
    });

    return dbPromise;
  };

  const runTx = async <T>(
    storeName: string,
    mode: IDBTransactionMode,
    work: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<T> => {
    const db = await openDb();
    return await new Promise<T>((resolve, reject) => {
      let tx: IDBTransaction;
      try {
        tx = db.transaction(storeName, mode);
      } catch (err) {
        reject(err);
        return;
      }
      const store = tx.objectStore(storeName);
      let req: IDBRequest<T>;
      try {
        req = work(store);
      } catch (err) {
        reject(err);
        return;
      }

      let result: T;
      req.onsuccess = () => {
        result = req.result;
      };
      req.onerror = () => {
        reject(req.error || tx.error || new Error("IndexedDB request failed"));
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error || req.error || new Error("IndexedDB transaction aborted"));
      tx.onerror = () => reject(tx.error || req.error || new Error("IndexedDB transaction error"));
    });
  };

  // Serialize readwrite IndexedDB mutations per adapter to prevent overlapping saves/autosaves from interleaving
  let writeChain: Promise<unknown> = Promise.resolve();
  const enqueueWrite = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = writeChain.then(fn, fn);
    writeChain = next.catch(() => {});
    return next;
  };

  // The slot revision is checked and replaced in one IndexedDB transaction,
  // which serializes competing writers across tabs and across adapters.
  let observedRevision: string | null | undefined;
  let observedCorruption = false;
  const revisionOf = (record: AutosaveRecord | undefined): string | null =>
    record ? record.revision ?? `legacy:${record.updatedAt}:${record.project?.id}` : null;
  const readAutosaveRecord = () => runTx<AutosaveRecord | undefined>(
    STORE_AUTOSAVE, "readonly", store => store.get(AUTOSAVE_SLOT)
  );
  const modifyAutosave = async <T>(
    next: AutosaveRecord,
    result: T,
    isCurrent: () => boolean,
    discardCorrupted = false
  ): Promise<StorageResult<T>> => {
    try {
      const db = await openDb();
      return await new Promise<StorageResult<T>>((resolve, reject) => {
        const tx = db.transaction(STORE_AUTOSAVE, "readwrite");
        const store = tx.objectStore(STORE_AUTOSAVE);
        const request = store.get(AUTOSAVE_SLOT);
        let outcome: StorageResult<T>;
        tx.onabort = () => reject(tx.error ?? new Error("Autosave transaction aborted"));
        tx.oncomplete = () => {
          if (outcome.ok) {
            observedRevision = next.revision;
            observedCorruption = false;
          }
          resolve(outcome);
        };
        request.onsuccess = () => {
          const raw: AutosaveRecord | undefined = request.result;
          if (!isCurrent()) {
            outcome = { ok: false, kind: "stale", message: "Autosave superseded by a newer project." };
            return;
          }
          if (revisionOf(raw) !== (observedRevision ?? null)) {
            outcome = { ok: false, kind: "conflict", message: "Another tab updated recovery. Save an independent project file before reloading this tab." };
            return;
          }
          const corrupted = !!raw && !raw.discarded && (observedCorruption || !raw.project ||
            !validateStudioProject(raw.project).ok);
          if (Boolean(corrupted) !== discardCorrupted) {
            outcome = { ok: false, kind: "corrupt", message: discardCorrupted ?
              "The autosave is no longer corrupted." : "Corrupted recovery is protected. Export or explicitly discard it in My Projects." };
            return;
          }
          try {
            store.put(next);
            outcome = { ok: true, data: result };
          } catch (error) {
            reject(error);
            tx.abort();
          }
        };
      });
    } catch (error) {
      return { ok: false, ...classifyStorageError(error) };
    }
  };

  return {
    isAvailable(): boolean {
      return getFactory() !== null;
    },

    saveProject(project: StudioProjectData, isCurrent = () => true): Promise<StorageResult<StudioSavedProjectMeta>> {
      return enqueueWrite(async () => {
        if (!isCurrent()) return { ok: false, kind: "stale", message: "Save superseded by a newer project." };
        const check = validateStudioProject(project);
        if (check.ok === false) {
          return { ok: false, kind: "corrupt", message: check.error };
        }
        const record: StudioProjectData = { ...check.project, savedAt: Date.now() };
        try {
          await runTx(STORE_PROJECTS, "readwrite", (store) => {
            if (!isCurrent()) throw new Error("Save superseded by a newer project.");
            return store.put(record);
          });
          return { ok: true, data: summarizeProjectMeta(record) };
        } catch (err) {
          const c = classifyStorageError(err);
          return { ok: false, kind: c.kind, message: c.message };
        }
      });
    },

    async loadProject(id: string): Promise<StorageResult<StudioProjectData | null>> {
      try {
        const raw = await runTx<unknown>(STORE_PROJECTS, "readonly", (store) => store.get(id));
        if (!raw) return { ok: true, data: null };
        const check = validateStudioProject(raw);
        if (check.ok === false) {
          return { ok: false, kind: "corrupt", message: `Saved project is corrupted: ${check.error}` };
        }
        return { ok: true, data: check.project };
      } catch (err) {
        const c = classifyStorageError(err);
        return { ok: false, kind: c.kind, message: c.message };
      }
    },

    async listProjects(): Promise<StorageResult<StudioSavedProjectMeta[]>> {
      try {
        const all = await runTx<unknown[]>(STORE_PROJECTS, "readonly", (store) => store.getAll());
        const metas: StudioSavedProjectMeta[] = [];
        for (const item of all || []) {
          const check = validateStudioProject(item);
          if (check.ok === true) metas.push(summarizeProjectMeta(check.project));
        }
        metas.sort((a, b) => b.savedAt - a.savedAt);
        return { ok: true, data: metas };
      } catch (err) {
        const c = classifyStorageError(err);
        return { ok: false, kind: c.kind, message: c.message };
      }
    },

    deleteProject(id: string): Promise<StorageResult<void>> {
      return enqueueWrite(async () => {
        try {
          await runTx(STORE_PROJECTS, "readwrite", (store) => store.delete(id));
          return { ok: true, data: undefined };
        } catch (err) {
          const c = classifyStorageError(err);
          return { ok: false, kind: c.kind, message: c.message };
        }
      });
    },

    renameProject(id: string, name: string): Promise<StorageResult<StudioSavedProjectMeta>> {
      return enqueueWrite(async () => {
        try {
          const raw = await runTx<unknown>(STORE_PROJECTS, "readonly", (store) => store.get(id));
          if (!raw) return { ok: false, kind: "io", message: "Saved project not found." };
          const check = validateStudioProject(raw);
          if (check.ok === false) {
            return { ok: false, kind: "corrupt", message: `Saved project is corrupted: ${check.error}` };
          }
          const updated: StudioProjectData = {
            ...check.project,
            name: sanitizeProjectName(name),
            savedAt: Date.now()
          };
          await runTx(STORE_PROJECTS, "readwrite", (store) => store.put(updated));
          return { ok: true, data: summarizeProjectMeta(updated) };
        } catch (err) {
          const c = classifyStorageError(err);
          return { ok: false, kind: c.kind, message: c.message };
        }
      });
    },

    duplicateProject(sourceId: string, newName?: string): Promise<StorageResult<StudioSavedProjectMeta>> {
      return enqueueWrite(async () => {
        try {
          const raw = await runTx<unknown>(STORE_PROJECTS, "readonly", (store) => store.get(sourceId));
          if (!raw) return { ok: false, kind: "io", message: "Source project not found." };
          const check = validateStudioProject(raw);
          if (check.ok === false) {
            return { ok: false, kind: "corrupt", message: `Saved project is corrupted: ${check.error}` };
          }
          let nextId = createProjectId();
          while (nextId === check.project.id) nextId = createProjectId();
          const copyName = sanitizeProjectName(newName || `${check.project.name} Copy`);
          const copy: StudioProjectData = {
            ...check.project,
            id: nextId,
            name: copyName,
            savedAt: Date.now()
          };
          await runTx(STORE_PROJECTS, "readwrite", (store) => store.put(copy));
          return { ok: true, data: summarizeProjectMeta(copy) };
        } catch (err) {
          const c = classifyStorageError(err);
          return { ok: false, kind: c.kind, message: c.message };
        }
      });
    },

    saveAutosave(project: StudioProjectData, isCurrent = () => true): Promise<StorageResult<number>> {
      return enqueueWrite(async () => {
        if (!isCurrent()) return { ok: false, kind: "stale", message: "Autosave superseded by a newer project." };
        const check = validateStudioProject(project);
        if (!check.ok) return { ok: false, kind: "corrupt", message: check.error };
        const updatedAt = Date.now();
        return modifyAutosave({
          slot: AUTOSAVE_SLOT,
          updatedAt,
          revision: createProjectId(),
          project: { ...check.project, savedAt: updatedAt }
        }, updatedAt, isCurrent);
      });
    },

    async loadAutosave(): Promise<StorageResult<{ project: StudioProjectData; updatedAt: number } | null>> {
      try {
        const raw = await readAutosaveRecord();
        if (observedRevision === undefined) observedRevision = revisionOf(raw);
        if (!raw || raw.discarded) return { ok: true, data: null };
        const check = validateStudioProject(raw.project);
        if (check.ok === false) {
          if (revisionOf(raw) === observedRevision) observedCorruption = true;
          return { ok: false, kind: "corrupt", message: `Autosave recovery data is corrupted: ${check.error}` };
        }
        return {
          ok: true,
          data: {
            project: check.project,
            updatedAt: Number(raw.updatedAt) || check.project.savedAt
          }
        };
      } catch (err) {
        const c = classifyStorageError(err);
        return { ok: false, kind: c.kind, message: c.message };
      }
    },

    async exportCorruptedAutosave(): Promise<StorageResult<Blob>> {
      try {
        const raw = await readAutosaveRecord();
        if (!raw || raw.discarded || validateStudioProject(raw.project).ok) {
          return { ok: false, kind: "io", message: "No corrupted autosave to export." };
        }
        return { ok: true, data: new Blob([JSON.stringify(raw)], { type: "application/json" }) };
      } catch (error) {
        return { ok: false, ...classifyStorageError(error) };
      }
    },

    discardCorruptedAutosave(): Promise<StorageResult<void>> {
      return enqueueWrite(() => modifyAutosave({
        slot: AUTOSAVE_SLOT, updatedAt: Date.now(), revision: createProjectId(), discarded: true
      }, undefined, () => true, true));
    },

    clearAutosave(): Promise<StorageResult<void>> {
      return enqueueWrite(() => modifyAutosave({
        slot: AUTOSAVE_SLOT, updatedAt: Date.now(), revision: createProjectId(), discarded: true
      }, undefined, () => true));
    }
  };
}

export const studioStorage = createStudioStorage((globalThis as any).__SY1_PLUGIN__?{indexedDB:null}:{});
