import type { ElkEdge, ElkEdgeSection, ElkNode } from './types.js';
import {
  DEFAULT_CONTAINER_BOX,
  isLayoutOnlyEdge,
  LAYOUT_LINE_TYPE,
} from './declarative-layout.js';

/**
 * Runs on the node tree returned by ELK. It realises the parts of the
 * declarative layout ELK cannot express itself:
 *
 *  - `align`   cross-axis placement of each item within its line
 *  - `justify` main-axis distribution of each line within the container
 *  - `maxSize` ceilings, which ELK's layered algorithm does not enforce
 *
 * Nodes are moved in their parent's coordinate frame (so descendants follow),
 * and every edge attached to a moved node is re-attached and re-routed.
 *
 * Returns human-readable warnings (e.g. a container larger than its maxSize).
 */
export function applyLayoutPostProcessing(layout: ElkNode): string[] {
  const warnings: string[] = [];
  const pre = absolutePositions(layout);
  const preSize = sizes(layout);

  let moved = false;
  walk(layout, (node) => {
    if (node.properties?.stackAxis && restack(node)) moved = true;
  });
  const arrangeAll = () =>
    walk(layout, (node) => {
      if (
        node.properties?.arrangement &&
        arrange(node, iconBandHeightOf(layout))
      )
        moved = true;
    });
  arrangeAll();
  // trimming shrinks boxes, so containers that hold them are arranged again
  if (tightenArranged(layout)) {
    moved = true;
    arrangeAll();
  }
  if (equalizeSiblingContainerCrossSizes(layout)) {
    moved = true;
    arrangeAll();
  }
  if (alignRootContainers(layout)) moved = true;

  if (moved) fixEdges(layout, pre, preSize);
  if (compactHorizontalSpacing(layout)) {
    const preCompact = absolutePositions(layout);
    const preCompactSize = sizes(layout);
    // Re-sync moved flags by fixing edges against pre-compaction coordinates:
    // handled inside compactHorizontalSpacing via fixEdges.
    void preCompact;
    void preCompactSize;
  }
  routeDeferredEdges(layout);
  attachHintedSides(layout);
  distributeEdgeEnds(layout);
  avoidCrossedContainers(layout);
  routeClearOfObstacles(layout);
  separateParallelRuns(layout);
  // checked last, against the final (trimmed / straightened) boxes
  walk(layout, (node) => {
    checkMaxSize(node, warnings);
  });
  return warnings;
}

function sizes(root: ElkNode): Map<string, { w: number; h: number }> {
  const map = new Map<string, { w: number; h: number }>();
  walk(root, (n) => map.set(n.id, { w: n.width ?? 0, h: n.height ?? 0 }));
  return map;
}

/** Moves `p` onto the nearest border of `b` (all in one frame). */
function snapToBorder(p: Pt, b: AbsBox): Pt {
  const x = Math.min(Math.max(p.x, b.x), b.x + b.w);
  const y = Math.min(Math.max(p.y, b.y), b.y + b.h);
  const d = [
    { v: Math.abs(x - b.x), pt: { x: b.x, y } },
    { v: Math.abs(b.x + b.w - x), pt: { x: b.x + b.w, y } },
    { v: Math.abs(y - b.y), pt: { x, y: b.y } },
    { v: Math.abs(b.y + b.h - y), pt: { x, y: b.y + b.h } },
  ].sort((a, c) => a.v - c.v);
  return d[0].pt;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

type Pt = { x: number; y: number };

function walk(node: ElkNode, fn: (n: ElkNode) => void): void {
  fn(node);
  node.children?.forEach((c) => walk(c, fn));
}

function absolutePositions(root: ElkNode): Map<string, Pt> {
  const map = new Map<string, Pt>();
  const visit = (n: ElkNode, ox: number, oy: number) => {
    const x = ox + (n.x ?? 0);
    const y = oy + (n.y ?? 0);
    map.set(n.id, { x, y });
    n.children?.forEach((c) => visit(c, x, y));
  };
  visit(root, 0, 0);
  return map;
}

function checkMaxSize(node: ElkNode, warnings: string[]): void {
  const max = node.properties?.maxSize;
  if (!max) return;
  if (max.width !== undefined && (node.width ?? 0) > max.width + 0.5) {
    warnings.push(
      `"${node.id}" is ${Math.round(node.width ?? 0)}px wide, wider than its maxSize.width (${max.width}px); its content does not fit`
    );
  }
  if (max.height !== undefined && (node.height ?? 0) > max.height + 0.5) {
    warnings.push(
      `"${node.id}" is ${Math.round(node.height ?? 0)}px tall, taller than its maxSize.height (${max.height}px); its content does not fit`
    );
  }
}

/**
 * ELK does not keep declaration order among siblings that share a layer, so
 * re-stack them (along the axis they are stacked on) in declared order.
 */
function restack(node: ElkNode): boolean {
  const horizontal = node.properties!.stackAxis === 'horizontal';
  const kids = node.children ?? [];
  if (kids.length < 2) return false;

  const pos = (k: ElkNode) => (horizontal ? k.x : k.y) ?? 0;
  const size = (k: ElkNode) => (horizontal ? k.width : k.height) ?? 0;

  const sorted = [...kids].sort((a, b) => pos(a) - pos(b));
  let gap = node.properties?.stackGap;
  if (gap === undefined) {
    gap = Number.POSITIVE_INFINITY;
    for (let i = 1; i < sorted.length; i++) {
      const g = pos(sorted[i]) - (pos(sorted[i - 1]) + size(sorted[i - 1]));
      if (g >= 0) gap = Math.min(gap, g);
    }
    if (!Number.isFinite(gap)) gap = 40;
  }

  let cursor = pos(sorted[0]);
  let moved = false;
  for (const kid of kids) {
    if (Math.abs(pos(kid) - cursor) > 0.01) {
      if (horizontal) kid.x = cursor;
      else kid.y = cursor;
      moved = true;
    }
    cursor += size(kid) + gap;
  }
  if (node.properties?.stackGap !== undefined) {
    const pad = node.properties?.arrangement?.padding;
    const needed =
      cursor - gap + (horizontal ? (pad?.right ?? 30) : (pad?.bottom ?? 30));
    if (horizontal && node.width !== undefined && needed > node.width + 0.5) {
      node.width = Math.round(needed);
      moved = true;
    } else if (
      !horizontal &&
      node.height !== undefined &&
      needed > node.height + 0.5
    ) {
      node.height = Math.round(needed);
      moved = true;
    }
  }
  return moved;
}

interface Item {
  node: ElkNode;
  /** Offset of the node's parent frame inside the container frame. */
  ox: number;
  oy: number;
}

/** Returns true when any node was moved. */
function arrange(
  container: ElkNode,
  iconBandH: number = DEFAULT_ICON_BAND_HEIGHT
): boolean {
  const arrangement = container.properties!.arrangement!;
  const horizontal = arrangement.mainAxis === 'horizontal';
  const children = container.children ?? [];
  const groups = children.filter(
    (c) => c.properties?.type === LAYOUT_LINE_TYPE
  );

  const lines: Item[][] =
    groups.length > 0
      ? groups.map((g) =>
          (g.children ?? []).map((node) => ({
            node,
            ox: g.x ?? 0,
            oy: g.y ?? 0,
          }))
        )
      : [children.map((node) => ({ node, ox: 0, oy: 0 }))];

  const pad = arrangement.padding;
  const innerStart = horizontal ? pad.left : pad.top;
  const innerEnd =
    (horizontal ? container.width : container.height) !== undefined
      ? horizontal
        ? container.width! - pad.right
        : container.height! - pad.bottom
      : innerStart;

  const mainStart = (i: Item) =>
    (horizontal ? i.node.x : i.node.y)! + (horizontal ? i.ox : i.oy);
  const mainSize = (i: Item) =>
    (horizontal ? i.node.width : i.node.height) ?? 0;
  const crossStart = (i: Item) =>
    (horizontal ? i.node.y : i.node.x)! + (horizontal ? i.oy : i.ox);
  const crossSize = (i: Item) =>
    (horizontal ? i.node.height : i.node.width) ?? 0;
  const shiftMain = (i: Item, d: number) => {
    if (horizontal) i.node.x = (i.node.x ?? 0) + d;
    else i.node.y = (i.node.y ?? 0) + d;
  };
  const shiftCross = (i: Item, d: number) => {
    if (horizontal) i.node.y = (i.node.y ?? 0) + d;
    else i.node.x = (i.node.x ?? 0) + d;
  };

  // Across a row, a leaf node is centred on its icon rather than on its box,
  // which also holds the caption; containers are centred on their box.
  const centerOffset = (i: Item) =>
    horizontal && (i.node.children?.length ?? 0) === 0
      ? Math.min(ICON_BAND_TOP + iconBandH / 2, crossSize(i) / 2)
      : crossSize(i) / 2;

  let moved = false;
  const move = (fn: () => void, d: number) => {
    if (Math.abs(d) > 0.01) {
      fn();
      moved = true;
    }
  };

  for (const line of lines) {
    if (line.length === 0) continue;

    // align: cross-axis placement within the band the line occupies
    if (arrangement.align) {
      let bandStart = Math.min(...line.map(crossStart));
      let bandEnd = Math.max(...line.map((i) => crossStart(i) + crossSize(i)));
      // A lone line aligns within the container's inner box, not just among
      // its own items, so a box wider than its content centres the content.
      const crossExtent = horizontal ? container.height : container.width;
      if (
        lines.length === 1 &&
        !arrangement.fitToItems &&
        crossExtent !== undefined
      ) {
        const from = horizontal ? pad.top : pad.left;
        const to = crossExtent - (horizontal ? pad.bottom : pad.right);
        if (to - from > bandEnd - bandStart) {
          bandStart = from;
          bandEnd = to;
        }
      }
      for (const item of line) {
        // centring a leaf on its icon must not push its caption out of the
        // band; the band always holds the item, so clamping is enough
        const target =
          arrangement.align === 'start'
            ? bandStart
            : arrangement.align === 'end'
              ? bandEnd - crossSize(item)
              : Math.min(
                  Math.max(
                    bandStart + (bandEnd - bandStart) / 2 - centerOffset(item),
                    bandStart
                  ),
                  Math.max(bandStart, bandEnd - crossSize(item))
                );
        const d = target - crossStart(item);
        move(() => shiftCross(item, d), d);
      }
    }

    // justify: main-axis distribution inside the container's inner box
    if (arrangement.justify && arrangement.justify !== 'start') {
      const sorted = [...line].sort((a, b) => mainStart(a) - mainStart(b));
      const first = mainStart(sorted[0]);
      const span =
        Math.max(...sorted.map((i) => mainStart(i) + mainSize(i))) - first;
      const slack = innerEnd - innerStart - span;
      if (slack > 0.01) {
        const base = innerStart - first;
        const n = sorted.length;
        sorted.forEach((item, idx) => {
          let d = base;
          switch (arrangement.justify) {
            case 'center':
              d += slack / 2;
              break;
            case 'end':
              d += slack;
              break;
            case 'space-between':
              d += n > 1 ? (slack / (n - 1)) * idx : slack / 2;
              break;
            case 'space-around':
              d += (slack / n) * (idx + 0.5);
              break;
          }
          move(() => shiftMain(item, d), d);
        });
      }
    } else if (lines.length > 1 && arrangement.mainAxis === 'vertical') {
      // Multi-column vertical stacks shouldn't keep stale ELK Y-offsets
      // left over after restack() reordered sibling columns.
      const sorted = [...line].sort((a, b) => mainStart(a) - mainStart(b));
      const d = innerStart - mainStart(sorted[0]);
      if (Math.abs(d) > 0.5) {
        for (const item of line) move(() => shiftMain(item, d), d);
      }
    }
  }
  return moved;
}

function alignRootContainers(root: ElkNode): boolean {
  if (root.properties?.arrangement?.align) return false;
  const kids = root.children ?? [];
  if (kids.length < 2) return false;

  const abs = absolutePositions(root);
  const nodes = new Map<string, ElkNode>();
  const ownerOf = new Map<string, string>();
  const topContainerOf = new Map<string, ElkNode>();
  const index = (n: ElkNode, top?: ElkNode) => {
    nodes.set(n.id, n);
    n.ports?.forEach((p) => ownerOf.set(p.id, n.id));
    if (top) topContainerOf.set(n.id, top);
    n.children?.forEach((c) => index(c, top ?? c));
  };
  kids.forEach((k) => index(k, k));
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;

  const iconBandH = iconBandHeightOf(root);
  const attachAbsY = (n: ElkNode, p: Pt) =>
    p.y +
    (isIconNode(n)
      ? ICON_BAND_TOP + Math.min(iconBandH, (n.height ?? 0) - ICON_BAND_TOP) / 2
      : (n.height ?? 0) / 2);

  const dyBoundsByContainer = new Map<string, { min: number; max: number }>();
  const recordDy = (id: string, dy: number) => {
    const cur = dyBoundsByContainer.get(id);
    if (cur) {
      if (dy < cur.min) cur.min = dy;
      if (dy > cur.max) cur.max = dy;
    } else {
      dyBoundsByContainer.set(id, { min: dy, max: dy });
    }
  };
  walk(root, (n) => {
    (n.edges ?? []).forEach((edge: ElkEdge) => {
      if (isLayoutOnlyEdge(edge)) return;
      if (edge.properties?.sideHintSource || edge.properties?.sideHintTarget)
        return;
      const srcId = owner(edge.sources?.[0]);
      const tgtId = owner(edge.targets?.[0]);
      const srcTop = srcId ? topContainerOf.get(srcId) : undefined;
      const tgtTop = tgtId ? topContainerOf.get(tgtId) : undefined;
      if (!srcTop || !tgtTop || srcTop === tgtTop) return;
      const srcNode = srcId ? nodes.get(srcId) : undefined;
      const tgtNode = tgtId ? nodes.get(tgtId) : undefined;
      const srcPos = srcId ? abs.get(srcId) : undefined;
      const tgtPos = tgtId ? abs.get(tgtId) : undefined;
      if (!srcNode || !tgtNode || !srcPos || !tgtPos) return;
      const srcH = srcTop.height ?? 0;
      const tgtH = tgtTop.height ?? 0;
      const srcIsContainer = (srcTop.children?.length ?? 0) > 0;
      const tgtIsContainer = (tgtTop.children?.length ?? 0) > 0;
      if (srcIsContainer && tgtIsContainer && tgtH > srcH + 10) {
        const dy = attachAbsY(tgtNode, tgtPos) - attachAbsY(srcNode, srcPos);
        recordDy(srcTop.id, dy);
      } else if (tgtIsContainer && srcIsContainer && srcH > tgtH + 10) {
        const dy = attachAbsY(srcNode, srcPos) - attachAbsY(tgtNode, tgtPos);
        recordDy(tgtTop.id, dy);
      }
    });
  });

  const pad = innerPadding(root, true);
  let moved = false;
  for (const c of kids) {
    const bounds = dyBoundsByContainer.get(c.id);
    if (!bounds) continue;
    const { min: minDy, max: maxDy } = bounds;
    if (maxDy - minDy > 32) continue;
    const dy = (minDy + maxDy) / 2;
    if (Math.abs(dy) < 0.75) continue;
    const x = c.x ?? 0;
    const y = (c.y ?? 0) + dy;
    const w = c.width ?? 0;
    const h = c.height ?? 0;
    if (
      y < pad.top ||
      (root.height !== undefined && y + h > root.height - pad.bottom)
    ) {
      continue;
    }
    const clash = kids.some(
      (s) =>
        s !== c &&
        x < (s.x ?? 0) + (s.width ?? 0) + 8 &&
        (s.x ?? 0) < x + w + 8 &&
        y < (s.y ?? 0) + (s.height ?? 0) + 8 &&
        (s.y ?? 0) < y + h + 8
    );
    if (clash) continue;
    c.y = y;
    moved = true;
  }
  return moved;
}

/**
 * Re-attaches edges to nodes that were moved, working in the edge's own
 * container frame. Edges whose two ends moved together are translated; edges
 * whose ends moved apart are re-routed with a single orthogonal Z.
 */
function fixEdges(
  root: ElkNode,
  pre: Map<string, Pt>,
  preSize: Map<string, { w: number; h: number }>
): void {
  const post = absolutePositions(root);
  const nodes = new Map<string, ElkNode>();
  walk(root, (n) => nodes.set(n.id, n));
  const resized = (id: string | undefined): boolean => {
    const before = id ? preSize.get(id) : undefined;
    const n = id ? nodes.get(id) : undefined;
    return (
      !!before &&
      !!n &&
      (Math.abs(before.w - (n.width ?? 0)) > 0.01 ||
        Math.abs(before.h - (n.height ?? 0)) > 0.01)
    );
  };
  const delta = (id: string | undefined): Pt => {
    const a = id ? pre.get(id) : undefined;
    const b = id ? post.get(id) : undefined;
    return a && b ? { x: b.x - a.x, y: b.y - a.y } : { x: 0, y: 0 };
  };

  const ownerOf = new Map<string, string>();
  walk(root, (n) => {
    n.ports?.forEach((p) => ownerOf.set(p.id, n.id));
  });
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;

  walk(root, (n) => {
    (n.edges ?? []).forEach((edge: ElkEdge) => {
      const frame = edge.container ?? n.id;
      const dFrame = delta(frame);
      const sourceId = owner(edge.sources?.[0]);
      const targetId = owner(edge.targets?.[0]);
      const ds = delta(sourceId);
      const dt = delta(targetId);
      const together = ds.x === dt.x && ds.y === dt.y;
      const sourceResized = resized(sourceId);
      const targetResized = resized(targetId);
      if (
        together &&
        ds.x === dFrame.x &&
        ds.y === dFrame.y &&
        !sourceResized &&
        !targetResized
      ) {
        return;
      }

      const toFrame = (p: Pt, d: Pt): Pt => ({
        x: p.x + d.x - dFrame.x,
        y: p.y + d.y - dFrame.y,
      });
      const framePos = post.get(frame) ?? { x: 0, y: 0 };
      /** The node's final box in the edge's frame. */
      const boxInFrame = (id: string): AbsBox | undefined => {
        const n = nodes.get(id);
        const p = post.get(id);
        return n && p
          ? {
              x: p.x - framePos.x,
              y: p.y - framePos.y,
              w: n.width ?? 0,
              h: n.height ?? 0,
            }
          : undefined;
      };
      const reattach = (p: Pt, id: string | undefined, isResized: boolean) => {
        const box = isResized && id ? boxInFrame(id) : undefined;
        return box ? snapToBorder(p, box) : p;
      };

      edge.sections?.forEach((section) => {
        const start = reattach(
          toFrame(section.startPoint, ds),
          sourceId,
          sourceResized
        );
        const end = reattach(
          toFrame(section.endPoint, dt),
          targetId,
          targetResized
        );
        if (together && !sourceResized && !targetResized) {
          section.bendPoints = section.bendPoints?.map((b) => toFrame(b, ds));
        } else {
          const firstTarget = section.bendPoints?.[0] ?? section.endPoint;
          const horizontalFirst =
            Math.abs(firstTarget.x - section.startPoint.x) >=
            Math.abs(firstTarget.y - section.startPoint.y);
          section.bendPoints = horizontalFirst
            ? zRoute(start, end, true)
            : zRoute(start, end, false);
        }
        section.startPoint = start;
        section.endPoint = end;
      });
    });
  });
}

/**
 * Sets `axis` of the end point `pts[i]` to `value` and carries along the run of
 * corners behind it that lay on the same line (ELK often leaves a collinear
 * point there), so the segment that joins the run to the rest of the route
 * stays perpendicular. The far end of the route (`pts[0]` / `pts[last]`) is
 * never part of the run.
 */
function shiftEndRun(
  pts: Pt[],
  i: number,
  axis: 'x' | 'y',
  value: number
): void {
  const old = pts[i][axis];
  const step = i === 0 ? 1 : -1;
  pts[i][axis] = value;
  for (
    let j = i + step;
    j > 0 && j < pts.length - 1 && Math.abs(pts[j][axis] - old) < 0.75;
    j += step
  ) {
    pts[j][axis] = value;
  }
}

function zRoute(start: Pt, end: Pt, horizontalFirst: boolean): Pt[] {
  if (horizontalFirst) {
    if (start.y === end.y) return [];
    const mx = (start.x + end.x) / 2;
    return [
      { x: mx, y: start.y },
      { x: mx, y: end.y },
    ];
  }
  if (start.x === end.x) return [];
  const my = (start.y + end.y) / 2;
  return [
    { x: start.x, y: my },
    { x: end.x, y: my },
  ];
}

// ── Deferred edges ──────────────────────────────────────────────────────────

const SIDE_VECTOR: Record<string, Pt> = {
  WEST: { x: -1, y: 0 },
  EAST: { x: 1, y: 0 },
  NORTH: { x: 0, y: -1 },
  SOUTH: { x: 0, y: 1 },
};

interface AbsBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Route between two boxes that are separated along one axis: a straight line
 * across the facing borders when they overlap on the other axis, otherwise one
 * orthogonal Z between the facing sides. `undefined` when the boxes overlap.
 */
function facingRoute(
  s: AbsBox,
  t: AbsBox
): { start: Pt; end: Pt; bends: Pt[] } | undefined {
  const MIN_OVERLAP = 20;
  const below = t.y >= s.y + s.h;
  const above = s.y >= t.y + t.h;
  const rightOf = t.x >= s.x + s.w;
  const leftOf = s.x >= t.x + t.w;

  if (below || above) {
    const y1 = below ? s.y + s.h : s.y;
    const y2 = below ? t.y : t.y + t.h;
    const lo = Math.max(s.x, t.x);
    const hi = Math.min(s.x + s.w, t.x + t.w);
    if (hi - lo >= MIN_OVERLAP) {
      const x = (lo + hi) / 2;
      return { start: { x, y: y1 }, end: { x, y: y2 }, bends: [] };
    }
    const start = { x: s.x + s.w / 2, y: y1 };
    const end = { x: t.x + t.w / 2, y: y2 };
    return { start, end, bends: zRoute(start, end, false) };
  }
  if (rightOf || leftOf) {
    const x1 = rightOf ? s.x + s.w : s.x;
    const x2 = rightOf ? t.x : t.x + t.w;
    const lo = Math.max(s.y, t.y);
    const hi = Math.min(s.y + s.h, t.y + t.h);
    if (hi - lo >= MIN_OVERLAP) {
      const y = (lo + hi) / 2;
      return { start: { x: x1, y }, end: { x: x2, y }, bends: [] };
    }
    const start = { x: x1, y: s.y + s.h / 2 };
    const end = { x: x2, y: t.y + t.h / 2 };
    return { start, end, bends: zRoute(start, end, true) };
  }
  return undefined;
}

interface Seg {
  a: Pt;
  b: Pt;
}

/**
 * Route for an edge that runs back against the flow, from a node on the right
 * to a box on the left that lies above or below it: out of the node's left
 * side, along a free corridor and band, and into the bottom (or top) of the
 * box. The corridor and band are searched so that no run touches a foreign box
 * or lies on another edge; the cheapest free route wins.
 */
function routeAroundBoxes(
  from: AbsBox,
  to: AbsBox,
  foreign: (AbsBox & { id: string })[],
  others: Seg[],
  bounds: { w: number; h: number }
): { start: Pt; end: Pt; bends: Pt[] } | undefined {
  if (to.x + to.w > from.x) return undefined;
  const below = from.y + from.h / 2 > to.y + to.h;
  const above = from.y + from.h / 2 < to.y;
  if (!below && !above) return undefined;

  const start: Pt = { x: from.x, y: from.y + from.h / 2 };
  const end: Pt = { x: to.x + to.w / 2, y: below ? to.y + to.h : to.y };
  const m = ROUTE_CLEARANCE;
  const STEP = 4;

  const touches = (p: Pt, q: Pt) => {
    const x0 = Math.min(p.x, q.x);
    const x1 = Math.max(p.x, q.x);
    const y0 = Math.min(p.y, q.y);
    const y1 = Math.max(p.y, q.y);
    return foreign.some(
      (b) =>
        x1 > b.x - m && x0 < b.x + b.w + m && y1 > b.y - m && y0 < b.y + b.h + m
    );
  };
  const overlaps = (p: Pt, q: Pt) => {
    const horizontal = Math.abs(p.y - q.y) < 0.5;
    return others.some((o) => {
      const oh = Math.abs(o.a.y - o.b.y) < 0.5;
      if (oh !== horizontal) return false;
      if (horizontal) {
        return (
          Math.abs(o.a.y - p.y) < 10 &&
          Math.min(Math.max(o.a.x, o.b.x), Math.max(p.x, q.x)) -
            Math.max(Math.min(o.a.x, o.b.x), Math.min(p.x, q.x)) >
            2
        );
      }
      return (
        Math.abs(o.a.x - p.x) < 10 &&
        Math.min(Math.max(o.a.y, o.b.y), Math.max(p.y, q.y)) -
          Math.max(Math.min(o.a.y, o.b.y), Math.min(p.y, q.y)) >
          2
      );
    });
  };

  let best: { cost: number; pts: Pt[] } | undefined;
  const yFrom = below ? end.y + m : 0;
  const yTo = below ? bounds.h : end.y - m;
  const ys = new Set<number>([start.y]);
  for (let y = yFrom; y <= yTo; y += STEP) ys.add(y);
  for (let xv = start.x - m; xv >= end.x; xv -= STEP) {
    if (touches(start, { x: xv, y: start.y })) continue;
    if (overlaps(start, { x: xv, y: start.y })) continue;
    for (const yh of ys) {
      if (below ? yh < end.y + m : yh > end.y - m) continue;
      const p1 = { x: xv, y: start.y };
      const p2 = { x: xv, y: yh };
      const p3 = { x: end.x, y: yh };
      if (touches(p1, p2) || touches(p2, p3) || touches(p3, end)) continue;
      if (overlaps(p1, p2) || overlaps(p2, p3) || overlaps(p3, end)) continue;
      const pts = [start, p1, p2, p3, end].filter(
        (p, i, all) => i === 0 || p.x !== all[i - 1].x || p.y !== all[i - 1].y
      );
      const bends = pts.length - 2;
      const length = pts
        .slice(1)
        .reduce(
          (sum, p, i) =>
            sum + Math.abs(p.x - pts[i].x) + Math.abs(p.y - pts[i].y),
          0
        );
      const cost = length + 40 * bends;
      if (!best || cost < best.cost) best = { cost, pts };
    }
  }
  if (!best) return undefined;
  return { start, end, bends: best.pts.slice(1, -1) };
}

/**
 * Routes the edges the builder withheld from layering (see
 * `deferLineCrossingEdges`) between the final node boxes, as one orthogonal
 * Z, and appends them to the container that owns them.
 */
function routeDeferredEdges(root: ElkNode): void {
  const abs = absolutePositions(root);
  const nodes = new Map<string, ElkNode>();
  const portSide = new Map<string, { owner: string; side?: string }>();
  walk(root, (n) => {
    nodes.set(n.id, n);
    n.ports?.forEach((p) =>
      portSide.set(p.id, {
        owner: n.id,
        side: (p.layoutOptions as Record<string, string> | undefined)?.[
          'elk.port.side'
        ],
      })
    );
  });

  const anchor = (
    ref: string,
    towards: Pt
  ): { point: Pt; vertical: boolean } | undefined => {
    const port = portSide.get(ref);
    const node = nodes.get(port?.owner ?? ref);
    const pos = abs.get(port?.owner ?? ref);
    if (!node || !pos) return undefined;
    const w = node.width ?? 0;
    const h = node.height ?? 0;
    const cx = pos.x + w / 2;
    const cy = pos.y + h / 2;

    if (port?.side && SIDE_VECTOR[port.side]) {
      const v = SIDE_VECTOR[port.side];
      return {
        point: { x: cx + (v.x * w) / 2, y: cy + (v.y * h) / 2 },
        vertical: v.y !== 0,
      };
    }
    // Leave through the side that faces the other end.
    const dx = towards.x - cx;
    const dy = towards.y - cy;
    const vertical = Math.abs(dy) * w >= Math.abs(dx) * h;
    return vertical
      ? { point: { x: cx, y: cy + (dy >= 0 ? h / 2 : -h / 2) }, vertical }
      : { point: { x: cx + (dx >= 0 ? w / 2 : -w / 2), y: cy }, vertical };
  };

  const center = (ref: string): Pt | undefined => {
    const id = portSide.get(ref)?.owner ?? ref;
    const n = nodes.get(id);
    const p = abs.get(id);
    return n && p
      ? { x: p.x + (n.width ?? 0) / 2, y: p.y + (n.height ?? 0) / 2 }
      : undefined;
  };

  const parentOf = new Map<string, string | undefined>();
  const indexParents = (n: ElkNode, parent?: ElkNode) => {
    parentOf.set(n.id, parent?.id);
    n.children?.forEach((c) => indexParents(c, n));
  };
  indexParents(root);
  const lineageOf = (id: string): Set<string> => {
    const set = new Set<string>();
    for (let c: string | undefined = id; c; c = parentOf.get(c)) set.add(c);
    return set;
  };
  /** Boxes a route between the two nodes must keep clear of. */
  const foreignBoxes = (a: string, b: string) => {
    const related = new Set([...lineageOf(a), ...lineageOf(b)]);
    const out: (AbsBox & { id: string })[] = [];
    nodes.forEach((n, id) => {
      const p = abs.get(id);
      if (!p || n === root || n.properties?.type === LAYOUT_LINE_TYPE) return;
      if (related.has(id)) return;
      // anything inside the target or source belongs to it
      const lineage = lineageOf(id);
      if (lineage.has(a) || lineage.has(b)) return;
      out.push({ id, ...p, w: n.width ?? 0, h: n.height ?? 0 });
    });
    return out;
  };
  /** Runs of the edges routed so far. */
  const existingSegments = (): Seg[] => {
    const segs: Seg[] = [];
    walk(root, (n) => {
      (n.edges ?? []).forEach((edge: ElkEdge) => {
        if (isLayoutOnlyEdge(edge)) return;
        const origin = abs.get(edge.container ?? n.id) ?? { x: 0, y: 0 };
        edge.sections?.forEach((sec) => {
          const pts = [
            sec.startPoint,
            ...(sec.bendPoints ?? []),
            sec.endPoint,
          ].map((p) => ({ x: p.x + origin.x, y: p.y + origin.y }));
          pts.slice(1).forEach((p, i) => segs.push({ a: pts[i], b: p }));
        });
      });
    });
    return segs;
  };

  walk(root, (container) => {
    const deferred = container.properties?.deferredEdges;
    if (!deferred || deferred.length === 0) return;
    const origin = abs.get(container.id) ?? { x: 0, y: 0 };
    const toFrame = (p: Pt): Pt => ({ x: p.x - origin.x, y: p.y - origin.y });

    for (const edge of deferred) {
      const sc = center(edge.sources[0]);
      const tc = center(edge.targets[0]);
      if (!sc || !tc) continue;

      // Without an explicit port side, leave through the facing borders.
      const sourceId = portSide.get(edge.sources[0])?.owner ?? edge.sources[0];
      const targetId = portSide.get(edge.targets[0])?.owner ?? edge.targets[0];
      const explicitSide =
        portSide.get(edge.sources[0])?.side ||
        portSide.get(edge.targets[0])?.side;
      const sn = nodes.get(sourceId);
      const tn = nodes.get(targetId);
      const sp = abs.get(sourceId);
      const tp = abs.get(targetId);
      const facing =
        !explicitSide && sn && tn && sp && tp
          ? facingRoute(
              { ...sp, w: sn.width ?? 0, h: sn.height ?? 0 },
              { ...tp, w: tn.width ?? 0, h: tn.height ?? 0 }
            )
          : undefined;

      let startPoint: Pt;
      let endPoint: Pt;
      let bends: Pt[];
      const around =
        container === root && !explicitSide && sn && tn && sp && tp
          ? routeAroundBoxes(
              { ...sp, w: sn.width ?? 0, h: sn.height ?? 0 },
              { ...tp, w: tn.width ?? 0, h: tn.height ?? 0 },
              foreignBoxes(sourceId, targetId),
              existingSegments(),
              { w: root.width ?? 0, h: root.height ?? 0 }
            )
          : undefined;
      if (around) {
        startPoint = around.start;
        endPoint = around.end;
        bends = around.bends;
      } else if (facing) {
        startPoint = facing.start;
        endPoint = facing.end;
        bends = facing.bends;
      } else {
        const a = anchor(edge.sources[0], tc);
        const b = anchor(edge.targets[0], sc);
        if (!a || !b) continue;
        startPoint = a.point;
        endPoint = b.point;
        bends = zRoute(a.point, b.point, !a.vertical);
      }
      (container.edges ??= []).push({
        ...edge,
        container: container.id,
        sections: [
          {
            id: `${edge.id}_s0`,
            startPoint: toFrame(startPoint),
            endPoint: toFrame(endPoint),
            bendPoints: bends.map(toFrame),
          },
        ],
      });
    }
    delete container.properties!.deferredEdges;
  });
}

// ── Edge attachment points ──────────────────────────────────────────────────

/** Smallest distance kept between two edges that meet the same side. */
const MIN_EDGE_GAP = 16;

/**
 * A leaf node's box holds the icon on top and its caption below, so edges meet
 * its left / right side along the icon, not the whole box. These match the
 * renderer's icon (42px at 10px from the top, on a pill with 5px padding).
 */
const ICON_BAND_TOP = 5;
const DEFAULT_ICON_BAND_HEIGHT = 52;
const iconBandHeightOf = (root: ElkNode): number =>
  (root.properties?.iconSize?.height ?? 42) + 10;

type Side = 'W' | 'E' | 'N' | 'S';

/** An icon node, not a container (which may be empty). */
const isIconNode = (n: ElkNode): boolean =>
  (n.children?.length ?? 0) === 0 && n.properties?.type !== 'container';

interface EdgeEnd {
  poly: Poly;
  end: 'start' | 'end';
  nodeId: string;
  side: Side;
  /** True when an arrowhead is drawn at this endpoint (target or bidirectional). */
  hasArrow?: boolean;
  /** Position of the edge's other end along the side's axis, for ordering. */
  remote: number;
}

interface Poly {
  section: NonNullable<ElkEdge['sections']>[number];
  origin: Pt;
  pts: Pt[];
}

const alongAxis = (side: Side): 'x' | 'y' =>
  side === 'W' || side === 'E' ? 'y' : 'x';

/**
 * Positions of the edges that meet one side, given where each edge's other end
 * lies (already ordered). A single edge is centred. Several edges stay as close
 * to their other end as the minimum gap allows, so links between aligned boxes
 * remain straight; when the side is too short for that, they are spread evenly.
 */
export function spreadAlongSide(wanted: number[], len: number): number[] {
  const n = wanted.length;
  if (n === 1) return [len / 2];
  const margin = Math.min(MIN_EDGE_GAP, len / 4);
  const room = len - 2 * margin;
  if (room < (n - 1) * MIN_EDGE_GAP) {
    // too short for the minimum gap: spread evenly, centred, never past the
    // ends of the side (the gap shrinks below MIN_EDGE_GAP only when it must)
    return wanted.map((_, i) => (len * (i + 1)) / (n + 1));
  }
  const pos = wanted.map((w) => Math.min(Math.max(w, margin), len - margin));
  for (let i = 1; i < n; i++) {
    pos[i] = Math.max(pos[i], pos[i - 1] + MIN_EDGE_GAP);
  }
  const overflow = pos[n - 1] - (len - margin);
  if (overflow > 0) {
    pos[n - 1] -= overflow;
    for (let i = n - 2; i >= 0; i--) {
      pos[i] = Math.min(pos[i], pos[i + 1] - MIN_EDGE_GAP);
    }
  }
  return pos;
}

/** Farthest a node is moved to line its icon up with the node it links to. */
const MAX_STRAIGHTEN = 60;

/**
 * An icon node linked to exactly one other node, side to side, is moved
 * vertically so the link between the two is a straight line instead of a
 * small step. The node stays inside its parent's padding and clear of its
 * siblings; when it cannot, it is left where it is. Returns true if any moved.
 */
function straightenLeafLinks(
  root: ElkNode,
  ends: EdgeEnd[],
  boxOf: (id: string) => AbsBox | undefined
): boolean {
  const info = new Map<string, { node: ElkNode; parent?: ElkNode }>();
  const index = (n: ElkNode, parent?: ElkNode) => {
    info.set(n.id, { node: n, parent });
    n.children?.forEach((c) => index(c, n));
  };
  index(root);

  const perNode = new Map<string, number>();
  const perSide = new Map<string, number>();
  for (const e of ends) {
    perNode.set(e.nodeId, (perNode.get(e.nodeId) ?? 0) + 1);
    const key = `${e.nodeId}|${e.side}`;
    perSide.set(key, (perSide.get(key) ?? 0) + 1);
  }
  const iconBandH = iconBandHeightOf(root);
  /** Where a lone edge meets the node: the icon's middle, or the side's. */
  const attachY = (n: ElkNode, b: AbsBox) =>
    isIconNode(n)
      ? b.y + ICON_BAND_TOP + Math.min(iconBandH, b.h - ICON_BAND_TOP) / 2
      : b.y + b.h / 2;

  /** The container whose arrangement governs `node`, past wrapped-line groups. */
  const arrangedAncestor = (node: ElkNode): ElkNode | undefined => {
    let current: ElkNode | undefined = node;
    while (current?.properties?.type === LAYOUT_LINE_TYPE) {
      current = info.get(current.id)?.parent;
    }
    return current;
  };

  let moved = false;
  // a link is straightened once, by moving one of its two ends
  const straightened = new Set<Poly>();
  for (const e of ends) {
    if (straightened.has(e.poly)) continue;
    const me = info.get(e.nodeId);
    if (!me?.parent || !isIconNode(me.node)) continue;
    // an explicit align places the item on the cross axis, and a justify on a
    // vertical stack spaces the items along y; moving the item to meet its
    // partner would undo either; this holds for the root too, whose align is
    // only set when the file declares layoutOptions.align (the default
    // profiles leave align out)
    const arrangement = arrangedAncestor(me.parent)?.properties?.arrangement;
    if (arrangement?.align) continue;
    if (
      arrangement?.mainAxis === 'vertical' &&
      arrangement.justify &&
      arrangement.justify !== 'start'
    ) {
      continue;
    }
    if (e.side !== 'W' && e.side !== 'E') continue;
    if (perNode.get(e.nodeId) !== 1) continue;
    const other = ends.find((o) => o.poly === e.poly && o !== e);
    if (!other || other.nodeId === e.nodeId) continue;
    if (other.side !== 'W' && other.side !== 'E') {
      // If a lone top-level leaf node receives an edge from a N/S-hinted node,
      // align the top-level leaf with the edge's horizontal corridor so it
      // enters straight without an extra vertical step.
      const pts = [
        e.poly.section.startPoint,
        ...(e.poly.section.bendPoints ?? []),
        e.poly.section.endPoint,
      ];
      if (
        me.parent !== root ||
        (other.side !== 'N' && other.side !== 'S') ||
        pts.length < 3
      ) {
        continue;
      }
      const corridorPt = e.end === 'end' ? pts[1] : pts[pts.length - 2];
      const corridorY = corridorPt.y + e.poly.origin.y;
      const myBox = boxOf(e.nodeId);
      if (!myBox) continue;
      const dy = corridorY - attachY(me.node, myBox);
      if (Math.abs(dy) < 0.75) continue;
      const pad = innerPadding(me.parent, true);
      const y = (me.node.y ?? 0) + dy;
      const h = me.node.height ?? 0;
      if (y < pad.top || y + h > (me.parent.height ?? 0) - pad.bottom) continue;
      const x = me.node.x ?? 0;
      const w = me.node.width ?? 0;
      const clash = (me.parent.children ?? []).some(
        (s) =>
          s !== me.node &&
          x < (s.x ?? 0) + (s.width ?? 0) + 8 &&
          (s.x ?? 0) < x + w + 8 &&
          y < (s.y ?? 0) + (s.height ?? 0) + 8 &&
          (s.y ?? 0) < y + h + 8
      );
      if (clash) continue;
      me.node.y = y;
      const i = e.end === 'start' ? 0 : pts.length - 1;
      shiftEndRun(pts, i, 'y', pts[i].y + dy);
      straightened.add(e.poly);
      moved = true;
      continue;
    }
    if (perSide.get(`${other.nodeId}|${other.side}`) !== 1) continue;
    const otherInfo = info.get(other.nodeId);
    const myBox = boxOf(e.nodeId);
    const otherBox = boxOf(other.nodeId);
    if (!otherInfo || !myBox || !otherBox) continue;

    const dy = attachY(otherInfo.node, otherBox) - attachY(me.node, myBox);
    // a node standing on its own at the top level has no neighbours to disturb,
    // so it may travel the whole way to its partner
    const limit = me.parent === root ? Infinity : MAX_STRAIGHTEN;
    if (Math.abs(dy) < 0.75 || Math.abs(dy) > limit) continue;

    const parent = me.parent;
    const pad = innerPadding(parent, parent === root);
    const y = (me.node.y ?? 0) + dy;
    const h = me.node.height ?? 0;
    if (y < pad.top || y + h > (parent.height ?? 0) - pad.bottom) continue;
    const x = me.node.x ?? 0;
    const w = me.node.width ?? 0;
    const clash = (parent.children ?? []).some(
      (s) =>
        s !== me.node &&
        x < (s.x ?? 0) + (s.width ?? 0) + 8 &&
        (s.x ?? 0) < x + w + 8 &&
        y < (s.y ?? 0) + (s.height ?? 0) + 8 &&
        (s.y ?? 0) < y + h + 8
    );
    if (clash) continue;

    me.node.y = y;
    // carry the edge's end (and the corner beside it, if the segment runs
    // along the side's normal) with the node, so it is found on the node again
    const { section } = e.poly;
    const pts = [
      section.startPoint,
      ...(section.bendPoints ?? []),
      section.endPoint,
    ];
    const i = e.end === 'start' ? 0 : pts.length - 1;
    shiftEndRun(pts, i, 'y', pts[i].y + dy);
    straightened.add(e.poly);
    moved = true;
  }
  return moved;
}

/** Top / bottom space a container keeps free of children (title band etc.). */
function innerPadding(
  container: ElkNode,
  isRoot: boolean
): { top: number; bottom: number } {
  const arranged = container.properties?.arrangement?.padding;
  if (arranged) return arranged;
  const elk = container.layoutOptions?.['elk.padding'];
  const side = (name: string) => {
    const m = elk && new RegExp(`${name}=(-?[0-9.]+)`).exec(elk);
    return m ? Number(m[1]) : undefined;
  };
  const isContainer = !isRoot && container.properties?.type === 'container';
  return {
    top: side('top') ?? (isContainer ? DEFAULT_CONTAINER_BOX.top : 0),
    bottom: side('bottom') ?? (isContainer ? DEFAULT_CONTAINER_BOX.bottom : 0),
  };
}

/**
 * Attaches every edge at the middle of the side of the node it meets. When
 * several edges meet the same side they are spread evenly across it, ordered
 * by where their other end lies, and no closer than `MIN_EDGE_GAP` unless the
 * side is too short for that, in which case they are spread evenly.
 *
 * Only the end points and the run of corners behind each end move, so the route
 * between them (and its orthogonality) is kept; a straight edge gets one Z
 * when its two ends no longer line up.
 */
function distributeEdgeEnds(root: ElkNode): void {
  const nodes = new Map<string, ElkNode>();
  const ownerOf = new Map<string, string>();
  walk(root, (n) => {
    nodes.set(n.id, n);
    n.ports?.forEach((p) => ownerOf.set(p.id, n.id));
  });
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;

  let abs = absolutePositions(root);
  const boxOf = (id: string): AbsBox | undefined => {
    const n = nodes.get(id);
    const p = abs.get(id);
    return n && p ? { ...p, w: n.width ?? 0, h: n.height ?? 0 } : undefined;
  };

  const sideOf = (pt: Pt, b: AbsBox): Side | undefined => {
    const tol = 2;
    const inX = pt.x >= b.x - tol && pt.x <= b.x + b.w + tol;
    const inY = pt.y >= b.y - tol && pt.y <= b.y + b.h + tol;
    const candidates: [Side, number][] = [];
    if (inY) {
      candidates.push(['W', Math.abs(pt.x - b.x)]);
      candidates.push(['E', Math.abs(pt.x - (b.x + b.w))]);
    }
    if (inX) {
      candidates.push(['N', Math.abs(pt.y - b.y)]);
      candidates.push(['S', Math.abs(pt.y - (b.y + b.h))]);
    }
    const best = candidates.sort((a, c) => a[1] - c[1])[0];
    return best && best[1] <= tol ? best[0] : undefined;
  };

  const collect = () => {
    const polys: Poly[] = [];
    const ends: EdgeEnd[] = [];
    walk(root, (n) => {
      (n.edges ?? []).forEach((edge: ElkEdge) => {
        if (isLayoutOnlyEdge(edge)) return;
        const origin = abs.get(edge.container ?? n.id) ?? { x: 0, y: 0 };
        edge.sections?.forEach((section) => {
          const toAbs = (p: Pt): Pt => ({
            x: p.x + origin.x,
            y: p.y + origin.y,
          });
          const poly: Poly = {
            section,
            origin,
            pts: [
              section.startPoint,
              ...(section.bendPoints ?? []),
              section.endPoint,
            ].map(toAbs),
          };
          polys.push(poly);
          const first = poly.pts[0];
          const last = poly.pts[poly.pts.length - 1];
          const ref: [EdgeEnd['end'], string | undefined, Pt, Pt][] = [
            ['start', owner(edge.sources?.[0]), first, last],
            ['end', owner(edge.targets?.[0]), last, first],
          ];
          const bidir = Boolean(edge.properties?.bidirectional);
          for (const [end, id, here, there] of ref) {
            const box = id ? boxOf(id) : undefined;
            const side = box ? sideOf(here, box) : undefined;
            if (!id || !side) continue;
            ends.push({
              poly,
              end,
              nodeId: id,
              side,
              hasArrow: end === 'end' || bidir,
              remote: there[alongAxis(side)],
            });
          }
        });
      });
    });
    return { polys, ends };
  };

  let { ends } = collect();
  if (straightenLeafLinks(root, ends, boxOf)) {
    abs = absolutePositions(root);
    ({ ends } = collect());
  }

  const byPoly = new Map<Poly, Partial<Record<EdgeEnd['end'], EdgeEnd>>>();
  for (const e of ends) {
    byPoly.set(e.poly, { ...(byPoly.get(e.poly) ?? {}), [e.end]: e });
  }

  // Group by node side and choose each end's position along the side.
  const groups = new Map<string, EdgeEnd[]>();
  for (const e of ends) {
    const key = `${e.nodeId}|${e.side}`;
    groups.set(key, [...(groups.get(key) ?? []), e]);
  }
  const iconBandH = iconBandHeightOf(root);
  const target = new Map<EdgeEnd, Pt>();
  const place = (group: EdgeEnd[], remoteOf: (e: EdgeEnd) => number) => {
    const box = boxOf(group[0].nodeId)!;
    const side = group[0].side;
    const horizontalSide = side === 'W' || side === 'E';
    const node = nodes.get(group[0].nodeId);
    const isLeaf = !!node && isIconNode(node);
    // the stretch of the side the edges may use
    const from = horizontalSide ? box.y + (isLeaf ? ICON_BAND_TOP : 0) : box.x;
    const len = horizontalSide
      ? isLeaf
        ? Math.min(iconBandH, box.h - ICON_BAND_TOP)
        : box.h
      : box.w;
    const sorted = [...group].sort((a, b) => remoteOf(a) - remoteOf(b));
    // a lone edge follows its other end only while that end lies on the icon,
    // so nearly aligned boxes are linked by a straight line; otherwise it
    // meets the middle of the icon. Large macro containers also follow their
    // remote peer along long sides instead of detouring from their midpoint.
    const wanted = sorted.length === 1 ? remoteOf(sorted[0]) - from : NaN;
    const followsLeafRemote = isLeaf && wanted >= 8 && wanted <= len - 8;
    const followsMacroContainerRemote =
      !isLeaf && sorted.length === 1 && len >= 420 && !Number.isNaN(wanted);
    const macroOffset = followsMacroContainerRemote
      ? Math.min(Math.max(wanted, horizontalSide ? 44 : 24), len - 24)
      : NaN;
    const offsets = followsLeafRemote
      ? [wanted]
      : followsMacroContainerRemote
        ? [macroOffset]
        : spreadAlongSide(
            sorted.map((e) => remoteOf(e) - from),
            len
          );
    sorted.forEach((e, i) => {
      const hasCaptionedBottomArrow =
        isLeaf &&
        side === 'S' &&
        e.hasArrow &&
        box.h > ICON_BAND_TOP + iconBandH + 4;
      target.set(
        e,
        horizontalSide
          ? { x: side === 'W' ? box.x : box.x + box.w, y: from + offsets[i] }
          : {
              x: from + offsets[i],
              // a leaf's top / bottom edge is the icon's for outgoing stems:
              // renderer cuts any crossed caption with a white patch cleanly
              // around text; arrowheads at the bottom attach below the caption
              // so the marker never lands on top of caption characters.
              y: isLeaf
                ? hasCaptionedBottomArrow
                  ? box.y + box.h
                  : box.y +
                    ICON_BAND_TOP +
                    (side === 'N'
                      ? 0
                      : Math.min(iconBandH, box.h - ICON_BAND_TOP))
                : side === 'N'
                  ? box.y
                  : box.y + box.h,
            }
      );
    });
  };
  const remoteNow = (e: EdgeEnd): number => {
    const pair = byPoly.get(e.poly);
    const other = pair?.[e.end === 'start' ? 'end' : 'start'];
    const q = other ? target.get(other) : undefined;
    return q ? q[alongAxis(e.side)] : e.remote;
  };
  // Small containers sit in the middle of their side first; lone edges on an
  // icon follow small containers (or centre on their icon); tall/wide macro
  // containers then align with where their remote partner landed; sides
  // shared by several edges aim at where the other end of each edge ended up.
  const loneLeaf = (g: EdgeEnd[]) => {
    const n = nodes.get(g[0].nodeId);
    return !!n && isIconNode(n);
  };
  const isMacroSide = (g: EdgeEnd[]) => {
    const box = boxOf(g[0].nodeId);
    const sideLen = box
      ? g[0].side === 'W' || g[0].side === 'E'
        ? box.h
        : box.w
      : 0;
    return !loneLeaf(g) && sideLen >= 420;
  };
  for (const group of groups.values()) {
    if (group.length === 1 && !loneLeaf(group) && !isMacroSide(group)) {
      place(group, (e) => e.remote);
    }
  }
  for (const group of groups.values()) {
    if (group.length !== 1 || !loneLeaf(group)) continue;
    // follow the other end only once it has been placed; icon to icon stays centred
    const pair = byPoly.get(group[0].poly);
    const other = pair?.[group[0].end === 'start' ? 'end' : 'start'];
    place(group, other && target.has(other) ? remoteNow : () => NaN);
  }
  for (const group of groups.values()) {
    if (group.length === 1 && isMacroSide(group)) {
      place(group, remoteNow);
    }
  }
  for (const group of groups.values()) {
    if (group.length > 1) place(group, remoteNow);
  }

  for (const [poly, pair] of byPoly) {
    const { pts } = poly;
    const k = pts.length - 1;
    const orthogonalAt = (i: number, j: number, axis: 'x' | 'y') =>
      Math.abs(pts[i][axis] - pts[j][axis]) < 0.75;

    if (k === 1) {
      // Straight edge: re-attach both ends, adding a Z if they no longer line up.
      const s = pair.start ? target.get(pair.start)! : pts[0];
      const t = pair.end ? target.get(pair.end)! : pts[1];
      const horizontal = pair.start
        ? alongAxis(pair.start.side) === 'y'
        : pair.end
          ? alongAxis(pair.end.side) === 'y'
          : Math.abs(pts[1].x - pts[0].x) >= Math.abs(pts[1].y - pts[0].y);
      poly.pts = [s, ...zRoute(s, t, horizontal), t];
    } else {
      for (const e of [pair.start, pair.end]) {
        if (!e) continue;
        const q = target.get(e)!;
        const axis = alongAxis(e.side);
        const i = e.end === 'start' ? 0 : k;
        const next = e.end === 'start' ? 1 : k - 1;
        // Move the corners next to this end only when that segment is
        // perpendicular to the side, so the path stays orthogonal; the whole
        // run of collinear corners moves with it.
        if (orthogonalAt(i, next, axis)) shiftEndRun(pts, i, axis, q[axis]);
        pts[i] = q;
      }
    }
    // drop duplicate points and collinear corners iteratively (removing a
    // vertical spike can make its two base points adjacent and collinear)
    let simplified = poly.pts;
    let changedPts = true;
    while (changedPts) {
      changedPts = false;
      const deduped = simplified.filter(
        (p, i, all) =>
          i === 0 || Math.hypot(p.x - all[i - 1].x, p.y - all[i - 1].y) >= 0.5
      );
      if (deduped.length !== simplified.length) changedPts = true;
      const clean = deduped.filter((p, i, all) => {
        if (i === 0 || i === all.length - 1) return true;
        const a = all[i - 1];
        const b = all[i + 1];
        return !(
          (Math.abs(a.x - p.x) < 0.75 && Math.abs(p.x - b.x) < 0.75) ||
          (Math.abs(a.y - p.y) < 0.75 && Math.abs(p.y - b.y) < 0.75)
        );
      });
      if (clean.length !== deduped.length) changedPts = true;
      // Collapse tiny U-jogs (a->b->c->d stepping <= 24px off an axis and back)
      let collapsed = clean;
      for (let i = 0; i + 3 < collapsed.length; i++) {
        const a = collapsed[i];
        const b = collapsed[i + 1];
        const c = collapsed[i + 2];
        const d = collapsed[i + 3];
        const vertJog =
          Math.abs(a.x - d.x) < 0.75 &&
          Math.abs(a.y - b.y) < 0.75 &&
          Math.abs(c.y - d.y) < 0.75 &&
          Math.abs(b.x - a.x) <= 24;
        const horizJog =
          Math.abs(a.y - d.y) < 0.75 &&
          Math.abs(a.x - b.x) < 0.75 &&
          Math.abs(c.x - d.x) < 0.75 &&
          Math.abs(b.y - a.y) <= 24;
        if (vertJog || horizJog) {
          collapsed = [...collapsed.slice(0, i + 1), ...collapsed.slice(i + 3)];
          changedPts = true;
          break;
        }
      }
      simplified = collapsed;
    }
    poly.pts = simplified;
    const rel = (p: Pt): Pt => ({
      x: p.x - poly.origin.x,
      y: p.y - poly.origin.y,
    });
    poly.section.startPoint = rel(poly.pts[0]);
    poly.section.endPoint = rel(poly.pts[poly.pts.length - 1]);
    poly.section.bendPoints = poly.pts.slice(1, -1).map(rel);
  }
}

// ── Keeping routes out of unrelated containers ─────────────────────────────

/** Clearance kept between a re-routed edge and the boxes it passes. */
const ROUTE_CLEARANCE = 8;

/**
 * ELK routes edges before containers are rearranged, so a route made of a
 * horizontal, a vertical and a horizontal run (a Z) can end up cutting through
 * a container it has nothing to do with. Such a Z gets its vertical run moved
 * to the nearest x where none of the three runs touch a foreign container or
 * node; a route that cannot be freed is left as it is.
 */
function avoidCrossedContainers(root: ElkNode): void {
  const abs = absolutePositions(root);
  const parentOf = new Map<string, string | undefined>();
  const nodes = new Map<string, ElkNode>();
  const index = (n: ElkNode, parent?: ElkNode) => {
    nodes.set(n.id, n);
    parentOf.set(n.id, parent?.id);
    n.children?.forEach((c) => index(c, n));
  };
  index(root);
  const ownerOf = new Map<string, string>();
  nodes.forEach((n) => n.ports?.forEach((p) => ownerOf.set(p.id, n.id)));
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;
  const lineage = (id: string | undefined): Set<string> => {
    const set = new Set<string>();
    for (let c = id; c; c = parentOf.get(c)) set.add(c);
    return set;
  };

  type Box = { x: number; y: number; w: number; h: number; id: string };
  const boxes: Box[] = [];
  nodes.forEach((n, id) => {
    const p = abs.get(id);
    if (!p || n === root || n.properties?.type === LAYOUT_LINE_TYPE) return;
    boxes.push({ id, ...p, w: n.width ?? 0, h: n.height ?? 0 });
  });

  const hits = (a: Pt, b: Pt, box: Box): boolean => {
    const m = ROUTE_CLEARANCE;
    const x0 = Math.min(a.x, b.x);
    const x1 = Math.max(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const y1 = Math.max(a.y, b.y);
    return (
      x1 > box.x - m &&
      x0 < box.x + box.w + m &&
      y1 > box.y - m &&
      y0 < box.y + box.h + m
    );
  };

  walk(root, (n) => {
    (n.edges ?? []).forEach((edge: ElkEdge) => {
      if (isLayoutOnlyEdge(edge)) return;
      const origin = abs.get(edge.container ?? n.id) ?? { x: 0, y: 0 };
      const related = new Set([
        ...lineage(owner(edge.sources?.[0])),
        ...lineage(owner(edge.targets?.[0])),
      ]);
      const foreign = boxes.filter((b) => !related.has(b.id));
      edge.sections?.forEach((section) => {
        const pts = [
          section.startPoint,
          ...(section.bendPoints ?? []),
          section.endPoint,
        ].map((p) => ({ x: p.x + origin.x, y: p.y + origin.y }));
        if (pts.length !== 4) return;
        const [a, b, c, d] = pts;
        const isZ =
          Math.abs(a.y - b.y) < 0.5 &&
          Math.abs(b.x - c.x) < 0.5 &&
          Math.abs(c.y - d.y) < 0.5;
        if (!isZ) return;

        const clearAt = (x: number) =>
          !foreign.some(
            (box) =>
              hits(a, { x, y: a.y }, box) ||
              hits({ x, y: a.y }, { x, y: d.y }, box) ||
              hits({ x, y: d.y }, d, box)
          );
        if (clearAt(b.x)) return;

        const lo = Math.min(a.x, d.x) + ROUTE_CLEARANCE;
        const hi = Math.max(a.x, d.x) - ROUTE_CLEARANCE;
        let best: number | undefined;
        for (let x = lo; x <= hi; x += 2) {
          if (
            clearAt(x) &&
            (best === undefined || Math.abs(x - b.x) < Math.abs(best - b.x))
          ) {
            best = x;
          }
        }
        if (best === undefined) {
          // The runs cannot all be freed, but the bend should at least fall
          // in open space: take the middle of the gap nearest the target
          // that holds the vertical run.
          const openAt = (x: number) =>
            !foreign.some((box) => hits({ x, y: a.y }, { x, y: d.y }, box));
          if (openAt(b.x)) return;
          let near: number | undefined;
          for (let x = lo; x <= hi; x += 2) {
            if (
              openAt(x) &&
              (near === undefined || Math.abs(x - d.x) < Math.abs(near - d.x))
            ) {
              near = x;
            }
          }
          if (near === undefined) return;
          let left = near;
          let right = near;
          while (left - 2 >= lo && openAt(left - 2)) left -= 2;
          while (right + 2 <= hi && openAt(right + 2)) right += 2;
          best = (left + right) / 2;
        }
        section.bendPoints = [
          { x: best - origin.x, y: a.y - origin.y },
          { x: best - origin.x, y: d.y - origin.y },
        ];
      });
    });
  });
}

interface VisualObstacle {
  id: string;
  ownerId: string;
  kind: 'leaf' | 'container' | 'header';
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Shared header obstacle bounds for a container's corner-icon strip or
 * overlapping title pill so routing and parallel-run separation agree.
 */
function containerHeaderBounds(
  n: ElkNode,
  p: Pt,
  w: number,
  root: ElkNode
): AbsBox | undefined {
  const labelTxt = (n.labels?.[0]?.text ?? '').trim();
  if (!labelTxt) return undefined;
  const isDefaultTheme = root.properties?.theme !== 'dotted';
  const defaultLabelPx =
    root.properties?.labelSize ?? (isDefaultTheme ? 12 : 10);
  const labelPx = n.properties?.labelSize ?? defaultLabelPx;
  const effStyle =
    n.properties?.containerStyle ??
    root.properties?.containerStyle ??
    (isDefaultTheme ? 'corner-icon' : 'pill');
  if (effStyle === 'corner-icon') {
    const hasIcon =
      n.properties?.showIcon !== false && Boolean(n.properties?.iconPath);
    const hdrW = Math.min(
      Math.max(40, w - 4),
      (hasIcon ? 34 : 16) + labelTxt.length * labelPx * 0.58 + 12
    );
    return {
      x: p.x + 2,
      y: p.y + 2,
      w: hdrW,
      h: Math.max(26, labelPx + 14),
    };
  }
  const pillW = Math.min(Math.max(40, w - 32), labelTxt.length * 7.5 + 40);
  return {
    x: p.x + 16,
    y: p.y - 14,
    w: pillW,
    h: 28,
  };
}

/**
 * Global post-layout pass: verifies every edge section against leaf icons,
 * rendered leaf captions, container headers, and unrelated containers. Any
 * route that collides with an obstacle is re-routed along clear orthogonal
 * channel tracks around all obstacles and parallel runs.
 */
function routeClearOfObstacles(root: ElkNode): void {
  const abs = absolutePositions(root);
  const parentOf = new Map<string, string | undefined>();
  const nodes = new Map<string, ElkNode>();
  const index = (n: ElkNode, parent?: ElkNode) => {
    nodes.set(n.id, n);
    parentOf.set(n.id, parent?.id);
    n.children?.forEach((c) => index(c, n));
  };
  index(root);

  const portSideMap = new Map<string, { owner: string; side?: Side }>();
  const elkToSide: Record<string, Side> = {
    WEST: 'W',
    EAST: 'E',
    NORTH: 'N',
    SOUTH: 'S',
  };
  nodes.forEach((n) =>
    n.ports?.forEach((p) => {
      const elkSide = (p.layoutOptions as Record<string, string> | undefined)?.[
        'elk.port.side'
      ];
      portSideMap.set(p.id, {
        owner: n.id,
        side: elkSide ? elkToSide[elkSide] : undefined,
      });
    })
  );
  const owner = (ref: string | undefined) =>
    ref ? (portSideMap.get(ref)?.owner ?? ref) : undefined;
  const lineage = (id: string | undefined): Set<string> => {
    const set = new Set<string>();
    for (let c = id; c; c = parentOf.get(c)) set.add(c);
    return set;
  };

  const iconBandH = iconBandHeightOf(root);
  const isDefaultTheme = root.properties?.theme !== 'dotted';
  const defaultLabelPx =
    root.properties?.labelSize ?? (isDefaultTheme ? 12 : 10);

  const obstacles: VisualObstacle[] = [];
  let diagMinX = Infinity;
  let diagMinY = Infinity;
  let diagMaxX = -Infinity;
  let diagMaxY = -Infinity;

  nodes.forEach((n, id) => {
    if (n === root || n.properties?.type === LAYOUT_LINE_TYPE) return;
    const p = abs.get(id);
    if (!p) return;
    const w = n.width ?? 0;
    const h = n.height ?? 0;
    diagMinX = Math.min(diagMinX, p.x);
    diagMinY = Math.min(diagMinY, p.y);
    diagMaxX = Math.max(diagMaxX, p.x + w);
    diagMaxY = Math.max(diagMaxY, p.y + h);

    const labelPx = n.properties?.labelSize ?? defaultLabelPx;
    const labelTxt = (n.labels?.[0]?.text ?? '').trim();

    if (isIconNode(n)) {
      const stackPad = n.properties?.isStacked ? 8 : 0;
      obstacles.push({
        id,
        ownerId: id,
        kind: 'leaf',
        x: p.x,
        y: p.y - stackPad,
        w: w + stackPad,
        h: Math.min(h + stackPad, ICON_BAND_TOP + iconBandH + 2),
      });
      if (labelTxt.length > 0) {
        const capMaxW = n.properties?.background
          ? w
          : Math.max(
              w,
              Math.min(
                Math.max(108, w + 32),
                labelTxt.length * labelPx * 0.56 + 12
              )
            );
        const capY = p.y + ICON_BAND_TOP + iconBandH - 2;
        const capH = Math.max(18, p.y + h - capY);
        obstacles.push({
          id: `${id}:caption`,
          ownerId: id,
          kind: 'leaf',
          x: p.x + w / 2 - capMaxW / 2,
          y: capY,
          w: capMaxW,
          h: capH,
        });
      }
    } else {
      const hasChildren = (n.children?.length ?? 0) > 0;
      const isBorderlessZone = n.properties?.borderless === true && hasChildren;
      const isHiddenWrapper =
        n.properties?.borderless === true && labelTxt.length === 0;
      if (!isHiddenWrapper) {
        // Borderless background zones/subnets (e.g. equal-height washes) keep
        // their children and title header protected without forcing edges to
        // detour around empty shaded background space.
        if (!isBorderlessZone) {
          obstacles.push({
            id,
            ownerId: id,
            kind: 'container',
            x: p.x,
            y: p.y,
            w,
            h,
          });
        }
        const headerBox = containerHeaderBounds(n, p, w, root);
        if (headerBox) {
          obstacles.push({
            id: `${id}:header`,
            ownerId: id,
            kind: 'header',
            ...headerBox,
          });
        }
      }
    }
  });

  if (obstacles.length === 0 || !Number.isFinite(diagMinX)) return;

  const hitsBox = (a: Pt, b: Pt, box: AbsBox, m: number): boolean => {
    const x0 = Math.min(a.x, b.x);
    const x1 = Math.max(a.x, b.x);
    const y0 = Math.min(a.y, b.y);
    const y1 = Math.max(a.y, b.y);
    return (
      x1 > box.x - m &&
      x0 < box.x + box.w + m &&
      y1 > box.y - m &&
      y0 < box.y + box.h + m
    );
  };

  const countCollisions = (
    pts: Pt[],
    foreign: VisualObstacle[],
    endpointSelfObstacles: VisualObstacle[] = [],
    srcSide?: Side,
    tgtSide?: Side
  ): number => {
    let hits = 0;
    if (pts.length >= 2) {
      const p0 = pts[0];
      const p1 = pts[1];
      if (srcSide === 'N' && p1.y > p0.y + 0.5) hits++;
      if (srcSide === 'S' && p1.y < p0.y - 0.5) hits++;
      if (srcSide === 'W' && p1.x > p0.x + 0.5) hits++;
      if (srcSide === 'E' && p1.x < p0.x - 0.5) hits++;

      const pn = pts[pts.length - 1];
      const pn1 = pts[pts.length - 2];
      if (tgtSide === 'N' && pn1.y > pn.y + 0.5) hits++;
      if (tgtSide === 'S' && pn1.y < pn.y - 0.5) hits++;
      if (tgtSide === 'W' && pn1.x > pn.x + 0.5) hits++;
      if (tgtSide === 'E' && pn1.x < pn.x - 0.5) hits++;
    }
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const isOrtho = Math.abs(a.x - b.x) < 0.75 || Math.abs(a.y - b.y) < 0.75;
      if (!isOrtho) hits += 2;
      const isEnd = i === 0 || i === pts.length - 2;
      for (const box of foreign) {
        const margin =
          box.kind === 'container' && isEnd
            ? 0
            : isEnd
              ? 1
              : box.kind === 'container'
                ? 11
                : box.kind === 'header'
                  ? 6
                  : 5;
        if (hitsBox(a, b, box, margin)) hits++;
      }
      if (!isEnd) {
        for (const selfBox of endpointSelfObstacles) {
          if (hitsBox(a, b, selfBox, 2)) hits++;
        }
      }
    }
    return hits;
  };

  const inferSide = (
    pt: Pt,
    nodeId: string | undefined,
    hint: 'N' | 'S' | undefined,
    portRef: string | undefined
  ): Side | undefined => {
    if (hint) return hint;
    const pSide = portRef ? portSideMap.get(portRef)?.side : undefined;
    if (pSide) return pSide;
    if (!nodeId) return undefined;
    const n = nodes.get(nodeId);
    const p = abs.get(nodeId);
    if (!n || !p) return undefined;
    const w = n.width ?? 0;
    const h = n.height ?? 0;
    const candidates: [Side, number][] = [
      ['W', Math.abs(pt.x - p.x)],
      ['E', Math.abs(pt.x - (p.x + w))],
      ['N', Math.abs(pt.y - p.y)],
      ['S', Math.abs(pt.y - (p.y + h))],
    ];
    candidates.sort((a, b) => a[1] - b[1]);
    return candidates[0]?.[0];
  };

  const sideDir: Record<Side, Pt> = {
    W: { x: -1, y: 0 },
    E: { x: 1, y: 0 },
    N: { x: 0, y: -1 },
    S: { x: 0, y: 1 },
  };

  const pointBlocked = (
    pt: Pt,
    foreign: VisualObstacle[],
    m: number
  ): boolean =>
    foreign.some(
      (b) =>
        pt.x > b.x - m &&
        pt.x < b.x + b.w + m &&
        pt.y > b.y - m &&
        pt.y < b.y + b.h + m
    );

  const computeStub = (
    pt: Pt,
    side: Side | undefined,
    foreign: VisualObstacle[]
  ): Pt => {
    if (!side) return { ...pt };
    const d = sideDir[side];
    const baseDist = 16;
    for (let dist = baseDist; dist <= 96; dist += 12) {
      const candidate = { x: pt.x + d.x * dist, y: pt.y + d.y * dist };
      if (!pointBlocked(candidate, foreign, 5)) return candidate;
    }
    return { x: pt.x + d.x * baseDist, y: pt.y + d.y * baseDist };
  };

  const mergeTracks = (raw: number[], pinned: number[]): number[] => {
    const pinSet = new Set(pinned.map((v) => Math.round(v * 10) / 10));
    const sorted = [...raw].sort((a, b) => a - b);
    const out: number[] = [];
    for (const v of sorted) {
      const rounded = Math.round(v * 10) / 10;
      const last = out[out.length - 1];
      if (last === undefined) {
        out.push(rounded);
      } else if (Math.abs(rounded - last) < 4) {
        if (pinSet.has(rounded) && !pinSet.has(last)) {
          out[out.length - 1] = rounded;
        }
      } else {
        out.push(rounded);
      }
    }
    for (const p of pinned) {
      const rp = Math.round(p * 10) / 10;
      if (!out.some((v) => Math.abs(v - rp) < 0.5)) {
        out.push(rp);
      }
    }
    return out.sort((a, b) => a - b);
  };

  const routedSegs: Seg[] = [];

  const recordSegs = (pts: Pt[]) => {
    for (let i = 0; i < pts.length - 1; i++) {
      routedSegs.push({ a: pts[i], b: pts[i + 1] });
    }
  };

  const parallelOverlap = (a: Pt, b: Pt): boolean => {
    const vertical = Math.abs(a.x - b.x) < 0.5;
    return routedSegs.some((o) => {
      const ov = Math.abs(o.a.x - o.b.x) < 0.5;
      if (ov !== vertical) return false;
      if (vertical) {
        return (
          Math.abs(o.a.x - a.x) < 7 &&
          Math.min(Math.max(o.a.y, o.b.y), Math.max(a.y, b.y)) -
            Math.max(Math.min(o.a.y, o.b.y), Math.min(a.y, b.y)) >
            2
        );
      }
      return (
        Math.abs(o.a.y - a.y) < 7 &&
        Math.min(Math.max(o.a.x, o.b.x), Math.max(a.x, b.x)) -
          Math.max(Math.min(o.a.x, o.b.x), Math.min(a.x, b.x)) >
          2
      );
    });
  };

  const lcaOf = (
    a: string | undefined,
    b: string | undefined
  ): string | undefined => {
    if (!a || !b) return root.id;
    const linB = lineage(b);
    for (let c: string | undefined = a; c; c = parentOf.get(c)) {
      if (linB.has(c) && nodes.get(c)?.properties?.type !== LAYOUT_LINE_TYPE) {
        return c;
      }
    }
    return root.id;
  };

  const routeTrackGraph = (
    startStub: Pt,
    endStub: Pt,
    foreign: VisualObstacle[],
    margin: number,
    clipBox?: AbsBox
  ): Pt[] | undefined => {
    const rawXs = [
      startStub.x,
      endStub.x,
      clipBox ? clipBox.x : diagMinX - 24,
      clipBox ? clipBox.x + clipBox.w : diagMaxX + 24,
    ];
    const rawYs = [
      startStub.y,
      endStub.y,
      clipBox ? clipBox.y : diagMinY - 24,
      clipBox ? clipBox.y + clipBox.h : diagMaxY + 24,
    ];
    for (const o of obstacles) {
      rawXs.push(o.x - 10, o.x + o.w + 10);
      rawYs.push(o.y - 10, o.y + o.h + 10);
      if (o.kind === 'container' || o.kind === 'header') {
        rawXs.push(o.x - 18, o.x + o.w + 18);
        rawYs.push(o.y - 18, o.y + o.h + 18);
      }
    }
    const filterClipX = (vals: number[]) =>
      clipBox
        ? vals.filter(
            (v) => v >= clipBox.x - 0.5 && v <= clipBox.x + clipBox.w + 0.5
          )
        : vals;
    const filterClipY = (vals: number[]) =>
      clipBox
        ? vals.filter(
            (v) => v >= clipBox.y - 0.5 && v <= clipBox.y + clipBox.h + 0.5
          )
        : vals;
    const xs = mergeTracks(filterClipX(rawXs), [startStub.x, endStub.x]);
    const ys = mergeTracks(filterClipY(rawYs), [startStub.y, endStub.y]);
    // Add gap corridor midpoints between obstacle-adjacent tracks
    const midXs: number[] = [];
    for (let i = 0; i < xs.length - 1; i++) {
      if (xs[i + 1] - xs[i] > 28) midXs.push((xs[i] + xs[i + 1]) / 2);
    }
    const midYs: number[] = [];
    for (let i = 0; i < ys.length - 1; i++) {
      if (ys[i + 1] - ys[i] > 28) midYs.push((ys[i] + ys[i + 1]) / 2);
    }
    const gridX = mergeTracks([...xs, ...midXs], [startStub.x, endStub.x]);
    const gridY = mergeTracks([...ys, ...midYs], [startStub.y, endStub.y]);

    const sxi = gridX.findIndex((x) => Math.abs(x - startStub.x) < 0.5);
    const syi = gridY.findIndex((y) => Math.abs(y - startStub.y) < 0.5);
    const exi = gridX.findIndex((x) => Math.abs(x - endStub.x) < 0.5);
    const eyi = gridY.findIndex((y) => Math.abs(y - endStub.y) < 0.5);
    if (sxi < 0 || syi < 0 || exi < 0 || eyi < 0) return undefined;

    const nx = gridX.length;
    const ny = gridY.length;
    if (nx * ny > 12000) return undefined;

    // 2 orientations per grid point: dir 0 = arrived horizontal, 1 = arrived vertical
    const totalStates = nx * ny * 2;
    const dist = new Float64Array(totalStates).fill(Infinity);
    const prev = new Int32Array(totalStates).fill(-1);
    const closed = new Uint8Array(totalStates);

    const stateId = (xi: number, yi: number, dir: number) =>
      ((yi * nx + xi) << 1) | dir;

    // Simple binary min-heap for fast Dijkstra
    const heapIdx: number[] = [];
    const heapCost: number[] = [];
    const push = (id: number, cost: number) => {
      heapIdx.push(id);
      heapCost.push(cost);
      let i = heapIdx.length - 1;
      while (i > 0) {
        const p = (i - 1) >> 1;
        if (heapCost[p] <= heapCost[i]) break;
        [heapIdx[p], heapIdx[i]] = [heapIdx[i], heapIdx[p]];
        [heapCost[p], heapCost[i]] = [heapCost[i], heapCost[p]];
        i = p;
      }
    };
    const pop = (): number => {
      const top = heapIdx[0];
      const lastIdx = heapIdx.pop()!;
      const lastCost = heapCost.pop()!;
      if (heapIdx.length > 0) {
        heapIdx[0] = lastIdx;
        heapCost[0] = lastCost;
        let i = 0;
        const n = heapIdx.length;
        while (i < n) {
          let best = i;
          const l = 2 * i + 1;
          const r = 2 * i + 2;
          if (l < n && heapCost[l] < heapCost[best]) best = l;
          if (r < n && heapCost[r] < heapCost[best]) best = r;
          if (best === i) break;
          [heapIdx[i], heapIdx[best]] = [heapIdx[best], heapIdx[i]];
          [heapCost[i], heapCost[best]] = [heapCost[best], heapCost[i]];
          i = best;
        }
      }
      return top;
    };

    const s0 = stateId(sxi, syi, 0);
    const s1 = stateId(sxi, syi, 1);
    dist[s0] = 0;
    dist[s1] = 0;
    push(s0, 0);
    push(s1, 0);

    let bestGoal = -1;
    let bestGoalCost = Infinity;

    const dirs: [number, number, number][] = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 1],
      [0, -1, 1],
    ];

    while (heapIdx.length > 0) {
      const u = pop();
      if (closed[u]) continue;
      closed[u] = 1;
      const uCost = dist[u];
      if (uCost >= bestGoalCost) break;

      const uDir = u & 1;
      const cell = u >> 1;
      const xi = cell % nx;
      const yi = (cell / nx) | 0;

      if (xi === exi && yi === eyi) {
        if (uCost < bestGoalCost) {
          bestGoalCost = uCost;
          bestGoal = u;
        }
        continue;
      }

      const pA = { x: gridX[xi], y: gridY[yi] };

      for (const [dx, dy, nDir] of dirs) {
        const nxi = xi + dx;
        const nyi = yi + dy;
        if (nxi < 0 || nxi >= nx || nyi < 0 || nyi >= ny) continue;
        const pB = { x: gridX[nxi], y: gridY[nyi] };

        if (foreign.some((b) => hitsBox(pA, pB, b, margin))) continue;

        const segLen = Math.abs(pB.x - pA.x) + Math.abs(pB.y - pA.y);
        const bendCost = uDir !== nDir ? 45 : 0;
        const overlapCost = parallelOverlap(pA, pB) ? 250 : 0;
        const containerHugCost = foreign.some(
          (b) =>
            (b.kind === 'container' || b.kind === 'header') &&
            hitsBox(pA, pB, b, 15)
        )
          ? 24
          : 0;
        const alt = uCost + segLen + bendCost + overlapCost + containerHugCost;
        const v = stateId(nxi, nyi, nDir);
        if (alt < dist[v]) {
          dist[v] = alt;
          prev[v] = u;
          push(v, alt);
        }
      }
    }

    if (bestGoal < 0) return undefined;
    const path: Pt[] = [];
    let cur = bestGoal;
    while (cur >= 0) {
      const cell = cur >> 1;
      const xi = cell % nx;
      const yi = (cell / nx) | 0;
      path.push({ x: gridX[xi], y: gridY[yi] });
      cur = prev[cur];
    }
    return path.reverse();
  };

  const simplify = (raw: Pt[]): Pt[] => {
    let pts = raw.filter(
      (p, i, all) =>
        i === 0 || Math.hypot(p.x - all[i - 1].x, p.y - all[i - 1].y) >= 0.5
    );
    let changed = true;
    while (changed) {
      changed = false;
      const clean = pts.filter((p, i, all) => {
        if (i === 0 || i === all.length - 1) return true;
        const a = all[i - 1];
        const b = all[i + 1];
        return !(
          (Math.abs(a.x - p.x) < 0.75 && Math.abs(p.x - b.x) < 0.75) ||
          (Math.abs(a.y - p.y) < 0.75 && Math.abs(p.y - b.y) < 0.75)
        );
      });
      if (clean.length !== pts.length) {
        changed = true;
        pts = clean;
      }
    }
    return pts;
  };

  // First pass: index already-clean routes into routedSegs so re-routed edges avoid them
  interface PendingEdge {
    section: ElkEdgeSection;
    origin: Pt;
    pts: Pt[];
    foreign: VisualObstacle[];
    endpointSelfObstacles: VisualObstacle[];
    srcSide: Side | undefined;
    tgtSide: Side | undefined;
    srcId: string | undefined;
    tgtId: string | undefined;
    edge: ElkEdge;
    hits: number;
  }
  const rerouteQueue: PendingEdge[] = [];

  walk(root, (n) => {
    (n.edges ?? []).forEach((edge: ElkEdge) => {
      if (isLayoutOnlyEdge(edge)) return;
      const origin = abs.get(edge.container ?? n.id) ?? { x: 0, y: 0 };
      const srcId = owner(edge.sources?.[0]);
      const tgtId = owner(edge.targets?.[0]);
      const related = new Set([...lineage(srcId), ...lineage(tgtId)]);

      const foreign = obstacles.filter((obs) => {
        if (obs.ownerId === srcId || obs.ownerId === tgtId) return false;
        const obsLineage = lineage(obs.ownerId);
        if (
          (srcId && obsLineage.has(srcId)) ||
          (tgtId && obsLineage.has(tgtId))
        ) {
          return false;
        }
        if (obs.kind === 'container' && related.has(obs.ownerId)) {
          return false;
        }
        return true;
      });
      const endpointSelfObstacles = obstacles.filter(
        (obs) =>
          obs.kind === 'leaf' &&
          (obs.ownerId === srcId || obs.ownerId === tgtId)
      );

      edge.sections?.forEach((section) => {
        const pts = [
          section.startPoint,
          ...(section.bendPoints ?? []),
          section.endPoint,
        ].map((p) => ({ x: p.x + origin.x, y: p.y + origin.y }));
        const srcSide = inferSide(
          pts[0],
          srcId,
          edge.properties?.sideHintSource,
          edge.sources?.[0]
        );
        const tgtSide = inferSide(
          pts[pts.length - 1],
          tgtId,
          edge.properties?.sideHintTarget,
          edge.targets?.[0]
        );
        const hits = countCollisions(
          pts,
          foreign,
          endpointSelfObstacles,
          srcSide,
          tgtSide
        );
        if (hits === 0) {
          recordSegs(pts);
        } else {
          rerouteQueue.push({
            section,
            origin,
            pts,
            foreign,
            endpointSelfObstacles,
            srcSide,
            tgtSide,
            srcId,
            tgtId,
            edge,
            hits,
          });
        }
      });
    });
  });

  // Second pass: re-route every colliding edge cleanly around obstacles
  for (const item of rerouteQueue) {
    const {
      section,
      origin,
      pts,
      foreign,
      endpointSelfObstacles,
      srcSide,
      tgtSide,
      srcId,
      tgtId,
      hits,
    } = item;
    const startPt = pts[0];
    const endPt = pts[pts.length - 1];
    const startStub = computeStub(startPt, srcSide, foreign);
    const endStub = computeStub(endPt, tgtSide, foreign);
    const midObstacles = [
      ...foreign,
      ...endpointSelfObstacles.filter(
        (b) =>
          !pointBlocked(startStub, [b], 2) && !pointBlocked(endStub, [b], 2)
      ),
    ];
    const lca = lcaOf(srcId, tgtId);
    let clipBox: AbsBox | undefined;
    if (lca && lca !== root.id) {
      const cNode = nodes.get(lca);
      const cPos = abs.get(lca);
      if (cNode && cPos) {
        const pad = innerPadding(cNode, false);
        clipBox = {
          x: cPos.x + 8,
          y: cPos.y + pad.top,
          w: Math.max(0, (cNode.width ?? 0) - 16),
          h: Math.max(0, (cNode.height ?? 0) - pad.top - pad.bottom),
        };
      }
    }

    const desiredMargin = item.edge.labels?.length ? 15 : 12;
    const midPath =
      routeTrackGraph(
        startStub,
        endStub,
        midObstacles,
        desiredMargin,
        clipBox
      ) ??
      routeTrackGraph(startStub, endStub, midObstacles, 5, clipBox) ??
      routeTrackGraph(startStub, endStub, midObstacles, 1, clipBox) ??
      routeTrackGraph(startStub, endStub, foreign, 5, clipBox) ??
      routeTrackGraph(startStub, endStub, foreign, 1, clipBox);

    if (midPath && midPath.length >= 2) {
      const candidate = simplify([
        startPt,
        startStub,
        ...midPath,
        endStub,
        endPt,
      ]);
      const newHits = countCollisions(
        candidate,
        foreign,
        endpointSelfObstacles,
        srcSide,
        tgtSide
      );
      if (newHits < hits) {
        const local = candidate.map((p) => ({
          x: p.x - origin.x,
          y: p.y - origin.y,
        }));
        section.startPoint = local[0];
        section.endPoint = local[local.length - 1];
        section.bendPoints = local.slice(1, -1);
        recordSegs(candidate);
        continue;
      }
    }
    recordSegs(pts);
  }
}

// ── Trimming empty margins ──────────────────────────────────────────────────

/** The `elk.nodeSize.minimum` a container was given, if any. */
function minimumSize(node: ElkNode): { w: number; h: number } {
  const raw = node.layoutOptions?.['elk.nodeSize.minimum'];
  const m = raw ? /\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\)/.exec(raw) : null;
  return { w: m ? Number(m[1]) : 0, h: m ? Number(m[2]) : 0 };
}

/**
 * ELK sometimes leaves a margin around the content of a container that is
 * larger than the container's padding (it keeps room for edges that cross the
 * border), so two containers with identical content can differ in size. For
 * containers that arrange their own children, that margin is trimmed across
 * the arrangement: the content moves to the padding and the box shrinks to
 * fit, never below its declared minimum. Returns true if anything moved.
 */
function tightenArranged(root: ElkNode): boolean {
  const isDefaultTheme = root.properties?.theme !== 'dotted';
  let moved = false;
  const visit = (node: ElkNode) => {
    node.children?.forEach(visit);
    const arrangement = node.properties?.arrangement;
    const kids = node.children ?? [];
    if (!arrangement || kids.length === 0 || node === root) return;
    if (node.width === undefined || node.height === undefined) return;

    // Tighten internal line-group wrappers in default multi-line containers so
    // ELK port slack doesn't inflate outer container bounds.
    if (isDefaultTheme && kids.length > 1) {
      for (const k of kids) {
        if (k.properties?.type !== LAYOUT_LINE_TYPE || !k.children?.length) {
          continue;
        }
        const gc = k.children;
        const gminX = Math.min(...gc.map((c) => c.x ?? 0));
        const gminY = Math.min(...gc.map((c) => c.y ?? 0));
        const gmaxX = Math.max(...gc.map((c) => (c.x ?? 0) + (c.width ?? 0)));
        const gmaxY = Math.max(...gc.map((c) => (c.y ?? 0) + (c.height ?? 0)));
        if (Math.abs(gminX) > 0.5 || Math.abs(gminY) > 0.5) {
          gc.forEach((c) => {
            c.x = (c.x ?? 0) - gminX;
            c.y = (c.y ?? 0) - gminY;
          });
          k.x = (k.x ?? 0) + gminX;
          k.y = (k.y ?? 0) + gminY;
          moved = true;
        }
        const gw = gmaxX - gminX;
        const gh = gmaxY - gminY;
        if (
          Math.abs((k.width ?? 0) - gw) > 0.5 ||
          Math.abs((k.height ?? 0) - gh) > 0.5
        ) {
          k.width = gw;
          k.height = gh;
          moved = true;
        }
      }
    }

    const pad = arrangement.padding;
    const minX = Math.min(...kids.map((k) => k.x ?? 0));
    const minY = Math.min(...kids.map((k) => k.y ?? 0));
    const maxX = Math.max(...kids.map((k) => (k.x ?? 0) + (k.width ?? 0)));
    const maxY = Math.max(...kids.map((k) => (k.y ?? 0) + (k.height ?? 0)));
    // In clean theme, leaf captions can extend beyond the 52px icon box;
    // guarantee breathing room past the leftmost/rightmost caption edges.
    const labelPx = root.properties?.labelSize ?? 12;
    const leafOverhang = (k: ElkNode): number => {
      if ((k.children?.length ?? 0) > 0) return 0;
      const txt = k.labels?.[0]?.text ?? '';
      const maxCapW = Math.max(108, (k.width ?? 52) + 32);
      const estW = Math.min(maxCapW, txt.length * labelPx * 0.54);
      return Math.max(0, (estW - (k.width ?? 0)) / 2);
    };
    const leftOverhang = isDefaultTheme
      ? Math.max(0, ...kids.map((k) => minX - ((k.x ?? 0) - leafOverhang(k))))
      : 0;
    const rightOverhang = isDefaultTheme
      ? Math.max(
          0,
          ...kids.map(
            (k) => (k.x ?? 0) + (k.width ?? 0) + leafOverhang(k) - maxX
          )
        )
      : 0;
    const effPadLeft = isDefaultTheme
      ? Math.round(Math.max(pad.left, leftOverhang + 22))
      : pad.left;
    const effPadRight = isDefaultTheme
      ? Math.round(Math.max(pad.right, rightOverhang + 22))
      : pad.right;
    // `justify` spreads items along the main axis on purpose, so only the
    // cross axis is trimmed unless clean theme trims excess slack on start/unset
    const allowMainTrim =
      isDefaultTheme &&
      (!arrangement.justify || arrangement.justify === 'start');
    const trimX = arrangement.mainAxis === 'vertical' || allowMainTrim;
    const trimY = arrangement.mainAxis === 'horizontal' || allowMainTrim;
    const min = minimumSize(node);
    const contentMinW = node.properties?.contentMinWidth ?? 0;
    const spanX = maxX - minX;
    const naturalW = spanX + effPadLeft + effPadRight;
    const width = trimX
      ? Math.round(Math.max(min.w, contentMinW, naturalW))
      : node.width;
    const height = trimY
      ? Math.round(Math.max(min.h, maxY - minY + pad.top + pad.bottom))
      : node.height;

    const targetMinX =
      trimX && width > naturalW + 0.5
        ? Math.round(
            effPadLeft + (width - effPadLeft - effPadRight - spanX) / 2
          )
        : effPadLeft;
    const dx = trimX
      ? isDefaultTheme
        ? minX - targetMinX
        : Math.max(0, minX - pad.left)
      : 0;
    const dy = trimY ? Math.max(0, minY - pad.top) : 0;

    if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
      kids.forEach((k) => {
        k.x = (k.x ?? 0) - dx;
        k.y = (k.y ?? 0) - dy;
      });
      moved = true;
    }
    if (width < node.width - 0.5) {
      node.width = width;
      moved = true;
    } else if (
      node.properties?.stackGap !== undefined &&
      maxX + effPadRight > node.width + 0.5
    ) {
      node.width = Math.round(Math.max(min.w, maxX + effPadRight));
      moved = true;
    }
    if (height < node.height - 0.5) {
      node.height = height;
      moved = true;
    } else if (
      node.properties?.stackGap !== undefined &&
      maxY + pad.bottom > node.height + 0.5
    ) {
      node.height = Math.round(Math.max(min.h, maxY + pad.bottom));
      moved = true;
    }
  };
  visit(root);
  return moved;
}

/**
 * In clean theme, sibling containers arranged side-by-side in a horizontal row
 * (such as subnets inside a VPC) share the tallest sibling's height dynamically
 * instead of relying on hardcoded per-container `minSize.height` in YAML.
 */
function equalizeSiblingContainerCrossSizes(root: ElkNode): boolean {
  const shouldEqualize =
    root.properties?.equalContainerHeights ??
    root.properties?.theme !== 'dotted';
  if (!shouldEqualize) return false;
  let changed = false;
  const visit = (node: ElkNode) => {
    node.children?.forEach(visit);
    const arrangement = node.properties?.arrangement;
    const mainAxis =
      arrangement?.mainAxis ??
      node.properties?.mainAxis ??
      (node.layoutOptions?.['elk.direction'] === 'DOWN' ||
      node.layoutOptions?.['elk.direction'] === 'UP'
        ? 'vertical'
        : 'horizontal');
    const kids = (node.children ?? []).filter(
      (k) =>
        k.properties?.type !== LAYOUT_LINE_TYPE &&
        (k.children?.length ?? 0) > 0 &&
        !k.properties?.explicitSize
    );
    if (mainAxis !== 'horizontal' || kids.length < 2) return;

    // Group containers that share the same horizontal band (overlapping Y)
    const rows: ElkNode[][] = [];
    for (const k of [...kids].sort((a, b) => (a.y ?? 0) - (b.y ?? 0))) {
      const ky0 = k.y ?? 0;
      const ky1 = ky0 + (k.height ?? 0);
      const row = rows.find((r) =>
        r.some((m) => {
          const my0 = m.y ?? 0;
          const my1 = my0 + (m.height ?? 0);
          return ky0 < my1 && my0 < ky1;
        })
      );
      if (row) row.push(k);
      else rows.push([k]);
    }

    for (const row of rows) {
      if (row.length < 2) continue;
      const tallest = row.reduce((best, c) =>
        (c.height ?? 0) > (best.height ?? 0) ? c : best
      );
      const maxH = tallest.height ?? 0;
      const anchorY = tallest.y ?? 0;
      for (const c of row) {
        const curH = c.height ?? 0;
        const maxAllowed = c.properties?.maxSize?.height;
        const targetH =
          maxAllowed !== undefined ? Math.min(maxH, maxAllowed) : maxH;
        if (targetH > curH + 0.5) {
          c.height = targetH;
          c.y = anchorY;
          changed = true;
        }
      }
      const maxRowBottom = Math.max(
        ...row.map((c) => (c.y ?? 0) + (c.height ?? 0))
      );
      const minNeededParentH =
        maxRowBottom + (arrangement?.padding.bottom ?? 0);
      if (node.height !== undefined && minNeededParentH > node.height + 0.5) {
        node.height = minNeededParentH;
        changed = true;
      }
    }
  };
  visit(root);
  return changed;
}

/**
 * Iteratively tightens bloated horizontal gaps between columns (both inside
 * containers and on the root canvas) while preserving edge-label readability,
 * branch clearance, and container header minimum widths. Runs for clean theme.
 */
function compactHorizontalSpacing(root: ElkNode): boolean {
  if (root.properties?.theme === 'dotted') return false;

  const pre = absolutePositions(root);
  const preSize = sizes(root);

  const nodes = new Map<string, ElkNode>();
  const ownerOf = new Map<string, string>();
  const parentOf = new Map<string, string | undefined>();
  const index = (n: ElkNode, pid?: string) => {
    nodes.set(n.id, n);
    parentOf.set(n.id, pid);
    n.ports?.forEach((p) => ownerOf.set(p.id, n.id));
    n.children?.forEach((c) => index(c, n.id));
  };
  index(root);
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;

  const descendantsOf = (n: ElkNode): Set<string> => {
    const set = new Set<string>();
    const add = (cur: ElkNode) => {
      set.add(cur.id);
      cur.children?.forEach(add);
    };
    add(n);
    return set;
  };

  interface EdgeInfo {
    src: string;
    tgt: string;
    labelW: number;
    hasSideHint: boolean;
    yDiff: number;
  }
  const labelPx = root.properties?.labelSize ?? 12;
  const edges: EdgeInfo[] = [];
  walk(root, (n) => {
    (n.edges ?? []).forEach((e) => {
      if (isLayoutOnlyEdge(e)) return;
      const src = owner(e.sources?.[0]);
      const tgt = owner(e.targets?.[0]);
      if (!src || !tgt) return;
      const lbl = e.labels?.[0]?.text?.trim() ?? '';
      const labelW = lbl ? lbl.length * (labelPx * 0.56) + 18 : 0;
      const sPos = pre.get(src);
      const tPos = pre.get(tgt);
      const yDiff = sPos && tPos ? Math.abs(sPos.y - tPos.y) : 0;
      edges.push({
        src,
        tgt,
        labelW,
        hasSideHint: Boolean(
          e.properties?.sideHintSource || e.properties?.sideHintTarget
        ),
        yDiff,
      });
    });
  });

  const rootBounds = () => {
    const kids = root.children ?? [];
    if (kids.length === 0) return { w: root.width ?? 1, h: root.height ?? 1 };
    const minX = Math.min(...kids.map((k) => k.x ?? 0));
    const maxX = Math.max(...kids.map((k) => (k.x ?? 0) + (k.width ?? 0)));
    const minY = Math.min(...kids.map((k) => k.y ?? 0));
    const maxY = Math.max(...kids.map((k) => (k.y ?? 0) + (k.height ?? 0)));
    return { w: Math.max(1, maxX - minX), h: Math.max(1, maxY - minY) };
  };

  const targetAspect = 2.35;
  let anyMoved = false;

  const compactNode = (container: ElkNode) => {
    (container.children ?? []).forEach(compactNode);

    const kids = (container.children ?? []).filter(
      (c) => c.properties?.type !== LAYOUT_LINE_TYPE
    );
    if (kids.length < 2) return;

    const isRoot = container === root;
    const arr = container.properties?.arrangement;
    if (isRoot) {
      const dir = container.layoutOptions?.['elk.direction'];
      if (dir === 'DOWN' || dir === 'UP') return;
    } else {
      if (!arr || arr.mainAxis !== 'horizontal') return;
      if (arr.justify && arr.justify !== 'start') return;
    }

    const sorted = [...kids].sort((a, b) => (a.x ?? 0) - (b.x ?? 0));
    const cols: { nodes: ElkNode[]; minX: number; maxRight: number }[] = [];
    for (const k of sorted) {
      const kx = k.x ?? 0;
      const kr = kx + (k.width ?? 0);
      const last = cols[cols.length - 1];
      if (last && kx < last.maxRight - 4) {
        last.nodes.push(k);
        last.minX = Math.min(last.minX, kx);
        last.maxRight = Math.max(last.maxRight, kr);
      } else {
        cols.push({ nodes: [k], minX: kx, maxRight: kr });
      }
    }
    if (cols.length < 2) return;

    const colDescendants = cols.map((c) => {
      const s = new Set<string>();
      c.nodes.forEach((n) => descendantsOf(n).forEach((id) => s.add(id)));
      return s;
    });

    const minGaps: number[] = [];
    for (let i = 1; i < cols.length; i++) {
      const leftCol = cols[i - 1];
      const rightCol = cols[i];
      const leftSet = colDescendants[i - 1];
      const rightSet = colDescendants[i];
      const hasContainer =
        leftCol.nodes.some((n) => (n.children?.length ?? 0) > 0) ||
        rightCol.nodes.some((n) => (n.children?.length ?? 0) > 0);
      const iconScaleX = Math.max(
        1,
        (root.properties?.iconSize?.width ?? 42) / 42
      );
      let minGap = Math.round((hasContainer ? 38 : 40) * iconScaleX);
      const declaredGapX = container.properties?.declaredGapX;
      if (declaredGapX !== undefined) {
        minGap = Math.max(minGap, declaredGapX);
      }

      const crossing = edges.filter(
        (e) =>
          (leftSet.has(e.src) && rightSet.has(e.tgt)) ||
          (rightSet.has(e.src) && leftSet.has(e.tgt))
      );
      const branchCount = crossing.filter((e) => e.yDiff > 8).length;
      if (branchCount > 0) {
        minGap = Math.max(
          minGap,
          Math.round((hasContainer ? 38 : 48) * iconScaleX)
        );
      }

      // Compute inside padding available for inline horizontal edge labels
      const leftPadForEdge = leftCol.nodes.some(
        (n) => (n.children?.length ?? 0) > 0
      )
        ? 20
        : 0;
      const rightPadForEdge = rightCol.nodes.some(
        (n) => (n.children?.length ?? 0) > 0
      )
        ? 20
        : 0;

      for (const e of crossing) {
        if (e.labelW <= 0) continue;
        if (e.hasSideHint) {
          minGap = Math.max(minGap, e.labelW + 12);
        } else {
          minGap = Math.max(
            minGap,
            e.labelW + 12 - Math.min(24, leftPadForEdge + rightPadForEdge)
          );
        }
      }
      minGaps.push(minGap);
    }

    // Iteratively relax excess gap slack
    for (let iter = 0; iter < 5; iter++) {
      const { w, h } = rootBounds();
      const aspect = w / h;
      const factor = iter === 4 ? 1 : 0.5;
      let iterMoved = false;

      const origMaxRight = cols.map((c) => c.maxRight);
      let cumShift = 0;
      for (let i = 1; i < cols.length; i++) {
        const curGap = cols[i].minX - origMaxRight[i - 1];
        const target =
          aspect <= targetAspect
            ? Math.max(minGaps[i - 1], 56)
            : minGaps[i - 1];
        const excess = curGap - target;
        if (excess > 1) {
          cumShift += Math.round(excess * factor);
        }
        if (cumShift > 0.5) {
          cols[i].nodes.forEach((n) => {
            n.x = Math.round((n.x ?? 0) - cumShift);
          });
          cols[i].minX = Math.round(cols[i].minX - cumShift);
          cols[i].maxRight = Math.round(cols[i].maxRight - cumShift);
          anyMoved = true;
          iterMoved = true;
        }
      }
      if (!iterMoved) break;
    }

    if (!isRoot && arr) {
      const pad = arr.padding;
      const maxX = Math.max(...kids.map((k) => (k.x ?? 0) + (k.width ?? 0)));
      const leafOverhang = (k: ElkNode): number => {
        if ((k.children?.length ?? 0) > 0) return 0;
        const txt = k.labels?.[0]?.text ?? '';
        const maxCapW = Math.max(108, (k.width ?? 52) + 32);
        const estW = Math.min(maxCapW, txt.length * labelPx * 0.54);
        return Math.max(0, (estW - (k.width ?? 0)) / 2);
      };
      const rightOverhang = Math.max(
        0,
        ...kids.map((k) => (k.x ?? 0) + (k.width ?? 0) + leafOverhang(k) - maxX)
      );
      const effPadRight = Math.round(Math.max(pad.right, rightOverhang + 12));
      const min = minimumSize(container);
      const contentMinW = container.properties?.contentMinWidth ?? 0;
      const newW = Math.round(Math.max(min.w, contentMinW, maxX + effPadRight));
      if (container.width !== undefined && newW < container.width - 0.5) {
        container.width = newW;
        anyMoved = true;
      }
    }
  };

  compactNode(root);
  if (anyMoved) {
    // Snap all node x/y in clean theme to integer pixels for crisp text & icons
    walk(root, (n) => {
      if (n === root) return;
      if (n.x !== undefined) n.x = Math.round(n.x);
      if (n.y !== undefined) n.y = Math.round(n.y);
      if (n.width !== undefined) n.width = Math.round(n.width);
      if (n.height !== undefined) n.height = Math.round(n.height);
    });
    fixEdges(root, pre, preSize);
    const kids = root.children ?? [];
    if (kids.length > 0) {
      const maxX = Math.max(...kids.map((k) => (k.x ?? 0) + (k.width ?? 0)));
      const maxY = Math.max(...kids.map((k) => (k.y ?? 0) + (k.height ?? 0)));
      root.width = Math.round(maxX + 40);
      root.height = Math.round(maxY + 40);
    }
  }
  return anyMoved;
}

// ── Top / bottom attachment ─────────────────────────────────────────────────

/** How far an edge runs clear of a node before it turns, in pixels. */
const SIDE_STUB = 20;

/**
 * Re-attaches the ends of edges that asked for the top or bottom of a node
 * (`layout.fromSide` / `toSide`). The route keeps its shape: it leaves the
 * requested side, runs clear of the node, and joins the old route at its first
 * corner. Routes too short to bend are left alone.
 */
function attachHintedSides(root: ElkNode): void {
  const abs = absolutePositions(root);
  const nodes = new Map<string, ElkNode>();
  const ownerOf = new Map<string, string>();
  const leafBoxes: (AbsBox & { id: string })[] = [];
  walk(root, (n) => {
    nodes.set(n.id, n);
    n.ports?.forEach((p) => ownerOf.set(p.id, n.id));
    if (isIconNode(n)) {
      const p = abs.get(n.id);
      if (p) {
        leafBoxes.push({ id: n.id, ...p, w: n.width ?? 0, h: n.height ?? 0 });
      }
    }
  });
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;

  walk(root, (container) => {
    (container.edges ?? []).forEach((edge: ElkEdge) => {
      const hint = {
        source: edge.properties?.sideHintSource,
        target: edge.properties?.sideHintTarget,
      };
      if (!hint.source && !hint.target) return;
      const srcId = owner(edge.sources?.[0]);
      const tgtId = owner(edge.targets?.[0]);
      const foreignLeaves = leafBoxes.filter(
        (b) => b.id !== srcId && b.id !== tgtId
      );
      const origin = abs.get(edge.container ?? container.id) ?? { x: 0, y: 0 };
      edge.sections?.forEach((section) => {
        let pts: Pt[] = [
          section.startPoint,
          ...(section.bendPoints ?? []),
          section.endPoint,
        ].map((p) => ({ x: p.x + origin.x, y: p.y + origin.y }));

        const reattach = (
          list: Pt[],
          id: string | undefined,
          side: 'N' | 'S'
        ) => {
          const node = id ? nodes.get(id) : undefined;
          const pos = id ? abs.get(id) : undefined;
          if (!node || !pos || list.length < 2) return list;
          const working =
            list.length === 2
              ? [
                  list[0],
                  {
                    x: (list[0].x + list[1].x) / 2,
                    y: list[1].y,
                  },
                  list[1],
                ]
              : list;
          const w = node.width ?? 0;
          const x = pos.x + w / 2;
          const y = side === 'N' ? pos.y : pos.y + (node.height ?? 0);
          const endPt = working[working.length - 1];
          const facingGap =
            side === 'S' && endPt.y > y + 2
              ? endPt.y - y
              : side === 'N' && endPt.y < y - 2
                ? y - endPt.y
                : Infinity;
          const stub = Math.min(
            SIDE_STUB,
            Math.max(6, Math.floor(facingGap / 2))
          );
          let clear = side === 'N' ? y - stub : y + stub;
          const next = working[1];
          const spanMinX = Math.min(x, endPt.x) - 12;
          const spanMaxX = Math.max(x, endPt.x) + 12;
          const inSpan = foreignLeaves.filter(
            (b) => b.x + b.w > spanMinX && b.x < spanMaxX
          );
          for (let iter = 0; iter < 8; iter++) {
            const hit = inSpan.find(
              (b) => clear >= b.y - 12 && clear <= b.y + b.h + 12
            );
            if (!hit) break;
            clear = side === 'N' ? hit.y - 12 : hit.y + hit.h + 12;
          }

          let turnX = next.x;
          const canShiftTurn =
            working.length === 3 || Math.abs(next.y - working[2].y) < 0.5;
          if (canShiftTurn && Math.abs(next.y - clear) > 0.5) {
            const minY = Math.min(clear, next.y) - 12;
            const maxY = Math.max(clear, next.y) + 12;
            const vertHits = foreignLeaves.filter(
              (b) =>
                b.y + b.h > minY &&
                b.y < maxY &&
                turnX >= b.x - 12 &&
                turnX <= b.x + b.w + 12
            );
            if (vertHits.length > 0) {
              if (endPt.x >= x) {
                const shifted = Math.max(
                  ...vertHits.map((b) => b.x + b.w + 16)
                );
                if (shifted <= endPt.x - 16) turnX = shifted;
              } else {
                const shifted = Math.min(...vertHits.map((b) => b.x - 16));
                if (shifted >= endPt.x + 16) turnX = shifted;
              }
            }
          }

          return [
            { x, y },
            { x, y: clear },
            { x: turnX, y: clear },
            ...(Math.abs(next.y - clear) < 0.5
              ? []
              : [{ x: turnX, y: next.y }]),
            ...working.slice(2),
          ];
        };

        if (hint.source) {
          pts = reattach(pts, srcId, hint.source);
        }
        if (hint.target) {
          pts = reattach([...pts].reverse(), tgtId, hint.target).reverse();
        }
        const local = pts.map((p) => ({
          x: p.x - origin.x,
          y: p.y - origin.y,
        }));
        section.startPoint = local[0];
        section.endPoint = local[local.length - 1];
        section.bendPoints = local.slice(1, -1);
      });
    });
  });
}

// ── Keeping edges apart ─────────────────────────────────────────────────────

/** Edges whose parallel runs lie closer than this read as one line. */
const RUN_SEPARATION = 8;

/**
 * Two edges that share a stretch of the same line look like one arrow. For each
 * inner run of an edge (never the runs at its ends, which sit on a node) that
 * lies on another edge's run, the run is moved sideways to the nearest free
 * line that keeps it between its neighbouring corners.
 */
function separateParallelRuns(root: ElkNode): void {
  const abs = absolutePositions(root);
  interface Route {
    section: ElkEdgeSection;
    origin: Pt;
    pts: Pt[];
    /** Boxes unrelated to the edge's two ends, which its runs must clear. */
    foreign: AbsBox[];
  }

  const parentOf = new Map<string, string | undefined>();
  const nodes = new Map<string, ElkNode>();
  const index = (n: ElkNode, parent?: ElkNode) => {
    nodes.set(n.id, n);
    parentOf.set(n.id, parent?.id);
    n.children?.forEach((c) => index(c, n));
  };
  index(root);
  const ownerOf = new Map<string, string>();
  nodes.forEach((n) => n.ports?.forEach((p) => ownerOf.set(p.id, n.id)));
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;
  const lineage = (id: string | undefined): Set<string> => {
    const set = new Set<string>();
    for (let c = id; c; c = parentOf.get(c)) set.add(c);
    return set;
  };
  const boxes: (AbsBox & { id: string })[] = [];
  nodes.forEach((n, id) => {
    const p = abs.get(id);
    if (!p || n === root || n.properties?.type === LAYOUT_LINE_TYPE) return;
    const w = n.width ?? 0;
    const h = n.height ?? 0;
    boxes.push({ id, ...p, w, h });
    if ((n.children?.length ?? 0) > 0 && n.properties?.borderless !== true) {
      const headerBox = containerHeaderBounds(n, p, w, root);
      if (headerBox) {
        boxes.push({ id, ...headerBox });
      }
    }
  });

  const routes: Route[] = [];
  walk(root, (n) => {
    (n.edges ?? []).forEach((edge: ElkEdge) => {
      if (isLayoutOnlyEdge(edge)) return;
      const origin = abs.get(edge.container ?? n.id) ?? { x: 0, y: 0 };
      const related = new Set([
        ...lineage(owner(edge.sources?.[0])),
        ...lineage(owner(edge.targets?.[0])),
      ]);
      const foreign = boxes.filter((b) => !related.has(b.id));
      edge.sections?.forEach((section) => {
        routes.push({
          section,
          origin,
          foreign,
          pts: [
            section.startPoint,
            ...(section.bendPoints ?? []),
            section.endPoint,
          ].map((p) => ({ x: p.x + origin.x, y: p.y + origin.y })),
        });
      });
    });
  });

  const overlap = (a0: number, a1: number, b0: number, b1: number) =>
    Math.min(Math.max(a0, a1), Math.max(b0, b1)) -
    Math.max(Math.min(a0, a1), Math.min(b0, b1));

  /** True if the run p→q lies on a run of any route other than `self`. */
  const crowded = (self: Route, p: Pt, q: Pt): boolean => {
    const vertical = Math.abs(p.x - q.x) < 0.5;
    return routes.some((other) => {
      if (other === self) return false;
      return other.pts.slice(1).some((b, i) => {
        const a = other.pts[i];
        const bVertical = Math.abs(a.x - b.x) < 0.5;
        if (bVertical !== vertical) return false;
        return vertical
          ? Math.abs(a.x - p.x) < RUN_SEPARATION &&
              overlap(a.y, b.y, p.y, q.y) > 2
          : Math.abs(a.y - p.y) < RUN_SEPARATION &&
              overlap(a.x, b.x, p.x, q.x) > 2;
      });
    });
  };

  /** True if the run p→q comes within ROUTE_CLEARANCE of a foreign box. */
  const blocked = (self: Route, p: Pt, q: Pt): boolean => {
    const m = ROUTE_CLEARANCE;
    const x0 = Math.min(p.x, q.x);
    const x1 = Math.max(p.x, q.x);
    const y0 = Math.min(p.y, q.y);
    const y1 = Math.max(p.y, q.y);
    return self.foreign.some(
      (box) =>
        x1 > box.x - m &&
        x0 < box.x + box.w + m &&
        y1 > box.y - m &&
        y0 < box.y + box.h + m
    );
  };

  routes.forEach((route) => {
    const { pts } = route;
    let changed = false;
    // inner runs only: neither end of the run is the route's own start or end
    for (let i = 1; i + 2 < pts.length; i++) {
      const p = pts[i];
      const q = pts[i + 1];
      const vertical = Math.abs(p.x - q.x) < 0.5;
      const horizontal = Math.abs(p.y - q.y) < 0.5;
      if (!vertical && !horizontal) continue;
      if (!crowded(route, p, q)) continue;

      const axis = vertical ? 'x' : 'y';
      const before = pts[i - 1][axis];
      const after = pts[i + 2][axis];
      const lo = Math.min(before, after) + 2;
      const hi = Math.max(before, after) - 2;
      const here = p[axis];
      for (const step of [1, -1, 2, -2, 3, -3]) {
        const to = here + step * RUN_SEPARATION * 2;
        if (to < lo || to > hi) continue;
        const a = { ...p, [axis]: to };
        const b = { ...q, [axis]: to };
        if (crowded(route, a, b)) continue;
        // the moved run and the two runs that now reach it must stay clear of
        // boxes the edge has nothing to do with
        if (
          blocked(route, pts[i - 1], a) ||
          blocked(route, a, b) ||
          blocked(route, b, pts[i + 2])
        ) {
          continue;
        }
        pts[i] = a;
        pts[i + 1] = b;
        changed = true;
        break;
      }
    }
    if (!changed) return;
    const local = pts.map((pt) => ({
      x: pt.x - route.origin.x,
      y: pt.y - route.origin.y,
    }));
    route.section.startPoint = local[0];
    route.section.endPoint = local[local.length - 1];
    route.section.bendPoints = local.slice(1, -1);
  });
}
