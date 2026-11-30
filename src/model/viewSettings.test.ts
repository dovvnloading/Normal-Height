import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_VIEW_SETTINGS, MAX_WATER_LEVEL_METERS, VIEW_STORAGE_KEY,
  loadViewSettings, parseViewSettings, saveViewSettings,
} from './viewSettings';

describe('versioned preview settings', () => {
  it('restores prior preferences without affecting project data', () => {
    const settings = parseViewSettings({
      skyEnabled: true,
      cloudCoverage: 0.63,
      groundReach: 6,
      expandGround: true,
      material: 'alpine',
      nearFieldDetail: false,
      exaggeration: 1.8,
    });
    expect(settings.skyEnabled).toBe(true);
    expect(settings.cloudCoverage).toBe(0.63);
    expect(settings.expandGround).toBe(true);
    expect(settings.groundReach).toBe(6);
    expect(settings.material).toBe('alpine');
    expect(settings.nearFieldDetail).toBe(false);
    expect(settings.exaggeration).toBe(1.8);
    expect(settings.sunAzimuth).toBe(DEFAULT_VIEW_SETTINGS.sunAzimuth);
    expect(settings.waterEnabled).toBe(false);
    expect(settings.waterHorizon).toBe(true);
    expect(settings.waterLevelMode).toBe('coast');
  });

  it('clamps malformed numeric settings and drops unknown keys', () => {
    const settings = parseViewSettings({
      skyEnabled: 'true',
      cloudCoverage: 72,
      skyExposure: Number.NaN,
      skyTurbidity: -4,
      groundReach: Infinity,
      grassDensity: 100000,
      nearFieldDetail: 'false',
      material: 'unrecognized',
      waterEnabled: 'true',
      waterHorizon: 'true',
      waterLevelMode: 'invalid',
      waterPalette: 'rainbow',
      waterWaveHeight: 120,
      waterLevel: Number.NaN,
      waterClarity: -3,
      waterSpeed: Infinity,
      __proto__: { pollution: true },
    });
    expect(settings.skyEnabled).toBe(false);
    expect(settings.cloudCoverage).toBe(1);
    expect(settings.skyExposure).toBe(1);
    expect(settings.skyTurbidity).toBe(1);
    expect(settings.groundReach).toBe(5);
    // Old saved grass-density preferences are ignored after removing blades.
    expect('grassDensity' in settings).toBe(false);
    expect(settings.material).toBe('pbr');
    expect(settings.nearFieldDetail).toBe(true);
    expect(settings.waterEnabled).toBe(false);
    expect(settings.waterLevelMode).toBe('coast');
    expect(settings.waterPalette).toBe('lagoon');
    expect(settings.waterWaveHeight).toBe(5);
    expect(settings.waterLevel).toBe(DEFAULT_VIEW_SETTINGS.waterLevel);
    expect(settings.waterClarity).toBe(0);
    expect(settings.waterSpeed).toBe(DEFAULT_VIEW_SETTINGS.waterSpeed);
    expect(Object.keys(settings)).toEqual(Object.keys(DEFAULT_VIEW_SETTINGS));
    expect(parseViewSettings(null)).toEqual(DEFAULT_VIEW_SETTINGS);
  });

  it.each([0, 504, -12000, 12000, 25006, -24994, 25000.5, -25000.5,
    4_020_000, -4_020_000, MAX_WATER_LEVEL_METERS, -MAX_WATER_LEVEL_METERS,
  ])('round-trips an authored manual level of %s metres without clipping', (waterLevel) => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => { storage.set(key, value); },
    });
    try {
      const settings = { ...DEFAULT_VIEW_SETTINGS, waterEnabled: true,
        waterLevelMode: 'manual' as const, waterLevel };
      saveViewSettings(settings);
      expect(JSON.parse(storage.get(VIEW_STORAGE_KEY)!)).toEqual(settings);
      expect(loadViewSettings()).toEqual(settings);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([NaN, Infinity, -Infinity, '25000', null, undefined, {}, []].map(value => ({ value })))(
    'rejects a non-finite or non-numeric water level ($value)', ({ value: waterLevel }) => {
      expect(parseViewSettings({ waterLevel }).waterLevel).toBe(DEFAULT_VIEW_SETTINGS.waterLevel);
    },
  );

  it('bounds unsupported magnitudes without changing other preference validation', () => {
    expect(parseViewSettings({ waterLevel: Number.MAX_VALUE }).waterLevel)
      .toBe(MAX_WATER_LEVEL_METERS);
    expect(parseViewSettings({ waterLevel: -Number.MAX_VALUE }).waterLevel)
      .toBe(-MAX_WATER_LEVEL_METERS);
  });
});
