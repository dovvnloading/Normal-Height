import { describe, expect, it } from 'vitest';
import { createNode } from '../model/registry';
import type { TerrainProject } from '../model/types';
import { createWorldDefinition } from '../model/world';
import { streamWorldExport, type WorldExportOptions } from './worldExport';
import { validateGraph } from '../model/graph';
import { describeWorldGraph } from '../engine/world/capabilities';
import { prepareWorldEvaluation } from '../engine/world';
import {
  planWorldExport,
  preflightWorldExport,
  worldExportSamplesZ,
  WORLD_DOWNLOAD_LIMIT_BYTES,
} from './worldExportPlan';

function options(): WorldExportOptions {
  const source = createNode('noise', { x: 0, y: 0 }, 'source');
  source.params = { ...source.params, noiseModel: 'v3' };
  const output = createNode('output', { x: 300, y: 0 }, 'out');
  const project: TerrainProject = {
    version: 1,
    name: 'Delivery plan',
    seed: 1,
    resolution: 64,
    worldSize: 8000,
    heightScale: 1000,
    presetId: 'custom',
    graph: {
      nodes: [source, output],
      edges: [{ id: 'height', source: source.id, target: output.id, targetHandle: 'in' }],
    },
  };
  const world = createWorldDefinition(project);
  world.globalResolution = 64;
  world.tileCells = 128;
  return { project, world, samplesX: 8192, samplesZ: 8192, format: 'raw32', profile: 'generic' };
}

describe('World delivery preflight', () => {
  it('calculates independent file and download budgets and proposes an executable smaller grid', () => {
    const request = options(),
      plan = planWorldExport(request);
    expect(plan.memory.error).not.toBeNull();
    expect(plan.file.error).toBeNull();
    expect(plan.memory.estimate!.archiveBytes).toBeGreaterThan(WORLD_DOWNLOAD_LIMIT_BYTES);
    expect(plan.file.estimate!.retainedArchiveBytes).toBe(0);
    expect(plan.memory.estimate!.peakBytes - plan.file.estimate!.peakBytes).toBe(
      plan.memory.estimate!.retainedArchiveBytes,
    );
    expect(plan.memory.smallerSamples).not.toBeNull();
    const smaller = plan.memory.smallerSamples!;
    expect(() =>
      preflightWorldExport({ ...request, samplesX: smaller, samplesZ: smaller, sink: 'memory' }),
    ).not.toThrow();
  });

  it('derives exact rectangular output spacing and footprint from a selected region', () => {
    const request = options();
    request.world.domain.depth = 4000;
    request.region = { startX: 256, startZ: 0, cellsX: 256, cellsZ: 512 };
    request.samplesX = 1024;
    request.samplesZ = worldExportSamplesZ(request, request.samplesX);
    const plan = planWorldExport(request);
    expect(plan.widthMeters).toBe(2000);
    expect(plan.depthMeters).toBe(2000);
    expect(request.samplesZ).toBe(1024);
    expect(plan.spacingX).toBe(2000 / 1023);
    expect(plan.spacingZ).toBe(2000 / 1023);
    expect(plan.files).toBe(plan.memory.estimate!.tileCount + 3);
  });

  it('retains engine sample-count contracts and reports actual anisotropic spacing', () => {
    const request = options();
    request.profile = 'unity';
    request.format = 'raw16';
    request.samplesX = 1025;
    request.world.domain.depth = 4000;
    request.samplesZ = worldExportSamplesZ(request, request.samplesX);
    expect(request.samplesZ).toBe(1025);
    const plan = planWorldExport(request);
    expect(plan.spacingX).toBe(8000 / 1024);
    expect(plan.spacingZ).toBe(4000 / 1024);
    expect(plan.memory.error).toBeNull();
    expect(() => preflightWorldExport({ ...request, format: 'raw32' })).toThrow(/Unity profile/);
  });

  it('does not offer a smaller grid for unsupported graphs or invalid masks', () => {
    const request = options();
    request.project.graph.nodes[0].params.noiseModel = 'legacy';
    request.world.domain.boundary = 'periodic';
    const plan = planWorldExport(request);
    expect(plan.memory.error).not.toBeNull();
    expect(plan.file.error).not.toBeNull();
    expect(plan.memory.smallerSamples).toBeNull();
    expect(plan.file.smallerSamples).toBeNull();
    const maskRequest = options();
    maskRequest.samplesX = maskRequest.samplesZ = 256;
    maskRequest.masks = [{ nodeId: 'missing', name: 'Missing' }];
    expect(planWorldExport(maskRequest).memory.error).toMatch(/existing mask/);
  });

  it('keeps unfinished graphs structurally valid but rejects missing active primary inputs', async () => {
    for (const kind of ['output', 'remap', 'maskOutput'] as const) {
      const request = options();
      request.samplesX = request.samplesZ = 256;
      const graph = request.project.graph;
      const output = graph.nodes[1];
      graph.edges = [];
      const node = kind === 'output' ? output : createNode(kind, { x: 150, y: 0 }, 'unfinished');
      node.label = `Unfinished ${kind}`;
      if (kind !== 'output') {
        graph.nodes.push(node);
        graph.edges.push({ id: 'to-output', source: node.id, target: output.id });
      }
      expect(validateGraph(graph)).toBeNull();
      const reason = `Connect a height input to “${node.label}”.`;
      expect(describeWorldGraph(request.project, request.world).capability).toMatchObject({
        supported: false,
        reason,
      });
      const plan = planWorldExport(request);
      for (const sink of [plan.memory, plan.file]) {
        expect(sink.error).toBe(reason);
        expect(sink.smallerSamples).toBeNull();
      }
      await expect(prepareWorldEvaluation(request.project, request.world)).rejects.toThrow(reason);
    }
  });

  it.each(['a', 'b', 'neither'] as const)('rejects an active Blend missing %s', (missing) => {
    const request = options();
    request.samplesX = request.samplesZ = 256;
    const graph = request.project.graph;
    const [source, output] = graph.nodes;
    const blend = createNode('blend', { x: 150, y: 0 }, 'blend');
    blend.label = 'Incomplete blend';
    graph.nodes.push(blend);
    graph.edges = [{ id: 'out', source: blend.id, target: output.id }];
    for (const port of ['a', 'b'] as const)
      if (missing !== port && missing !== 'neither')
        graph.edges.push({ id: port, source: source.id, target: blend.id, targetHandle: port });
    expect(validateGraph(graph)).toBeNull();
    expect(() => preflightWorldExport(request)).toThrow(
      'Connect both A and B inputs to “Incomplete blend”.',
    );
  });

  it('ignores unfinished unused and bypassed secondary branches, but requires Blend A', () => {
    const request = options();
    request.samplesX = request.samplesZ = 256;
    const graph = request.project.graph;
    const [source, output] = graph.nodes;
    const blend = createNode('blend', { x: 150, y: 0 }, 'blend');
    blend.bypassed = true;
    const unused = createNode('remap', { x: 0, y: 200 }, 'unused');
    graph.nodes.push(blend, unused);
    graph.edges = [
      { id: 'a', source: source.id, target: blend.id },
      { id: 'b', source: unused.id, target: blend.id, targetHandle: 'b' },
      { id: 'out', source: blend.id, target: output.id },
    ];
    expect(() => preflightWorldExport(request)).not.toThrow();
    graph.edges = graph.edges.filter((edge) => edge.id !== 'b');
    expect(() => preflightWorldExport(request)).not.toThrow();
    graph.edges = graph.edges.filter((edge) => edge.id !== 'a');
    expect(() => preflightWorldExport(request)).toThrow(
      `Connect a height input to “${blend.label}”.`,
    );
    blend.bypassed = false;
    graph.edges.push(
      { id: 'a', source: source.id, target: blend.id },
      { id: 'b', source: source.id, target: blend.id, targetHandle: 'b' },
    );
    expect(() => preflightWorldExport(request)).not.toThrow();
  });

  it('rejects an independently unfinished selected mask before streaming or progress', async () => {
    const request = options();
    request.samplesX = request.samplesZ = 256;
    const mask = createNode('maskOutput', { x: 300, y: 200 }, 'unfinished-mask');
    mask.label = 'Unfinished mask';
    mask.bypassed = true;
    request.project.graph.nodes.push(mask);
    expect(() => preflightWorldExport(request)).not.toThrow();
    request.masks = [{ nodeId: mask.id, name: 'Coverage' }];
    const reason = 'Coverage: Connect a height input to “Unfinished mask”.';
    const plan = planWorldExport(request);
    expect(plan.memory.error).toBe(reason);
    expect(plan.file.error).toBe(reason);
    const chunks: Uint8Array[] = [];
    const progress: number[] = [];
    await expect(
      streamWorldExport(
        { ...request, sink: 'file' },
        (bytes) => {
          chunks.push(bytes);
        },
        (fraction) => {
          progress.push(fraction);
        },
      ),
    ).rejects.toThrow(reason);
    expect(chunks).toHaveLength(0);
    expect(progress).toHaveLength(0);
    request.project.graph.edges.push({
      id: 'mask-input',
      source: request.project.graph.nodes[0].id,
      target: mask.id,
    });
    expect(() => preflightWorldExport(request)).not.toThrow();
  });

  it('explains reference-stage spacing independently of dense output sampling', () => {
    const request = options();
    request.project.graph.nodes[0].params.noiseModel = 'legacy';
    const plan = planWorldExport(request);
    expect(plan.referenceSpacing).toEqual([8000 / 63, 8000 / 63]);
    expect(plan.spacingX).toBeLessThan(1);
  });
});
