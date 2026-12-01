#!/usr/bin/env node
/** Generate an asymmetric, rectangular, partial-edge four-tile fixture with
 * the actual project parser, source node, production CLI and ZIP verifier. */
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createServer } from 'vite';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const output = resolve(process.argv[2] ?? resolve(root, 'test-results/blender-qualification'));
await mkdir(output, { recursive: true });
const server = await createServer({
  root,
  configFile: false,
  appType: 'custom',
  logLevel: 'silent',
  server: { middlewareMode: true, hmr: false, watch: null },
});
try {
  const { createNode } = await server.ssrLoadModule('/src/model/registry.ts');
  const { createWorldDefinition } = await server.ssrLoadModule('/src/model/world.ts');
  const { DEFAULT_GENESIS } = await server.ssrLoadModule('/src/model/genesis.ts');
  const { encodeSamples } = await server.ssrLoadModule('/src/model/heightRaster.ts');
  const { serializeProjectFile } = await server.ssrLoadModule('/src/model/projectStorage.ts');
  const { parseProject } = await server.ssrLoadModule('/src/model/project.ts');
  const source = createNode('heightImport', { x: 0, y: 0 }, 'blender-height');
  const target = createNode('output', { x: 250, y: 0 }, 'blender-output');
  const width = 33,
    height = 25;
  const bytes = new Uint8Array(width * height * 4);
  const data = new DataView(bytes.buffer);
  for (let z = 0; z < height; z++)
    for (let x = 0; x < width; x++) {
      const east = (x / (width - 1)) * 960,
        south = (z / (height - 1)) * 640;
      const elevation =
        120 + 0.18 * east + 0.07 * south + 18 * Math.sin(east / 220) * Math.cos(south / 180);
      data.setFloat32((z * width + x) * 4, elevation, true);
    }
  source.raster = {
    name: 'Asymmetric measured QA source',
    width,
    height,
    format: 'f32le',
    data: encodeSamples(bytes),
  };
  let project = {
    version: 1,
    name: 'Blender bridge qualification',
    seed: 1729,
    resolution: 128,
    worldSize: 960,
    heightScale: 1000,
    presetId: 'custom',
    graph: {
      nodes: [source, target],
      edges: [
        {
          id: 'blender-source-output',
          source: source.id,
          target: target.id,
          sourceHandle: 'height',
          targetHandle: 'in',
        },
      ],
    },
  };
  const world = createWorldDefinition(project);
  world.domain = {
    ...world.domain,
    width: 960,
    depth: 640,
    cellsX: 32,
    cellsZ: 24,
    originX: 120,
    originZ: -350,
    datum: -17.5,
  };
  world.globalResolution = 64;
  // Exercise actual geological evolution and categorical RAW8 ingestion in
  // all three height-format imports, including saved/offline scene reopen.
  world.genesis = {
    ...DEFAULT_GENESIS,
    enabled: true,
    durationYears: 25000,
    upliftMeters: 120,
    upliftWidthMeters: 450,
    strataThicknessMeters: 30,
    iterations: 4,
  };
  project = parseProject({ ...project, version: 2, world });
  const input = resolve(output, 'asymmetric-world.nhterrain.json');
  await writeFile(input, serializeProjectFile(project));
  for (const format of ['raw32', 'raw16', 'png16']) {
    const destination = resolve(output, `world-${format}.zip`);
    const result = spawnSync(
      process.execPath,
      [
        resolve(root, 'scripts/nh.mjs'),
        'build',
        input,
        '--out',
        destination,
        '--samples',
        '33x25',
        '--format',
        format,
        '--maps',
        'basecolor,orm,detailNormalGL,hardness,lithology,uplift,incision,drainageArea,channel',
        '--tile-intervals',
        '16',
        '--force',
        '--json',
      ],
      { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    if (result.status !== 0)
      throw new Error(result.stderr || result.stdout || `CLI build failed: ${format}`);
    const report = JSON.parse(result.stdout.trim());
    if (!report.ok) throw new Error(`CLI rejected ${format}: ${result.stdout}`);
    await writeFile(
      resolve(output, `build-${format}.json`),
      JSON.stringify(report, null, 2) + '\n',
    );
    process.stdout.write(`Verified ${destination}\n`);
  }
  // Exercise both derived tile and derived region origins beyond the
  // authored 1e12 m limit, with non-binary sample spacing in a crop.
  const farWorld = {
    ...world,
    genesis: { ...world.genesis, enabled: false },
    domain: {
      ...world.domain,
      width: 1000,
      depth: 641,
      cellsX: 64,
      cellsZ: 64,
      originX: 1e12,
      originZ: 1e12,
    },
  };
  const farProject = parseProject({ ...project, name: 'Far-origin lattice', world: farWorld });
  const farInput = resolve(output, 'far-origin-world.nhterrain.json');
  await writeFile(farInput, serializeProjectFile(farProject));
  for (const [name, region] of [
    ['far-origin-full', []],
    ['far-origin-crop', ['--region', '13.25,9.5,50.75,54.5']],
  ]) {
    const destination = resolve(output, `world-${name}.zip`);
    const result = spawnSync(
      process.execPath,
      [
        resolve(root, 'scripts/nh.mjs'),
        'build',
        farInput,
        '--out',
        destination,
        '--samples',
        '33x25',
        '--format',
        'raw32',
        '--tile-intervals',
        '16',
        ...region,
        '--force',
        '--json',
      ],
      { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    if (result.status !== 0)
      throw new Error(result.stderr || result.stdout || `CLI build failed: ${name}`);
    const report = JSON.parse(result.stdout.trim());
    if (!report.ok) throw new Error(`CLI rejected ${name}: ${result.stdout}`);
    await writeFile(
      resolve(output, `build-${name}.json`),
      JSON.stringify(report, null, 2) + '\n',
    );
    process.stdout.write(`Verified ${destination}\n`);
  }
  // Use a supported procedural source, not an imported raster: the World
  // engine intentionally rejects imported rasters in periodic domains.
  // Keep moderate physical slopes so this fixture isolates stencil behavior
  // rather than Blender's custom-normal encoding precision tail.
  const { STUDIO_DEFAULTS } = await server.ssrLoadModule('/src/model/noiseStudio.ts');
  const noise = createNode('noise', { x: 0, y: 0 }, 'periodic-noise');
  noise.params = {
    ...STUDIO_DEFAULTS,
    noiseModel: 'v3',
    kernel: 'perlin',
    fractal: 'fbm',
    octaves: 2,
    scale: 2.3,
    rotation: 13,
    seed: 14,
    sampling: 'point',
    amplitude: 1.2,
    offset: -0.2,
  };
  const periodicWorld = createWorldDefinition({ worldSize: 100, heightScale: 10 });
  periodicWorld.domain = {
    ...periodicWorld.domain,
    width: 32,
    depth: 48,
    cellsX: 32,
    cellsZ: 24,
    originX: 0,
    originZ: 0,
    datum: 0,
    boundary: 'periodic',
  };
  periodicWorld.globalResolution = 64;
  const periodicProject = parseProject({
    ...project,
    name: 'Blender periodic qualification',
    // Legacy Terrain scale fields retain their own valid range; the World
    // domain above is independently authored in physical metres.
    worldSize: 100,
    heightScale: 10,
    world: periodicWorld,
    graph: {
      nodes: [noise, target],
      edges: [
        {
          id: 'periodic-noise-output',
          source: noise.id,
          target: target.id,
          sourceHandle: 'height',
          targetHandle: 'in',
        },
      ],
    },
  });
  const periodicInput = resolve(output, 'periodic-world.nhterrain.json');
  await writeFile(periodicInput, serializeProjectFile(periodicProject));
  for (const [name, samples, region] of [
    ['periodic-full', '33x25', []],
    ['periodic-crop-x', '25x25', ['--region', '4,0,24,24']],
    ['periodic-crop-z', '33x19', ['--region', '0,3,32,18']],
  ]) {
    const destination = resolve(output, `world-${name}.zip`);
    const result = spawnSync(
      process.execPath,
      [
        resolve(root, 'scripts/nh.mjs'),
        'build',
        periodicInput,
        '--out',
        destination,
        '--samples',
        samples,
        '--format',
        'raw32',
        '--maps',
        'normalGL',
        '--tile-intervals',
        '16',
        ...region,
        '--force',
        '--json',
      ],
      { cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 },
    );
    if (result.status !== 0)
      throw new Error(result.stderr || result.stdout || `CLI build failed: ${name}`);
    const report = JSON.parse(result.stdout.trim());
    if (!report.ok) throw new Error(`CLI rejected ${name}: ${result.stdout}`);
    await writeFile(
      resolve(output, `build-${name}.json`),
      JSON.stringify(report, null, 2) + '\n',
    );
    process.stdout.write(`Verified ${destination}\n`);
  }
} finally {
  await server.close();
}
