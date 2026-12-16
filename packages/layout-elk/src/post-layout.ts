import { DEFAULT_ICON_SIZE } from './layout-defaults.js';
import { packLargeFlow } from './adaptive-flow.js';
import type { ElkEdge, ElkEdgeSection, ElkNode } from './types.js';
import {
  DEFAULT_CONTAINER_BOX,
  isLayoutOnlyEdge,
  LAYOUT_LINE_TYPE,
} from './declarative-layout.js';

export function tryAdaptiveLayout(graph: ElkNode) {
  if (!graph.properties?.adaptiveFlow) return undefined;
  const layout = structuredClone(graph);
  if (!packLargeFlow(layout, ICON_BAND_TOP + iconBandHeightOf(layout) / 2))
    return undefined;
  return { layout, warnings: checkGeometry(layout, []) };
}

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
export function applyLayoutPostProcessing(
  layout: ElkNode,
  compact = false
): string[] {
  const warnings: string[] = [];
  if (packLargeFlow(layout, ICON_BAND_TOP + iconBandHeightOf(layout) / 2)) {
    return checkGeometry(layout, warnings);
  }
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
  if (moved) fixEdges(layout, pre, preSize);
  compactLayoutSpacing(layout, compact);
  const preEq = absolutePositions(layout);
  const preEqSize = sizes(layout);
  let postCompactMoved = false;
  if (equalizeSiblingContainerCrossSizes(layout)) {
    postCompactMoved = true;
    arrangeAll();
  }
  if (alignRootContainers(layout)) postCompactMoved = true;
  if (separateOverlappingSiblings(layout)) postCompactMoved = true;
  if (postCompactMoved) fixEdges(layout, preEq, preEqSize);
  routeDeferredEdges(layout);
  attachHintedSides(layout);
  distributeEdgeEnds(layout);
  avoidCrossedContainers(layout);
  routeClearOfObstacles(layout, warnings);
  separateParallelRuns(layout, compact);
  // checked last, against the final (trimmed / straightened) boxes
  walk(layout, (node) => {
    checkMaxSize(node, warnings);
  });
  return checkGeometry(layout, warnings);
}

// A resized descendant can invalidate the clearance ELK reserved for a
// sibling. Work inside out, preserving physical order on the cheaper axis.
function separateOverlappingSiblings(parent: ElkNode): boolean {
  const kids = parent.children ?? [];
  if (!kids.length) return false;
  let changed = false;
  for (const child of kids) {
    if (separateOverlappingSiblings(child)) changed = true;
  }
  const plan = (axis: 'x' | 'y') => {
    const other = axis === 'x' ? 'y' : 'x';
    const size = axis === 'x' ? 'width' : 'height';
    const span = axis === 'x' ? 'height' : 'width';
    const gap =
      (axis === 'x'
        ? parent.properties?.declaredGapX
        : parent.properties?.declaredGapY) ?? 24;
    const sorted = [...kids].sort((a, b) => (a[axis] ?? 0) - (b[axis] ?? 0));
    const shifts = new Map<ElkNode, number>();
    let cost = 0;
    let active: ElkNode[] = [];
    for (const n of sorted) {
      const original = n[axis] ?? 0;
      let pos = original;
      const end = (k: ElkNode) =>
        (shifts.get(k) ?? k[axis] ?? 0) + (k[size] ?? 0);
      active = active.filter((k) => end(k) > original + 0.5);
      for (const k of active) {
        if (
          end(k) > pos + 0.5 &&
          (k[other] ?? 0) + (k[span] ?? 0) > (n[other] ?? 0) + 0.5 &&
          (n[other] ?? 0) + (n[span] ?? 0) > (k[other] ?? 0) + 0.5
        ) {
          pos = end(k) + gap;
        }
      }
      if (pos > original) {
        shifts.set(n, pos);
        cost += pos - original;
      }
      active.push(n);
    }
    return { axis, cost, shifts };
  };
  const first = plan((parent.width ?? 0) >= (parent.height ?? 0) ? 'x' : 'y');
  if (first.cost) {
    const second = plan(first.axis === 'x' ? 'y' : 'x');
    const best = first.cost <= second.cost ? first : second;
    for (const [n, pos] of best.shifts) n[best.axis] = pos;
    changed = true;
  }
  if (changed && !parent.properties?.explicitSize) {
    for (const n of kids) {
      parent.width = Math.max(
        parent.width ?? 0,
        (n.x ?? 0) + (n.width ?? 0) + 12
      );
      parent.height = Math.max(
        parent.height ?? 0,
        (n.y ?? 0) + (n.height ?? 0) + 12
      );
    }
  }
  return changed;
}

// Inspect sibling boxes in their common frame. Stop at the first overlap
// per group so a faulty layout cannot generate a warning per pair.
function checkGeometry(root: ElkNode, warnings: string[]): string[] {
  let leaves = 0;
  let area = 0;
  walk(root, (parent) => {
    if (!parent.children?.length) {
      leaves++;
      area += (parent.width ?? 0) * (parent.height ?? 0);
      return;
    }
    const horizontal = (parent.width ?? 0) >= (parent.height ?? 0);
    const start = (n: ElkNode) => (horizontal ? n.x : n.y) ?? 0;
    const kids = [...parent.children].sort((a, b) => start(a) - start(b));
    for (let i = 0; i < kids.length; i++) {
      const a = kids[i];
      const end = start(a) + ((horizontal ? a.width : a.height) ?? 0);
      for (let j = i + 1; j < kids.length && start(kids[j]) < end - 0.5; j++) {
        const b = kids[j];
        if (
          (a.x ?? 0) < (b.x ?? 0) + (b.width ?? 0) - 0.5 &&
          (b.x ?? 0) < (a.x ?? 0) + (a.width ?? 0) - 0.5 &&
          (a.y ?? 0) < (b.y ?? 0) + (b.height ?? 0) - 0.5 &&
          (b.y ?? 0) < (a.y ?? 0) + (a.height ?? 0) - 0.5
        ) {
          warnings.push(
            `[layout] Nodes "${a.id}" and "${b.id}" overlap in "${parent.id}".`
          );
          return;
        }
      }
    }
  });
  const w = root.width ?? 0,
    h = root.height ?? 0;
  if (
    leaves >= 16 &&
    w &&
    h &&
    (Math.max(w / h, h / w) > 10 || area < w * h * 0.025)
  ) {
    warnings.push(
      '[layout] Sparse or elongated diagram. Consider grouping related nodes or wrapping large containers.'
    );
  }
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
    const defaultPad = node.properties?.type === LAYOUT_LINE_TYPE ? 0 : 30;
    const needed =
      cursor -
      gap +
      (horizontal ? (pad?.right ?? defaultPad) : (pad?.bottom ?? defaultPad));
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

  const rootDir = root.layoutOptions?.['elk.direction'];
  const rootVertical =
    (root.properties?.mainAxis ??
      (rootDir === 'DOWN' || rootDir === 'UP' ? 'vertical' : 'horizontal')) ===
    'vertical';

  const iconBandH = iconBandHeightOf(root);
  const attachAbsCross = (n: ElkNode, p: Pt) =>
    rootVertical
      ? p.x + (n.width ?? 0) / 2
      : p.y +
        (isIconNode(n)
          ? ICON_BAND_TOP +
            Math.min(iconBandH, (n.height ?? 0) - ICON_BAND_TOP) / 2
          : (n.height ?? 0) / 2);

  const shiftBoundsByContainer = new Map<
    string,
    { min: number; max: number }
  >();
  const recordShift = (id: string, delta: number) => {
    const cur = shiftBoundsByContainer.get(id);
    if (cur) {
      if (delta < cur.min) cur.min = delta;
      if (delta > cur.max) cur.max = delta;
    } else {
      shiftBoundsByContainer.set(id, { min: delta, max: delta });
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
      const srcCross = rootVertical
        ? (srcTop.width ?? 0)
        : (srcTop.height ?? 0);
      const tgtCross = rootVertical
        ? (tgtTop.width ?? 0)
        : (tgtTop.height ?? 0);
      const srcIsContainer = (srcTop.children?.length ?? 0) > 0;
      const tgtIsContainer = (tgtTop.children?.length ?? 0) > 0;
      if (srcIsContainer && tgtIsContainer && tgtCross > srcCross + 10) {
        const d =
          attachAbsCross(tgtNode, tgtPos) - attachAbsCross(srcNode, srcPos);
        recordShift(srcTop.id, d);
      } else if (tgtIsContainer && srcIsContainer && srcCross > tgtCross + 10) {
        const d =
          attachAbsCross(srcNode, srcPos) - attachAbsCross(tgtNode, tgtPos);
        recordShift(tgtTop.id, d);
      }
    });
  });

  const pad = innerPadding(root, true);
  let moved = false;
  for (const c of kids) {
    const bounds = shiftBoundsByContainer.get(c.id);
    if (!bounds) continue;
    const { min: minD, max: maxD } = bounds;
    if (maxD - minD > 32) continue;
    const delta = (minD + maxD) / 2;
    if (Math.abs(delta) < 0.75) continue;
    const w = c.width ?? 0;
    const h = c.height ?? 0;
    const x = rootVertical ? (c.x ?? 0) + delta : (c.x ?? 0);
    const y = rootVertical ? (c.y ?? 0) : (c.y ?? 0) + delta;
    if (
      rootVertical
        ? x < pad.left ||
          (root.width !== undefined && x + w > root.width - pad.right)
        : y < pad.top ||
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
    if (rootVertical) c.x = x;
    else c.y = y;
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
const DEFAULT_ICON_BAND_HEIGHT = DEFAULT_ICON_SIZE + 10;
const iconBandHeightOf = (root: ElkNode): number =>
  (root.properties?.iconSize?.height ?? DEFAULT_ICON_SIZE) + 10;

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
  const attachCoord = (n: ElkNode, b: AbsBox, horizSide: boolean) =>
    horizSide
      ? isIconNode(n)
        ? b.y + ICON_BAND_TOP + Math.min(iconBandH, b.h - ICON_BAND_TOP) / 2
        : b.y + b.h / 2
      : b.x + b.w / 2;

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
    const horizSide = e.side === 'W' || e.side === 'E';
    // an explicit align places the item on the cross axis, and a justify on the
    // cross-to-edge-axis stack spaces items along that axis; moving the item
    // would undo either.
    const arrangement = arrangedAncestor(me.parent)?.properties?.arrangement;
    if (arrangement?.align) continue;
    if (
      arrangement?.mainAxis === (horizSide ? 'vertical' : 'horizontal') &&
      arrangement.justify &&
      arrangement.justify !== 'start'
    ) {
      continue;
    }
    if (perNode.get(e.nodeId) !== 1) continue;
    const other = ends.find((o) => o.poly === e.poly && o !== e);
    if (!other || other.nodeId === e.nodeId) continue;
    const otherSameAxis = horizSide
      ? other.side === 'W' || other.side === 'E'
      : other.side === 'N' || other.side === 'S';
    if (!otherSameAxis) {
      // If a lone top-level leaf node receives an edge from a perpendicular
      // side, align the leaf with the edge's corridor so it enters straight.
      const pts = [
        e.poly.section.startPoint,
        ...(e.poly.section.bendPoints ?? []),
        e.poly.section.endPoint,
      ];
      if (me.parent !== root || pts.length < 3) continue;
      const corridorPt = e.end === 'end' ? pts[1] : pts[pts.length - 2];
      const corridorCoord = horizSide
        ? corridorPt.y + e.poly.origin.y
        : corridorPt.x + e.poly.origin.x;
      const myBox = boxOf(e.nodeId);
      if (!myBox) continue;
      const delta = corridorCoord - attachCoord(me.node, myBox, horizSide);
      if (Math.abs(delta) < 0.75) continue;
      const pad = innerPadding(me.parent, true);
      const w = me.node.width ?? 0;
      const h = me.node.height ?? 0;
      const x = horizSide ? (me.node.x ?? 0) : (me.node.x ?? 0) + delta;
      const y = horizSide ? (me.node.y ?? 0) + delta : (me.node.y ?? 0);
      if (
        horizSide
          ? y < pad.top || y + h > (me.parent.height ?? 0) - pad.bottom
          : x < pad.left || x + w > (me.parent.width ?? 0) - pad.right
      ) {
        continue;
      }
      const clash = (me.parent.children ?? []).some(
        (s) =>
          s !== me.node &&
          x < (s.x ?? 0) + (s.width ?? 0) + 8 &&
          (s.x ?? 0) < x + w + 8 &&
          y < (s.y ?? 0) + (s.height ?? 0) + 8 &&
          (s.y ?? 0) < y + h + 8
      );
      if (clash) continue;
      if (horizSide) me.node.y = y;
      else me.node.x = x;
      const i = e.end === 'start' ? 0 : pts.length - 1;
      shiftEndRun(
        pts,
        i,
        horizSide ? 'y' : 'x',
        pts[i][horizSide ? 'y' : 'x'] + delta
      );
      straightened.add(e.poly);
      moved = true;
      continue;
    }
    if (perSide.get(`${other.nodeId}|${other.side}`) !== 1) continue;
    const otherInfo = info.get(other.nodeId);
    const myBox = boxOf(e.nodeId);
    const otherBox = boxOf(other.nodeId);
    if (!otherInfo || !myBox || !otherBox) continue;

    const delta =
      attachCoord(otherInfo.node, otherBox, horizSide) -
      attachCoord(me.node, myBox, horizSide);
    // a node standing on its own at the top level has no neighbours to disturb,
    // so it may travel the whole way to its partner
    const limit = me.parent === root ? Infinity : MAX_STRAIGHTEN;
    if (Math.abs(delta) < 0.75 || Math.abs(delta) > limit) continue;

    const parent = me.parent;
    const pad = innerPadding(parent, parent === root);
    const w = me.node.width ?? 0;
    const h = me.node.height ?? 0;
    const x = horizSide ? (me.node.x ?? 0) : (me.node.x ?? 0) + delta;
    const y = horizSide ? (me.node.y ?? 0) + delta : (me.node.y ?? 0);
    if (
      horizSide
        ? y < pad.top || y + h > (parent.height ?? 0) - pad.bottom
        : x < pad.left || x + w > (parent.width ?? 0) - pad.right
    ) {
      continue;
    }
    const clash = (parent.children ?? []).some(
      (s) =>
        s !== me.node &&
        x < (s.x ?? 0) + (s.width ?? 0) + 8 &&
        (s.x ?? 0) < x + w + 8 &&
        y < (s.y ?? 0) + (s.height ?? 0) + 8 &&
        (s.y ?? 0) < y + h + 8
    );
    if (clash) continue;

    if (horizSide) me.node.y = y;
    else me.node.x = x;
    // carry the edge's end (and the corner beside it, if the segment runs
    // along the side's normal) with the node, so it is found on the node again
    const { section } = e.poly;
    const pts = [
      section.startPoint,
      ...(section.bendPoints ?? []),
      section.endPoint,
    ];
    const i = e.end === 'start' ? 0 : pts.length - 1;
    shiftEndRun(
      pts,
      i,
      horizSide ? 'y' : 'x',
      pts[i][horizSide ? 'y' : 'x'] + delta
    );
    straightened.add(e.poly);
    moved = true;
  }
  return moved;
}

/** Padding space a container keeps free of children (title band, side gutters). */
function innerPadding(
  container: ElkNode,
  isRoot: boolean
): { top: number; bottom: number; left: number; right: number } {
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
    left: side('left') ?? (isContainer ? DEFAULT_CONTAINER_BOX.left : 0),
    right: side('right') ?? (isContainer ? DEFAULT_CONTAINER_BOX.right : 0),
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
  const parentOf = new Map<string, string | undefined>();
  const ownerOf = new Map<string, string>();
  const explicitPortSide = new Set<string>();
  const index = (n: ElkNode, parent?: ElkNode) => {
    nodes.set(n.id, n);
    if (parent) parentOf.set(n.id, parent.id);
    n.ports?.forEach((p) => {
      ownerOf.set(p.id, n.id);
      const elkSide = (p.layoutOptions as Record<string, string> | undefined)?.[
        'elk.port.side'
      ];
      if (elkSide) explicitPortSide.add(p.id);
    });
    n.children?.forEach((c) => index(c, n));
  };
  index(root);
  const owner = (ref: string | undefined) =>
    ref ? (ownerOf.get(ref) ?? ref) : undefined;
  const isAncestor = (a: string, b: string): boolean => {
    for (let cur: string | undefined = b; cur; cur = parentOf.get(cur)) {
      if (cur === a) return true;
    }
    return false;
  };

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
          const srcRef = edge.sources?.[0];
          const dstRef = edge.targets?.[0];
          const srcId = owner(srcRef);
          const dstId = owner(dstRef);
          const srcBox = srcId ? boxOf(srcId) : undefined;
          const dstBox = dstId ? boxOf(dstId) : undefined;
          const canNormalizeSide =
            srcId &&
            dstId &&
            srcBox &&
            dstBox &&
            !isAncestor(srcId, dstId) &&
            !isAncestor(dstId, srcId);
          const normalizeFacingSide = (
            side: Side,
            end: EdgeEnd['end']
          ): Side => {
            if (!canNormalizeSide || !srcBox || !dstBox) return side;
            const hint =
              end === 'start'
                ? edge.properties?.sideHintSource
                : edge.properties?.sideHintTarget;
            const portRef = end === 'start' ? srcRef : dstRef;
            if (hint || (portRef && explicitPortSide.has(portRef))) return side;
            const gap = 16;
            if (srcBox.x + srcBox.w + gap < dstBox.x) {
              if (end === 'start' && side === 'W') return 'E';
              if (end === 'end' && side === 'E') return 'W';
            } else if (dstBox.x + dstBox.w + gap < srcBox.x) {
              if (end === 'start' && side === 'E') return 'W';
              if (end === 'end' && side === 'W') return 'E';
            }
            if (srcBox.y + srcBox.h + gap < dstBox.y) {
              if (end === 'start' && side === 'N') return 'S';
              if (end === 'end' && side === 'S') return 'N';
            } else if (dstBox.y + dstBox.h + gap < srcBox.y) {
              if (end === 'start' && side === 'S') return 'N';
              if (end === 'end' && side === 'N') return 'S';
            }
            return side;
          };
          for (const [end, id, here, there] of ref) {
            const box = id ? boxOf(id) : undefined;
            const rawSide = box ? sideOf(here, box) : undefined;
            if (!id || !rawSide) continue;
            const side = normalizeFacingSide(rawSide, end);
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
    const boxCenterCross = horizontalSide
      ? box.x + box.w / 2
      : box.y + box.h / 2;
    const boxCenterAlong = from + len / 2;
    const remoteCross = (e: EdgeEnd): number => {
      const pair = byPoly.get(e.poly);
      const other = pair?.[e.end === 'start' ? 'end' : 'start'];
      const q = other ? target.get(other) : undefined;
      if (q) return horizontalSide ? q.x : q.y;
      const pts = e.poly.pts;
      const far = e.end === 'start' ? pts[pts.length - 1] : pts[0];
      return horizontalSide ? far.x : far.y;
    };
    const sorted = [...group].sort((a, b) => {
      const ra = remoteOf(a);
      const rb = remoteOf(b);
      if (Math.abs(ra - rb) >= 4) return ra - rb;
      // Same along-axis target coordinate: nest nearer targets inside farther ones.
      const distA = Math.abs(remoteCross(a) - boxCenterCross);
      const distB = Math.abs(remoteCross(b) - boxCenterCross);
      return (ra + rb) / 2 >= boxCenterAlong ? distA - distB : distB - distA;
    });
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
function routeClearOfObstacles(root: ElkNode, warnings: string[]): void {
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

  const mergeTracks = (
    raw: number[],
    pinned: number[],
    minGap = 4
  ): number[] => {
    const pinSet = new Set(pinned.map((v) => Math.round(v * 10) / 10));
    const sorted = [...raw].sort((a, b) => a - b);
    const out: number[] = [];
    for (const v of sorted) {
      const rounded = Math.round(v * 10) / 10;
      const last = out[out.length - 1];
      if (last === undefined) {
        out.push(rounded);
      } else if (Math.abs(rounded - last) < minGap) {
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

  const countSegCrossings = (a: Pt, b: Pt, segs: Seg[]): number => {
    const isH = Math.abs(a.y - b.y) < 0.75;
    const isV = Math.abs(a.x - b.x) < 0.75;
    if (!isH && !isV) return 0;
    let hits = 0;
    if (isH) {
      const xMin = Math.min(a.x, b.x) + 1.5;
      const xMax = Math.max(a.x, b.x) - 1.5;
      if (xMax <= xMin) return 0;
      for (const o of segs) {
        if (Math.abs(o.a.x - o.b.x) >= 0.75) continue;
        const ox = o.a.x;
        if (ox < xMin || ox > xMax) continue;
        const oy0 = Math.min(o.a.y, o.b.y) + 1.5;
        const oy1 = Math.max(o.a.y, o.b.y) - 1.5;
        if (a.y >= oy0 && a.y <= oy1) hits++;
      }
    } else {
      const yMin = Math.min(a.y, b.y) + 1.5;
      const yMax = Math.max(a.y, b.y) - 1.5;
      if (yMax <= yMin) return 0;
      for (const o of segs) {
        if (Math.abs(o.a.y - o.b.y) >= 0.75) continue;
        const oy = o.a.y;
        if (oy < yMin || oy > yMax) continue;
        const ox0 = Math.min(o.a.x, o.b.x) + 1.5;
        const ox1 = Math.max(o.a.x, o.b.x) - 1.5;
        if (a.x >= ox0 && a.x <= ox1) hits++;
      }
    }
    return hits;
  };

  const parallelOverlap = (a: Pt, b: Pt, segs: Seg[]): boolean => {
    if (Math.hypot(a.x - b.x, a.y - b.y) < 1) return false;
    const vertical = Math.abs(a.x - b.x) < 0.5;
    return segs.some((o) => {
      if (Math.hypot(o.a.x - o.b.x, o.a.y - o.b.y) < 1) return false;
      const ov = Math.abs(o.a.x - o.b.x) < 0.5;
      if (ov !== vertical) return false;
      if (vertical) {
        return (
          Math.abs(o.a.x - a.x) < 8 &&
          Math.min(Math.max(o.a.y, o.b.y), Math.max(a.y, b.y)) -
            Math.max(Math.min(o.a.y, o.b.y), Math.min(a.y, b.y)) >
            2
        );
      }
      return (
        Math.abs(o.a.y - a.y) < 8 &&
        Math.min(Math.max(o.a.x, o.b.x), Math.max(a.x, b.x)) -
          Math.max(Math.min(o.a.x, o.b.x), Math.min(a.x, b.x)) >
          2
      );
    });
  };

  const countPathCrossings = (pts: Pt[], segs: Seg[]): number => {
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      total += countSegCrossings(pts[i], pts[i + 1], segs);
    }
    return total;
  };

  const countPathOverlaps = (pts: Pt[], segs: Seg[]): number => {
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      if (parallelOverlap(pts[i], pts[i + 1], segs)) total++;
    }
    return total;
  };

  const pathLength = (pts: Pt[]): number => {
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      total +=
        Math.abs(pts[i + 1].x - pts[i].x) + Math.abs(pts[i + 1].y - pts[i].y);
    }
    return total;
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

  const addGapTracks = (tracks: number[], dense: boolean): number[] => {
    const extra: number[] = [];
    for (let i = 0; i < tracks.length - 1; i++) {
      const a = tracks[i];
      const b = tracks[i + 1];
      const gap = b - a;
      if (gap <= 28) continue;
      const mid = (a + b) / 2;
      extra.push(mid);
      if (dense) {
        if (gap > 52) extra.push(mid - 14, mid + 14);
        if (gap > 96) extra.push(a + 14, b - 14);
      }
    }
    return extra;
  };

  // Bound optional crossing cleanup by grid work, independently of machine
  // speed. The primary collision repair pass always runs first.
  let cleanupBudget = Infinity;
  const routeTrackGraph = (
    startStub: Pt,
    endStub: Pt,
    foreign: VisualObstacle[],
    margin: number,
    clipBox: AbsBox | undefined,
    activeSegs: Seg[],
    srcSide?: Side,
    tgtSide?: Side
  ): Pt[] | undefined => {
    // Every incident step would intersect the obstacle. Retry with the
    // smaller clearance before constructing and searching a doomed grid.
    if (
      pointBlocked(startStub, foreign, margin) ||
      pointBlocked(endStub, foreign, margin)
    ) {
      return undefined;
    }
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
    const clipRawX = filterClipX(rawXs);
    const clipRawY = filterClipY(rawYs);
    const pinX = [startStub.x, endStub.x];
    const pinY = [startStub.y, endStub.y];
    const xs = mergeTracks(clipRawX, pinX, 4);
    const ys = mergeTracks(clipRawY, pinY, 4);
    let gridX = mergeTracks([...xs, ...addGapTracks(xs, true)], pinX, 4);
    let gridY = mergeTracks([...ys, ...addGapTracks(ys, true)], pinY, 4);
    if (gridX.length * gridY.length > 9000) {
      gridX = mergeTracks([...xs, ...addGapTracks(xs, false)], pinX, 4);
      gridY = mergeTracks([...ys, ...addGapTracks(ys, false)], pinY, 4);
    }
    for (const spacing of [10, 18, 28, 42]) {
      if (gridX.length * gridY.length <= 10000) break;
      const cx = mergeTracks(clipRawX, pinX, spacing);
      const cy = mergeTracks(clipRawY, pinY, spacing);
      gridX = mergeTracks([...cx, ...addGapTracks(cx, false)], pinX, spacing);
      gridY = mergeTracks([...cy, ...addGapTracks(cy, false)], pinY, spacing);
    }

    const sxi = gridX.findIndex((x) => Math.abs(x - startStub.x) < 0.5);
    const syi = gridY.findIndex((y) => Math.abs(y - startStub.y) < 0.5);
    const exi = gridX.findIndex((x) => Math.abs(x - endStub.x) < 0.5);
    const eyi = gridY.findIndex((y) => Math.abs(y - endStub.y) < 0.5);
    if (sxi < 0 || syi < 0 || exi < 0 || eyi < 0) return undefined;

    const nx = gridX.length;
    const ny = gridY.length;
    if (nx * ny > 12500) return undefined;

    // Pre-index active segments by orientation for O(1)-ish step checks
    const hSegs: { y: number; x0: number; x1: number }[] = [];
    const vSegs: { x: number; y0: number; y1: number }[] = [];
    for (const o of activeSegs) {
      if (Math.hypot(o.a.x - o.b.x, o.a.y - o.b.y) < 1) continue;
      if (Math.abs(o.a.y - o.b.y) < 0.75) {
        hSegs.push({
          y: o.a.y,
          x0: Math.min(o.a.x, o.b.x),
          x1: Math.max(o.a.x, o.b.x),
        });
      } else if (Math.abs(o.a.x - o.b.x) < 0.75) {
        vSegs.push({
          x: o.a.x,
          y0: Math.min(o.a.y, o.b.y),
          y1: Math.max(o.a.y, o.b.y),
        });
      }
    }
    const hugBoxes = foreign.filter(
      (b) => b.kind === 'container' || b.kind === 'header'
    );
    const stepCrossingCost = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      isHoriz: boolean
    ): number => {
      let c = 0;
      if (isHoriz) {
        const minX = Math.min(x0, x1) + 1.5;
        const maxX = Math.max(x0, x1) - 1.5;
        if (maxX > minX) {
          for (const s of vSegs) {
            if (
              s.x >= minX &&
              s.x <= maxX &&
              y0 >= s.y0 + 1.5 &&
              y0 <= s.y1 - 1.5
            ) {
              c++;
            }
          }
        }
      } else {
        const minY = Math.min(y0, y1) + 1.5;
        const maxY = Math.max(y0, y1) - 1.5;
        if (maxY > minY) {
          for (const s of hSegs) {
            if (
              s.y >= minY &&
              s.y <= maxY &&
              x0 >= s.x0 + 1.5 &&
              x0 <= s.x1 - 1.5
            ) {
              c++;
            }
          }
        }
      }
      return c * 260;
    };
    const stepOverlapCost = (
      x0: number,
      y0: number,
      x1: number,
      y1: number,
      isHoriz: boolean
    ): number => {
      if (isHoriz) {
        const minX = Math.min(x0, x1);
        const maxX = Math.max(x0, x1);
        if (maxX - minX < 1) return 0;
        for (const s of hSegs) {
          if (
            Math.abs(s.y - y0) < 8 &&
            Math.min(s.x1, maxX) - Math.max(s.x0, minX) > 2
          ) {
            return 340;
          }
        }
      } else {
        const minY = Math.min(y0, y1);
        const maxY = Math.max(y0, y1);
        if (maxY - minY < 1) return 0;
        for (const s of vSegs) {
          if (
            Math.abs(s.x - x0) < 8 &&
            Math.min(s.y1, maxY) - Math.max(s.y0, minY) > 2
          ) {
            return 340;
          }
        }
      }
      return 0;
    };

    // 2 orientations per grid point: dir 0 = arrived horizontal, 1 = arrived vertical
    const totalStates = nx * ny * 2;
    const dist = new Float64Array(totalStates).fill(Infinity);
    const prev = new Int32Array(totalStates).fill(-1);
    const closed = new Uint8Array(totalStates);

    const stateId = (xi: number, yi: number, dir: number) =>
      ((yi * nx + xi) << 1) | dir;

    // A* uses Manhattan distance as a lower bound. All other costs
    // (bends, crossings and clearance) are nonnegative.
    const remaining = (x: number, y: number) =>
      Math.abs(gridX[x] - gridX[exi]) + Math.abs(gridY[y] - gridY[eyi]);
    // Both arrival orientations and both travel directions share the same
    // geometric cost. Index by the left/top cell and the step axis.
    const stepCosts = new Float64Array(totalStates).fill(-1);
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
    if (srcSide === 'W' || srcSide === 'E') {
      dist[s0] = 0;
      push(s0, 0);
    } else if (srcSide === 'N' || srcSide === 'S') {
      dist[s1] = 0;
      push(s1, 0);
    } else {
      dist[s0] = 0;
      dist[s1] = 0;
      push(s0, 0);
      push(s1, 0);
    }

    let bestGoal = -1;
    let bestGoalCost = Infinity;

    const dirs: [number, number, number][] = [
      [1, 0, 0],
      [-1, 0, 0],
      [0, 1, 1],
      [0, -1, 1],
    ];
    const desiredEndDir =
      tgtSide === 'W' || tgtSide === 'E'
        ? 0
        : tgtSide === 'N' || tgtSide === 'S'
          ? 1
          : undefined;

    while (heapIdx.length > 0) {
      if (--cleanupBudget < 0) return undefined;
      const u = pop();
      if (closed[u]) continue;
      closed[u] = 1;
      const uCost = dist[u];

      const uDir = u & 1;
      const cell = u >> 1;
      const xi = cell % nx;
      const yi = (cell / nx) | 0;

      if (uCost + remaining(xi, yi) >= bestGoalCost) break;
      if (xi === exi && yi === eyi) {
        const endTurnPenalty =
          desiredEndDir !== undefined && uDir !== desiredEndDir ? 45 : 0;
        const total = uCost + endTurnPenalty;
        if (total < bestGoalCost) {
          bestGoalCost = total;
          bestGoal = u;
        }
        continue;
      }

      const pA = { x: gridX[xi], y: gridY[yi] };

      for (const [dx, dy, nDir] of dirs) {
        if (xi === sxi && yi === syi) {
          if (srcSide === 'E' && dx < 0) continue;
          if (srcSide === 'W' && dx > 0) continue;
          if (srcSide === 'S' && dy < 0) continue;
          if (srcSide === 'N' && dy > 0) continue;
        }
        const nxi = xi + dx;
        const nyi = yi + dy;
        if (nxi < 0 || nxi >= nx || nyi < 0 || nyi >= ny) continue;
        const v = stateId(nxi, nyi, nDir);
        if (closed[v]) continue;
        const key = stateId(Math.min(xi, nxi), Math.min(yi, nyi), nDir);
        let cost = stepCosts[key];
        if (cost < 0) {
          const pB = { x: gridX[nxi], y: gridY[nyi] };
          if (foreign.some((b) => hitsBox(pA, pB, b, margin))) {
            stepCosts[key] = Infinity;
            continue;
          }
          const horizontal = nDir === 0;
          cost =
            Math.abs(pB.x - pA.x) +
            Math.abs(pB.y - pA.y) +
            stepCrossingCost(pA.x, pA.y, pB.x, pB.y, horizontal) +
            stepOverlapCost(pA.x, pA.y, pB.x, pB.y, horizontal) +
            (hugBoxes.some((b) => hitsBox(pA, pB, b, 15)) ? 24 : 0);
          stepCosts[key] = cost;
        }
        const alt = uCost + cost + (uDir !== nDir ? 45 : 0);
        if (alt < dist[v]) {
          dist[v] = alt;
          prev[v] = u;
          push(v, alt + remaining(nxi, nyi));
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

  interface PendingEdge {
    section: ElkEdgeSection;
    origin: Pt;
    pts: Pt[];
    foreign: VisualObstacle[];
    endpointSelfObstacles: VisualObstacle[];
    srcSide: Side | undefined;
    tgtSide: Side | undefined;
    hasExplicitSrcSide: boolean;
    hasExplicitTgtSide: boolean;
    srcId: string | undefined;
    tgtId: string | undefined;
    edge: ElkEdge;
    hits: number;
  }
  const allItems: PendingEdge[] = [];
  const segMap = new Map<PendingEdge, Seg[]>();

  const toSegs = (pts: Pt[]): Seg[] => {
    const out: Seg[] = [];
    for (let i = 0; i < pts.length - 1; i++) {
      out.push({ a: pts[i], b: pts[i + 1] });
    }
    return out;
  };

  const getActiveSegs = (exclude?: PendingEdge): Seg[] => {
    const out: Seg[] = [];
    for (const [item, segs] of segMap) {
      if (item === exclude) continue;
      for (const s of segs) out.push(s);
    }
    return out;
  };

  const setItemPts = (item: PendingEdge, pts: Pt[]) => {
    item.pts = pts;
    segMap.set(item, toSegs(pts));
    const local = pts.map((p) => ({
      x: p.x - item.origin.x,
      y: p.y - item.origin.y,
    }));
    item.section.startPoint = local[0];
    item.section.endPoint = local[local.length - 1];
    item.section.bendPoints = local.slice(1, -1);
  };

  const rerouteQueue: PendingEdge[] = [];

  walk(root, (n) => {
    (n.edges ?? []).forEach((edge: ElkEdge) => {
      if (isLayoutOnlyEdge(edge)) return;
      const origin = abs.get(edge.container ?? n.id) ?? { x: 0, y: 0 };
      const srcRef = edge.sources?.[0];
      const tgtRef = edge.targets?.[0];
      const srcId = owner(srcRef);
      const tgtId = owner(tgtRef);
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
      const hasExplicitSrcSide = Boolean(
        edge.properties?.sideHintSource ||
        (srcRef && portSideMap.get(srcRef)?.side)
      );
      const hasExplicitTgtSide = Boolean(
        edge.properties?.sideHintTarget ||
        (tgtRef && portSideMap.get(tgtRef)?.side)
      );

      edge.sections?.forEach((section) => {
        const pts = [
          section.startPoint,
          ...(section.bendPoints ?? []),
          section.endPoint,
        ].map((p) => ({ x: p.x + origin.x, y: p.y + origin.y }));
        const flipSide = (s: Side | undefined): Side | undefined =>
          s === 'W'
            ? 'E'
            : s === 'E'
              ? 'W'
              : s === 'N'
                ? 'S'
                : s === 'S'
                  ? 'N'
                  : undefined;
        const srcParentOfTgt = Boolean(
          srcId && tgtId && lineage(tgtId).has(srcId)
        );
        const tgtParentOfSrc = Boolean(
          srcId && tgtId && lineage(srcId).has(tgtId)
        );
        const rawSrcSide = inferSide(
          pts[0],
          srcId,
          edge.properties?.sideHintSource,
          srcRef
        );
        const rawTgtSide = inferSide(
          pts[pts.length - 1],
          tgtId,
          edge.properties?.sideHintTarget,
          tgtRef
        );
        const srcSide =
          srcParentOfTgt && !hasExplicitSrcSide
            ? flipSide(rawSrcSide)
            : rawSrcSide;
        const tgtSide =
          tgtParentOfSrc && !hasExplicitTgtSide
            ? flipSide(rawTgtSide)
            : rawTgtSide;
        const hits = countCollisions(
          pts,
          foreign,
          endpointSelfObstacles,
          srcSide,
          tgtSide
        );
        const item: PendingEdge = {
          section,
          origin,
          pts,
          foreign,
          endpointSelfObstacles,
          srcSide,
          tgtSide,
          hasExplicitSrcSide,
          hasExplicitTgtSide,
          srcId,
          tgtId,
          edge,
          hits,
        };
        allItems.push(item);
        if (hits === 0) {
          segMap.set(item, toSegs(pts));
        } else {
          rerouteQueue.push(item);
        }
      });
    });
  });

  const clipBoxFor = (
    srcId: string | undefined,
    tgtId: string | undefined
  ): AbsBox | undefined => {
    const lca = lcaOf(srcId, tgtId);
    if (!lca || lca === root.id) return undefined;
    const cNode = nodes.get(lca);
    const cPos = abs.get(lca);
    if (!cNode || !cPos) return undefined;
    const pad = innerPadding(cNode, false);
    const header = containerHeaderBounds(cNode, cPos, cNode.width ?? 0, root);
    const isCornerIcon =
      cNode.properties?.containerStyle === 'corner-icon' ||
      (cNode.properties?.containerStyle === undefined &&
        root.properties?.theme !== 'dotted');
    const topPad = isCornerIcon && header ? Math.min(pad.top, 28) : pad.top;
    const bottomPad = isCornerIcon ? Math.min(pad.bottom, 10) : pad.bottom;
    return {
      x: cPos.x + 8,
      y: cPos.y + topPad,
      w: Math.max(0, (cNode.width ?? 0) - 16),
      h: Math.max(0, (cNode.height ?? 0) - topPad - bottomPad),
    };
  };

  const tryRouteCandidate = (
    item: PendingEdge,
    startPt: Pt,
    endPt: Pt,
    srcSide: Side | undefined,
    tgtSide: Side | undefined,
    activeSegs: Seg[],
    fastPass = false
  ): Pt[] | undefined => {
    const startStub = computeStub(startPt, srcSide, item.foreign);
    const endStub = computeStub(endPt, tgtSide, item.foreign);
    if (
      fastPass &&
      (pointBlocked(startStub, item.foreign, 4) ||
        pointBlocked(endStub, item.foreign, 4))
    ) {
      return undefined;
    }
    const midObstacles = [
      ...item.foreign,
      ...item.endpointSelfObstacles.filter(
        (b) =>
          !pointBlocked(startStub, [b], 2) && !pointBlocked(endStub, [b], 2)
      ),
    ];
    const clipBox = clipBoxFor(item.srcId, item.tgtId);
    const desiredMargin = item.edge.labels?.length ? 15 : 12;
    const midPath =
      routeTrackGraph(
        startStub,
        endStub,
        midObstacles,
        desiredMargin,
        clipBox,
        activeSegs,
        srcSide,
        tgtSide
      ) ??
      routeTrackGraph(
        startStub,
        endStub,
        midObstacles,
        5,
        clipBox,
        activeSegs,
        srcSide,
        tgtSide
      ) ??
      (fastPass
        ? undefined
        : (routeTrackGraph(
            startStub,
            endStub,
            midObstacles,
            1,
            clipBox,
            activeSegs,
            srcSide,
            tgtSide
          ) ??
          routeTrackGraph(
            startStub,
            endStub,
            item.foreign,
            5,
            clipBox,
            activeSegs,
            srcSide,
            tgtSide
          ) ??
          routeTrackGraph(
            startStub,
            endStub,
            item.foreign,
            1,
            clipBox,
            activeSegs,
            srcSide,
            tgtSide
          )));
    if (!midPath || midPath.length < 2) return undefined;
    return simplify([startPt, startStub, ...midPath, endStub, endPt]);
  };

  const scoreRoute = (
    pts: Pt[],
    item: PendingEdge,
    srcSide: Side | undefined,
    tgtSide: Side | undefined,
    otherSegs: Seg[]
  ) => {
    const hits = countCollisions(
      pts,
      item.foreign,
      item.endpointSelfObstacles,
      srcSide,
      tgtSide
    );
    const crossings = countPathCrossings(pts, otherSegs);
    const overlaps = countPathOverlaps(pts, otherSegs);
    const bends = Math.max(0, pts.length - 2);
    const len = pathLength(pts);
    return {
      hits,
      crossings,
      overlaps,
      score:
        hits * 10000 +
        crossings * 260 +
        overlaps * 340 +
        bends * 35 +
        len * 0.25,
    };
  };

  // Second pass: re-route every colliding edge cleanly around obstacles (short edges first)
  rerouteQueue.sort((a, b) => {
    const da = Math.hypot(
      a.pts[a.pts.length - 1].x - a.pts[0].x,
      a.pts[a.pts.length - 1].y - a.pts[0].y
    );
    const db = Math.hypot(
      b.pts[b.pts.length - 1].x - b.pts[0].x,
      b.pts[b.pts.length - 1].y - b.pts[0].y
    );
    return da - db;
  });

  for (const item of rerouteQueue) {
    const activeSegs = getActiveSegs(item);
    const candidate = tryRouteCandidate(
      item,
      item.pts[0],
      item.pts[item.pts.length - 1],
      item.srcSide,
      item.tgtSide,
      activeSegs
    );
    if (candidate) {
      const newHits = countCollisions(
        candidate,
        item.foreign,
        item.endpointSelfObstacles,
        item.srcSide,
        item.tgtSide
      );
      if (newHits < item.hits) {
        item.hits = newHits;
        setItemPts(item, candidate);
        continue;
      }
    }
    segMap.set(item, toSegs(item.pts));
  }

  // Helper: propose alternative clean endpoint attachments when an edge still has crossings
  const sideAttachmentCandidates = (
    nodeId: string,
    side: Side,
    hasArrow: boolean,
    otherPt: Pt
  ): Pt[] => {
    const n = nodes.get(nodeId);
    const p = abs.get(nodeId);
    if (!n || !p) return [];
    const w = n.width ?? 0;
    const h = n.height ?? 0;
    const leaf = isIconNode(n);
    if (leaf) {
      const bandH = Math.min(iconBandH, h - ICON_BAND_TOP);
      const midY = p.y + ICON_BAND_TOP + bandH / 2;
      const midX = p.x + w / 2;
      if (side === 'W' || side === 'E') {
        const x = side === 'W' ? p.x : p.x + w;
        const minY = p.y + ICON_BAND_TOP + 10;
        const maxY = p.y + ICON_BAND_TOP + bandH - 10;
        return [0, 16, -16, 32, -32]
          .map((d) => Math.min(Math.max(midY + d, minY), maxY))
          .map((y) => ({ x, y }));
      }
      const y =
        side === 'N'
          ? p.y + ICON_BAND_TOP
          : hasArrow && h > ICON_BAND_TOP + iconBandH + 4
            ? p.y + h
            : p.y + ICON_BAND_TOP + bandH;
      const minX = p.x + 12;
      const maxX = p.x + w - 12;
      return [0, 16, -16, 32, -32]
        .map((d) => Math.min(Math.max(midX + d, minX), maxX))
        .map((x) => ({ x, y }));
    }
    const header = containerHeaderBounds(n, p, w, root);
    const clampX = Math.min(Math.max(otherPt.x, p.x + 28), p.x + w - 28);
    const clampY = Math.min(
      Math.max(otherPt.y, p.y + (header ? 38 : 24)),
      p.y + h - 24
    );
    if (side === 'W') return [{ x: p.x, y: clampY }];
    if (side === 'E') return [{ x: p.x + w, y: clampY }];
    if (side === 'N') {
      const minX = header
        ? Math.min(p.x + w - 28, header.x + header.w + 16)
        : p.x + 28;
      return [{ x: Math.max(clampX, minX), y: p.y }];
    }
    return [{ x: clampX, y: p.y + h }];
  };

  const portBusyOnSide = (
    excludeItem: PendingEdge,
    nodeId: string,
    side: Side,
    pt: Pt
  ): boolean =>
    allItems.some((other) => {
      if (other === excludeItem) return false;
      const checkEnd = (id: string | undefined, s: Side | undefined, p: Pt) =>
        id === nodeId &&
        s === side &&
        Math.hypot(p.x - pt.x, p.y - pt.y) < MIN_EDGE_GAP - 1;
      return (
        checkEnd(other.srcId, other.srcSide, other.pts[0]) ||
        checkEnd(other.tgtId, other.tgtSide, other.pts[other.pts.length - 1])
      );
    });

  // Third pass: rip-up and reroute any edge with crossings or parallel overlaps
  if (allItems.length >= 80) cleanupBudget = 500_000;
  for (let sweep = 0; sweep < 2 && cleanupBudget > 0; sweep++) {
    const dirty: {
      item: PendingEdge;
      evalRes: ReturnType<typeof scoreRoute>;
    }[] = [];
    for (const item of allItems) {
      const otherSegs = getActiveSegs(item);
      const evalRes = scoreRoute(
        item.pts,
        item,
        item.srcSide,
        item.tgtSide,
        otherSegs
      );
      if (evalRes.hits > 0 || evalRes.crossings > 0 || evalRes.overlaps > 0) {
        dirty.push({ item, evalRes });
      }
    }
    if (dirty.length === 0) break;

    dirty.sort(
      (a, b) =>
        b.evalRes.hits - a.evalRes.hits ||
        b.evalRes.crossings * 1000 +
          b.evalRes.overlaps * 400 +
          pathLength(b.item.pts) -
          (a.evalRes.crossings * 1000 +
            a.evalRes.overlaps * 400 +
            pathLength(a.item.pts))
    );

    let improvedAny = false;
    for (const { item } of dirty) {
      if (cleanupBudget <= 0) break;
      const otherSegs = getActiveSegs(item);
      const curEval = scoreRoute(
        item.pts,
        item,
        item.srcSide,
        item.tgtSide,
        otherSegs
      );
      if (!curEval.hits && !curEval.crossings && !curEval.overlaps) continue;

      let bestPts = item.pts;
      let bestSrcSide = item.srcSide;
      let bestTgtSide = item.tgtSide;
      let bestEval = curEval;

      const curStart = item.pts[0];
      const curEnd = item.pts[item.pts.length - 1];
      const sameSidesCand = tryRouteCandidate(
        item,
        curStart,
        curEnd,
        item.srcSide,
        item.tgtSide,
        otherSegs,
        true
      );
      if (sameSidesCand) {
        const candEval = scoreRoute(
          sameSidesCand,
          item,
          item.srcSide,
          item.tgtSide,
          otherSegs
        );
        if (
          candEval.hits <= bestEval.hits &&
          candEval.score < bestEval.score - 5
        ) {
          bestPts = sameSidesCand;
          bestEval = candEval;
        }
      }

      // If still crossing and an endpoint has no explicit side hint, try clean alternate sides
      const isParentChild = Boolean(
        item.srcId &&
        item.tgtId &&
        (lineage(item.tgtId).has(item.srcId) ||
          lineage(item.srcId).has(item.tgtId))
      );
      if (
        (bestEval.hits > 0 ||
          (bestEval.crossings > 0 && item.pts.length >= 3)) &&
        !isParentChild
      ) {
        const bidir = Boolean(item.edge.properties?.bidirectional);
        const sideOpts: {
          sSide: Side | undefined;
          sPt: Pt;
          tSide: Side | undefined;
          tPt: Pt;
        }[] = [];

        if (!item.hasExplicitSrcSide && item.srcId) {
          for (const altSide of ['N', 'S', 'E', 'W'] as Side[]) {
            if (altSide === item.srcSide) continue;
            const altPt = sideAttachmentCandidates(
              item.srcId,
              altSide,
              bidir,
              curEnd
            ).find((pt) => !portBusyOnSide(item, item.srcId!, altSide, pt));
            if (!altPt) continue;
            sideOpts.push({
              sSide: altSide,
              sPt: altPt,
              tSide: item.tgtSide,
              tPt: curEnd,
            });
          }
        }
        if (!item.hasExplicitTgtSide && item.tgtId) {
          for (const altSide of ['N', 'S', 'E', 'W'] as Side[]) {
            if (altSide === item.tgtSide) continue;
            const altPt = sideAttachmentCandidates(
              item.tgtId,
              altSide,
              true,
              curStart
            ).find((pt) => !portBusyOnSide(item, item.tgtId!, altSide, pt));
            if (!altPt) continue;
            sideOpts.push({
              sSide: item.srcSide,
              sPt: curStart,
              tSide: altSide,
              tPt: altPt,
            });
          }
        }

        // Both stubs may be blocked. Only try pairs after the cheaper
        // single-end changes, and stop once the route clears the obstacles.
        const singleEnds = sideOpts.length;
        if (bestEval.hits > 0) {
          const sources = sideOpts.filter((o) => o.sPt !== curStart);
          const targets = sideOpts.filter((o) => o.tPt !== curEnd);
          for (const source of sources) {
            for (const target of targets) {
              sideOpts.push({
                ...source,
                tPt: target.tPt,
                tSide: target.tSide,
              });
            }
          }
        }
        for (const [index, opt] of sideOpts.entries()) {
          if (cleanupBudget <= 0 || (index >= singleEnds && !bestEval.hits))
            break;
          const cand = tryRouteCandidate(
            item,
            opt.sPt,
            opt.tPt,
            opt.sSide,
            opt.tSide,
            otherSegs,
            bestEval.hits === 0
          );
          if (!cand) continue;
          const candEval = scoreRoute(
            cand,
            item,
            opt.sSide,
            opt.tSide,
            otherSegs
          );
          if (
            candEval.hits < bestEval.hits ||
            (candEval.hits === bestEval.hits &&
              (candEval.crossings < bestEval.crossings ||
                (candEval.crossings === bestEval.crossings &&
                  candEval.score < bestEval.score - 20)))
          ) {
            bestPts = cand;
            bestSrcSide = opt.sSide;
            bestTgtSide = opt.tSide;
            bestEval = candEval;
          }
        }
      }

      if (bestPts !== item.pts) {
        item.srcSide = bestSrcSide;
        item.tgtSide = bestTgtSide;
        item.hits = bestEval.hits;
        setItemPts(item, bestPts);
        improvedAny = true;
      }
    }
    if (!improvedAny) break;
  }
  const unresolved = allItems.filter((item) => item.hits > 0);
  if (unresolved.length) {
    warnings.push(
      `[layout] ${unresolved.length} route(s) have clearance conflicts, including "${unresolved[0].edge.id}".`
    );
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
    const isRoot = node === root;
    if (isRoot) return;
    const arrangement = node.properties?.arrangement;
    const nodeCss = String(node.properties?.cssClass ?? '');
    if (
      !arrangement &&
      /\b(aws-cloud|gcp-region|azure-subscription)\b/.test(nodeCss)
    ) {
      return;
    }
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
    if (kids.length < 2) return;

    const horizontal = mainAxis === 'horizontal';
    const crossPos = (k: ElkNode) => (horizontal ? k.y : k.x) ?? 0;
    const crossLen = (k: ElkNode) => (horizontal ? k.height : k.width) ?? 0;
    const setCrossPos = (k: ElkNode, v: number) => {
      if (horizontal) k.y = v;
      else k.x = v;
    };
    const setCrossLen = (k: ElkNode, v: number) => {
      if (horizontal) k.height = v;
      else k.width = v;
    };

    // Group containers that share the same cross-axis band (overlapping Y for
    // horizontal flow rows, overlapping X for vertical flow columns)
    const bands: ElkNode[][] = [];
    for (const k of [...kids].sort((a, b) => crossPos(a) - crossPos(b))) {
      const k0 = crossPos(k);
      const k1 = k0 + crossLen(k);
      const band = bands.find((r) =>
        r.some((m) => {
          const m0 = crossPos(m);
          const m1 = m0 + crossLen(m);
          return k0 < m1 && m0 < k1;
        })
      );
      if (band) band.push(k);
      else bands.push([k]);
    }

    for (const band of bands) {
      if (band.length < 2) continue;
      const largest = band.reduce((best, c) =>
        crossLen(c) > crossLen(best) ? c : best
      );
      const maxLen = crossLen(largest);
      const anchor = crossPos(largest);
      for (const c of band) {
        const curLen = crossLen(c);
        const maxAllowed = horizontal
          ? c.properties?.maxSize?.height
          : c.properties?.maxSize?.width;
        const targetLen =
          maxAllowed !== undefined ? Math.min(maxLen, maxAllowed) : maxLen;
        if (
          !c.properties?.arrangement &&
          curLen > 0 &&
          targetLen > curLen * 2.5
        ) {
          continue;
        }
        if (targetLen > curLen + 0.5) {
          setCrossLen(c, targetLen);
          setCrossPos(c, anchor);
          const align = c.properties?.arrangement?.align;
          const cKids = (c.children ?? []).filter((k) =>
            horizontal ? k.y !== undefined : k.x !== undefined
          );
          if (cKids.length > 0 && align !== 'start' && align !== 'end') {
            const cPad = innerPadding(c, false);
            const minK = Math.min(...cKids.map(crossPos));
            const maxKb = Math.max(
              ...cKids.map((k) => crossPos(k) + crossLen(k))
            );
            const contentLen = maxKb - minK;
            const availLen = Math.max(
              contentLen,
              targetLen -
                (horizontal ? cPad.top + cPad.bottom : cPad.left + cPad.right)
            );
            const delta =
              (horizontal ? cPad.top : cPad.left) +
              (availLen - contentLen) / 2 -
              minK;
            if (Math.abs(delta) > 0.5) {
              cKids.forEach((k) => {
                setCrossPos(k, crossPos(k) + delta);
              });
            }
          }
          changed = true;
        }
      }
      const maxBandEnd = Math.max(
        ...band.map((c) => crossPos(c) + crossLen(c))
      );
      const parentTailPad = horizontal
        ? (arrangement?.padding.bottom ?? 0)
        : (arrangement?.padding.right ?? 0);
      const minNeededParent = maxBandEnd + parentTailPad;
      const curParentLen = crossLen(node);
      if (
        (horizontal ? node.height : node.width) !== undefined &&
        minNeededParent > curParentLen + 0.5
      ) {
        setCrossLen(node, minNeededParent);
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
function compactLayoutSpacing(root: ElkNode, compact: boolean): boolean {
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
    xDiff: number;
    yDiff: number;
  }
  const labelPx = root.properties?.labelSize ?? 12;
  const edges: EdgeInfo[] = [];
  walk(root, (n) => {
    [...(n.edges ?? []), ...(n.properties?.deferredEdges ?? [])].forEach(
      (e) => {
        if (isLayoutOnlyEdge(e)) return;
        const src = owner(e.sources?.[0]);
        const tgt = owner(e.targets?.[0]);
        if (!src || !tgt) return;
        const lbl = e.labels?.[0]?.text?.trim() ?? '';
        const labelW = lbl ? lbl.length * (labelPx * 0.56) + 18 : 0;
        const sPos = pre.get(src);
        const tPos = pre.get(tgt);
        const xDiff = sPos && tPos ? Math.abs(sPos.x - tPos.x) : 0;
        const yDiff = sPos && tPos ? Math.abs(sPos.y - tPos.y) : 0;
        edges.push({
          src,
          tgt,
          labelW,
          hasSideHint: Boolean(
            e.properties?.sideHintSource || e.properties?.sideHintTarget
          ),
          xDiff,
          yDiff,
        });
      }
    );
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
    if (kids.length === 0) return;

    const isRoot = container === root;
    const arr = container.properties?.arrangement;
    const dir = container.layoutOptions?.['elk.direction'];
    const mainAxis =
      arr?.mainAxis ??
      container.properties?.mainAxis ??
      (dir === 'DOWN' || dir === 'UP' ? 'vertical' : 'horizontal');
    if (!isRoot) {
      if (!arr && root.properties?.theme !== 'default') return;
      if (arr?.justify && arr.justify !== 'start') return;
    }

    // The regular pass tightens the flow axis. In the compact candidate,
    // also remove empty strips across it, keeping space for edge channels.
    if (
      compact &&
      !arr &&
      !container.properties?.preserveOrder &&
      !container.properties?.stackAxis &&
      !container.properties?.explicitSize &&
      kids.length === container.children?.length
    ) {
      const horizontal = mainAxis === 'vertical';
      const axis = horizontal ? 'x' : 'y';
      const extent = horizontal ? 'width' : 'height';
      const gap = Math.max(
        horizontal ? 104 : 80,
        (horizontal
          ? container.properties?.declaredGapX
          : container.properties?.declaredGapY) ?? 0
      );
      let end = -Infinity;
      let shift = 0;
      const sorted = [...kids].sort((a, b) => (a[axis] ?? 0) - (b[axis] ?? 0));
      for (const kid of sorted) {
        const pos = kid[axis] ?? 0;
        if (Number.isFinite(end)) shift += Math.max(0, pos - end - gap);
        end = Math.max(end, pos + (kid[extent] ?? 0));
        if (shift > 0) {
          kid[axis] = pos - shift;
          anyMoved = true;
        }
      }
    }

    const fitDefaultWrapperBounds = () => {
      if (isRoot || arr || root.properties?.theme !== 'default') return;
      const allKids = container.children ?? [];
      if (allKids.length === 0) return;
      const padTop = innerPadding(container, false).top;
      const elkRightMatch = /right=(-?[0-9.]+)/.exec(
        container.layoutOptions?.['elk.padding'] ?? ''
      );
      const elkBottomMatch = /bottom=(-?[0-9.]+)/.exec(
        container.layoutOptions?.['elk.padding'] ?? ''
      );
      const elkLeftMatch = /left=(-?[0-9.]+)/.exec(
        container.layoutOptions?.['elk.padding'] ?? ''
      );
      const padLeft = elkLeftMatch ? Number(elkLeftMatch[1]) : 30;
      const padRight = elkRightMatch ? Number(elkRightMatch[1]) : 30;
      const padBottom = elkBottomMatch ? Number(elkBottomMatch[1]) : 30;

      const minX = Math.min(...allKids.map((k) => k.x ?? 0));
      const minY = Math.min(...allKids.map((k) => k.y ?? 0));
      if (minX > padLeft + 24) {
        const dx = Math.round(minX - padLeft);
        allKids.forEach((k) => {
          k.x = Math.round((k.x ?? 0) - dx);
        });
        anyMoved = true;
      }
      if (minY > padTop + 24) {
        const dy = Math.round(minY - padTop);
        allKids.forEach((k) => {
          k.y = Math.round((k.y ?? 0) - dy);
        });
        anyMoved = true;
      }

      const maxX = Math.max(...allKids.map((k) => (k.x ?? 0) + (k.width ?? 0)));
      const maxY = Math.max(
        ...allKids.map((k) => (k.y ?? 0) + (k.height ?? 0))
      );
      const leafOverhang = (k: ElkNode): number => {
        if ((k.children?.length ?? 0) > 0) return 0;
        const txt = k.labels?.[0]?.text ?? '';
        const maxCapW = Math.max(108, (k.width ?? 52) + 32);
        const estW = Math.min(maxCapW, txt.length * labelPx * 0.54);
        return Math.max(0, (estW - (k.width ?? 0)) / 2);
      };
      const rightOverhang = Math.max(
        0,
        ...allKids.map(
          (k) => (k.x ?? 0) + (k.width ?? 0) + leafOverhang(k) - maxX
        )
      );
      const effPadRight = Math.round(Math.max(padRight, rightOverhang + 12));
      const min = minimumSize(container);
      const contentMinW = container.properties?.contentMinWidth ?? 0;
      const targetW = Math.round(
        Math.max(min.w, contentMinW, maxX + effPadRight)
      );
      const targetH = Math.round(Math.max(min.h, maxY + padBottom));
      if (container.width !== undefined && targetW < container.width - 0.5) {
        container.width = targetW;
        anyMoved = true;
      }
      if (container.height !== undefined && targetH < container.height - 0.5) {
        container.height = targetH;
        anyMoved = true;
      }
    };

    if (kids.length < 2) {
      fitDefaultWrapperBounds();
      return;
    }

    if (mainAxis === 'vertical') {
      if (!isRoot && container.properties?.stackAxis === 'vertical') return;
      const sortedY = [...kids].sort((a, b) => (a.y ?? 0) - (b.y ?? 0));
      const rows: { nodes: ElkNode[]; minY: number; maxBottom: number }[] = [];
      for (const k of sortedY) {
        const ky = k.y ?? 0;
        const kb = ky + (k.height ?? 0);
        const last = rows[rows.length - 1];
        if (last && ky < last.maxBottom - 4) {
          last.nodes.push(k);
          last.minY = Math.min(last.minY, ky);
          last.maxBottom = Math.max(last.maxBottom, kb);
        } else {
          rows.push({ nodes: [k], minY: ky, maxBottom: kb });
        }
      }
      if (rows.length < 2) {
        fitDefaultWrapperBounds();
        return;
      }

      const rowDescendants = rows.map((r) => {
        const s = new Set<string>();
        r.nodes.forEach((n) => descendantsOf(n).forEach((id) => s.add(id)));
        return s;
      });
      const minGapsY: number[] = [];
      for (let i = 1; i < rows.length; i++) {
        const topRow = rows[i - 1];
        const botRow = rows[i];
        const topSet = rowDescendants[i - 1];
        const botSet = rowDescendants[i];
        const hasContainer =
          topRow.nodes.some((n) => (n.children?.length ?? 0) > 0) ||
          botRow.nodes.some((n) => (n.children?.length ?? 0) > 0);
        const iconScaleY = Math.max(
          1,
          (root.properties?.iconSize?.height ?? DEFAULT_ICON_SIZE) / 42
        );
        let minGap = Math.round((hasContainer ? 38 : 40) * iconScaleY);
        const declaredGapY = container.properties?.declaredGapY;
        if (declaredGapY !== undefined) {
          minGap = Math.max(minGap, declaredGapY);
        }
        const crossing = edges.filter(
          (e) =>
            (topSet.has(e.src) && botSet.has(e.tgt)) ||
            (botSet.has(e.src) && topSet.has(e.tgt))
        );
        const branchCount = crossing.filter((e) => e.xDiff > 8).length;
        if (branchCount > 0) {
          minGap = Math.max(
            minGap,
            Math.round((hasContainer ? 38 : 48) * iconScaleY)
          );
        }
        for (const e of crossing) {
          if (e.labelW <= 0) continue;
          minGap = Math.max(minGap, Math.round(labelPx + 34));
        }
        minGapsY.push(minGap);
      }

      for (let iter = 0; iter < 5; iter++) {
        const { w, h } = rootBounds();
        const aspect = h / w;
        const factor = iter === 4 ? 1 : 0.5;
        let iterMoved = false;
        const origMaxBottom = rows.map((r) => r.maxBottom);
        let cumShift = 0;
        for (let i = 1; i < rows.length; i++) {
          const curGap = rows[i].minY - origMaxBottom[i - 1];
          const target =
            aspect <= targetAspect
              ? Math.max(minGapsY[i - 1], 56)
              : minGapsY[i - 1];
          const excess = curGap - target;
          if (excess > 1) {
            cumShift += Math.round(excess * factor);
          }
          if (cumShift > 0.5) {
            rows[i].nodes.forEach((n) => {
              n.y = Math.round((n.y ?? 0) - cumShift);
            });
            rows[i].minY = Math.round(rows[i].minY - cumShift);
            rows[i].maxBottom = Math.round(rows[i].maxBottom - cumShift);
            anyMoved = true;
            iterMoved = true;
          }
        }
        if (!iterMoved) break;
      }

      fitDefaultWrapperBounds();
      if (!isRoot) {
        const elkBottomMatch = /bottom=(-?[0-9.]+)/.exec(
          container.layoutOptions?.['elk.padding'] ?? ''
        );
        const padBottom =
          arr?.padding.bottom ??
          (elkBottomMatch ? Number(elkBottomMatch[1]) : 30);
        const maxY = Math.max(...kids.map((k) => (k.y ?? 0) + (k.height ?? 0)));
        const min = minimumSize(container);
        const newH = Math.round(Math.max(min.h, maxY + padBottom));
        if (
          container.height !== undefined &&
          (arr
            ? newH < container.height - 0.5
            : Math.abs(newH - container.height) > 0.5)
        ) {
          container.height = newH;
          anyMoved = true;
        }
      }
      return;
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
    if (cols.length < 2) {
      fitDefaultWrapperBounds();
      return;
    }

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
          minGap = Math.max(minGap, e.labelW + 16);
        } else {
          minGap = Math.max(
            minGap,
            e.labelW + 12 - Math.min(12, leftPadForEdge + rightPadForEdge)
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

    fitDefaultWrapperBounds();
    if (!isRoot) {
      const elkRightMatch = /right=(-?[0-9.]+)/.exec(
        container.layoutOptions?.['elk.padding'] ?? ''
      );
      const padRight =
        arr?.padding.right ?? (elkRightMatch ? Number(elkRightMatch[1]) : 30);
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
      const effPadRight = Math.round(Math.max(padRight, rightOverhang + 12));
      const min = minimumSize(container);
      const contentMinW = container.properties?.contentMinWidth ?? 0;
      const newW = Math.round(Math.max(min.w, contentMinW, maxX + effPadRight));
      if (
        container.width !== undefined &&
        (arr
          ? newW < container.width - 0.5
          : Math.abs(newW - container.width) > 0.5)
      ) {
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
const RUN_SEPARATION = 12;

/**
 * Two edges that share a stretch of the same line look like one arrow. For each
 * inner run of an edge (never the runs at its ends, which sit on a node) that
 * lies on another edge's run, the run is moved sideways to the nearest free
 * line that keeps it between its neighbouring corners.
 */
function separateParallelRuns(root: ElkNode, bundle: boolean): void {
  const abs = absolutePositions(root);
  interface Route {
    edge: ElkEdge;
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
          edge,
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

  /** True if shifting (p -> q) to (a -> b) introduces a crossing with another route. */
  const crossesAny = (self: Route, a: Pt, b: Pt): boolean => {
    const isV = Math.abs(a.x - b.x) < 0.5;
    const isH = Math.abs(a.y - b.y) < 0.5;
    if (!isV && !isH) return false;
    return routes.some((other) => {
      if (other === self) return false;
      return other.pts.slice(1).some((d, j) => {
        const c = other.pts[j];
        if (isV && Math.abs(c.y - d.y) < 0.5) {
          return (
            a.x > Math.min(c.x, d.x) + 1.5 &&
            a.x < Math.max(c.x, d.x) - 1.5 &&
            c.y > Math.min(a.y, b.y) + 1.5 &&
            c.y < Math.max(a.y, b.y) - 1.5
          );
        }
        if (isH && Math.abs(c.x - d.x) < 0.5) {
          return (
            c.x > Math.min(a.x, b.x) + 1.5 &&
            c.x < Math.max(a.x, b.x) - 1.5 &&
            a.y > Math.min(c.y, d.y) + 1.5 &&
            a.y < Math.max(c.y, d.y) - 1.5
          );
        }
        return false;
      });
    });
  };

  // Only share an outbound corridor when all branches have the same
  // style, attachment side and direction. Leave labels on private runs.
  const trunks = new Map<string, Pt[]>();
  routes.forEach((route) => {
    const { pts, edge } = route;
    const props = edge.properties;
    if (
      bundle &&
      pts.length === 4 &&
      !props?.bidirectional &&
      !props?.sideHintSource &&
      !props?.sideHintTarget &&
      !props?.routing &&
      !edge.labels?.length
    ) {
      const [start, first, last, target] = pts;
      const along = start.y === first.y ? 'x' : 'y';
      const across = along === 'x' ? 'y' : 'x';
      const sign = Math.sign(first[along] - start[along]);
      if (
        first[along] === last[along] &&
        target[across] === last[across] &&
        start[across] === first[across] &&
        sign &&
        sign * (target[along] - last[along]) > 0
      ) {
        const key = JSON.stringify([
          edge.sources[0],
          along,
          sign,
          Math.sign(last[across] - first[across]),
          props?.color,
          props?.style,
          props?.dashed,
        ]);
        const trunk = trunks.get(key);
        if (!trunk) trunks.set(key, pts);
        else {
          const a = trunk[0],
            b = trunk[1],
            c = { ...last, [along]: b[along] };
          if (
            Math.abs(a[across] - start[across]) <= 40 &&
            a[along] === start[along] &&
            sign * (target[along] - b[along]) >= 24 &&
            (c[across] - b[across]) * (trunk[2][across] - b[across]) > 0 &&
            !blocked(route, a, b) &&
            !blocked(route, b, c) &&
            !blocked(route, c, target) &&
            !crossesAny(route, b, c) &&
            !crossesAny(route, c, target)
          ) {
            const local = (p: Pt) => ({
              x: p.x - route.origin.x,
              y: p.y - route.origin.y,
            });
            route.section.startPoint = local(a);
            route.section.bendPoints = [local(b), local(c)];
            route.pts = [a, b, c, target];
            return;
          }
        }
      }
    }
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
      for (const offset of [14, -14, 24, -24, 36, -36, 48, -48, 72, -72]) {
        const to = here + offset;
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
        if (
          crossesAny(route, pts[i - 1], a) ||
          crossesAny(route, a, b) ||
          crossesAny(route, b, pts[i + 2])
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
