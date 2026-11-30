import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { IDBFactory, IDBObjectStore } from 'fake-indexeddb';
import { autosaveProject, loadLastSession } from '../src/model/autosave';
import { readSessionBackup } from '../src/model/sessionBackup';
import * as sessionBackup from '../src/model/sessionBackup';
import { createProject } from '../src/model/presets';
import { createNode } from '../src/model/registry';
import { parseProject, STORAGE_KEY } from '../src/model/project';
import type { TerrainProject } from '../src/model/types';

const BACKUP_DB = 'normal-height-studio-v1';
const TIME_KEY = 'normal-height.project-saved-at.v1';
const always = () => true;

let factory: IDBFactory;
let values: Map<string, string>;
let getItem: ReturnType<typeof vi.fn<(key: string) => string | null>>;
let setItem: ReturnType<typeof vi.fn<(key: string, value: string) => void>>;
let project: TerrainProject;

beforeEach(() => {
  factory = new IDBFactory();
  values = new Map();
  getItem = vi.fn((key: string) => values.get(key) ?? null);
  setItem = vi.fn((key: string, value: string) => {
    values.set(key, value);
  });
  vi.stubGlobal('indexedDB', factory);
  vi.stubGlobal('localStorage', { getItem, setItem });
  // Exercise the actual IDB ordering even without the optional Web Locks API.
  vi.stubGlobal('navigator', {});
  project = createProject('studio-dunes');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const named = (name: string) => ({ ...project, name });
const primary = () => JSON.parse(values.get(STORAGE_KEY)!);
const save = (name: string) => autosaveProject(named(name), always);
const quota = () => {
  setItem.mockImplementation(() => {
    throw new DOMException('Primary quota', 'QuotaExceededError');
  });
};
const allowPrimary = () => {
  setItem.mockImplementation((key, value) => {
    values.set(key, value);
  });
};
const abortBackup = () => {
  const original = IDBObjectStore.prototype.put;
  return vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
    this: IDBObjectStore,
    ...args
  ) {
    const request = original.apply(this, args);
    if (this.name === 'session') this.transaction.abort();
    return request;
  });
};

async function putLegacy(databaseName: string, storeName: string, key: string, value: unknown) {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(storeName, 'readwrite');
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      tx.objectStore(storeName).put(value, key);
    });
  } finally {
    db.close();
  }
}

function installLocks() {
  let tail = Promise.resolve();
  const request = vi.fn((_name: string, run: () => Promise<unknown>) => {
    const result = tail.then(run);
    tail = result.then(() => undefined, () => undefined);
    return result;
  });
  vi.stubGlobal('navigator', { locks: { request } });
  return request;
}

describe('last-session durable generation ordering', () => {
  it('restores the newest committed edit after wall-clock rollback and equal timestamps', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(20_000);
    expect(await save('First')).toBe('committed');
    expect(primary().__nhSession).toMatchObject({ generation: 1, savedAt: 20_000 });
    clock.mockReturnValue(1000);
    expect(await save('After rollback')).toBe('committed');
    expect(primary().__nhSession).toMatchObject({ generation: 2, savedAt: 1000 });
    expect(await readSessionBackup()).toMatchObject({
      project: { name: 'After rollback' }, generation: 2, savedAt: 1000,
    });
    expect(await save('Same clock again')).toBe('committed');
    expect(primary().__nhSession.generation).toBe(3);
    // Independent legacy metadata must not relabel the primary payload.
    values.set(TIME_KEY, '9999999999999');
    const restored = await loadLastSession();
    expect(restored?.name).toBe('Same clock again');
    expect(restored).not.toHaveProperty('__nhSession');
    expect(parseProject(primary()).name).toBe('Same clock again');
  });

  it('keeps the generation when either independent payload write fails', async () => {
    const clock = vi.spyOn(Date, 'now').mockReturnValue(20_000);
    expect(await save('Both stores')).toBe('committed');
    clock.mockReturnValue(1000);
    quota();
    expect(await save('Backup only')).toBe('committed');
    expect(primary().name).toBe('Both stores');
    expect(await readSessionBackup()).toMatchObject({
      project: { name: 'Backup only' }, generation: 2,
    });
    expect((await loadLastSession())?.name).toBe('Backup only');

    allowPrimary();
    const abort = abortBackup();
    clock.mockReturnValue(500);
    expect(await save('Primary only after abort')).toBe('committed');
    abort.mockRestore();
    expect(primary().__nhSession.generation).toBe(3);
    expect((await readSessionBackup())?.project.name).toBe('Backup only');
    expect((await loadLastSession())?.name).toBe('Primary only after abort');

    // Next ordered backup observes the newer primary even though its own
    // previous transaction was aborted.
    quota();
    expect(await save('Backup after abort')).toBe('committed');
    expect((await readSessionBackup())?.generation).toBe(4);
    expect((await loadLastSession())?.name).toBe('Backup after abort');
  });

  it('never reports a commit when both writes fail and retains the last valid session', async () => {
    await save('Last good');
    quota();
    const abort = abortBackup();
    expect(await save('Not committed')).toBe('unavailable');
    abort.mockRestore();
    expect(primary().name).toBe('Last good');
    expect((await readSessionBackup())?.project.name).toBe('Last good');
    expect((await loadLastSession())?.name).toBe('Last good');
    allowPrimary();
    expect(await save('Retry')).toBe('committed');
    expect(primary().__nhSession.generation).toBe(2);
  });

  it('skips a superseded save before it reaches admission, including a delayed IDB read', async () => {
    await save('Last good');
    expect(await autosaveProject(named('Cancelled'), () => false)).toBe('superseded');
    let active = true;
    const original = IDBObjectStore.prototype.get;
    const delayed = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = original.apply(this, args);
      if (this.name === 'session') active = false;
      return request;
    });
    expect(await autosaveProject(named('Obsolete'), () => active)).toBe('superseded');
    delayed.mockRestore();
    expect(primary().name).toBe('Last good');
    expect((await readSessionBackup())?.generation).toBe(1);
    expect(await save('Current edit')).toBe('committed');
    expect((await loadLastSession())?.name).toBe('Current edit');
  });

  it('does not report a superseded in-flight transaction as the current document', async () => {
    await save('First');
    let active = true;
    const original = IDBObjectStore.prototype.put;
    const supersede = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      ...args
    ) {
      const request = original.apply(this, args);
      if (this.name === 'session') active = false;
      return request;
    });
    expect(await autosaveProject(named('In flight'), () => active)).toBe('superseded');
    supersede.mockRestore();
    // That valid intermediate snapshot may commit, but it cannot label the
    // newer editor state as saved or block its next generation.
    expect(await save('New editor state')).toBe('committed');
    expect(primary().__nhSession.generation).toBe(3);
    expect((await loadLastSession())?.name).toBe('New editor state');
  });

  it('allocates distinct, monotonic generations for competing writers at the same wall time', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(5000);
    const names = Array.from({ length: 8 }, (_, i) => 'Writer ' + i);
    expect(await Promise.all(names.map(save))).toEqual(names.map(() => 'committed'));
    const writes = setItem.mock.calls
      .filter(([key]) => key === STORAGE_KEY)
      .map(([, value]) => JSON.parse(value));
    expect(writes.map((value) => value.__nhSession.generation)).toEqual(
      names.map((_, i) => i + 1),
    );
    const latest = primary();
    expect(await readSessionBackup()).toMatchObject({
      generation: 8, project: { name: latest.name },
    });
    expect((await loadLastSession())?.name).toBe(latest.name);
  });

  it('migrates timestamp-only sessions without changing their legacy selection rule', async () => {
    values.set(STORAGE_KEY, JSON.stringify(named('Legacy primary')));
    values.set(TIME_KEY, '2000');
    await putLegacy(BACKUP_DB, 'session', 'latest', {
      project: named('Legacy backup'), savedAt: 3000,
    });
    expect((await loadLastSession())?.name).toBe('Legacy backup');
    values.set(TIME_KEY, '4000');
    expect((await loadLastSession())?.name).toBe('Legacy primary');
    vi.spyOn(Date, 'now').mockReturnValue(100);
    expect(await save('First ordered edit')).toBe('committed');
    expect(primary().__nhSession.generation).toBe(1);
    expect((await loadLastSession())?.name).toBe('First ordered edit');
  });

  it('restores the old raster pointer and migrates it on the next successful save', async () => {
    const raster = createNode('heightImport', { x: 0, y: 0 }, 'legacy-raster');
    raster.raster = {
      name: 'source.raw', width: 2, height: 2, format: 'u16le', data: 'AAAAAAAAAAA=',
    };
    const output = createNode('output', { x: 200, y: 0 }, 'legacy-output');
    const legacy = {
      ...named('Legacy raster'),
      graph: {
        nodes: [raster, output],
        edges: [{
          id: 'legacy-edge', source: raster.id, target: output.id,
          sourceHandle: 'height', targetHandle: 'in',
        }],
      },
    };
    await putLegacy('normal-height.sessions', 'projects', 'last', legacy);
    values.set(STORAGE_KEY, 'indexeddb:normal-height.session');
    values.set(TIME_KEY, '2000');
    const restored = await loadLastSession();
    expect(restored?.graph.nodes[0].raster).toEqual(raster.raster);
    quota();
    expect(await autosaveProject({ ...restored!, name: 'Migrated raster' }, always))
      .toBe('committed');
    expect(values.get(STORAGE_KEY)).toBe('indexeddb:normal-height.session');
    expect((await loadLastSession())?.name).toBe('Migrated raster');
    expect((await loadLastSession())?.graph.nodes[0].raster).toEqual(raster.raster);
  });

  it('orders a locked primary-only fallback over an unreadable newer backup, then acknowledges it', async () => {
    const lock = installLocks();
    await save('Primary generation one');
    quota();
    await save('Backup generation two');
    await save('Backup generation three');
    allowPrimary();

    vi.stubGlobal('indexedDB', undefined);
    expect(await save('Degraded primary')).toBe('committed');
    const fallback = primary().__nhSession;
    expect(fallback.generation).toBe(2);
    expect(fallback.fallbackId).toEqual(expect.any(String));
    expect((await loadLastSession())?.name).toBe('Degraded primary');

    vi.stubGlobal('indexedDB', factory);
    expect((await readSessionBackup())?.generation).toBe(3);
    expect((await loadLastSession())?.name).toBe('Degraded primary');
    quota();
    expect(await save('Acknowledging backup')).toBe('committed');
    expect(await readSessionBackup()).toMatchObject({
      generation: 4, acknowledgesFallback: fallback.fallbackId,
      project: { name: 'Acknowledging backup' },
    });
    expect((await loadLastSession())?.name).toBe('Acknowledging backup');

    allowPrimary();
    vi.stubGlobal('indexedDB', undefined);
    expect(await save('Second degraded primary')).toBe('committed');
    expect(primary().__nhSession.fallbackId).not.toBe(fallback.fallbackId);
    vi.stubGlobal('indexedDB', factory);
    expect((await loadLastSession())?.name).toBe('Second degraded primary');
    expect(lock).toHaveBeenCalled();
  });

  it.each(['absent', 'denied'])(
    'does not resurrect an acknowledged fallback during recovery when Web Locks are %s',
    async (mode) => {
      installLocks();
      expect(await save('Initial')).toBe('committed');
      vi.stubGlobal('indexedDB', undefined);
      expect(await save('Old fallback')).toBe('committed');
      const fallbackId = primary().__nhSession.fallbackId;
      vi.stubGlobal('indexedDB', factory);
      quota();
      expect(await save('Acknowledged fallback')).toBe('committed');
      expect((await readSessionBackup())?.acknowledgesFallback).toBe(fallbackId);
      expect(primary().name).toBe('Old fallback');

      // Model an unlocked recovery read overlapping two saves in another
      // tab. The second ordered backup no longer needs to acknowledge the
      // old fallback because the first save replaced the primary.
      const readBackup = sessionBackup.readSessionBackup;
      const delayedRead = vi.spyOn(sessionBackup, 'readSessionBackup').mockImplementationOnce(async () => {
        installLocks();
        allowPrimary();
        expect(await save('First ordered edit')).toBe('committed');
        expect(await save('Second ordered edit')).toBe('committed');
        const latest = await readBackup();
        expect(latest?.acknowledgesFallback).toBeUndefined();
        return latest;
      });
      if (mode === 'absent') vi.stubGlobal('navigator', {});
      else {
        vi.stubGlobal('navigator', {
          locks: {
            request: vi.fn(async () => {
              throw new DOMException('Lock denied', 'SecurityError');
            }),
          },
        });
      }

      expect((await loadLastSession())?.name).toBe('Second ordered edit');
      expect(delayedRead).toHaveBeenCalledTimes(1);
    },
  );

  it('fails closed without a safe ordering mechanism or when primary reads are denied', async () => {
    await save('Last good');
    vi.stubGlobal('indexedDB', undefined);
    expect(await save('No coordinator')).toBe('unavailable');
    expect(primary().name).toBe('Last good');
    vi.stubGlobal('indexedDB', factory);
    getItem.mockImplementation(() => {
      throw new DOMException('Read denied', 'SecurityError');
    });
    expect(await save('Unknown primary generation')).toBe('unavailable');
    expect((await readSessionBackup())?.project.name).toBe('Last good');
    expect((await loadLastSession())?.name).toBe('Last good');
  });

  it('never bypasses a rejected Web Lock request, but can still read the last valid save', async () => {
    await save('Last good');
    const request = vi.fn(async () => {
      throw new DOMException('Lock denied', 'SecurityError');
    });
    vi.stubGlobal('navigator', { locks: { request } });
    expect(await save('Uncoordinated writer')).toBe('unavailable');
    expect(primary().name).toBe('Last good');
    expect((await readSessionBackup())?.generation).toBe(1);
    expect((await loadLastSession())?.name).toBe('Last good');
  });

  it('retains both valid session copies when an invalid node position reaches autosave', async () => {
    const valid = named('Boundary terrain');
    valid.graph = structuredClone(valid.graph);
    valid.graph.nodes[0].position = { x: 1_000_000, y: -1_000_000 };
    expect(await autosaveProject(valid, always)).toBe('committed');
    const beforePrimary = values.get(STORAGE_KEY);
    const beforeBackup = await readSessionBackup();
    const invalid = structuredClone(valid);
    invalid.graph.nodes[0].position.x += 1;
    expect(await autosaveProject(invalid, always)).toBe('unavailable');
    expect(values.get(STORAGE_KEY)).toBe(beforePrimary);
    expect(await readSessionBackup()).toEqual(beforeBackup);
    expect((await loadLastSession())?.graph.nodes[0].position).toEqual(
      valid.graph.nodes[0].position,
    );
  });

  it('recovers from a corrupt primary without losing the validated backup', async () => {
    await save('Validated backup');
    values.set(STORAGE_KEY, '{"version":99,"__nhSession":{"savedAt":100,"generation":999}}');
    expect((await loadLastSession())?.name).toBe('Validated backup');
    expect(await save('Repaired primary')).toBe('committed');
    expect((await loadLastSession())?.name).toBe('Repaired primary');
  });
});
