import { expect, test } from '@playwright/test';
import { createProject } from '../../src/model/presets';
import { createNode } from '../../src/model/registry';
import type { TerrainProject } from '../../src/model/types';

test('cinematic water is drawn, adjustable, coastline-linked, persistent, and optional', async ({
  page,
}, testInfo) => {
  // The scenario includes several actual WebGL captures plus a complete
  // reload/restore. A single 90 s test budget cut off the final assertions
  // even though the individual restoration wait already allowed 90 s.
  test.setTimeout(180_000);
  const shaderErrors: string[] = [];
  page.on('pageerror', (error) => shaderErrors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' &&
        /THREE.WebGLProgram|shader|ERROR: 0:|VALIDATE_STATUS|GL_INVALID/i.test(message.text())) {
      shaderErrors.push(message.text());
    }
  });
  // Playwright supplies a fresh isolated browser context per test.
  // Do not clear storage via addInitScript: it also runs on reload and
  // would silently invalidate the persisted-settings assertion.
  await page.goto('/');
  await expect(page.locator('.nh-viewport-toolbar')).toBeVisible();

  const project = createProject('volcanic-island');
  project.resolution = 128;
  await page.getByLabel('Import terrain project file', { exact: true }).setInputFiles({
    name: 'volcanic-island.nhterrain.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(project)),
  });
  const canvas = page.getByRole('img', { name: /^Interactive 3D terrain/ });
  await expect(canvas).toHaveAttribute('data-displacement-status', 'ready', { timeout: 90_000 });
  await expect(canvas).toHaveAttribute('data-water-status', 'inactive');

  // The same completed mesh must render different pixels when the water pass
  // is enabled. This also catches shader errors that do not throw JS errors.
  const clip = await canvas.boundingBox();
  expect(clip).not.toBeNull();
  const dry = await page.screenshot({ clip: clip!, timeout: 30_000 });
  const toggle = page.getByRole('button', { name: 'Toggle water rendering' });
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect(canvas).toHaveAttribute('data-water-status', 'ready');
  await expect(canvas).toHaveAttribute('data-water-level-meters', '504.00');
  await page.waitForTimeout(300);
  const wet = await page.screenshot({ clip: clip!, timeout: 30_000 });
  expect(wet.equals(dry), 'water must change actual pixels').toBe(false);
  await testInfo.attach('volcanic-island-with-water.png', {
    body: wet, contentType: 'image/png',
  });

  await page.getByRole('button', { name: 'Display settings' }).click();
  await page.getByRole('button', { name: 'Apply Tropical noon scene' }).click();
  await expect(canvas).toHaveAttribute('data-water-level-meters', '504.00');
  await expect(page.getByRole('checkbox', { name: 'Extend ocean horizon' })).toBeChecked();
  await page.waitForTimeout(450);
  const cinematic = await page.screenshot({ clip: clip!, timeout: 30_000 });
  expect(cinematic.equals(wet), 'cinematic lighting and ocean must change rendered pixels').toBe(false);
  await testInfo.attach('cinematic-tropical-island.png', { body: cinematic, contentType: 'image/png' });
  await expect(page.getByRole('region', { name: 'Display settings' })).toContainText(
    'Water & coastline',
  );
  await page.getByRole('button', { name: 'Open ocean' }).click();
  await expect(page.getByRole('button', { name: 'Open ocean' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('.nh-water-readout')).toContainText('Open ocean');
  await page.getByRole('button', { name: 'Custom' }).click();
  await expect(page.getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-pressed', 'true');
  const level = page.getByRole('slider', { name: 'Water level' });
  await level.focus();
  await level.press('ArrowRight');
  await expect.poll(async () =>
    Number(await canvas.getAttribute('data-water-level-meters'))
  ).toBeGreaterThan(504);
  await expect(page.getByRole('slider', { name: 'Water clarity' })).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Shoreline foam' })).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Water wave height' })).toBeVisible();
  await expect(page.getByRole('slider', { name: 'Water wave speed' })).toBeVisible();
  await page.getByRole('button', { name: 'Follow coastline' }).click();
  await expect(canvas).toHaveAttribute('data-water-level-meters', '504.00');

  // Appearance persists independently from the graph. Imported projects are
  // kept as autosaved sessions and require an explicit restore after reload.
  await expect(page.locator('.save-state')).toContainText('Saved locally');
  await page.reload();
  await page.getByRole('button', { name: 'Restore last session' }).click();
  const restored = page.getByRole('img', { name: /^Interactive 3D terrain/ });
  await expect(page.locator('.nh-viewport')).toHaveAttribute('data-displayed-world-size', '4800', { timeout: 90_000 });
  await expect(restored).toHaveAttribute('data-water-status', 'ready', { timeout: 90_000 });
  await expect(restored).toHaveAttribute('data-water-level-meters', '504.00');
  await expect(page.locator('.nh-water-readout')).toContainText('Open ocean');

  await page.getByRole('button', { name: 'Toggle water rendering' }).click();
  await expect(restored).toHaveAttribute('data-water-status', 'inactive');
  await expect(page.locator('.nh-water-readout')).toHaveCount(0);
  expect(shaderErrors, 'WebGL water shader must compile without errors').toEqual([]);
});

test('water follows the completed active Coast and preview, not pending or bypassed branches', async ({ page }) => {
  test.setTimeout(120_000);
  const project = createProject('volcanic-island');
  project.resolution = 128;
  // Constant surveyed terrain has an analytical inland fallback of 200 m.
  // Coast is on Blend B; bypassing either processor removes its influence.
  const raw = Buffer.alloc(16);
  for (let i = 0; i < 4; i++) raw.writeFloatLE(200, i * 4);
  const survey = createNode('heightImport', { x: 0, y: 100 }, 'survey');
  survey.label = 'Survey';
  survey.params = { gain: 1, offsetMeters: 0, flipY: false };
  survey.raster = { name: 'survey.raw', width: 2, height: 2, format: 'f32le',
    data: raw.toString('base64') };
  const coast = project.graph.nodes.find(node => node.id === 'coast')!;
  const out = project.graph.nodes.find(node => node.id === 'out')!;
  const blend = createNode('blend', { x: 500, y: 100 }, 'blend');
  out.position = { x: 750, y: 100 };
  project.graph = {
    nodes: [survey, coast, blend, out],
    edges: [
      { id: 'survey-coast', source: 'survey', target: 'coast' },
      { id: 'survey-blend', source: 'survey', target: 'blend', targetHandle: 'a' },
      { id: 'coast-blend', source: 'coast', target: 'blend', targetHandle: 'b' },
      { id: 'blend-out', source: 'blend', target: 'out' },
    ],
  };
  await page.goto('/');
  await page.getByLabel('Import terrain project file', { exact: true }).setInputFiles({
    name: 'water-active-graph.nhterrain.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(project)),
  });
  const canvas = page.getByRole('img', { name: /^Interactive 3D terrain/ });
  await expect(page.locator('.nh-viewport')).toHaveAttribute('data-displayed-world-size', '4800', { timeout: 90_000 });
  await expect(canvas).toHaveAttribute('data-displacement-status', 'ready', { timeout: 90_000 });
  await page.getByRole('button', { name: 'Toggle water rendering' }).click();
  const assertWater = async (meters: number, extent: string) => {
    await expect(canvas).toHaveAttribute('data-water-level-meters', meters.toFixed(2), { timeout: 90_000 });
    await expect(canvas).toHaveAttribute('data-water-extent', extent);
    await expect(page.locator('.nh-water-readout')).toContainText(`${meters} m`);
  };
  await assertWater(504, '3.4');

  // Retain the last completed graph in manual-build mode until a new result.
  const auto = page.getByRole('checkbox', { name: 'Auto build' });
  await auto.uncheck();
  const graph = page.getByRole('region', { name: 'Terrain node graph', exact: true });
  const enable = page.getByRole('checkbox', { name: 'Node enabled' });
  const build = async () => {
    await page.getByRole('button', { name: 'Build terrain', exact: true }).click();
    await expect(page.locator('.status-bar')).toContainText('Terrain ready', { timeout: 90_000 });
  };
  await graph.locator('.react-flow__node[data-id="coast"]').click();
  await enable.uncheck();
  await assertWater(504, '3.4');
  await build();
  await assertWater(200, '1');
  await enable.check();
  await build();
  await assertWater(504, '3.4');

  await graph.locator('.react-flow__node[data-id="blend"]').click();
  await enable.uncheck();
  await build();
  await assertWater(200, '1');

  // Previewing Coast directly makes it active even though Blend bypasses B.
  await graph.getByRole('button', { name: 'Preview Grade the coast', exact: true }).click();
  await assertWater(504, '3.4');
  await graph.getByRole('button', { name: 'Preview Survey', exact: true }).click();
  await assertWater(200, '1');
  await page.getByRole('button', { name: 'Return to Terrain output' }).click();
  await assertWater(200, '1');
});

for (const { name, min, max } of [
  { name: 'high elevation', min: 20000, max: 30000 },
  { name: 'negative elevation', min: -30000, max: -20000 },
]) {
  test(`manual water survives reload on ${name} Float32 terrain`, async ({ page }) => {
    test.setTimeout(120_000);
    // Exactly representable normalized elevations; the fixture goes through the
    // normal embedded Float32 import and project/session restoration paths.
    const raw = Buffer.alloc(16);
    [min, max, min, max].forEach((meters, index) => raw.writeFloatLE(meters, index * 4));
    const project: TerrainProject = {
      version: 1, name: `Water ${name}`, presetId: 'custom', seed: 17,
      resolution: 64, worldSize: 100000, heightScale: 10000,
      graph: {
        nodes: [
          { id: 'survey', kind: 'heightImport', label: 'Survey',
            params: { gain: 1, offsetMeters: 0, flipY: false }, position: { x: 0, y: 0 },
            raster: { name: 'survey.raw', width: 2, height: 2, format: 'f32le',
              data: raw.toString('base64') } },
          { id: 'out', kind: 'output', label: 'Terrain output', params: {}, position: { x: 300, y: 0 } },
        ],
        edges: [{ id: 'survey-out', source: 'survey', sourceHandle: 'height',
          target: 'out', targetHandle: 'in' }],
      },
    };

    await page.goto('/');
    await page.getByLabel('Import terrain project file', { exact: true }).setInputFiles({
      name: 'water-survey.nhterrain.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(project)),
    });
    const canvas = page.getByRole('img', { name: /^Interactive 3D terrain/ });
    await expect(page.locator('.nh-viewport')).toHaveAttribute('data-displayed-world-size', '100000', { timeout: 90_000 });
    await expect(canvas).toHaveAttribute('data-displacement-status', 'ready', { timeout: 90_000 });
    await page.getByRole('button', { name: 'Toggle water rendering' }).click();
    await expect(canvas).toHaveAttribute('data-water-status', 'ready');
    await page.getByRole('button', { name: 'Display settings' }).click();
    await page.getByRole('button', { name: 'Custom' }).click();
    const level = page.getByRole('slider', { name: 'Water level' });
    await expect(level).toHaveAttribute('min', String(min - 1000));
    await expect(level).toHaveAttribute('max', String(max + 1000));
    await level.click(); // midpoint: inside the physical terrain, not at a clipped endpoint
    const authored = Number(await level.inputValue());
    expect(authored).toBeGreaterThan(min);
    expect(authored).toBeLessThan(max);
    expect(Math.abs(authored)).toBeGreaterThan(12000);
    const readout = `${Math.round(authored).toLocaleString('en-US')} m`;
    await expect(canvas).toHaveAttribute('data-water-level-meters', authored.toFixed(2));
    await expect(page.locator('.nh-water-readout')).toContainText(readout);
    await expect(page.locator('.save-state')).toContainText('Saved locally');

    await page.reload();
    await page.getByRole('button', { name: 'Restore last session' }).click();
    await expect(page.locator('.nh-viewport')).toHaveAttribute('data-displayed-world-size', '100000', { timeout: 90_000 });
    await expect(canvas).toHaveAttribute('data-water-status', 'ready', { timeout: 90_000 });
    await expect(canvas).toHaveAttribute('data-water-level-meters', authored.toFixed(2));
    await expect(page.locator('.nh-water-readout')).toContainText(readout);
    if (!(await level.isVisible())) {
      await page.getByRole('button', { name: 'Display settings' }).click();
    }
    await expect(page.getByRole('button', { name: 'Custom' })).toHaveAttribute('aria-pressed', 'true');
    await expect(level).toHaveAttribute('min', String(min - 1000));
    await expect(level).toHaveAttribute('max', String(max + 1000));
    await expect(level).toHaveValue(String(authored));
  });
}
