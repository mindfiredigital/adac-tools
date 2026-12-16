import { isLayoutOnlyEdge, LAYOUT_LINE_TYPE } from './declarative-layout.js';
import { applyLayoutPostProcessing, tryAdaptiveLayout } from './post-layout.js';
import type { ElkEdge, ElkNode } from './types.js';

function indexGraph(root: ElkNode) {
  const nodes = new Map<string, { node: ElkNode; x: number; y: number }>();
  const owners = new Map<string, string>();
  const edges: { edge: ElkEdge; frame: string }[] = [];
  function visit(node: ElkNode, left: number, top: number) {
    const x = left + (node.x ?? 0),
      y = top + (node.y ?? 0);
    nodes.set(node.id, { node, x, y });
    owners.set(node.id, node.id);
    for (const port of node.ports ?? []) owners.set(port.id, node.id);
    for (const edge of [
      ...(node.edges ?? []),
      ...(node.properties?.deferredEdges ?? []),
    ]) {
      if (!isLayoutOnlyEdge(edge))
        edges.push({ edge, frame: edge.container ?? node.id });
    }
    node.children?.forEach((child) => visit(child, x, y));
  }
  visit(root, 0, 0);
  return { nodes, edges, owners };
}

// Seed ELK's sibling order from connectivity. A nested endpoint contributes
// to its immediate group, without reparenting resources across boundaries.
function groupNeighbors(root: ElkNode) {
  const { nodes, edges, owners } = indexGraph(root);
  for (const { node } of nodes.values()) {
    const kids = node.children;
    if (
      !kids ||
      kids.length < 3 ||
      node.properties?.preserveOrder ||
      node.properties?.stackAxis ||
      node.properties?.type === LAYOUT_LINE_TYPE ||
      kids.some((k) => k.properties?.type === LAYOUT_LINE_TYPE)
    )
      continue;
    const group = new Map<string, ElkNode>();
    const mark = (child: ElkNode, parent: ElkNode) => {
      group.set(child.id, parent);
      child.children?.forEach((k) => mark(k, parent));
    };
    const links = new Map<ElkNode, Set<ElkNode>>();
    for (const k of kids) {
      mark(k, k);
      links.set(k, new Set());
    }
    for (const { edge } of edges) {
      const a = group.get(owners.get(edge.sources[0])!);
      const b = group.get(owners.get(edge.targets[0])!);
      if (!a || !b || a === b) continue;
      links.get(a)!.add(b);
      links.get(b)!.add(a);
    }
    const ordered: ElkNode[] = [];
    const seen = new Set<ElkNode>();
    for (const first of kids) {
      if (seen.has(first)) continue;
      seen.add(first);
      const start = ordered.push(first) - 1;
      for (let i = start; i < ordered.length; i++) {
        for (const next of links.get(ordered[i])!) {
          if (seen.has(next)) continue;
          seen.add(next);
          ordered.push(next);
        }
      }
    }
    node.children = ordered;
  }
}

interface Segment {
  id: string;
  lo: number;
  hi: number;
  at: number;
}

// Lengths are in pixels. A crossing costs about one extra layer of routing.
// Missing connections and geometry conflicts take precedence over aesthetics.
export function layoutQuality(root: ElkNode) {
  const { nodes, edges, owners } = indexGraph(root);
  const horizontal: Segment[] = [],
    vertical: Segment[] = [];
  let length = 0,
    bends = 0,
    crossings = 0,
    backwards = 0,
    cramped = 0;
  let whitespace = 0,
    misalignment = 0,
    unrouted = 0;
  const dir = root.properties?.direction ?? 'LR';
  const down = dir === 'TB' || dir === 'BT';
  for (const { node } of nodes.values()) {
    if (!node.children?.length) continue;
    let occupied = 0;
    for (const k of node.children) occupied += (k.width ?? 0) * (k.height ?? 0);
    whitespace += Math.max(
      0,
      (node.width ?? 0) * (node.height ?? 0) - occupied
    );
  }
  for (const { edge, frame } of edges) {
    const origin = nodes.get(frame);
    const a = nodes.get(owners.get(edge.sources[0])!);
    const b = nodes.get(owners.get(edge.targets[0])!);
    if (!origin || !a || !b || !edge.sections?.length) {
      unrouted++;
      continue;
    }
    const flow = origin.node.properties?.direction ?? dir;
    const verticalFlow = flow === 'TB' || flow === 'BT';
    const sign = flow === 'RL' || flow === 'BT' ? -1 : 1;
    const dx = b.x - a.x + ((b.node.width ?? 0) - (a.node.width ?? 0)) / 2;
    const dy = b.y - a.y + ((b.node.height ?? 0) - (a.node.height ?? 0)) / 2;
    if (!edge.properties?.bidirectional && sign * (verticalFlow ? dy : dx) < -1)
      backwards++;
    misalignment += Math.min(100, Math.abs(dx), Math.abs(dy));
    const label = edge.labels?.[0]?.text;
    let fits = !label;
    for (const section of edge.sections) {
      const pts = [
        section.startPoint,
        ...(section.bendPoints ?? []),
        section.endPoint,
      ];
      bends += pts.length - 2;
      for (let i = 1; i < pts.length; i++) {
        const p = pts[i - 1],
          q = pts[i];
        const w = Math.abs(p.x - q.x),
          h = Math.abs(p.y - q.y);
        length += w + h;
        if (
          w >=
            (label?.length ?? 0) * (root.properties?.labelSize ?? 12) * 0.56 +
              12 ||
          h >= 30
        )
          fits = true;
        if (h < 0.5)
          horizontal.push({
            id: edge.id,
            lo: origin.x + Math.min(p.x, q.x),
            hi: origin.x + Math.max(p.x, q.x),
            at: origin.y + p.y,
          });
        else if (w < 0.5)
          vertical.push({
            id: edge.id,
            lo: origin.y + Math.min(p.y, q.y),
            hi: origin.y + Math.max(p.y, q.y),
            at: origin.x + p.x,
          });
      }
    }
    if (!fits) cramped++;
  }
  for (const h of horizontal)
    for (const v of vertical) {
      if (
        h.id !== v.id &&
        v.at > h.lo + 1 &&
        v.at < h.hi - 1 &&
        h.at > v.lo + 1 &&
        h.at < v.hi - 1
      )
        crossings++;
    }
  const ratio = (root.width || 1) / (root.height || 1);
  const score =
    length +
    bends * 36 +
    crossings * 360 +
    backwards * 165 +
    cramped * 120 +
    misalignment * 0.35 +
    whitespace / 450 +
    Math.abs(Math.log(ratio / (down ? 0.8 : 1.45))) * 500;
  return {
    score,
    unrouted,
    crossings,
    length,
    bends,
    backwards,
    cramped,
    whitespace,
    misalignment,
  };
}

export async function selectLayout(
  graph: ElkNode,
  run: (input: ElkNode) => Promise<ElkNode>
) {
  const packed = tryAdaptiveLayout(graph);
  if (packed) return packed;
  const { nodes, edges } = indexGraph(graph);
  // Avoid a second full routing pass on very large graphs or trivial diagrams.
  const compare =
    nodes.size >= 14 &&
    nodes.size <= 140 &&
    edges.length >= 8 &&
    edges.length <= 100;
  const alternative = compare ? structuredClone(graph) : undefined;
  const layout = await run(graph);
  const warnings = applyLayoutPostProcessing(layout);
  const baseline = { layout, warnings };
  if (!alternative) return baseline;
  groupNeighbors(alternative);
  alternative.layoutOptions = {
    ...alternative.layoutOptions,
    'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
    // Keep distinct explicit ports, colors and line styles independent.
    ...(edges.every(
      ({ edge }) =>
        !edge.properties?.routing &&
        !edge.properties?.color &&
        !edge.properties?.style &&
        !edge.properties?.sideHintSource &&
        !edge.properties?.sideHintTarget
    )
      ? { 'elk.layered.mergeEdges': 'true' }
      : {}),
  };
  let candidate: ElkNode;
  try {
    candidate = await run(alternative);
  } catch {
    // Some compound constraints are unsupported by the alternate placer.
    return baseline;
  }
  const otherWarnings = applyLayoutPostProcessing(candidate, true);
  const before = layoutQuality(layout),
    after = layoutQuality(candidate);
  const other = indexGraph(candidate);
  const byId = new Map(other.edges.map(({ edge }) => [edge.id, edge]));
  const lostConnection = edges.some(({ edge }) => {
    const match = byId.get(edge.id);
    return (
      !match?.sections?.length ||
      match.sources[0] !== edge.sources[0] ||
      match.targets[0] !== edge.targets[0]
    );
  });
  if (
    lostConnection ||
    other.nodes.size !== nodes.size ||
    [...nodes.keys()].some((id) => !other.nodes.has(id)) ||
    other.edges.length !== edges.length ||
    after.unrouted > before.unrouted ||
    otherWarnings.some((w) => !warnings.includes(w)) ||
    after.backwards > before.backwards ||
    after.crossings > before.crossings ||
    !Number.isFinite(after.score)
  )
    return baseline;
  return after.score < before.score
    ? { layout: candidate, warnings: otherWarnings }
    : baseline;
}
