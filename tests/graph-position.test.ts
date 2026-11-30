import { describe, expect, it } from 'vitest';
import { validateGraph } from '../src/model/graph';
import {
  GRAPH_POSITION_ERROR,
  MAX_GRAPH_COORDINATE,
  validGraphPosition,
} from '../src/model/graphPosition';
import { createGraphSnippet, pasteGraphSnippet } from '../src/model/graphClipboard';
import { createProject } from '../src/model/presets';
import { parseProject } from '../src/model/project';
import { serializeProjectFile } from '../src/model/projectStorage';
import { createNode } from '../src/model/registry';
import type { TerrainNode } from '../src/model/types';

function fixture() {
  const source = createNode('noise', { x: 999990, y: 100 }, 'source');
  const output = createNode('output', { x: 999500, y: 100 }, 'output');
  return {
    ...createProject(),
    graph: {
      nodes: [source, output],
      edges: [{ id: 'edge', source: source.id, target: output.id }],
    },
  };
}

describe('portable graph coordinate contract', () => {
  it.each([
    { x: MAX_GRAPH_COORDINATE, y: -MAX_GRAPH_COORDINATE },
    { x: -MAX_GRAPH_COORDINATE, y: MAX_GRAPH_COORDINATE },
    { x: 0.125, y: -0.25 },
  ])('round-trips valid positions %j without clamping', (position) => {
    const project = fixture();
    project.graph.nodes[0].position = position;
    expect(validGraphPosition(position)).toBe(true);
    expect(validateGraph(project.graph)).toBeNull();
    expect(parseProject(JSON.parse(serializeProjectFile(project))).graph.nodes[0].position).toEqual(
      position,
    );
  });

  it.each([
    { x: MAX_GRAPH_COORDINATE + 0.01, y: 0 },
    { x: 0, y: -MAX_GRAPH_COORDINATE - 0.01 },
    { x: -MAX_GRAPH_COORDINATE - 1, y: 0 },
    { x: 0, y: MAX_GRAPH_COORDINATE + 1 },
    { x: NaN, y: 0 },
    { x: 0, y: Infinity },
    { x: -Infinity, y: 0 },
    { x: '1', y: 0 },
    { x: 1 },
    null,
    undefined,
  ])('rejects invalid positions %j at all document boundaries', (position) => {
    const project = fixture();
    project.graph.nodes[0].position = position as TerrainNode['position'];
    expect(validGraphPosition(position)).toBe(false);
    expect(validateGraph(project.graph)).toBe(GRAPH_POSITION_ERROR);
    expect(() => parseProject(project)).toThrow(GRAPH_POSITION_ERROR);
    expect(() => serializeProjectFile(project)).toThrow(GRAPH_POSITION_ERROR);
  });

  it('rejects both duplicate offsets and a move without modifying the source document', () => {
    const project = fixture();
    const before = structuredClone(project);
    const source = project.graph.nodes[0];
    for (const offset of [{ x: 35, y: 180 }, { x: 32, y: 32 }]) {
      const copy = {
        ...source,
        id: 'copy',
        position: { x: source.position.x + offset.x, y: source.position.y + offset.y },
      };
      expect(validateGraph({ ...project.graph, nodes: [...project.graph.nodes, copy] })).toBe(
        GRAPH_POSITION_ERROR,
      );
    }
    const moved = { ...source, position: { x: MAX_GRAPH_COORDINATE + 1, y: 100 } };
    expect(validateGraph({ ...project.graph, nodes: [moved, project.graph.nodes[1]] })).toBe(
      GRAPH_POSITION_ERROR,
    );
    expect(project).toEqual(before);
    expect(parseProject(JSON.parse(serializeProjectFile(project))).graph.nodes[0].position).toEqual(
      source.position,
    );
  });

  it('preserves valid parent-local positions but rejects an out-of-range detachment', () => {
    const project = fixture();
    const group = createNode('group', { x: MAX_GRAPH_COORDINATE, y: 0 }, 'group');
    const child = { ...project.graph.nodes[0], parentId: group.id, position: { x: 40, y: 60 } };
    project.graph.nodes = [group, child, project.graph.nodes[1]];
    const before = structuredClone(project);
    expect(validateGraph(project.graph)).toBeNull();
    expect(parseProject(JSON.parse(serializeProjectFile(project))).graph.nodes[1].position).toEqual(
      child.position,
    );
    const detached = {
      ...child,
      parentId: undefined,
      position: { x: group.position.x + child.position.x, y: child.position.y },
    };
    expect(validateGraph({ ...project.graph, nodes: [detached, project.graph.nodes[2]] })).toBe(
      GRAPH_POSITION_ERROR,
    );
    expect(project).toEqual(before);
  });

  it('admits exact-boundary pastes and rejects overflow without mutating the destination', () => {
    const project = fixture();
    const before = structuredClone(project);
    const snippet = createGraphSnippet(project, ['source']);
    const pasted = pasteGraphSnippet(project, snippet, {
      x: -MAX_GRAPH_COORDINATE,
      y: MAX_GRAPH_COORDINATE,
    });
    expect(pasted.project.graph.nodes.at(-1)?.position).toEqual({
      x: -MAX_GRAPH_COORDINATE,
      y: MAX_GRAPH_COORDINATE,
    });
    expect(() => parseProject(JSON.parse(serializeProjectFile(pasted.project)))).not.toThrow();
    expect(() =>
      pasteGraphSnippet(project, snippet, { x: -MAX_GRAPH_COORDINATE - 1, y: 0 }),
    ).toThrow(/coordinate limits/);
    expect(project).toEqual(before);
  });
});
