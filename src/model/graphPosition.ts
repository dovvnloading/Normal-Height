/** Persisted positions are local to a node's parent, not absolute canvas coordinates.
 * Keep the established project format bounds identical in editing and storage. */
export const MAX_GRAPH_COORDINATE = 1_000_000;
export const GRAPH_POSITION_ERROR =
  'A node has an invalid position. Move nodes closer to their parent or the graph origin (coordinate limits: ±1,000,000).';

export function validGraphPosition(value: unknown): value is { x: number; y: number } {
  if (!value || typeof value !== 'object') return false;
  const { x, y } = value as Record<string, unknown>;
  const valid = (coordinate: unknown): coordinate is number =>
    typeof coordinate === 'number' &&
    Number.isFinite(coordinate) &&
    Math.abs(coordinate) <= MAX_GRAPH_COORDINATE;
  return valid(x) && valid(y);
}

export function validateGraphPositions(nodes: readonly { position: unknown }[]): string | null {
  return nodes.every((node) => validGraphPosition(node?.position)) ? null : GRAPH_POSITION_ERROR;
}
