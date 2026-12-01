import { expect, test } from '@playwright/test';
import { createServer } from 'vite';

test('fixed-camera WebGL source normals agree at an asymmetric LOD junction', async ({ page }, testInfo) => {
  // A test-only Vite server exposes the small module fixture without adding
  // a benchmark override or test hook to the production terrain renderer.
  const server = await createServer({
    configFile: false, root: process.cwd(),
    server: { host: '127.0.0.1', port: 0, strictPort: true, hmr: false },
    optimizeDeps: { noDiscovery: true, include: ['three'] },
  });
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if ((message.type() === 'error' || message.type() === 'warning') &&
        /WebGL|Shader|GL_INVALID/i.test(message.text())) errors.push(message.text());
  });
  try {
    await server.listen();
    const address = server.httpServer?.address();
    if (!address || typeof address === 'string') throw new Error('Fixture server did not bind a TCP port.');
    await page.goto('http://127.0.0.1:' + address.port + '/tests/e2e/fixtures/terrain-detail-junction.html');
    const canvas = page.locator('#junction');
    await expect(canvas).toHaveAttribute('data-seam-pixels', /^\[/);
    const pixels: number[] = JSON.parse((await canvas.getAttribute('data-seam-pixels'))!);
    const left = pixels.slice(0, 4), right = pixels.slice(4, 8);
    const image = await canvas.evaluate((element: HTMLCanvasElement) => element.toDataURL('image/png'));
    await testInfo.attach('junction-source-normals.png', {
      body: Buffer.from(image.split(',')[1], 'base64'), contentType: 'image/png',
    });
    await testInfo.attach('junction-pixels.json', {
      body: JSON.stringify({ left, right }), contentType: 'application/json',
    });
    expect(errors, 'WebGL and shader errors').toEqual([]);
    expect(pixels).toHaveLength(8);
    // Gain 0.5 gives view normal (-0.5, 0, 1) normalized. Check both
    // pixels against the analytic color to reject an empty or flat frame.
    const expected = [Math.round(255 * (1 - 0.5 / Math.hypot(0.5, 1)) / 2),
      128, Math.round(255 * (1 + 1 / Math.hypot(0.5, 1)) / 2), 255];
    for (let c = 0; c < 4; c++) {
      expect(Math.abs(left[c] - expected[c]), 'left channel ' + c).toBeLessThanOrEqual(4);
      expect(Math.abs(right[c] - expected[c]), 'right channel ' + c).toBeLessThanOrEqual(4);
      expect(Math.abs(left[c] - right[c]), 'shared-edge channel ' + c).toBeLessThanOrEqual(4);
    }
  } finally {
    await page.goto('about:blank').catch(() => {});
    await server.close();
  }
});
