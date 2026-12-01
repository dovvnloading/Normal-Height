import { MAX_PROJECT_RASTER_BYTES, parseHeightRaster, rasterBytes } from './heightRaster';
import { parseMaterialPaint } from '../materials/materialPaint';
import { parsePaintLayers } from '../materials/paintLayers';
import { serializeProjectFile } from './projectStorage';
import {
  GRAPH_LIMIT_ERROR,
  MAX_GRAPH_NODES,
  MAX_GRAPH_EDGES,
  inputHandle,
  outputHandle,
  supportsOutput,
  validGraphIdentifier,
  validateGraph,
} from './graph';
import { MAX_SPLINE_POINTS, validSplinePoint } from './splines';
import { GRAPH_POSITION_ERROR, validGraphPosition } from './graphPosition';
import { resolveSurface, SPLAT_LAYERS, SURFACE_LIMITS } from '../materials/pbr';
import { NODE_DEFINITIONS, createNode } from './registry';
import { resolveStudioSettings, STUDIO_PARAMS, validateStudioParams } from './noiseStudio';
import { validateWorldDefinition } from './world';
import type { WorldDefinition } from './world';
import type { NodeKind, TerrainProject, TerrainNode, TerrainEdge, ParamValue } from './types';

export const STORAGE_KEY = 'normal-height.project.v1';
const finite = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max;
export function parseProject(raw: unknown): TerrainProject {
  if (!raw || typeof raw !== 'object')
    throw new Error('This file does not contain a terrain project.');
  const p = raw as Record<string, unknown>;
  if (p.version !== 1 && p.version !== 2)
    throw new Error(
      'This project version is not supported. Expected Normal Height v1 or World v2.',
    );
  if (p.version === 2) {
    const worldError = validateWorldDefinition(p.world);
    if (worldError) throw new Error(worldError);
  } else if (p.world !== undefined) {
    throw new Error('World settings require an explicitly versioned World v2 project.');
  }
  const g = p.graph as { nodes: unknown[]; edges: unknown[] } | undefined;
  if (
    !g ||
    !Array.isArray(g.nodes) ||
    !Array.isArray(g.edges) ||
    g.nodes.length > MAX_GRAPH_NODES ||
    g.edges.length > MAX_GRAPH_EDGES
  )
    throw new Error('The project graph is missing or invalid. ' + GRAPH_LIMIT_ERROR);
  let remainingRasterBytes = MAX_PROJECT_RASTER_BYTES;
  const ids = new Set<string>();
  const nodes: TerrainNode[] = g.nodes.map((rawNode) => {
    if (!rawNode || typeof rawNode !== 'object') throw new Error('A node is not valid.');
    const n = rawNode as Record<string, unknown>;
    const kind = n.kind as NodeKind;
    if (!Object.hasOwn(NODE_DEFINITIONS, kind) || !validGraphIdentifier(n.id) || ids.has(n.id))
      throw new Error('The project contains an unknown node or duplicate identifier.');
    ids.add(n.id);
    const pos = n.position;
    if (!validGraphPosition(pos)) throw new Error(GRAPH_POSITION_ERROR);
    const clean = createNode(kind, pos, n.id);
    clean.label = typeof n.label === 'string' ? n.label.slice(0, 100) : clean.label;
    const params =
      n.params && typeof n.params === 'object' ? (n.params as Record<string, unknown>) : {};
    const studio = kind === 'noise' && params.noiseModel === 'v3';
    const definitions = studio
      ? [
          ...new Map(
            [...NODE_DEFINITIONS[kind].params, ...STUDIO_PARAMS].map((d) => [d.key, d]),
          ).values(),
        ]
      : NODE_DEFINITIONS[kind].params;
    if (studio) validateStudioParams(params);
    for (const def of definitions) {
      const value = params[def.key];
      if (value === undefined) continue;
      if (def.type === 'range' || def.type === 'number') {
        if (!finite(value, def.min ?? -1e9, def.max ?? 1e9))
          throw new Error(`Invalid ${def.label} on ${clean.label}.`);
        clean.params[def.key] = value;
      } else if (def.type === 'toggle') {
        if (typeof value !== 'boolean') throw new Error(`Invalid ${def.label}.`);
        clean.params[def.key] = value;
      } else if (def.type === 'select') {
        if (!def.options?.some((o) => o.value === value)) throw new Error(`Unknown ${def.label}.`);
        clean.params[def.key] = value as ParamValue;
      } else if (typeof value === 'string') clean.params[def.key] = value.slice(0, 4000);
    }
    // Missing version means an older procedural noise node. Preserve its
    // exact seeded appearance instead of silently opting it into new math.
    if (kind === 'noise' && params.noiseModel === undefined) clean.params.noiseModel = 'legacy';
    // Preserve the original Terrain workspace for older saved masks,
    // including height masks that may later be switched to slope mode.
    if (kind === 'mask' && params.terrainSlopeStencil === undefined)
      clean.params.terrainSlopeStencil = 'legacy';
    if (studio) Object.assign(clean.params, resolveStudioSettings(clean.params));
    if (kind === 'heightImport' && n.raster !== undefined) {
      clean.raster = parseHeightRaster(n.raster, remainingRasterBytes);
      remainingRasterBytes -= rasterBytes(clean.raster);
    }
    if (kind === 'spline') {
      if (
        !Array.isArray(n.path) ||
        n.path.length < 2 ||
        n.path.length > MAX_SPLINE_POINTS ||
        !n.path.every(validSplinePoint)
      )
        throw new Error('Spline paths must contain 2–24 points inside the terrain tile.');
      clean.path = n.path.map((p) => ({ x: p.x, y: p.y }));
    }
    if (typeof n.parentId === 'string') clean.parentId = n.parentId;
    if (typeof n.bypassed === 'boolean') clean.bypassed = n.bypassed;
    if (finite(n.width, 100, 10000)) clean.width = n.width;
    if (finite(n.height, 60, 10000)) clean.height = n.height;
    return clean;
  });
  const nodesById = new Map(nodes.map((node) => [node.id, node]));
  const edgeIds = new Set<string>();
  const edges: TerrainEdge[] = g.edges.map((rawEdge) => {
    const e = rawEdge as TerrainEdge;
    if (
      !e ||
      !validGraphIdentifier(e.id) ||
      edgeIds.has(e.id) ||
      !ids.has(e.source) ||
      !ids.has(e.target)
    )
      throw new Error('The project contains an invalid connection.');
    edgeIds.add(e.id);
    const source = nodesById.get(e.source)!;
    const target = nodesById.get(e.target)!;
    const sh = outputHandle(e);
    const th = inputHandle(e, target);
    if (
      !supportsOutput(source, sh) ||
      !NODE_DEFINITIONS[target.kind].inputs.some((p) => p.id === th)
    )
      throw new Error('A connection uses an unknown input or output.');
    return { id: e.id, source: e.source, target: e.target, sourceHandle: sh, targetHandle: th };
  });
  const graph = { nodes, edges };
  const graphError = validateGraph(graph);
  if (graphError) throw new Error(graphError);
  if (
    !finite(p.seed, 0, 2147483647) ||
    !finite(p.worldSize, 100, 100000) ||
    !finite(p.heightScale, 10, 20000) ||
    !finite(p.resolution, 64, 2048)
  )
    throw new Error('Project scale, seed, or resolution is invalid.');
  let surface: TerrainProject['surface'];
  if (p.surface !== undefined) {
    if (!p.surface || typeof p.surface !== 'object' || Array.isArray(p.surface))
      throw new Error('Invalid PBR surface settings.');
    const rawSurface = p.surface as Record<string, unknown>;
    if (rawSurface.modelVersion !== undefined && rawSurface.modelVersion !== 4)
      throw new Error(
        'Unsupported PBR material model version. This build supports surface model 4.',
      );
    const biome = rawSurface.biome;
    if (
      biome !== undefined &&
      (typeof biome !== 'string' || !['alpine', 'arid', 'volcanic'].includes(biome))
    )
      throw new Error('Unknown PBR biome.');
    const clean = resolveSurface();
    if (biome !== undefined) clean.biome = biome as typeof clean.biome;
    for (const key of Object.keys(SURFACE_LIMITS) as (keyof typeof SURFACE_LIMITS)[]) {
      const value = rawSurface[key];
      if (value !== undefined) {
        const [min, max] = SURFACE_LIMITS[key];
        if (!finite(value, min, max)) throw new Error('Invalid PBR ' + key + '.');
        clean[key] = value;
      }
    }
    if (rawSurface.layerColors !== undefined) {
      const colors = rawSurface.layerColors;
      if (!colors || typeof colors !== 'object' || Array.isArray(colors))
        throw new Error('Invalid material layer colors.');
      const validated: NonNullable<typeof clean.layerColors> = {};
      for (const layer of SPLAT_LAYERS) {
        const color = (colors as Record<string, unknown>)[layer];
        if (color === undefined) continue;
        if (typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color))
          throw new Error('Invalid material layer color.');
        validated[layer] = color.toLowerCase();
      }
      clean.layerColors = validated;
    }
    surface = clean;
  }
  return {
    version: p.version,
    ...(p.version === 2 ? { world: structuredClone(p.world as WorldDefinition) } : {}),
    name: typeof p.name === 'string' ? p.name.slice(0, 100) : 'Untitled terrain',
    seed: Math.floor(p.seed),
    resolution: Math.floor(p.resolution),
    worldSize: p.worldSize,
    heightScale: p.heightScale,
    presetId: typeof p.presetId === 'string' ? p.presetId : 'custom',
    ...(surface ? { surface } : {}),
    ...(p.materialPaint !== undefined
      ? { materialPaint: parseMaterialPaint(p.materialPaint) }
      : {}),
    ...(p.paintLayers !== undefined ? { paintLayers: parsePaintLayers(p.paintLayers) } : {}),
    graph,
  };
}
export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
export function saveProject(project: TerrainProject) {
  downloadBlob(
    new Blob([serializeProjectFile({ ...project, surface: resolveSurface(project.surface) })], {
      type: 'application/json',
    }),
    `${slug(project.name)}.nhterrain.json`,
  );
}
export const slug = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'terrain';
