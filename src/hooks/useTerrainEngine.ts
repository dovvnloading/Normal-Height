import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EvaluationResult, TerrainProject } from '../model/types';
import { TerrainComputeClient } from '../engine/compute/client';
import { semanticProjectSignature } from '../engine/plan/graph';

export function evaluationSignature(project: TerrainProject, previewNodeId?: string) {
  return semanticProjectSignature(project, previewNodeId);
}
export function createTerrainWorker() {
  return new Worker(new URL('../engine/terrain.worker.ts', import.meta.url), { type: 'module' });
}
export function useTerrainEngine(
  project: TerrainProject,
  previewNodeId: string | undefined,
  automatic: boolean,
  enabled = true,
) {
  const [result, setResult] = useState<EvaluationResult | null>(null);
  // Preserve the physical parameters of the field currently on screen. Project
  // edits can arrive before its replacement worker finishes (or after Cancel).
  const [completedProject, setCompletedProject] = useState<TerrainProject | null>(null);
  const [completedPreviewNodeId, setCompletedPreviewNodeId] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stage, setStage] = useState('Preparing terrain');
  const [failure, setFailure] = useState<{
    signature: string;
    previewNodeId: string | undefined;
    message: string;
  } | null>(null);
  const [completedSignature, setCompletedSignature] = useState('');
  const clientRef = useRef<TerrainComputeClient | null>(null);
  if (!clientRef.current) clientRef.current = new TerrainComputeClient(createTerrainWorker);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const first = useRef(true);
  const previousPreview = useRef(previewNodeId);
  const completed = useRef<{ signature: string; previewNodeId: string | undefined } | null>(
    null,
  );
  const signature = useMemo(
    () => evaluationSignature(project, previewNodeId),
    [project, previewNodeId],
  );
  const latest = useRef({ project, previewNodeId, signature, enabled });
  latest.current = { project, previewNodeId, signature, enabled };
  // Never display a failure belonging to an obsolete graph or preview target,
  // even in the render before the scheduling effect runs.
  const error =
    failure?.signature === signature && failure.previewNodeId === previewNodeId
      ? failure.message
      : null;
  const build = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    const { project: snapshot, previewNodeId: preview, signature: key } = latest.current;
    if (!latest.current.enabled) return;
    // The compute client guards request epochs; the hook additionally guards
    // semantic identity while edits are debounced or automatic builds are off.
    const publishable = () =>
      latest.current.enabled &&
      latest.current.signature === key &&
      latest.current.previewNodeId === preview;
    const finish = () => {
      if (!latest.current.enabled) return false;
      setBusy(false);
      if (publishable()) return true;
      setProgress(0);
      setStage('Settings changed — build again');
      return false;
    };
    first.current = false;
    previousPreview.current = preview;
    setBusy(true);
    setProgress(0);
    setStage('Building terrain');
    setFailure(null);
    clientRef.current!.generate(snapshot, preview, {
      progress: (value, label) => {
        if (!publishable()) return;
        setProgress(value);
        setStage(label);
      },
      result: (next) => {
        // Obsolete computations may populate the worker's cache, but cannot
        // replace the last successful field or publish stale UI.
        if (!finish()) return;
        setResult(next);
        setCompletedProject(snapshot);
        setCompletedPreviewNodeId(preview);
        setCompletedSignature(key);
        completed.current = { signature: key, previewNodeId: preview };
        setProgress(1);
        setStage('Terrain ready');
      },
      error: (message) => {
        if (!finish()) return;
        setFailure({ signature: key, previewNodeId: preview, message });
        setStage('Graph needs attention');
      },
    });
  }, []);
  useEffect(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    if (!enabled) {
      clientRef.current?.cancel();
      setBusy(false);
      setStage('Terrain preview paused');
      return;
    }
    const changedPreview = previousPreview.current !== previewNodeId;
    // Retire failures after a semantic edit so a later Undo/Redo cannot
    // resurrect an old diagnostic without a new failed build.
    setFailure((previous) =>
      previous &&
      (previous.signature !== signature || previous.previewNodeId !== previewNodeId)
        ? null
        : previous,
    );
    // Reuse the completed field only for its own graph and preview target,
    // including when the last attempted build targeted a different node.
    if (
      completed.current?.signature === signature &&
      completed.current.previewNodeId === previewNodeId
    ) {
      clientRef.current?.cancel();
      previousPreview.current = previewNodeId;
      setFailure(null);
      setBusy(false);
      setProgress(1);
      setStage('Terrain ready');
      return;
    }
    if (!automatic && !first.current && !changedPreview) return;
    timerRef.current = setTimeout(build, 360);
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = null;
    };
  }, [signature, automatic, build, previewNodeId, enabled]);
  useEffect(
    () => () => {
      clientRef.current?.dispose();
    },
    [],
  );
  const cancel = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    clientRef.current?.cancel();
    setBusy(false);
    setStage('Build cancelled');
  }, []);
  const clearCache = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = null;
    clientRef.current?.clearCache();
    setBusy(false);
    setStage('Compute cache cleared');
  }, []);
  return {
    result,
    completedProject,
    completedPreviewNodeId,
    busy,
    progress,
    stage,
    error,
    stale: completedSignature !== signature,
    build,
    cancel,
    clearCache,
  };
}
