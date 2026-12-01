import type * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { generatePBR, resolveSurface } from '../materials/pbr';
import { createProject } from '../model/presets';
import type { HeightField } from '../model/types';
import { createDisplacedTerrainSampler } from './terrainDisplacement';
import { buildAdaptiveTerrainGeometry, type TerrainMeshPlan, type TerrainSampler } from './terrainMesh';

function fixedPlan(segments: number[], tilesPerSide = 8): TerrainMeshPlan {
  return {
    segments, tilesPerSide, key: segments.join(','), maxSegments: Math.max(...segments),
    vertexCount: segments.reduce((n, s) => n + (s + 1) ** 2, 0),
    triangleCount: segments.reduce((n, s) => n + 2 * s * s, 0),
  };
}

function offsetsFor(plan: TerrainMeshPlan): number[] {
  let offset = 0;
  return plan.segments.map(s => {
    const start = offset;
    offset += (s + 1) ** 2;
    return start;
  });
}

function normalized(x: number, y: number, z: number): [number, number, number] {
  const length = Math.hypot(x, y, z);
  return [x / length, y / length, z / length];
}

function linearResidual(resolution = 65): TerrainSampler {
  return {
    resolution, detailPeriodMeters: 1, height: () => 0, normal: () => [0, 1, 0],
    heightForSpacing: cells => cells < 1 ? u => u : () => 0,
  };
}

/** Compare both emitters at every fine-side sample, including points between
 * coarse vertices. Source-normal shading interpolates detail slopes before
 * normalization; fallback shading interpolates the actual vertex normals. */
function expectContinuousSeams(geometry: THREE.BufferGeometry, plan: TerrainMeshPlan,
  sampler: TerrainSampler) {
  const tiles = plan.tilesPerSide!;
  const offsets = offsetsFor(plan);
  const slopes = geometry.getAttribute('nhDetailSlope');
  const normals = geometry.getAttribute('normal');
  const positions = geometry.getAttribute('position');
  let maxSlopeGap = 0, maxMixedSlope = 0, maxNormalGap = 0;
  let maxPositionGap = 0, maxReconstructedGap = 0, samples = 0;
  type Attribute = typeof positions;
  function edge(first: number, second: number, vertical: boolean) {
    const fine = Math.max(plan.segments[first], plan.segments[second]);
    const mixed = plan.segments[first] !== plan.segments[second];
    const sample = (attribute: Attribute, tile: number, far: boolean, t: number, c: number) => {
      const s = plan.segments[tile], row = s + 1;
      const i = Math.floor(t * s), f = t * s - i;
      const index = (k: number) => offsets[tile] +
        (vertical ? k * row + (far ? s : 0) : (far ? s * row : 0) + k);
      const a = attribute.getComponent(index(i), c);
      const b = attribute.getComponent(index(Math.min(i + 1, s)), c);
      return a * (1 - f) + b * f;
    };
    for (let k = 0; k <= fine; k++) {
      const t = k / fine;
      const a = [0, 1].map(c => sample(slopes, first, true, t, c));
      const b = [0, 1].map(c => sample(slopes, second, false, t, c));
      maxSlopeGap = Math.max(maxSlopeGap, Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]));
      if (mixed) maxMixedSlope = Math.max(maxMixedSlope, ...a.map(Math.abs), ...b.map(Math.abs));
      for (let c = 0; c < 3; c++) {
        maxNormalGap = Math.max(maxNormalGap, Math.abs(
          sample(normals, first, true, t, c) - sample(normals, second, false, t, c)));
        maxPositionGap = Math.max(maxPositionGap, Math.abs(
          sample(positions, first, true, t, c) - sample(positions, second, false, t, c)));
      }
      const u = (first % tiles + (vertical ? 1 : t)) / tiles;
      const v = (Math.floor(first / tiles) + (vertical ? t : 1)) / tiles;
      const [nx, ny, nz] = sampler.normal(u, v);
      const na = normalized(nx - ny * a[0], ny, nz - ny * a[1]);
      const nb = normalized(nx - ny * b[0], ny, nz - ny * b[1]);
      maxReconstructedGap = Math.max(maxReconstructedGap,
        Math.hypot(na[0] - nb[0], na[1] - nb[1], na[2] - nb[2]));
      samples++;
    }
  }
  for (let y = 0; y < tiles; y++) for (let x = 0; x < tiles; x++) {
    const i = y * tiles + x;
    if (x + 1 < tiles) edge(i, i + 1, true);
    if (y + 1 < tiles) edge(i, i + tiles, false);
  }
  expect(samples).toBeGreaterThan(0);
  expect(maxSlopeGap, 'shared detail slopes').toBe(0);
  expect(maxMixedSlope, 'mixed edges use source slopes only').toBe(0);
  expect(maxReconstructedGap, 'reconstructed source normals').toBe(0);
  expect(maxNormalGap, 'fallback vertex normals').toBeLessThan(2e-6);
  expect(maxPositionGap, 'watertight positions').toBeLessThan(2e-6);
  expect(geometry.index!.count).toBe(plan.triangleCount * 3);
}

describe('sub-source detail shading at adaptive LOD junctions', () => {
  it('uses the shared junction distance on both sides of the reported equal-LOD edge', () => {
    const segments = new Array<number>(64).fill(16);
    segments[1] = 8;
    const plan = fixedPlan(segments), sampler = linearResidual();
    const geometry = buildAdaptiveTerrainGeometry(sampler, plan, 100, 100);
    try {
      const offsets = offsetsFor(plan);
      const slopes = geometry.getAttribute('nhDetailSlope');
      const index = (tile: number, x: number, y: number) => offsets[tile] + y * 17 + x;
      // The issue's precise oracle: both sides see a half-strength slope at row 1.
      for (const tile of [9, 10]) {
        const x = tile === 9 ? 16 : 0;
        expect(slopes.getX(index(tile, x, 0))).toBeCloseTo(0, 7);
        expect(slopes.getX(index(tile, x, 1))).toBeCloseTo(0.5, 7);
        expect(slopes.getY(index(tile, x, 1))).toBeCloseTo(0, 7);
        expect(slopes.getX(index(tile, x, 2))).toBeCloseTo(1, 7);
      }
      // Fade into the diagonal tile's interior too, not merely its duplicate edge.
      expect(slopes.getX(index(10, 1, 1))).toBeCloseTo(Math.SQRT2 / 2, 6);
      expect(slopes.getX(index(10, 2, 2))).toBeCloseTo(1, 7);
      // A world boundary is not a mixed edge: retain the one-sided gradient.
      expect(slopes.getX(index(0, 0, 0))).toBeCloseTo(1, 7);
      expectContinuousSeams(geometry, plan, sampler);
    } finally { geometry.dispose(); }
  });

  it('covers every 2x2 arrangement of three densities, with non-flat source normals', () => {
    const height = (u: number, v: number) => 0.1 + 0.1 * u * u + 0.06 * v * v;
    const sampler: TerrainSampler = {
      resolution: 5, detailPeriodMeters: 1, height,
      normal: (u, v) => normalized(-0.2 * u, 1, -0.12 * v),
      heightForSpacing: cells => cells < 1 ? (u, v) => height(u, v) + u + 0.25 * v : height,
    };
    const densities = [2, 4, 8];
    // Includes rotations, diagonal-only neighbours, mixed fine/finer edges,
    // source-density tiles, the minimum segment count and world boundaries.
    for (const a of densities) for (const b of densities)
      for (const c of densities) for (const d of densities) {
        const plan = fixedPlan([a, b, c, d], 2);
        const geometry = buildAdaptiveTerrainGeometry(sampler, plan, 100, 100);
        try { expectContinuousSeams(geometry, plan, sampler); }
        finally { geometry.dispose(); }
      }
  });

  it('keeps real procedural material slopes continuous without erasing detail', () => {
    const n = 65, values = new Float32Array(n * n);
    const field: HeightField = { resolution: n, height: values, wear: values, deposition: values, flow: values };
    const project = createProject();
    project.worldSize = 3200; project.heightScale = 300;
    project.surface = resolveSurface({ detailMeters: 24, detailStrength: 1, biome: 'alpine' });
    const sampler = createDisplacedTerrainSampler(values, generatePBR(field, project), project);
    const segments = new Array<number>(64).fill(8);
    segments[2] = segments[9] = segments[10] = 64;
    const plan = fixedPlan(segments);
    const geometry = buildAdaptiveTerrainGeometry(sampler, plan, project.heightScale, project.worldSize);
    try {
      expectContinuousSeams(geometry, plan, sampler);
      const slopes = geometry.getAttribute('nhDetailSlope');
      const offset = offsetsFor(plan)[9];
      let maxSharedSlope = 0;
      for (let y = 2; y <= 62; y++) {
        const k = offset + y * 65 + 64;
        maxSharedSlope = Math.max(maxSharedSlope, Math.hypot(slopes.getX(k), slopes.getY(k)));
      }
      expect(maxSharedSlope, 'equal-density edge still carries material detail').toBeGreaterThan(1e-6);
    } finally { geometry.dispose(); }
  });
});
