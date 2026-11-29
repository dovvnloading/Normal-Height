/** Storage metadata only; portable TerrainProject files remain unchanged. */
export interface SessionStamp {
  savedAt: number;
  /** Missing only on a pre-generation (timestamp-only) session. */
  generation?: number;
  /** A primary-only commit made while the backup could not be read. */
  fallbackId?: string;
  /** An ordered backup that supersedes that particular primary-only commit. */
  acknowledgesFallback?: string;
}

export interface SessionRecord<T> extends SessionStamp {
  project: T;
}

export function readSessionStamp(raw: unknown): SessionStamp | null {
  if (!raw || typeof raw !== 'object') return null;
  const { savedAt, generation, fallbackId, acknowledgesFallback } =
    raw as Partial<SessionStamp>;
  if (typeof savedAt !== 'number' || !Number.isFinite(savedAt) || savedAt < 0) return null;
  if (
    generation !== undefined &&
    (!Number.isSafeInteger(generation) || generation < 1)
  ) return null;
  const validId = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && value.length <= 100;
  if (
    (fallbackId !== undefined && (!generation || !validId(fallbackId))) ||
    (acknowledgesFallback !== undefined && (!generation || !validId(acknowledgesFallback)))
  ) return null;
  return { savedAt, generation, fallbackId, acknowledgesFallback };
}

export function nextSessionGeneration(
  primary: SessionStamp | null,
  backup: SessionStamp | null,
): number {
  const generation = Math.max(primary?.generation ?? 0, backup?.generation ?? 0) + 1;
  if (!Number.isSafeInteger(generation)) throw new Error('Session generation exhausted.');
  return generation;
}

/**
 * Compare only complete, validated records. A fallback primary was written
 * under the origin lock without knowledge of the backup's generation; it
 * supersedes any backup that has not explicitly observed that exact commit.
 * Otherwise generations order new records; timestamps are migration-only.
 */
export function newestSession<T>(
  primary: SessionRecord<T> | null,
  backup: SessionRecord<T> | null,
): SessionRecord<T> | null {
  if (!primary || !backup) return primary ?? backup;
  if (primary.fallbackId && backup.acknowledgesFallback !== primary.fallbackId)
    return primary;
  if (primary.generation !== undefined || backup.generation !== undefined)
    return (backup.generation ?? 0) >= (primary.generation ?? 0) ? backup : primary;
  return backup.savedAt >= primary.savedAt ? backup : primary;
}
