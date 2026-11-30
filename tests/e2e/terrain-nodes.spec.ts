import { inflateSync } from 'node:zlib';
import { expect, test } from '@playwright/test';
import type { Download, Page } from '@playwright/test';
import type { TerrainProject } from '../../src/model/types';

async function connect(page: Page, source: string, target: string) {
  await page.getByTitle('Fit graph (Home)').click();
  const from = page.getByLabel(source, { exact: true });
  const to = page.getByLabel(target, { exact: true });
  // Node-added notifications can cover the lower destination port. Let
  // Playwright check both endpoints are reachable before starting the wire.
  await to.hover();
  await from.hover();
  // Chromium can scroll React Flow's wrapper during locator.hover(). React
  // Flow then restores its native scroll position, leaving the mouse beside
  // the small port. Read fresh coordinates after that reset before dragging.
  await expect.poll(() => page.getByTestId('rf__wrapper').evaluate((element) =>
    [element.scrollLeft, element.scrollTop])).toEqual([0, 0]);
  const [start, end] = await Promise.all([from.boundingBox(), to.boundingBox()]);
  expect(start).not.toBeNull();
  expect(end).not.toBeNull();
  const sourcePoint = { x: start!.x + start!.width / 2, y: start!.y + start!.height / 2 };
  const targetPoint = { x: end!.x + end!.width / 2, y: end!.y + end!.height / 2 };
  const nodePosition = await from.evaluate((element) =>
    element.closest<HTMLElement>('.react-flow__node')!.style.transform);
  await page.mouse.move(sourcePoint.x, sourcePoint.y);
  expect(await from.evaluate((element, point) =>
    document.elementFromPoint(point.x, point.y) === element, sourcePoint)).toBe(true);
  expect(await to.evaluate((element, point) =>
    document.elementFromPoint(point.x, point.y) === element, targetPoint)).toBe(true);
  await page.mouse.down();
  await page.mouse.move(targetPoint.x, targetPoint.y, { steps: 16 });
  await page.mouse.up();
  // A successful port gesture must not accidentally move its source node.
  await expect.poll(() => from.evaluate((element) =>
    element.closest<HTMLElement>('.react-flow__node')!.style.transform)).toBe(nodePosition);
}

/** Read the bytes handed to the browser's download manager while the Blob URL is live. */
async function downloadBytes(page: Page, download: Download) {
  return Buffer.from(await page.evaluate(async (url) => {
    const response = await fetch(url);
    return Array.from(new Uint8Array(await response.arrayBuffer()));
  }, download.url()));
}

test('imports a survey, shapes a coast and exports a named water mask after session restore', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/');
  await page.locator('.auto-build input').uncheck();
  await page.getByRole('button', { name: '2D map', exact: true }).click();
  // A blank working tile avoids evaluating an unrelated erosion preset. Build
  // the rest through the library, inspector and graph's actual port controls.
  const project: TerrainProject = {
    version: 1, name: 'Coast survey', presetId: 'custom', seed: 17,
    resolution: 128, worldSize: 1000, heightScale: 100,
    graph: {
      nodes: [{ id: 'out', kind: 'output', label: 'Terrain output', params: {}, position: { x: 0, y: 0 } }],
      edges: [],
    },
  };
  const projectInput = page.getByLabel('Import terrain project file', { exact: true });
  await projectInput.setInputFiles({
    name: 'survey.nhterrain.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(project)),
  });
  await expect(page.locator('.toast')).toContainText('Opened Coast survey.');
  const library = page.getByRole('complementary', { name: 'Node library' });
  await library.getByRole('button', { name: /Heightmap import/ }).click();
  // Two rows rising west to east from zero to full unsigned 16-bit elevation.
  const raw = Buffer.from([0, 0, 255, 255, 0, 0, 255, 255]);
  await page.getByLabel('Import heightmap file', { exact: true }).setInputFiles({
    name: 'eastward.r16', mimeType: 'application/octet-stream', buffer: raw,
  });
  const sourceRegion = page.getByRole('region', { name: 'Heightmap source file' });
  await expect(sourceRegion.getByLabel('Grid width')).toHaveValue('2');
  await expect(sourceRegion.getByLabel('Grid height')).toHaveValue('2');
  await sourceRegion.getByRole('button', { name: 'Import RAW grid' }).click();
  await expect(sourceRegion.locator('.height-import-current')).toContainText('eastward.r16');
  await connect(page, 'Heightmap import: Height output', 'Terrain output: Height input');
  await expect(page.locator('.react-flow__edge')).toHaveCount(1);
  await library.getByRole('button', { name: /Coastal shelf/ }).click();
  await expect(page.locator('.react-flow__edge')).toHaveCount(2);
  const seaLevel = page.getByRole('spinbutton', { name: 'Sea level value', exact: true });
  await seaLevel.fill('0.5');
  await seaLevel.press('Enter');
  await library.getByRole('button', { name: /Mask output/ }).click();
  await page.getByRole('textbox', { name: 'Node name', exact: true }).fill('Ocean coverage');
  await connect(page, 'Coastal shelf: Water mask output', 'Ocean coverage: Mask input');
  await expect(page.locator('.react-flow__edge')).toHaveCount(3);

  const saving = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save project', exact: true }).click();
  const download = await saving;
  const savedBytes = await downloadBytes(page, download);
  const saved: TerrainProject = JSON.parse(savedBytes.toString('utf8'));
  const source = saved.graph.nodes.find((node) => node.kind === 'heightImport')!;
  const coast = saved.graph.nodes.find((node) => node.kind === 'coast')!;
  const mask = saved.graph.nodes.find((node) => node.kind === 'maskOutput')!;
  expect(source.raster?.data).toBe(raw.toString('base64'));
  expect(saved.graph.edges).toEqual(expect.arrayContaining([
    expect.objectContaining({ source: source.id, target: coast.id, sourceHandle: 'height' }),
    expect.objectContaining({ source: coast.id, target: 'out', sourceHandle: 'height' }),
    expect.objectContaining({ source: coast.id, target: mask.id, sourceHandle: 'water' }),
  ]));

  await projectInput.setInputFiles({
    name: download.suggestedFilename(), mimeType: 'application/json', buffer: savedBytes,
  });
  await expect(page.locator('.toast')).toContainText('Opened Coast survey.');
  await expect(page.locator('.save-state')).toHaveText('Saved locally');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: '2D map', exact: true }).click({ timeout: 45_000 });
  await page.getByRole('button', { name: 'Restore last session' }).click({ timeout: 45_000 });
  await expect(page.locator('.toast')).toContainText('Restored Coast survey.');
  await expect(page.locator('.status-bar')).toContainText('Terrain ready', { timeout: 60_000 });
  await page.getByRole('button', { name: 'Export maps', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Export your landscape' });
  await dialog.getByLabel('Export format').selectOption({ label: 'Ocean coverage' });
  await dialog.getByLabel('Export resolution').selectOption('256');
  await dialog.getByRole('checkbox').uncheck();
  const exporting = page.waitForEvent('download');
  await dialog.getByRole('button', { name: 'Export map', exact: true }).click();
  const exported = await exporting;
  expect(exported.suggestedFilename()).toBe('coast-survey-256-ocean-coverage-mask16.png');
  const png = await downloadBytes(page, exported);
  await testInfo.attach(exported.suggestedFilename(), { body: png, contentType: 'image/png' });
  expect([png.readUInt32BE(16), png.readUInt32BE(20), png[24], png[25]]).toEqual([256, 256, 16, 0]);
  const chunks: Buffer[] = [];
  for (let start = 8; start < png.length;) {
    const end = start + 8 + png.readUInt32BE(start);
    if (png.toString('ascii', start + 4, start + 8) === 'IDAT')
      chunks.push(png.subarray(start + 8, end));
    start = end + 4;
  }
  const rows = inflateSync(Buffer.concat(chunks));
  // The imported linear ramp crosses sea level halfway across the tile.
  // In each row, all 128 western samples are water and all eastern ones are dry.
  const row = Buffer.alloc(513);
  row.fill(255, 1, 257);
  expect(rows.equals(Buffer.concat(Array<Buffer>(256).fill(row)))).toBe(true);
  expect(errors).toEqual([]);
});

test('confirms RAW layout, preserves the active source on cancellation or failure and makes replacement undoable', async ({ page }) => {
  // Hold one import in the reading state deterministically. Other worker requests
  // are unchanged, so the subsequent successful and invalid imports use real decoding.
  await page.addInitScript(() => {
    window.Worker = new Proxy(window.Worker, {
      construct(target, args) {
        const worker = Reflect.construct(target, args) as Worker;
        if (!String(args[0]).includes('heightmap.worker')) return worker;
        const send = worker.postMessage;
        worker.postMessage = ((message: { file?: File }, ...options: unknown[]) => {
          if (message?.file?.name === 'cancelled.r16') return;
          Reflect.apply(send, worker, [message, ...options]);
        }) as Worker['postMessage'];
        return worker;
      },
    });
  });
  await page.goto('/');
  await page.locator('.auto-build input').uncheck();
  await page.getByRole('button', { name: '2D map', exact: true }).click();
  const original = Buffer.from([0, 0, 1, 0, 2, 0, 3, 0]);
  const project: TerrainProject = {
    version: 1, name: 'RAW layout survey', presetId: 'custom', seed: 17,
    resolution: 64, worldSize: 1000, heightScale: 100,
    graph: {
      nodes: [
        { id: 'survey', kind: 'heightImport', label: 'Survey', params: { gain: 1, offsetMeters: 0, flipY: false }, position: { x: 0, y: 0 },
          raster: { name: 'original.r16', width: 2, height: 2, format: 'u16le', data: original.toString('base64') } },
        { id: 'out', kind: 'output', label: 'Terrain output', params: {}, position: { x: 300, y: 0 } },
      ],
      edges: [{ id: 'survey-out', source: 'survey', sourceHandle: 'height', target: 'out', targetHandle: 'in' }],
    },
  };
  await page.getByLabel('Import terrain project file', { exact: true }).setInputFiles({
    name: 'survey.nhterrain.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(project)),
  });
  const region = page.getByRole('region', { name: 'Heightmap source file' });
  const current = region.locator('.height-import-current');
  const file = region.getByLabel('Import heightmap file', { exact: true });
  const submit = region.getByRole('button', { name: 'Import RAW grid' });
  const width = region.getByLabel('Grid width');
  const height = region.getByLabel('Grid height');
  await expect(current).toContainText('original.r16');

  await file.setInputFiles({ name: 'cancelled.r16', mimeType: 'application/octet-stream', buffer: original });
  await submit.click();
  await expect(region.getByRole('button', { name: 'Cancel import' })).toBeVisible();
  await expect(current).toContainText('original.r16');
  await region.getByRole('button', { name: 'Cancel import' }).click();
  await expect(region.getByRole('status')).toContainText('Import cancelled');
  await expect(current).toContainText('original.r16');
  await expect(submit).toBeEnabled();
  await region.getByRole('button', { name: 'Discard file' }).click();

  // 3 × 2 samples, big-endian Float32; the generic extension is ambiguous.
  const meters = [-125, 0.25, 12, 25, 100, 250];
  const bigEndian = Buffer.alloc(meters.length * 4);
  const littleEndian = Buffer.alloc(bigEndian.length);
  meters.forEach((value, index) => {
    bigEndian.writeFloatBE(value, index * 4);
    littleEndian.writeFloatLE(value, index * 4);
  });
  await file.setInputFiles({ name: 'rectangular.raw', mimeType: 'application/octet-stream', buffer: bigEndian });
  await expect(current).toContainText('original.r16');
  await region.getByLabel('Sample type').selectOption('float32');
  await region.getByLabel('Byte order').selectOption('big');
  await width.fill('4');
  await height.fill('2');
  await expect(submit).toBeDisabled();
  await expect(region.locator('.height-import-validation')).toContainText('32 bytes');
  await width.fill('3');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(current).toContainText('rectangular.raw');
  await expect(region.locator('.spline-editor-heading')).toContainText('3 × 2');

  // A failed replacement leaves the last committed source and its undo entry intact.
  const invalid = Buffer.alloc(16);
  invalid.writeFloatLE(NaN, 0);
  await file.setInputFiles({ name: 'invalid.r32', mimeType: 'application/octet-stream', buffer: invalid });
  await submit.click();
  await expect(region.getByRole('alert')).toContainText('finite');
  await expect(current).toContainText('rectangular.raw');
  await region.getByRole('button', { name: 'Discard file' }).click();
  await expect(submit).toHaveCount(0);

  await page.getByRole('button', { name: 'Undo', exact: true }).click();
  await expect(current).toContainText('original.r16');
  await page.getByRole('button', { name: 'Redo', exact: true }).click();
  await expect(current).toContainText('rectangular.raw');
  const saving = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save project', exact: true }).click();
  const saved = JSON.parse((await downloadBytes(page, await saving)).toString('utf8')) as TerrainProject;
  expect(saved.graph.nodes[0].raster).toEqual({
    name: 'rectangular.raw', width: 3, height: 2, format: 'f32le', data: littleEndian.toString('base64'),
  });
});

test('World Float32 RAW tiles require the original rectangular dimensions and retain signed samples', async ({ page }) => {
  await page.goto('/');
  await page.locator('.auto-build input').uncheck();
  await page.getByRole('button', { name: '2D map', exact: true }).click();
  const project: TerrainProject = {
    version: 1, name: 'World RAW32 tile', presetId: 'custom', seed: 17,
    resolution: 64, worldSize: 1000, heightScale: 100,
    graph: {
      nodes: [
        { id: 'survey', kind: 'heightImport', label: 'Survey', params: { gain: 1, offsetMeters: 0, flipY: false }, position: { x: 0, y: 0 } },
        { id: 'out', kind: 'output', label: 'Terrain output', params: {}, position: { x: 300, y: 0 } },
      ],
      edges: [{ id: 'survey-out', source: 'survey', sourceHandle: 'height', target: 'out', targetHandle: 'in' }],
    },
  };
  await page.getByLabel('Import terrain project file', { exact: true }).setInputFiles({
    name: 'world-tile.nhterrain.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(project)),
  });
  const region = page.getByRole('region', { name: 'Heightmap source file' });
  const raw = Buffer.alloc(32 * 64 * 4);
  for (let z = 0; z < 64; z++)
    for (let x = 0; x < 32; x++)
      raw.writeFloatLE(-100.25 + 4 * x + z, (z * 32 + x) * 4);
  await region.getByLabel('Import heightmap file', { exact: true }).setInputFiles({
    name: 'height_x0_y0.f32.raw', mimeType: 'application/octet-stream', buffer: raw,
  });
  const width = region.getByLabel('Grid width');
  const height = region.getByLabel('Grid height');
  const submit = region.getByRole('button', { name: 'Import RAW grid' });
  await expect(region.getByLabel('Sample type')).toHaveValue('float32');
  await expect(region.getByLabel('Byte order')).toHaveValue('little');
  await expect(width).toHaveValue('');
  await expect(height).toHaveValue('');
  await expect(submit).toBeDisabled();
  await expect(region.locator('.height-import-validation')).toContainText('Enter the original grid width and height');

  await width.fill('64');
  await height.fill('64');
  await expect(submit).toBeDisabled();
  await width.fill('32');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(region.locator('.height-import-current')).toContainText('Float32 meters');
  await expect(region.locator('.spline-editor-heading')).toContainText('32 × 64');

  const saving = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Save project', exact: true }).click();
  const saved = JSON.parse((await downloadBytes(page, await saving)).toString('utf8')) as TerrainProject;
  expect(saved.graph.nodes.find((node) => node.id === 'survey')?.raster).toEqual({
    name: 'height_x0_y0.f32.raw', width: 32, height: 64, format: 'f32le', data: raw.toString('base64'),
  });
});
