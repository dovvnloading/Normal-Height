import type { HeightField, TerrainProject, ViewSettings } from '../model/types';
import { TERRAIN_SIZE } from './GroundExtension';
import { normalizeWaterLevelMeters } from '../model/viewSettings';
import { usesInput } from '../model/graph';

/** Water is an artist-facing render layer; it never changes an elevation or export sample. */
export const WATER_PALETTES = {
  lagoon: { label: 'Tropical lagoon', shallow: '#49c9b8', deep: '#093a62', foam: '#e6fff9' },
  alpine: { label: 'Alpine lake', shallow: '#61b5b8', deep: '#142c49', foam: '#f0fcff' },
  ocean: { label: 'Open ocean', shallow: '#238ea9', deep: '#041d3b', foam: '#e4f8ff' },
  dusk: { label: 'Golden hour', shallow: '#6ab4b9', deep: '#172744', foam: '#fff0d9' },
} as const;

export type WaterPalette = keyof typeof WATER_PALETTES;

/**
 * Follow the evaluator's active inputs from the displayed preview target (or
 * the terrain output). The nearest enabled Coast wins; ties use node ID in
 * code-unit order, independent of serialized edge/node ordering.
 */
export function linkedCoastLevel(project: TerrainProject, previewNodeId?: string): number | null {
  const nodes = new Map(project.graph.nodes.map(node => [node.id, node]));
  const target = previewNodeId === undefined
    ? project.graph.nodes.find(node => node.kind === 'output')
    : nodes.get(previewNodeId);
  if (!target) return null;

  const upstream = new Map<string, string[]>();
  for (const edge of project.graph.edges) {
    const consumer = nodes.get(edge.target);
    if (!consumer || !usesInput(edge, consumer)) continue;
    const parents = upstream.get(edge.target) ?? [];
    parents.push(edge.source);
    upstream.set(edge.target, parents);
  }

  const seen = new Set<string>();
  let frontier = [target.id];
  while (frontier.length) {
    const next = new Set<string>();
    for (const id of frontier.sort()) {
      if (seen.has(id)) continue;
      seen.add(id);
      const node = nodes.get(id);
      if (!node) continue;
      if (node.kind === 'coast' && !node.bypassed &&
          typeof node.params.seaLevel === 'number' && Number.isFinite(node.params.seaLevel)) {
        return node.params.seaLevel * project.heightScale;
      }
      for (const parent of upstream.get(id) ?? []) {
        if (!seen.has(parent)) next.add(parent);
      }
    }
    frontier = [...next];
  }
  return null;
}

const cachedRelief = new WeakMap<Float32Array, { min: number; max: number }>();

export function waterHeightRange(field: HeightField | null, project: TerrainProject): {
  min: number; max: number;
} {
  if (!field || !field.height.length) return { min: -100, max: 1000 };
  let range = cachedRelief.get(field.height);
  if (!range) {
    let min = Infinity, max = -Infinity;
    for (const value of field.height) {
      if (!Number.isFinite(value)) continue;
      min = Math.min(min, value);
      max = Math.max(max, value);
    }
    range = Number.isFinite(min) ? { min, max } : { min: -100 / project.heightScale,
      max: 1000 / project.heightScale };
    cachedRelief.set(field.height, range);
  }
  return {
    min: range.min * project.heightScale,
    max: range.max * project.heightScale,
  };
}

/**
 * Keep the terrain-relative authoring range inside the same numeric domain
 * used for saved manual water levels. Pad flat terrain as well as real relief.
 */
export function waterSliderRange(range: { min: number; max: number }): {
  min: number; max: number; step: number;
} {
  const min = normalizeWaterLevelMeters(range.min);
  const max = normalizeWaterLevelMeters(range.max);
  const span = Math.max(25, max - min);
  return {
    min: normalizeWaterLevelMeters(Math.floor((min - span * 0.1) / 10) * 10),
    max: normalizeWaterLevelMeters(Math.ceil((max + span * 0.1) / 10) * 10),
    step: Math.max(0.5, Math.round(span / 600 * 2) / 2),
  };
}

/** Auto follows the coast when present, otherwise wets the lowest 22% of relief. */
export function resolveWaterLevelMeters(
  project: TerrainProject, settings: ViewSettings, field: HeightField | null,
  coastLevel: number | null = linkedCoastLevel(project),
): number {
  if (settings.waterLevelMode === 'manual') return normalizeWaterLevelMeters(settings.waterLevel);
  if (coastLevel !== null) return coastLevel;
  const { min, max } = waterHeightRange(field, project);
  return min + (max - min) * 0.22;
}

/** Keep the waterline fixed in physical meters as exaggeration changes. */
export function waterSceneHeight(levelMeters: number, project: TerrainProject, exaggeration: number): number {
  return levelMeters * TERRAIN_SIZE / Math.max(1, project.worldSize) * exaggeration;
}
