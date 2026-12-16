import type { ElkNode, ElkPoint } from './types.js';

/**
 * Fold a long path, directed ring or fan into a grid. Work in flow/cross
 * coordinates so the same routing rules hold for all four directions.
 * Mixed graphs, ports, and user placement constraints stay with ELK.
 */
export function packLargeFlow(root: ElkNode, iconCenter: number): boolean {
  const nodes = root.children ?? [];
  const edges = root.edges ?? [];
  const ring = edges.length === nodes.length;
  if (
    !root.properties?.adaptiveFlow ||
    nodes.length < 16 ||
    (!ring && edges.length !== nodes.length - 1) ||
    nodes.some(
      (n) => n.children?.length || n.ports?.length || !n.width || !n.height
    ) ||
    edges.some(
      (e) =>
        e.sources.length !== 1 ||
        e.targets.length !== 1 ||
        e.properties?.layoutOnly ||
        e.properties?.sideHintSource ||
        e.properties?.sideHintTarget ||
        e.properties?.routing ||
        e.properties?.bidirectional
    )
  )
    return false;

  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outgoing = new Map<string, string>();
  const incoming = new Set<string>();
  for (const e of edges) {
    const a = e.sources[0],
      b = e.targets[0];
    if (!byId.has(a) || !byId.has(b) || a === b) return false;
    outgoing.set(a, b);
    incoming.add(b);
  }
  const fanOut = outgoing.size === 1 && incoming.size === edges.length;
  const fanIn = incoming.size === 1 && outgoing.size === edges.length;
  const fan = fanOut || fanIn;
  const hub = fan
    ? byId.get(fanIn ? edges[0].targets[0] : edges[0].sources[0])
    : undefined;
  const sequence: ElkNode[] = [];
  if (fan) {
    for (const n of nodes) if (n !== hub) sequence.push(n);
  } else {
    if (outgoing.size !== edges.length || incoming.size !== edges.length)
      return false;
    let current: ElkNode | undefined = ring
      ? nodes[0]
      : nodes.find((n) => !incoming.has(n.id));
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      sequence.push(current);
      const next = outgoing.get(current.id);
      current = next === undefined ? undefined : byId.get(next);
    }
    // A path plus one or more separate cycles also has n-1 edges.
    if (sequence.length !== nodes.length) return false;
  }

  const direction = root.properties.direction ?? 'LR';
  const vertical = direction === 'TB' || direction === 'BT';
  const reverse = (direction === 'BT' || direction === 'RL') !== fanIn;
  const main = (n: ElkNode) => (vertical ? n.height! : n.width!);
  const cross = (n: ElkNode) => (vertical ? n.width! : n.height!);
  const center = (n: ElkNode) =>
    vertical || n.properties?.type === 'container'
      ? cross(n) / 2
      : Math.min(iconCenter, cross(n) / 2);
  const maxMain = nodes.reduce((v, n) => Math.max(v, main(n)), 0);
  const maxCross = nodes.reduce((v, n) => Math.max(v, cross(n)), 0);
  const gap = Math.max(
    90,
    (vertical ? root.properties.declaredGapY : root.properties.declaredGapX) ??
      0
  );
  const aisle = Math.max(
    82,
    (vertical ? root.properties.declaredGapX : root.properties.declaredGapY) ??
      0
  );
  const stride = maxMain + gap;
  const pitch = maxCross + aisle;
  const targetRatio = vertical ? 0.8 : 1.45;
  const columns = Math.max(
    2,
    Math.min(
      sequence.length,
      Math.round(Math.sqrt((sequence.length * pitch * targetRatio) / stride))
    )
  );
  const rows = Math.ceil(sequence.length / columns);
  const offset = fan ? stride : 0;
  const length = offset + columns * stride;
  const breadth = rows * pitch;
  root.width = vertical ? breadth : length;
  root.height = vertical ? length : breadth;
  const point = (u: number, v: number): ElkPoint => {
    const m = reverse ? length - u : u;
    return vertical ? { x: v, y: m } : { x: m, y: v };
  };
  const positions = new Map<string, { u: number; v: number }>();
  const place = (n: ElkNode, u: number, v: number) => {
    positions.set(n.id, { u, v });
    const p = point(u + (reverse ? main(n) : 0), v - center(n));
    n.x = p.x;
    n.y = p.y;
  };
  const baseline =
    aisle / 2 + nodes.reduce((v, n) => Math.max(v, center(n)), 0);
  sequence.forEach((n, i) =>
    place(
      n,
      offset + (i % columns) * stride + (stride - main(n)) / 2,
      baseline + Math.floor(i / columns) * pitch
    )
  );
  if (hub)
    place(hub, (stride - main(hub)) / 2, baseline + ((rows - 1) * pitch) / 2);

  for (const e of edges) {
    const a = byId.get(fanIn ? e.targets[0] : e.sources[0])!;
    const b = byId.get(fanIn ? e.sources[0] : e.targets[0])!;
    const start = positions.get(a.id)!;
    const end = positions.get(b.id)!;
    const path = [point(start.u + main(a), start.v)];
    if (fan) {
      // Shared trunk and one branch per row in the aisle before the icons.
      e.properties = {
        ...e.properties,
        labelBranch: fanIn ? 'source' : 'target',
      };
      const track = end.v - baseline + aisle / 4;
      const tap =
        end.u +
        (vertical && b.properties?.type !== 'container'
          ? reverse
            ? main(b) - iconCenter
            : iconCenter
          : main(b) / 2);
      path.push(
        point(offset, start.v),
        point(offset, track),
        point(tap, track),
        point(tap, end.v - center(b))
      );
    } else if (ring && b === sequence[0]) {
      // Close the cycle outside the return aisles used by the other rows.
      path.push(
        point(length - 5, start.v),
        point(length - 5, 8),
        point(5, 8),
        point(5, end.v)
      );
    } else if (start.v !== end.v) {
      const track = end.v - baseline;
      path.push(
        point(length - 16, start.v),
        point(length - 16, track),
        point(16, track),
        point(16, end.v)
      );
    }
    if (!fan) path.push(point(end.u, end.v));
    if (fanIn) path.reverse();
    e.sections = [
      {
        id: e.sections?.[0]?.id ?? e.id + '-flow',
        startPoint: path[0],
        endPoint: path[path.length - 1],
        bendPoints: path.slice(1, -1),
      },
    ];
    delete e.junctionPoints;
  }
  return true;
}
