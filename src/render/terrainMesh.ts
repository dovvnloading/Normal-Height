import * as THREE from 'three';
import { TERRAIN_SIZE } from './GroundExtension';

/**
 * A single indexed mesh with independently tessellated terrain tiles.
 * The contour, PBR and raycast systems keep a single Mesh, but triangles
 * are spent where they cover screen pixels instead of uniformly over 8 km.
 */
export const TERRAIN_TILES = 8;
export type MeshQuality = 'balanced' | 'high' | 'ultra';

export interface TerrainMeshPlan {
  readonly segments: readonly number[];
  /** Number of square tiles along one world axis. Defaults to the reference 8. */
  readonly tilesPerSide?: number;
  readonly key: string;
  readonly vertexCount: number;
  readonly triangleCount: number;
  readonly maxSegments: number;
}

export interface TerrainSampler {
  readonly resolution: number;
  /** Smallest authored material period in metres. Enables sub-source refinement. */
  readonly detailPeriodMeters?: number;
  height(u: number, v: number): number;
  normal(u: number, v: number): readonly [number, number, number];
  /**
   * Physical surface slopes (rise over run, unexaggerated) at every source
   * sample, along +x and +z: the same Sobel gradients the vertex normals
   * use. Shading reads them per pixel so detail never depends on the mesh.
   */
  slopes?(): { x: Float32Array; z: Float32Array };
  /**
   * Height prefiltered for mesh vertices `cellsPerVertex` source samples
   * apart (mipmapping for geometry). Below ~1.5 it is `height` itself.
   */
  heightForSpacing?(cellsPerVertex: number): (u: number, v: number) => number;
}

const clamp = (value: number, min = 0, max = 1) =>
  Math.min(max, Math.max(min, value));

const monotoneSlope = (left: number, right: number): number => {
  if (left * right <= 0) return 0;
  return (2 * left * right) / (left + right);
};

/** Monotonic cubic Hermite interpolation. Linear slopes reproduce planes. */
function monotoneCubic(
  p0: number, p1: number, p2: number, p3: number, t: number,
): number {
  const t2 = t * t, t3 = t2 * t;
  const m1 = monotoneSlope(p1 - p0, p2 - p1);
  const m2 = monotoneSlope(p2 - p1, p3 - p2);
  return (2 * t3 - 3 * t2 + 1) * p1 +
    (t3 - 2 * t2 + t) * m1 +
    (-2 * t3 + 3 * t2) * p2 +
    (t3 - t2) * m2;
}

/**
 * Monotone-cubic reconstruction of a square grid over u, v ∈ [0, 1]. Mesh
 * builds call it once per vertex, so it avoids per-call allocation. Cells
 * whose 4×4 stencil lies inside the grid read it directly; border cells
 * extrapolate linearly (at() gives identical values elsewhere).
 */
export function monotoneSurface(height: Float32Array, n: number): (u: number, v: number) => number {
  const inside = (x: number, y: number) => height[y * n + x];
  const at = (x: number, y: number): number => {
    const xx = clamp(x, 0, n - 1);
    const yy = clamp(y, 0, n - 1);
    const base = inside(xx, yy);
    const offsetX = x - xx, offsetY = y - yy;
    const slopeX = xx === 0
      ? inside(1, yy) - base : xx === n - 1
        ? base - inside(n - 2, yy) : 0;
    const slopeY = yy === 0
      ? inside(xx, 1) - base : yy === n - 1
        ? base - inside(xx, n - 2) : 0;
    return base + offsetX * slopeX + offsetY * slopeY;
  };
  // Cells whose 4×4 stencil lies inside the source read it directly; at() is
  // only needed (and gives identical values elsewhere) for border cells.
  const last = n - 1;
  return (u: number, v: number): number => {
    const x = clamp(u) * last, y = clamp(v) * last;
    const ix = Math.min(n - 2, Math.floor(x));
    const iy = Math.min(n - 2, Math.floor(y));
    const tx = x - ix, ty = y - iy;
    let row0: number, row1: number, row2: number, row3: number;
    if (ix >= 1 && iy >= 1 && ix + 2 <= last && iy + 2 <= last) {
      let i = (iy - 1) * n + ix - 1;
      row0 = monotoneCubic(height[i], height[i + 1], height[i + 2], height[i + 3], tx);
      i += n;
      row1 = monotoneCubic(height[i], height[i + 1], height[i + 2], height[i + 3], tx);
      i += n;
      row2 = monotoneCubic(height[i], height[i + 1], height[i + 2], height[i + 3], tx);
      i += n;
      row3 = monotoneCubic(height[i], height[i + 1], height[i + 2], height[i + 3], tx);
    } else {
      row0 = monotoneCubic(
        at(ix - 1, iy - 1), at(ix, iy - 1),
        at(ix + 1, iy - 1), at(ix + 2, iy - 1), tx,
      );
      row1 = monotoneCubic(
        at(ix - 1, iy), at(ix, iy),
        at(ix + 1, iy), at(ix + 2, iy), tx,
      );
      row2 = monotoneCubic(
        at(ix - 1, iy + 1), at(ix, iy + 1),
        at(ix + 1, iy + 1), at(ix + 2, iy + 1), tx,
      );
      row3 = monotoneCubic(
        at(ix - 1, iy + 2), at(ix, iy + 2),
        at(ix + 1, iy + 2), at(ix + 2, iy + 2), tx,
      );
    }
    const value = monotoneCubic(row0, row1, row2, row3, ty);
    const k = iy * n + ix;
    const a = height[k], b = height[k + 1];
    const c = height[k + n], d = height[k + n + 1];
    return clamp(value, Math.min(a, b, c, d), Math.max(a, b, c, d));
  };
}

/**
 * Source-derived geometry and normals, independent of displayed triangle size.
 * Boundary samples use linear extrapolation rather than flattening derivative
 * estimates at x=0/n-1 or y=0/n-1.
 *
 * Geometric interpolation never overshoots its source cell's four corners.
 * This is a preview-only reconstruction and does NOT alter original heights.
 */
export function createTerrainSampler(
  height: Float32Array, n: number, heightScale: number, worldSize: number,
): TerrainSampler {
  if (!Number.isInteger(n) || n < 2 || height.length !== n * n ||
      !Number.isFinite(heightScale) || heightScale <= 0 ||
      !Number.isFinite(worldSize) || worldSize <= 0)
    throw new Error('Terrain preview requires aligned physical height samples.');
  const gradientX = new Float32Array(n * n);
  const gradientY = new Float32Array(n * n);

  const inside = (x: number, y: number) => height[y * n + x];
  const at = (x: number, y: number): number => {
    // Extrapolation preserves the true slope of a planar DEM at tile edges.
    const xx = clamp(x, 0, n - 1);
    const yy = clamp(y, 0, n - 1);
    const base = inside(xx, yy);
    const offsetX = x - xx, offsetY = y - yy;
    const slopeX = xx === 0
      ? inside(1, yy) - base : xx === n - 1
        ? base - inside(n - 2, yy) : 0;
    const slopeY = yy === 0
      ? inside(xx, 1) - base : yy === n - 1
        ? base - inside(xx, n - 2) : 0;
    return base + offsetX * slopeX + offsetY * slopeY;
  };

  // Sobel derivatives reject single-diagonal triangle artifacts while
  // preserving genuine source-height gradients. One source texel of support,
  // with a continuous bilinear reconstruction between source samples.
  // In-range at(x, y) is exactly height[y * n + x], so interior texels read the
  // array directly with the same arithmetic; only the border extrapolates.
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = y * n + x;
    if (x > 0 && y > 0 && x < n - 1 && y < n - 1) {
      gradientX[i] = (
        height[i - n + 1] - height[i - n - 1] +
        2 * (height[i + 1] - height[i - 1]) +
        height[i + n + 1] - height[i + n - 1]
      ) / 8;
      gradientY[i] = (
        height[i + n - 1] - height[i - n - 1] +
        2 * (height[i + n] - height[i - n]) +
        height[i + n + 1] - height[i - n + 1]
      ) / 8;
      continue;
    }
    gradientX[i] = (
      at(x + 1, y - 1) - at(x - 1, y - 1) +
      2 * (at(x + 1, y) - at(x - 1, y)) +
      at(x + 1, y + 1) - at(x - 1, y + 1)
    ) / 8;
    gradientY[i] = (
      at(x - 1, y + 1) - at(x - 1, y - 1) +
      2 * (at(x, y + 1) - at(x, y - 1)) +
      at(x + 1, y + 1) - at(x + 1, y - 1)
    ) / 8;
  }

  const last = n - 1;
  const sampleHeight = monotoneSurface(height, n);
  const physicalGradient = (n - 1) * heightScale / worldSize;
  const normal = (u: number, v: number): readonly [number, number, number] => {
    const x = clamp(u) * last, y = clamp(v) * last;
    const ix = Math.min(n - 2, Math.floor(x));
    const iy = Math.min(n - 2, Math.floor(y));
    const tx = x - ix, ty = y - iy;
    const i = iy * n + ix;
    const gx = (gradientX[i] * (1 - tx) * (1 - ty) +
      gradientX[i + 1] * tx * (1 - ty) +
      gradientX[i + n] * (1 - tx) * ty +
      gradientX[i + n + 1] * tx * ty) * physicalGradient;
    const gz = (gradientY[i] * (1 - tx) * (1 - ty) +
      gradientY[i + 1] * tx * (1 - ty) +
      gradientY[i + n] * (1 - tx) * ty +
      gradientY[i + n + 1] * tx * ty) * physicalGradient;
    const inv = 1 / Math.hypot(gx, 1, gz);
    return [-gx * inv, inv, -gz * inv];
  };
  let physicalSlopes: { x: Float32Array; z: Float32Array } | null = null;
  const slopes = () => {
    if (!physicalSlopes) {
      const x = new Float32Array(n * n), z = new Float32Array(n * n);
      for (let i = 0; i < x.length; i++) {
        x[i] = gradientX[i] * physicalGradient;
        z[i] = gradientY[i] * physicalGradient;
      }
      physicalSlopes = { x, z };
    }
    return physicalSlopes;
  };
  // Prefiltered surfaces for coarse mesh tiles, built lazily per level.
  const levels: Array<(u: number, v: number) => number> = [sampleHeight];
  const heightForSpacing = (cellsPerVertex: number) => {
    const level = cellsPerVertex < 1.5 ? 0
      : Math.min(MAX_PREFILTER_LEVEL, Math.round(Math.log2(cellsPerVertex)));
    return levels[level] ??= monotoneSurface(prefilterHeights(height, n, level), n);
  };
  return { resolution: n, height: sampleHeight, normal, slopes, heightForSpacing };
}

const MAX_PREFILTER_LEVEL = 4;

/**
 * The source low-passed for vertices 2^level samples apart: two separable
 * box passes of radius 2^(level−1) (σ ≈ 0.45–0.6 of the vertex spacing),
 * kept on the source grid so every level shares its coordinates exactly.
 * Point-sampling full detail at coarse vertices aliases it into jagged
 * silhouettes and large LOD pops; the prefiltered surface is what a coarse
 * tile can actually represent, and per-pixel normals carry the detail.
 */
export function prefilterHeights(height: Float32Array, n: number, level: number): Float32Array {
  if (level <= 0 || n < 3) return height;
  const radius = Math.min(2 ** (level - 1), n - 2);
  const width = 2 * radius + 1;
  const padded = new Float64Array(n + 2 * radius);
  // Odd reflection (2·edge − mirror) keeps any linear surface exactly linear
  // at the tile border, matching the sampler's linear extrapolation; a
  // truncated window would pull border heights toward the interior.
  const blurLine = (source: Float32Array, out: Float32Array, start: number, stride: number) => {
    const first = source[start], final = source[start + (n - 1) * stride];
    for (let k = 0; k < n; k++) padded[radius + k] = source[start + k * stride];
    for (let k = 1; k <= radius; k++) {
      padded[radius - k] = 2 * first - source[start + k * stride];
      padded[radius + n - 1 + k] = 2 * final - source[start + (n - 1 - k) * stride];
    }
    let sum = 0;
    for (let k = 0; k < width; k++) sum += padded[k];
    for (let k = 0; k < n; k++) {
      out[start + k * stride] = sum / width;
      if (k + width < padded.length) sum += padded[k + width] - padded[k];
    }
  };
  let current = height;
  for (let pass = 0; pass < 2; pass++) {
    const rows = new Float32Array(n * n), columns = new Float32Array(n * n);
    for (let y = 0; y < n; y++) blurLine(current, rows, y * n, 1);
    for (let x = 0; x < n; x++) blurLine(rows, columns, x, n);
    current = columns;
  }
  return current;
}

// A 512² source no longer forces a 512² mesh at full-tile distance. Base
// geometry is ~256² total samples; only visible camera-near tiles refine.
// This keeps software/iGPU rendering responsive without losing the source
// DEM's fine structure when the camera approaches it.
const baseSegments = (n: number) => n < 256 ? 8 : n < 512 ? 16 : 32;
const vertexCost = (segments: number) => (segments + 1) * (segments + 1);

/**
 * Vertex budget per mesh fidelity. Shading detail comes from per-pixel
 * source normals at any budget; vertices buy silhouettes, close-up relief
 * and shadow shape. Ultra spends ~1.45× its former budget near the camera.
 */
export const MESH_VERTEX_BUDGET: Record<MeshQuality, number> = {
  balanced: 340000,
  high: 680000,
  ultra: 1400000,
};

/**
 * Camera-space size selects per-region density. A deterministic vertex budget
 * prioritizes nearby visible regions. Balancing the target error separately
 * from the memory budget avoids uncontrolled whole-terrain subdivision.
 */
export function planTerrainMesh(
  sampler: TerrainSampler,
  camera: THREE.PerspectiveCamera | THREE.OrthographicCamera,
  viewportHeight: number,
  pixelRatio: number,
  heightScale: number,
  worldSize: number,
  exaggeration: number,
  quality: MeshQuality,
  previous?: TerrainMeshPlan | null,
): TerrainMeshPlan {
  const n = sampler.resolution;
  // A 256-segment tile on the 36 km uplands used to stop at 17.6 m
  // spacing: even maximum zoom could never resolve a 24 m material period.
  // Smaller regions let the same budget go further around the camera.
  const period = sampler.detailPeriodMeters;
  const tiles = period
    ? clamp(2 ** Math.ceil(Math.log2(3.5 * worldSize / (256 * period))), TERRAIN_TILES, 64)
    : TERRAIN_TILES;
  const base = Math.max(2, baseSegments(n) * TERRAIN_TILES / tiles);
  const maximum = period ? 256 : Math.min(256, Math.max(base,
    2 ** Math.ceil(Math.log2(Math.max(1, (n - 1) / tiles))) * 2,
  ));
  const budget = MESH_VERTEX_BUDGET[quality];
  const targetPixelSize = quality === 'ultra' ? 2.1 :
    quality === 'balanced' ? 7 : 4.3;
  // Orthographic top-down views have a uniform pixel-to-world ratio, unlike
  // perspective views where projected tile size changes with depth.
  const orthographic = camera instanceof THREE.OrthographicCamera;
  const focal = orthographic
    ? Math.max(1, viewportHeight * pixelRatio) /
      Math.max(0.001, (camera.top - camera.bottom) / camera.zoom)
    : 0.5 * Math.max(1, viewportHeight * pixelRatio) /
      Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const tileWidth = TERRAIN_SIZE / tiles;
  const terrainScale = TERRAIN_SIZE * heightScale / worldSize;
  const segments = new Array<number>(tiles * tiles).fill(base);
  let vertices = segments.length * vertexCost(base);
  const candidates: Array<{ index: number; desired: number; score: number }> = [];
  camera.updateMatrixWorld();
  const point = new THREE.Vector3();
  const projected = new THREE.Vector3();
  for (let y = 0; y < tiles; y++) for (let x = 0; x < tiles; x++) {
    const u = (x + 0.5) / tiles;
    const v = (y + 0.5) / tiles;
    point.set((u - 0.5) * TERRAIN_SIZE,
      sampler.height(u, v) * terrainScale * exaggeration,
      (v - 0.5) * TERRAIN_SIZE);
    projected.copy(point).project(camera);
    const index = y * tiles + x;
    const withinTile = Math.abs(camera.position.x - point.x) <= tileWidth &&
      Math.abs(camera.position.z - point.z) <= tileWidth;
    const visible = withinTile ||
      (projected.z >= -1 && projected.z <= 1.3 &&
        Math.abs(projected.x) < 1.55 && Math.abs(projected.y) < 1.55);
    if (!visible) continue;
    const distance = Math.max(0.03, camera.position.distanceTo(point));
    const tilePixels = orthographic ? focal * tileWidth : (focal * tileWidth) / distance;
    const ideal = tilePixels / targetPixelSize;
    let desired = base;
    while (desired < maximum && desired < ideal) desired *= 2;
    // Hysteresis keeps a tile's resolution until the footprint has changed
    // meaningfully. Otherwise a camera hovering near a power-of-two boundary
    // repeatedly allocates/reuploads both the terrain and its ground apron.
    // Re-planning at a fixed camera remains deterministic without a previous.
    const old = previous?.segments.length === segments.length && previous.key.startsWith(`${quality}:`)
      ? previous.segments[index] : undefined;
    if (old && old > base) {
      if (desired < old && ideal >= old * 0.65)
        desired = old;
      else if (desired > old && ideal < old * 1.25)
        desired = old;
    } else if (old === base && desired > base && ideal < base * 1.25) {
      desired = base;
    }
    if (desired > base) candidates.push({ index, desired, score: tilePixels });
  }
  candidates.sort((a, b) => b.score - a.score || a.index - b.index);
  for (const candidate of candidates) {
    let next = segments[candidate.index] * 2;
    while (next <= candidate.desired) {
      const cost = vertexCost(next) - vertexCost(segments[candidate.index]);
      if (vertices + cost > budget) break;
      vertices += cost;
      segments[candidate.index] = next;
      next *= 2;
    }
  }
  const triangleCount = segments.reduce((total, value) => total + 2 * value * value, 0);
  return {
    segments,
    tilesPerSide: tiles,
    key: `${quality}:${tiles}:${segments.join(',')}`,
    vertexCount: vertices,
    triangleCount,
    maxSegments: Math.max(...segments),
  };
}

/**
 * Diagnostic-only uniform 512-by-512-equivalent reference mesh.
 * Each of 8×8 tiles uses 64 segments: 512 cells across the complete tile.
 * Uses the *same* physical sampler and normals as adaptive mode so the
 * performance comparison isolates topology allocation, not shader changes.
 * Selected only by the explicit ?meshBenchmark=uniform512 URL parameter.
 */
export function planUniform512Reference(): TerrainMeshPlan {
  const segments = new Array<number>(TERRAIN_TILES * TERRAIN_TILES).fill(64);
  const vertexCount = segments.length * vertexCost(64);
  return {
    segments,
    key: 'benchmark:uniform512',
    vertexCount,
    triangleCount: segments.length * 2 * 64 * 64,
    maxSegments: 64,
  };
}

export interface TerrainMeshGeometry extends THREE.BufferGeometry {
  userData: {
    nhPerimeterIndices?: number[];
    nhMeshPlanKey?: string;
    [key: string]: unknown;
  };
}

/** Drive a resumable build to completion in one call. */
export function runToCompletion<T>(steps: Iterator<unknown, T, undefined>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

export type BudgetedStep<T> = { done: true; value: T } | { done: false };

/**
 * Advance a resumable build until it finishes or this frame's CPU budget is
 * spent. At least one step always runs, so a build can never stall forever.
 */
export function advanceWithinBudget<T>(
  steps: Iterator<unknown, T, undefined>,
  budgetMs: number,
  now: () => number = () => performance.now(),
): BudgetedStep<T> {
  const started = now();
  do {
    const step = steps.next();
    if (step.done) return { done: true, value: step.value };
  } while (now() - started < budgetMs);
  return { done: false };
}

/** Smoothstep weight of a stitched edge's correction into a tile interior. */
const transitionFade = (distance: number, segments: number) => {
  const influence = 1 - clamp(distance / Math.max(3, Math.round(segments / 24)));
  return influence * influence * (3 - 2 * influence);
};

/**
 * Stitch a finer tile boundary to its coarser neighbour's exact edge *line*.
 * The correction fades into the first few interior rows, eliminating cracks
 * and sharp boundary steps without flattening the underlying DEM.
 */
export function buildAdaptiveTerrainGeometry(
  sampler: TerrainSampler,
  plan: TerrainMeshPlan,
  heightScale: number,
  worldSize: number,
): THREE.BufferGeometry {
  return runToCompletion(adaptiveTerrainGeometrySteps(sampler, plan, heightScale, worldSize));
}

/**
 * The same build as buildAdaptiveTerrainGeometry, resumable after every
 * tessellated row. A camera-driven LOD refresh is spread over several frames
 * (see advanceWithinBudget) instead of blocking one frame for 50–120 ms at
 * Ultra; the finished geometry is identical to a synchronous build.
 */
export function* adaptiveTerrainGeometrySteps(
  sampler: TerrainSampler,
  plan: TerrainMeshPlan,
  heightScale: number,
  worldSize: number,
): Generator<void, THREE.BufferGeometry, undefined> {
  const tiles = plan.tilesPerSide ?? TERRAIN_TILES;
  if (plan.segments.length !== tiles * tiles)
    throw new Error('Adaptive terrain plan must cover all tiles.');
  const positions = new Float32Array(plan.vertexCount * 3);
  const normals = new Float32Array(plan.vertexCount * 3);
  const detailSlopes = new Float32Array(plan.vertexCount * 2);
  const uvs = new Float32Array(plan.vertexCount * 2);
  const colors = new Float32Array(plan.vertexCount * 3);
  const indices = new Uint32Array(plan.triangleCount * 3);
  const offsets = new Uint32Array(plan.segments.length);
  let vertex = 0, triangle = 0;
  const heightFactor = TERRAIN_SIZE * heightScale / worldSize;
  const tileAt = (x: number, y: number) =>
    plan.segments[y * tiles + x];
  // Each tile samples the source prefiltered to its own vertex spacing, so a
  // coarse tile is the smooth surface it can represent instead of aliased
  // point samples of full detail.
  const surfaces = new Map<number, (u: number, v: number) => number>();
  const surfaceFor = (segments: number) => {
    let surface = surfaces.get(segments);
    if (!surface) {
      surface = sampler.heightForSpacing?.(
        (sampler.resolution - 1) / (tiles * segments)) ?? sampler.height;
      surfaces.set(segments, surface);
    }
    return surface;
  };
  // Watertight stitching: every vertex shared between tiles is computed from
  // the shared feature alone, so both tiles produce it identically.
  // Tile corners (shared by up to four tiles) take the coarsest touching
  // tile's surface; edge vertices lie on the coarser side's edge line.
  const cornerHeight = (cx: number, cy: number): number => {
    let coarsest = Infinity;
    for (let y = cy - 1; y <= cy; y++) for (let x = cx - 1; x <= cx; x++)
      if (x >= 0 && y >= 0 && x < tiles && y < tiles)
        coarsest = Math.min(coarsest, tileAt(x, y));
    return surfaceFor(coarsest)(cx / tiles, cy / tiles);
  };
  /** The edge as its `lowSegments`-segment side draws it: linear between vertices. */
  const lockedEdge = (u: number, v: number, lowSegments: number,
    origin: number, fixed: number, vertical: boolean): number => {
    const t = clamp((vertical ? v : u) * tiles - origin);
    const step = Math.min(lowSegments - 1, Math.floor(t * lowSegments));
    const f = t * lowSegments - step;
    const coarse = surfaceFor(lowSegments);
    const point = (k: number) => {
      if (k === 0) return vertical ? cornerHeight(fixed, origin) : cornerHeight(origin, fixed);
      if (k === lowSegments)
        return vertical ? cornerHeight(fixed, origin + 1) : cornerHeight(origin + 1, fixed);
      const p = (origin + k / lowSegments) / tiles;
      return vertical ? coarse(fixed / tiles, p) : coarse(p, fixed / tiles);
    };
    return point(step) * (1 - f) + point(step + 1) * f;
  };
  const lockedNormal = (u: number, v: number, lowSegments: number,
    origin: number, fixed: number, vertical: boolean): readonly [number, number, number] => {
    const t = clamp((vertical ? v : u) * tiles - origin);
    const step = Math.min(lowSegments - 1, Math.floor(t * lowSegments));
    const f = t * lowSegments - step;
    const p0 = (origin + step / lowSegments) / tiles;
    const p1 = (origin + (step + 1) / lowSegments) / tiles;
    const a = vertical
      ? sampler.normal(fixed / tiles, p0)
      : sampler.normal(p0, fixed / tiles);
    const b = vertical
      ? sampler.normal(fixed / tiles, p1)
      : sampler.normal(p1, fixed / tiles);
    // Deliberately *not* normalized: GPU interpolation must exactly match the
    // coarser tile's linearly interpolated vertex normals along the same edge.
    return [
      a[0] * (1 - f) + b[0] * f,
      a[1] * (1 - f) + b[1] * f,
      a[2] * (1 - f) + b[2] * f,
    ];
  };
  const transitionNormal = (
    normal: readonly [number, number, number],
    edgeU: number, edgeV: number, neighbourSegments: number,
    origin: number, fixed: number, vertical: boolean, amount: number,
  ): readonly [number, number, number] => {
    const coarse = lockedNormal(edgeU, edgeV, neighbourSegments, origin, fixed, vertical);
    const actual = sampler.normal(edgeU, edgeV);
    return [
      normal[0] + (coarse[0] - actual[0]) * amount,
      normal[1] + (coarse[1] - actual[1]) * amount,
      normal[2] + (coarse[2] - actual[2]) * amount,
    ];
  };
  // One row of one tile. Kept as a plain function (not generator code) so the
  // per-vertex loop optimizes exactly as before; the generator only yields.
  const writeRow = (tx: number, ty: number, s: number, iy: number) => {
    const fade = (distance: number) => transitionFade(distance, s);
    const surface = surfaceFor(s);
    for (let ix = 0; ix <= s; ix++) {
      const u = (tx + ix / s) / tiles;
      const v = (ty + iy / s) / tiles;
      const onLeft = ix === 0, onRight = ix === s, onTop = iy === 0, onBottom = iy === s;
      let h: number;
      let shadingNormal = sampler.normal(u, v);
      if ((onLeft || onRight) && (onTop || onBottom)) {
        h = cornerHeight(onLeft ? tx : tx + 1, onTop ? ty : ty + 1);
      } else if (onLeft || onRight) {
        const nx = onLeft ? tx - 1 : tx + 1, fixed = onLeft ? tx : tx + 1;
        const other = nx >= 0 && nx < tiles ? tileAt(nx, ty) : s;
        h = other < s ? lockedEdge(fixed / tiles, v, other, ty, fixed, true) : surface(u, v);
      } else if (onTop || onBottom) {
        const ny = onTop ? ty - 1 : ty + 1, fixed = onTop ? ty : ty + 1;
        const other = ny >= 0 && ny < tiles ? tileAt(tx, ny) : s;
        h = other < s ? lockedEdge(u, fixed / tiles, other, tx, fixed, false) : surface(u, v);
      } else {
        h = surface(u, v);
      }
      // Interior vertices fade from their own surface toward each coarser
      // neighbour's edge line; boundary vertices were set exactly above.
      const interior = !onLeft && !onRight && !onTop && !onBottom;
      if (tx > 0 && tileAt(tx - 1, ty) < s && ix < Math.max(3, s / 24)) {
        const edgeU = tx / tiles;
        const amount = fade(ix);
        if (interior) h += (lockedEdge(edgeU, v, tileAt(tx - 1, ty), ty, tx, true) -
          surface(edgeU, v)) * amount;
        shadingNormal = transitionNormal(shadingNormal, edgeU, v, tileAt(tx - 1, ty), ty, tx, true, amount);
      }
      if (tx + 1 < tiles && tileAt(tx + 1, ty) < s &&
          s - ix < Math.max(3, s / 24)) {
        const edgeU = (tx + 1) / tiles;
        const amount = fade(s - ix);
        if (interior) h += (lockedEdge(edgeU, v, tileAt(tx + 1, ty), ty, tx + 1, true) -
          surface(edgeU, v)) * amount;
        shadingNormal = transitionNormal(shadingNormal, edgeU, v, tileAt(tx + 1, ty), ty, tx + 1, true, amount);
      }
      if (ty > 0 && tileAt(tx, ty - 1) < s && iy < Math.max(3, s / 24)) {
        const edgeV = ty / tiles;
        const amount = fade(iy);
        if (interior) h += (lockedEdge(u, edgeV, tileAt(tx, ty - 1), tx, ty, false) -
          surface(u, edgeV)) * amount;
        shadingNormal = transitionNormal(shadingNormal, u, edgeV, tileAt(tx, ty - 1), tx, ty, false, amount);
      }
      if (ty + 1 < tiles && tileAt(tx, ty + 1) < s &&
          s - iy < Math.max(3, s / 24)) {
        const edgeV = (ty + 1) / tiles;
        const amount = fade(s - iy);
        if (interior) h += (lockedEdge(u, edgeV, tileAt(tx, ty + 1), tx, ty + 1, false) -
          surface(u, edgeV)) * amount;
        shadingNormal = transitionNormal(shadingNormal, u, edgeV, tileAt(tx, ty + 1), tx, ty + 1, false, amount);
      }
      const i = vertex * 3, j = vertex * 2;
      positions[i] = (u - 0.5) * TERRAIN_SIZE;
      positions[i + 1] = h * heightFactor;
      positions[i + 2] = (v - 0.5) * TERRAIN_SIZE;
      normals[i] = shadingNormal[0];
      normals[i + 1] = shadingNormal[1];
      normals[i + 2] = shadingNormal[2];
      uvs[j] = u; uvs[j + 1] = 1 - v;
      vertex++;
    }
  };
  // Shading already has the DEM and baked relief slopes per pixel. Only the
  // difference introduced by the new sub-source samples belongs in this
  // vertex attribute. Sample a one-vertex halo so equal LODs agree on edges.
  function* writeDetailSlopes(tx: number, ty: number, s: number, start: number) {
    const across = s * tiles;
    if (!sampler.detailPeriodMeters || across <= sampler.resolution - 1) return;
    const surface = surfaceFor(s);
    const stride = s + 3;
    const residual = new Float32Array(stride * stride);
    for (let y = -1; y <= s + 1; y++) {
      for (let x = -1; x <= s + 1; x++) {
        const u = clamp((tx * s + x) / across), v = clamp((ty * s + y) / across);
        residual[(y + 1) * stride + x + 1] = (surface(u, v) - sampler.height(u, v)) * heightScale;
      }
      yield;
    }
    const spacing = worldSize / across;
    const left = tx > 0 && tileAt(tx - 1, ty) !== s;
    const right = tx < tiles - 1 && tileAt(tx + 1, ty) !== s;
    const top = ty > 0 && tileAt(tx, ty - 1) !== s;
    const bottom = ty < tiles - 1 && tileAt(tx, ty + 1) !== s;
    // A mixed edge outside this tile can meet it at a corner. If neither
    // incident edge is mixed, the diagonal tile alone determines whether
    // that corner touches a mixed edge. Otherwise the local edge already
    // supplies the nearest distance. At the world boundary there is no
    // imaginary neighbour.
    const topLeft = !left && !top && tx > 0 && ty > 0 && tileAt(tx - 1, ty - 1) !== s;
    const topRight = !right && !top && tx < tiles - 1 && ty > 0 && tileAt(tx + 1, ty - 1) !== s;
    const bottomLeft = !left && !bottom && tx > 0 && ty < tiles - 1 && tileAt(tx - 1, ty + 1) !== s;
    const bottomRight = !right && !bottom && tx < tiles - 1 && ty < tiles - 1 &&
      tileAt(tx + 1, ty + 1) !== s;
    const hasJunction = topLeft || topRight || bottomLeft || bottomRight;
    for (let y = 0; y <= s; y++) {
      const rowEdge = Math.min(2, top ? y : 2, bottom ? s - y : 2);
      for (let x = 0; x <= s; x++) {
        // Distance to the union of mixed edges, capped at two vertex
        // spacings. On an equal-LOD boundary both emitters use the same
        // lattice stencil and distance, including at a mixed junction.
        let edge = Math.min(rowEdge, left ? x : 2, right ? s - x : 2);
        if (hasJunction && edge > 0) {
          if (topLeft && x < 2 && y < 2) edge = Math.min(edge, Math.hypot(x, y));
          if (topRight && s - x < 2 && y < 2) edge = Math.min(edge, Math.hypot(s - x, y));
          if (bottomLeft && x < 2 && s - y < 2) edge = Math.min(edge, Math.hypot(x, s - y));
          if (bottomRight && s - x < 2 && s - y < 2) edge = Math.min(edge, Math.hypot(s - x, s - y));
        }
        const gain = edge * 0.5 / spacing;
        const i = (y + 1) * stride + x + 1, k = start + y * (s + 1) + x;
        const spanX = (tx * s + x === 0 || tx * s + x === across) ? 1 : 2;
        const spanZ = (ty * s + y === 0 || ty * s + y === across) ? 1 : 2;
        const gx = detailSlopes[k * 2] = (residual[i + 1] - residual[i - 1]) * gain / spanX;
        const gz = detailSlopes[k * 2 + 1] = (residual[i + stride] - residual[i - stride]) * gain / spanZ;
        if (gx || gz) {
          // The meadow and fallback vertex lighting read this normal directly.
          const ny = normals[k * 3 + 1];
          const nx = normals[k * 3] - ny * gx, nz = normals[k * 3 + 2] - ny * gz;
          const inv = 1 / Math.hypot(nx, ny, nz);
          normals[k * 3] = nx * inv; normals[k * 3 + 1] = ny * inv; normals[k * 3 + 2] = nz * inv;
        }
      }
      yield;
    }
  }
  const writeIndices = (start: number, s: number) => {
    const row = s + 1;
    for (let y = 0; y < s; y++) for (let x = 0; x < s; x++) {
      const a = start + y * row + x, b = a + 1;
      const c = a + row, d = c + 1;
      indices[triangle++] = a; indices[triangle++] = c; indices[triangle++] = b;
      indices[triangle++] = b; indices[triangle++] = c; indices[triangle++] = d;
    }
  };
  for (let ty = 0; ty < tiles; ty++) for (let tx = 0; tx < tiles; tx++) {
    const tile = ty * tiles + tx;
    const s = plan.segments[tile];
    if (!Number.isInteger(s) || s < 2 || s > 256 || (s & (s - 1)))
      throw new Error('Adaptive terrain segments must be powers of two within bounds.');
    offsets[tile] = vertex;
    for (let iy = 0; iy <= s; iy++) {
      writeRow(tx, ty, s, iy);
      yield;
    }
    yield* writeDetailSlopes(tx, ty, s, offsets[tile]);
    writeIndices(offsets[tile], s);
    yield;
  }
  const perimeter: number[] = [];
  // Counter-clockwise in XZ when viewed from above; never duplicate corners.
  for (let tx = 0; tx < tiles; tx++) {
    const tile = tx, s = plan.segments[tile], offset = offsets[tile];
    for (let x = 0; x < s; x++) perimeter.push(offset + x);
  }
  for (let ty = 0; ty < tiles; ty++) {
    const tile = ty * tiles + tiles - 1;
    const s = plan.segments[tile], offset = offsets[tile];
    for (let y = 0; y < s; y++) perimeter.push(offset + y * (s + 1) + s);
  }
  for (let tx = tiles - 1; tx >= 0; tx--) {
    const tile = (tiles - 1) * tiles + tx;
    const s = plan.segments[tile], offset = offsets[tile];
    for (let x = s; x > 0; x--) perimeter.push(offset + s * (s + 1) + x);
  }
  for (let ty = tiles - 1; ty >= 0; ty--) {
    const tile = ty * tiles;
    const s = plan.segments[tile], offset = offsets[tile];
    for (let y = s; y > 0; y--) perimeter.push(offset + y * (s + 1));
  }
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('nhDetailSlope', new THREE.BufferAttribute(detailSlopes, 2));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.userData.nhPerimeterIndices = perimeter;
  geometry.userData.nhMeshPlanKey = plan.key;
  geometry.computeBoundingSphere();
  return geometry;
}
