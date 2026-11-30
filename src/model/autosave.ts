import { parseProject, STORAGE_KEY } from './project';
import type { TerrainProject } from './types';
import { validateGraphPositions } from './graphPosition';
import { readSessionBackup, writeSessionBackup } from './sessionBackup';
import {
  newestSession,
  nextSessionGeneration,
  readSessionStamp,
  type SessionRecord,
  type SessionStamp,
} from './sessionOrder';

// Keep the old project key/shape readable, including timestamp-only records
// and the original raster pointer. New writes attach metadata to the payload.
const LEGACY_RASTER_SESSION = 'indexeddb:normal-height.session';
const LEGACY_SAVE_TIME_KEY = 'normal-height.project-saved-at.v1';
const LEGACY_STORE = 'projects';
const SESSION_LOCK = 'normal-height.session-save.v2';
const METADATA_KEY = '__nhSession';

export type AutosaveResult = 'committed' | 'superseded' | 'unavailable';

interface PrimarySnapshot {
  payload: unknown;
  stamp: SessionStamp;
}

function legacyStamp(): SessionStamp {
  try {
    const savedAt = Number(localStorage.getItem(LEGACY_SAVE_TIME_KEY));
    return { savedAt: Number.isFinite(savedAt) && savedAt >= 0 ? savedAt : 0 };
  } catch {
    return { savedAt: 0 };
  }
}

// Deliberately propagate access errors, but tolerate malformed payloads. A
// denied primary read is not evidence that it has no newer generation.
function primarySnapshot(): PrimarySnapshot | null {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (!raw) return null;
  if (raw === LEGACY_RASTER_SESSION)
    return { payload: LEGACY_RASTER_SESSION, stamp: legacyStamp() };
  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const stamp = readSessionStamp((payload as Record<string, unknown>)[METADATA_KEY]);
  return { payload, stamp: stamp ?? legacyStamp() };
}

async function readLegacyRaster(): Promise<unknown> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('normal-height.sessions', 1);
    let blocked = false;
    request.onblocked = () => {
      blocked = true;
      reject(new Error('Legacy raster session storage is blocked.'));
    };
    request.onupgradeneeded = () => {
      if (blocked) request.transaction?.abort();
      else request.result.createObjectStore(LEGACY_STORE);
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => {
      if (blocked) request.result.close();
      else resolve(request.result);
    };
  });
  try {
    return await new Promise<unknown>((resolve, reject) => {
      const tx = db.transaction(LEGACY_STORE, 'readonly');
      const request = tx.objectStore(LEGACY_STORE).get('last');
      tx.oncomplete = () => resolve(request.result);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

async function readPrimary(): Promise<SessionRecord<TerrainProject> | null> {
  const snapshot = primarySnapshot();
  if (!snapshot) return null;
  const raw =
    snapshot.payload === LEGACY_RASTER_SESSION ? await readLegacyRaster() : snapshot.payload;
  return { project: parseProject(raw), ...snapshot.stamp };
}

/**
 * Web Locks extend the IDB transaction's serialization to degraded primary-
 * only writes. Without Web Locks the ordinary IDB transaction still orders
 * writers; an unreadable backup cannot then safely admit a primary-only save.
 */
async function withSessionLock<T>(run: (locked: boolean) => Promise<T>): Promise<T> {
  const locks = globalThis.navigator?.locks;
  // A rejected request is not equivalent to an absent API: other writers
  // may still hold the lock. Never bypass it after a failed acquisition.
  return locks ? locks.request(SESSION_LOCK, () => run(true)) : run(false);
}

async function readLatest(): Promise<TerrainProject | null> {
  // Read the backup first, then the primary. Without a Web Lock, a writer
  // can replace a fallback primary and subsequently drop its acknowledgement
  // from the backup. Comparing the old primary with that later backup would
  // incorrectly resurrect the superseded fallback.
  const backup = await readSessionBackup().catch(() => null);
  const primary = await readPrimary().catch(() => null);
  return newestSession(primary, backup)?.project ?? null;
}

/** Offer the newest available valid project, without modifying either store. */
export async function loadLastSession(): Promise<TerrainProject | null> {
  try {
    return await withSessionLock(readLatest);
  } catch {
    // Recovery is read-only and can still offer a surviving copy when the
    // lock is denied. Writes, unlike recovery, must not bypass the lock.
    return readLatest();
  }
}

function tryWritePrimary(project: TerrainProject, stamp: SessionStamp): boolean {
  try {
    // A single setItem publishes the payload and generation atomically.
    // Oversized raster/paint projects use the structured-cloned IDB backup.
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...project, [METADATA_KEY]: stamp }));
    return true;
  } catch {
    return false;
  }
}

function savedAt(): number {
  const now = Date.now();
  return Number.isFinite(now) && now >= 0 ? now : 0;
}

/**
 * One save generation, shared by two independently durable payloads. Never
 * infer success from a skipped write, or use wall time to admit a new edit.
 * A primary write can succeed even if the subsequent backup transaction aborts.
 */
export async function autosaveProject(
  project: TerrainProject,
  current: () => boolean,
): Promise<AutosaveResult> {
  try {
    return await withSessionLock<AutosaveResult>(async (locked) => {
      if (!current()) return 'superseded';
      // Never replace either recoverable copy with a document the parser rejects.
      if (validateGraphPositions(project.graph.nodes)) return 'unavailable';
      let primaryCommitted = false;
      let ordered = false;
      try {
        const backup = await writeSessionBackup(project, current, (previous) => {
          ordered = true;
          // Read the primary while holding the backup's readwrite transaction.
          // In particular, its generation can be newer after a backup failure.
          const primary = primarySnapshot()?.stamp ?? null;
          const stamp: SessionStamp = {
            savedAt: savedAt(),
            generation: nextSessionGeneration(primary, previous),
          };
          primaryCommitted = tryWritePrimary(project, stamp);
          return {
            ...stamp,
            acknowledgesFallback: primary?.fallbackId,
          };
        });
        if (!current() || backup === 'superseded') return 'superseded';
        return 'committed';
      } catch {
        if (!current()) return 'superseded';
        if (primaryCommitted) return 'committed';
        if (ordered || !locked) return 'unavailable';
        // Backup metadata was inaccessible, so its generation is unknown.
        // The origin lock ensures this commit is later than any prior ordered
        // writer. A unique marker allows recovery to order it even after the
        // backup returns, until a subsequent ordered backup acknowledges it.
        const primary = primarySnapshot()?.stamp ?? null;
        const stamp: SessionStamp = {
          savedAt: savedAt(),
          generation: nextSessionGeneration(primary, null),
          fallbackId: crypto.randomUUID(),
        };
        return tryWritePrimary(project, stamp) ? 'committed' : 'unavailable';
      }
    });
  } catch {
    return current() ? 'unavailable' : 'superseded';
  }
}
