import { describe, expect, it } from 'vitest';
import { createHillslopeWorkspace, relaxLayeredHillslope } from './hillslope';

function stair(n: number): Float32Array {
  const values = new Float32Array(n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++)
    values[y * n + x] = x < n / 2 ? 0.92 : 0.12;
  return values;
}

const sum = (data: Float32Array): number =>
  data.reduce((total, value) => total + value, 0);

describe('layered, conservative hillslope relaxation', () => {
  it('cannot move fully resistant bedrock when the terrain has no mobile cover', () => {
    const n = 16, original = stair(n), height = original.slice();
    const mobile = new Float32Array(n * n), bedrock = height.slice();
    const work = createHillslopeWorkspace(n * n);
    for (let i = 0; i < 8; i++)
      relaxLayeredHillslope(height, mobile, bedrock, n,
        0.02, 0.2, 0, -0.5, undefined, work);
    expect(height).toEqual(original);
    expect(mobile.every(value => value === 0)).toBe(true);
    expect(bedrock).toEqual(original);
  });

  it('redistributes loose sediment without destroying resistant underlying rock', () => {
    const n = 16, original = stair(n), height = original.slice();
    const mobile = new Float32Array(n * n).fill(0.25);
    const bedrock = height.map((value) => value - 0.25);
    const before = sum(height), rockBefore = bedrock.slice();
    relaxLayeredHillslope(height, mobile, bedrock, n,
      0.02, 0.2, 0, -0.5, undefined, createHillslopeWorkspace(n * n));
    expect(height).not.toEqual(original);
    expect(bedrock).toEqual(rockBefore);
    expect(Math.abs(sum(height) - before)).toBeLessThan(2e-5);
    for (let i = 0; i < height.length; i++) {
      expect(mobile[i]).toBeGreaterThanOrEqual(0);
      expect(Math.abs(height[i] - (mobile[i] + bedrock[i]))).toBeLessThan(1e-7);
    }
  });

  it('weathers softer rock but conserves the solid material and respects zero masks', () => {
    const n = 16, original = stair(n), height = original.slice();
    const mobile = new Float32Array(n * n), bedrock = height.slice();
    const before = sum(height);
    const workspace = createHillslopeWorkspace(n * n);
    const blocked = new Float32Array(n * n);
    relaxLayeredHillslope(height, mobile, bedrock, n,
      0.02, 0.2, 0.7, -0.5, blocked, workspace);
    expect(height).toEqual(original);
    relaxLayeredHillslope(height, mobile, bedrock, n,
      0.02, 0.2, 0.7, -0.5, undefined, workspace);
    expect(height).not.toEqual(original);
    expect(Math.abs(sum(height) - before)).toBeLessThan(2e-5);
    expect(mobile.some(v => v > 0)).toBe(true);
  });

  it('caps extreme hillslope strength to avoid reversing the local terrain gradient', () => {
    const n = 9, height = new Float32Array(n * n).fill(0.12);
    const center = 4 * n + 4;
    height[center] = 0.92;
    const initial = height.slice(), before = sum(height);
    const mobile = new Float32Array(n * n).fill(2);
    const bedrock = height.map(v => v - 2);
    relaxLayeredHillslope(height, mobile, bedrock, n,
      0, 9, 1, -10, undefined, createHillslopeWorkspace(n * n));
    expect(height[center]).toBeGreaterThan(Math.max(
      height[center - 1], height[center + 1],
      height[center - n], height[center + n],
    ));
    expect(height[center]).toBeLessThan(initial[center]);
    expect(Math.abs(sum(height) - before)).toBeLessThan(2e-5);
  });

  it('remains unchanged on a planar slope below repose, even with loose soil', () => {
    const n = 16, height = new Float32Array(n * n);
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++)
      height[y * n + x] = 0.3 + 0.001 * (x + y);
    const original = height.slice();
    const mobile = new Float32Array(n * n).fill(0.1);
    const bedrock = height.map(value => value - 0.1);
    relaxLayeredHillslope(height, mobile, bedrock, n,
      0.01, 0.5, 1, -1, undefined, createHillslopeWorkspace(n * n));
    expect(height).toEqual(original);
  });

  it('weathers bedrock during zero-net through-flow in every cardinal direction', () => {
    const n = 3;
    for (const vertical of [false, true]) for (const reversed of [false, true]) {
      const column = (i: number) => {
        const axis = vertical ? Math.floor(i / n) : i % n;
        return reversed ? n - 1 - axis : axis;
      };
      const height = Float32Array.from({ length: n * n }, (_, i) => 1 - column(i) * 0.5);
      const mobile = new Float32Array(n * n), bedrock = height.slice();
      const before = sum(height);
      relaxLayeredHillslope(height, mobile, bedrock, n,
        0, 0.1, 1, -1, undefined, createHillslopeWorkspace(n * n));
      for (let i = 0; i < height.length; i++) {
        const c = column(i);
        expect(height[i]).toBeCloseTo([0.95, 0.5, 0.05][c], 6);
        expect(bedrock[i]).toBeCloseTo([0.95, 0.45, 0][c], 6);
        expect(mobile[i]).toBeCloseTo([0, 0.05, 0.05][c], 6);
      }
      expect(sum(mobile)).toBeCloseTo(0.30, 6);
      expect(sum(height)).toBeCloseTo(before, 6);
    }
  });

  it('spends frozen soil before partially erodible rock, even with net deposition or loss', () => {
    const n = 3;
    for (const sourceSoil of [0, 0.1]) {
      const height = Float32Array.from({ length: n * n }, (_, i) => 1 - (i % n) * 0.5);
      const mobile = Float32Array.from({ length: n * n }, (_, i) => [sourceSoil, 0.02, 0][i % n]);
      const bedrock = height.map((value, i) => value - mobile[i]);
      const before = sum(height);
      relaxLayeredHillslope(height, mobile, bedrock, n,
        0, 0.1, 0.5, -1, undefined, createHillslopeWorkspace(n * n));
      // Middle donor exports 0.02 of soil + 0.015 of rock, independently of
      // whether its incoming supply (0.025 or 0.05) is smaller or larger.
      const received = sourceSoil ? 0.05 : 0.025;
      expect(bedrock[4]).toBeCloseTo(0.465, 6);
      expect(mobile[4]).toBeCloseTo(received, 6);
      expect(height[4]).toBeCloseTo(0.465 + received, 6);
      expect(mobile[5]).toBeCloseTo(0.035, 6);
      expect(sum(height)).toBeCloseTo(before, 6);
    }
  });

  it('does not forward newly received sediment until the following pass', () => {
    const n = 3;
    const height = Float32Array.from({ length: n * n }, (_, i) => 1 - (i % n) * 0.5);
    const mobile = Float32Array.from({ length: n * n }, (_, i) => i % n === 0 ? 0.1 : 0);
    const bedrock = height.map((value, i) => value - mobile[i]);
    const originalRock = bedrock.slice();
    const work = createHillslopeWorkspace(n * n);
    relaxLayeredHillslope(height, mobile, bedrock, n, 0, 0.1, 0, -1, undefined, work);
    expect(mobile[4]).toBeCloseTo(0.05, 6);
    expect(mobile[5]).toBe(0);
    expect(bedrock).toEqual(originalRock);
    relaxLayeredHillslope(height, mobile, bedrock, n, 0, 0.1, 0, -1, undefined, work);
    expect(mobile[5]).toBeCloseTo(0.05, 6);
    expect(bedrock).toEqual(originalRock);
    expect(sum(mobile)).toBeCloseTo(0.30, 6);
  });

  it('limits gross exports to the bedrock floor across all four receivers', () => {
    const n = 3, height = new Float32Array(n * n).fill(-0.5);
    height[4] = 0.625;
    const mobile = new Float32Array(n * n), bedrock = height.slice();
    mobile[4] = 0.5;
    bedrock[4] = 0.125;
    const before = sum(height);
    relaxLayeredHillslope(height, mobile, bedrock, n,
      0, 0.18, 1, 0, undefined, createHillslopeWorkspace(n * n));
    expect(bedrock[4]).toBe(0);
    expect(mobile[4]).toBe(0);
    expect(height[4]).toBe(0);
    for (const i of [1, 3, 5, 7]) {
      expect(mobile[i]).toBeCloseTo(0.625 / 4, 6);
      expect(bedrock[i]).toBe(-0.5);
    }
    expect(sum(height)).toBeCloseTo(before, 6);
  });

  it('preserves masked cells, floors and solid volume across repeated mixed-cover passes', () => {
    const n = 9, length = n * n, floor = -0.25;
    const bedrock = Float32Array.from({ length }, (_, i) => floor + ((i * 17) % 31) / 32);
    const mobile = Float32Array.from({ length }, (_, i) => (i % 5) / 64);
    const height = bedrock.map((value, i) => value + mobile[i]);
    const mask = Float32Array.from({ length }, (_, i) => [0, 0.25, 0.5, 1][i % 4]);
    const initial = height.slice(), initialRock = bedrock.slice(), initialMobile = mobile.slice();
    const before = sum(height), work = createHillslopeWorkspace(length);
    for (let step = 0; step < 24; step++) {
      const previousRock = bedrock.slice();
      relaxLayeredHillslope(height, mobile, bedrock, n, 0.005, 0.18, 0.35, floor, mask, work);
      expect(Math.abs(sum(height) - before)).toBeLessThan(2e-5);
      for (let i = 0; i < length; i++) {
        expect(Number.isFinite(height[i]) && Number.isFinite(mobile[i]) && Number.isFinite(bedrock[i])).toBe(true);
        expect(mobile[i]).toBeGreaterThanOrEqual(0);
        expect(bedrock[i]).toBeGreaterThanOrEqual(floor);
        expect(bedrock[i]).toBeLessThanOrEqual(previousRock[i]);
        expect(height[i]).toBe(Math.fround(bedrock[i] + mobile[i]));
        if (mask[i] === 0) {
          expect(height[i]).toBe(initial[i]);
          expect(bedrock[i]).toBe(initialRock[i]);
          expect(mobile[i]).toBe(initialMobile[i]);
        }
      }
    }
    expect(height).not.toEqual(initial);
    expect(Math.abs(sum(initialRock) - sum(bedrock) - (sum(mobile) - sum(initialMobile)))).toBeLessThan(2e-5);
    // A reused workspace must not leak fluxes from a previous active pass.
    const finalHeight = height.slice(), finalRock = bedrock.slice(), finalMobile = mobile.slice();
    relaxLayeredHillslope(height, mobile, bedrock, n, 0, 0.18, 1, floor, new Float32Array(length), work);
    expect(height).toEqual(finalHeight);
    expect(bedrock).toEqual(finalRock);
    expect(mobile).toEqual(finalMobile);
  });
});
