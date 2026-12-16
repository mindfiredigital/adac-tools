import {
  DEFAULT_CONTAINER_BOX,
  COMPACT_CONTAINER_BOX,
  DEFAULT_LABEL_SIZE,
} from './layout-defaults.js';
export {
  DEFAULT_CONTAINER_BOX,
  COMPACT_CONTAINER_BOX,
} from './layout-defaults.js';
import type {
  AdacApplication,
  AdacCloud,
  AdacConfig,
  AdacConnection,
  AdacContainerStyle,
  AdacElementLayout,
  AdacVisual,
} from '@mindfiredigital/adac-validator';
import type { ElkEdge, ElkNode } from './types.js';
import {
  Box,
  InheritedLayout,
  NormalizedLayoutOptions,
  Warn,
  axisOf,
  chunkIntoLines,
  directionToElk,
  formatElkPadding,
  inheritLayout,
  isReversed,
  layerConstraintFor,
  lineLimitOf,
  mergePadding,
  resolvePadding,
  resolveSize,
  rootInheritedLayout,
  sideToElk,
  partitionByPosition,
  sortByOrder,
} from './layout-properties.js';

/**
 * Applies the declarative layout properties to an ELK graph produced by the
 * builder. ADAC properties are translated into ELK constraints here; the YAML
 * never carries ELK option names.
 */

/** Ids of edges that only steer the layout and are never rendered. */
export const LAYOUT_EDGE_PREFIX = '__adac_layout__';
/** `properties.type` of the invisible groups that realise wrapped lines. */
export const LAYOUT_LINE_TYPE = 'layout-line';

export function isLayoutOnlyEdge(edge: {
  id?: string;
  properties?: { layoutOnly?: boolean };
}): boolean {
  return (
    edge.properties?.layoutOnly === true ||
    (!!edge.id && edge.id.startsWith(LAYOUT_EDGE_PREFIX))
  );
}

export function defaultContainerBox(containerStyle?: AdacContainerStyle): Box {
  return containerStyle === 'corner-icon'
    ? COMPACT_CONTAINER_BOX
    : DEFAULT_CONTAINER_BOX;
}

export interface DeclarativeLayoutContext {
  /** The root's edge list; edges that must not influence layering are removed from it. */
  edges: ElkEdge[];
  global: NormalizedLayoutOptions;
  visualById: Map<string, AdacVisual>;
  warn: Warn;
}

export function collectVisuals(adac: AdacConfig): Map<string, AdacVisual> {
  const map = new Map<string, AdacVisual>();
  (adac.applications || []).forEach((a: AdacApplication) => {
    if (a.visual) map.set(a.id, a.visual);
  });
  (adac.infrastructure?.clouds || []).forEach((c: AdacCloud) =>
    (c.services || []).forEach((s) => {
      if (s.visual) map.set(s.id, s.visual);
    })
  );
  return map;
}

// ── Root ────────────────────────────────────────────────────────────────────

const ELK_ROUTING = {
  orthogonal: 'ORTHOGONAL',
  polyline: 'POLYLINE',
  straight: 'POLYLINE',
  splines: 'SPLINES',
} as const;

/** ELK options derived from `layoutOptions`; only declared values are emitted. */
/**
 * Edge routing and clearance. ELK reads these from the graph an edge lives in,
 * so every container needs them, not only the root.
 */
function edgeOptions(global: NormalizedLayoutOptions): Record<string, string> {
  const o: Record<string, string> = {};
  if (global.edgeSpacing !== undefined) {
    const clearance = global.edgeSpacing;
    o['elk.spacing.edgeNode'] = String(clearance);
    o['elk.layered.spacing.edgeNodeBetweenLayers'] = String(clearance);
    o['elk.spacing.edgeEdge'] = String(clearance / 2);
    o['elk.layered.spacing.edgeEdgeBetweenLayers'] = String(clearance / 2);
  }
  if (global.edgeRouting) {
    o['elk.edgeRouting'] = ELK_ROUTING[global.edgeRouting];
  }
  return o;
}

export function rootElkOptions(
  global: NormalizedLayoutOptions
): Record<string, string> {
  const o: Record<string, string> = {};
  // declared or defaulted; otherwise the builder's own direction stays
  if (global.provenance.direction !== undefined) {
    o['elk.direction'] = directionToElk(global.direction);
  }

  const flowAxis = axisOf(global.direction);
  const crossAxis = flowAxis === 'horizontal' ? 'vertical' : 'horizontal';
  const between = global.gap?.[flowAxis];
  const within = global.gap?.[crossAxis];
  if (between !== undefined)
    o['elk.layered.spacing.nodeNodeBetweenLayers'] = String(between);
  if (within !== undefined) o['elk.spacing.nodeNode'] = String(within);

  Object.assign(o, edgeOptions(global));
  return o;
}

// ── Elements ────────────────────────────────────────────────────────────────

export function applyDeclarativeLayout(
  root: ElkNode,
  ctx: DeclarativeLayoutContext
): void {
  const inherited = rootInheritedLayout(ctx.global);

  const rootDirDeclared = ctx.global.provenance.direction === 'declared';
  const kids = root.children ?? [];
  kids.forEach((k) => visit(k, inherited, ctx, rootDirDeclared));
  root.children = orderAndArrange(root, kids, undefined, inherited, ctx, true);
  root.properties = {
    ...root.properties,
    ...(kids.length >= 16 &&
    !ctx.global.align &&
    !ctx.global.justify &&
    (!ctx.global.edgeRouting || ctx.global.edgeRouting === 'orthogonal') &&
    kids.every((k) => !ctx.visualById.get(k.id)?.layout)
      ? { adaptiveFlow: true }
      : {}),
    background: ctx.global.background,
    labelMaxChars: ctx.global.labelMaxChars,
    theme: ctx.global.theme,
    containerStyle: ctx.global.containerStyle,
    iconSize: ctx.global.iconSize,
    equalContainerHeights: ctx.global.equalContainerHeights,
    mainAxis: axisOf(ctx.global.direction),
    ...(rootDirDeclared ? { direction: ctx.global.direction } : {}),
    ...(ctx.global.gap?.horizontal !== undefined
      ? { declaredGapX: ctx.global.gap.horizontal }
      : {}),
    ...(ctx.global.gap?.vertical !== undefined
      ? { declaredGapY: ctx.global.gap.vertical }
      : {}),
    ...(ctx.global.palette !== undefined
      ? { palette: ctx.global.palette }
      : {}),
    ...(ctx.global.labelSize !== undefined
      ? { labelSize: ctx.global.labelSize }
      : {}),
    // A global `align` also centres the top-level items on the cross axis
    // (e.g. an actor beside a large boundary box); the engine still chooses
    // their order and layers.
    ...(ctx.global.align !== undefined && kids.length > 1
      ? {
          arrangement: {
            mainAxis: axisOf(ctx.global.direction),
            align: ctx.global.align,
            padding: { top: 0, right: 0, bottom: 0, left: 0 },
            fitToItems: true,
          },
        }
      : {}),
  };
}

// A real edge entering FIRST or leaving LAST conflicts with ELK's layer
// constraints. Route it after layout in the nearest common container.
function deferBackwardEdges(
  root: ElkNode,
  ctx: DeclarativeLayoutContext
): void {
  const flow = ctx.global.direction;
  const topOf = new Map<string, string>();
  const pins = new Map<string, string>();
  (root.children ?? []).forEach((child) => {
    const index = (n: ElkNode) => {
      topOf.set(n.id, child.id);
      n.ports?.forEach((p) => topOf.set(p.id, child.id));
      n.children?.forEach(index);
    };
    index(child);
    const position = ctx.visualById.get(child.id)?.layout?.position;
    const pin = layerConstraintFor(position, flow);
    if (pin) pins.set(child.id, pin);
  });
  if (pins.size === 0) return;

  const anchors: ElkEdge[] = [];
  const deferred: ElkEdge[] = [];
  for (let i = ctx.edges.length - 1; i >= 0; i--) {
    const e = ctx.edges[i];
    if (isLayoutOnlyEdge(e)) continue;
    const s = topOf.get(e.sources[0]);
    const t = topOf.get(e.targets[0]);
    if (!s || !t || s === t) continue;
    if (pins.get(t) === 'FIRST' || pins.get(s) === 'LAST') {
      // Keep the last child in the same connected component. Otherwise
      // ELK packs it independently and the layer constraint has no effect.
      if (pins.get(s) === 'LAST' && !pins.has(t)) {
        anchors.push({
          id: LAYOUT_EDGE_PREFIX + e.id,
          sources: [t],
          targets: [s],
          properties: { layoutOnly: true },
        });
      }
      ctx.edges.splice(i, 1);
      deferred.unshift(e);
    }
  }
  if (deferred.length > 0) {
    (root.edges ??= []).push(...anchors);
    root.properties = {
      ...root.properties,
      deferredEdges: [...(root.properties?.deferredEdges ?? []), ...deferred],
    };
  }
}

function visit(
  node: ElkNode,
  parent: InheritedLayout,
  ctx: DeclarativeLayoutContext,
  parentDirDeclared = false
): void {
  const { global } = ctx;
  const visual = ctx.visualById.get(node.id);
  // Older YAML puts direction directly on the container. A local
  // visual.layout.direction has priority over both that and the parent.
  const raw = node.properties?.direction;
  const legacy = raw === 'horizontal' ? 'LR' : raw === 'vertical' ? 'TB' : raw;
  const own: AdacElementLayout | undefined =
    !visual?.layout?.direction &&
    node.children?.length &&
    (legacy === 'LR' || legacy === 'RL' || legacy === 'TB' || legacy === 'BT')
      ? { ...visual?.layout, direction: legacy }
      : visual?.layout;
  const resolved = inheritLayout(parent, own, global.unitSize);
  const isDirectionDeclared = parentDirDeclared || own?.direction !== undefined;

  const style = visual?.style;
  const labelSize = style?.labelSize ?? global.labelSize;
  const effectiveContainerStyle =
    style?.containerStyle ?? global.containerStyle;
  node.properties = {
    ...node.properties,
    background: style?.background ?? global.background,
    labelMaxChars: style?.labelMaxChars ?? global.labelMaxChars,
    ...(style?.fill !== undefined ? { fill: style.fill } : {}),
    ...(style?.border !== undefined ? { border: style.border } : {}),
    ...(style?.borderless !== undefined
      ? { borderless: style.borderless }
      : {}),
    ...(style?.borderStyle !== undefined
      ? { borderStyle: style.borderStyle }
      : {}),
    ...(style?.containerStyle !== undefined
      ? { containerStyle: style.containerStyle }
      : {}),
    ...(style?.showIcon !== undefined ? { showIcon: style.showIcon } : {}),
    ...(style?.textColor !== undefined ? { textColor: style.textColor } : {}),
    ...(labelSize !== undefined ? { labelSize } : {}),
  };
  const kids = node.children ?? [];
  const ownPadding = resolvePadding(own?.padding, global.unitSize);
  const resolvedPad = mergePadding(
    defaultContainerBox(effectiveContainerStyle),
    style?.containerStyle !== undefined ? undefined : global.containerPadding,
    ownPadding
  );
  let contentMinWidth: number | undefined;
  if (global.theme !== 'dotted' && kids.length > 0) {
    const label = node.labels?.[0]?.text || '';
    const fontPx = labelSize ?? DEFAULT_LABEL_SIZE;
    const headerPad = effectiveContainerStyle === 'corner-icon' ? 36 : 52;
    contentMinWidth = Math.ceil(headerPad + label.length * fontPx * 0.54 + 20);
    const padMinH =
      resolvedPad.top +
      resolvedPad.bottom +
      Math.max(40, global.iconSize.height - 2);
    const hasExplicitMin =
      own?.size !== undefined || own?.minSize !== undefined;
    node.properties = {
      ...node.properties,
      contentMinWidth,
      ...(own?.size !== undefined ? { explicitSize: true } : {}),
    };
    if (!hasExplicitMin) {
      node.width = contentMinWidth;
      node.height = padMinH;
      (node.layoutOptions ??= {})['elk.nodeSize.minimum'] =
        `(${contentMinWidth}, ${padMinH})`;
    } else if (
      own?.size?.width === undefined &&
      own?.minSize?.width === undefined
    ) {
      node.width = contentMinWidth;
    } else if (
      own?.size?.height === undefined &&
      own?.minSize?.height === undefined
    ) {
      node.height = padMinH;
    }
  }

  applySizing(node, own, ctx);

  if (kids.length === 0) return;

  const options = (node.layoutOptions ??= {});
  if (
    ownPadding ||
    global.containerPadding ||
    style?.containerStyle !== undefined
  ) {
    options['elk.padding'] = formatElkPadding(resolvedPad);
  }
  if (kids.length > 0) {
    node.properties = {
      ...node.properties,
      mainAxis: axisOf(resolved.direction),
      ...(isDirectionDeclared ? { direction: resolved.direction } : {}),
      ...(resolved.gap.horizontal !== undefined
        ? { declaredGapX: resolved.gap.horizontal }
        : {}),
      ...(resolved.gap.vertical !== undefined
        ? { declaredGapY: resolved.gap.vertical }
        : {}),
    };
  }
  Object.assign(options, spacingOptions(resolved, axisOf(global.direction)));
  Object.assign(options, edgeOptions(global));

  kids.forEach((k) => visit(k, resolved, ctx, isDirectionDeclared));
  node.children = orderAndArrange(node, kids, own, resolved, ctx, false);

  // An unconfigured subnet or container-group holding multiple nested containers
  // (e.g. Fargate Services + Data Layer, or AZ-A + AZ-B + Shared) otherwise
  // stretches wide horizontally under LR flow. Stack its layers vertically (TB)
  // so the diagram stays compact and boxy. Keep VPCs, clouds, regions, and AZs
  // horizontal so Public -> Private and Compute -> DB flows stay left-to-right.
  const nodeCss = String(node.properties?.cssClass ?? '');
  const containerChildren = node.children.filter(
    (k) => (k.children?.length ?? 0) > 0
  );
  const isStructuralHorizontal =
    /\b(vpc|aws-cloud|gcp-region|azure-subscription)\b/.test(nodeCss) ||
    /(^|\s)(aws-|gcp-|azure-)?az(\s|$)/.test(nodeCss);
  const allContainerChildren =
    node.children.length >= 2 &&
    node.children.every((k) => (k.children?.length ?? 0) > 0);
  const isUnarrangedMultiGroupSubnet =
    !own &&
    !resolved.arranged &&
    global.provenance.direction !== 'declared' &&
    axisOf(global.direction) === 'horizontal' &&
    !isStructuralHorizontal &&
    (nodeCss.includes('subnet')
      ? containerChildren.length >= 2
      : allContainerChildren) &&
    node.children.every((k) => {
      const kl = ctx.visualById.get(k.id)?.layout;
      return kl?.order === undefined && kl?.position === undefined;
    });
  if (isUnarrangedMultiGroupSubnet) {
    let nonEmptyLayers: ElkNode[][];
    if (allContainerChildren) {
      // Pure multi-container wrapper (e.g. Availability Zones holding AZ-A,
      // AZ-B, Shared Services): stack each container in its own vertical row.
      nonEmptyLayers = node.children.map((c) => [c]);
    } else {
      const childOwner = new Map<string, string>();
      node.children.forEach((c) => {
        const idx = (n: ElkNode) => {
          childOwner.set(n.id, c.id);
          n.ports?.forEach((p) => childOwner.set(p.id, c.id));
          n.children?.forEach(idx);
        };
        idx(c);
      });
      // Topological order among direct children of this subnet using internal edges
      const adj = new Map<string, Set<string>>();
      const indeg = new Map<string, number>();
      node.children.forEach((c) => {
        adj.set(c.id, new Set());
        indeg.set(c.id, 0);
      });
      ctx.edges.forEach((e) => {
        if (isLayoutOnlyEdge(e)) return;
        const s = childOwner.get(e.sources[0]);
        const t = childOwner.get(e.targets[0]);
        if (s && t && s !== t && !adj.get(s)!.has(t)) {
          adj.get(s)!.add(t);
          indeg.set(t, (indeg.get(t) ?? 0) + 1);
        }
      });
      const rankOf = new Map<string, number>();
      const queue = node.children
        .filter((c) => (indeg.get(c.id) ?? 0) === 0)
        .map((c) => c.id);
      queue.forEach((id) => rankOf.set(id, 0));
      while (queue.length > 0) {
        const u = queue.shift()!;
        const ru = rankOf.get(u) ?? 0;
        for (const v of adj.get(u) ?? []) {
          rankOf.set(v, Math.max(rankOf.get(v) ?? 0, ru + 1));
          indeg.set(v, (indeg.get(v) ?? 0) - 1);
          if (indeg.get(v) === 0) queue.push(v);
        }
      }
      const maxRank = Math.max(0, ...rankOf.values());
      const layers: ElkNode[][] = Array.from({ length: maxRank + 1 }, () => []);
      node.children.forEach((c) => {
        const r = rankOf.get(c.id) ?? 0;
        layers[r].push(c);
      });
      nonEmptyLayers = layers.filter((l) => l.length > 0);
    }
    if (nonEmptyLayers.length >= 2) {
      const flowPositive = !isReversed(global.direction);
      const packedChildren: ElkNode[] = nonEmptyLayers.map((layer, idx) => {
        if (layer.length === 1) return layer[0];
        layer.forEach((k) => {
          if (k.layoutOptions) {
            delete k.layoutOptions['elk.layered.layering.layerConstraint'];
          }
        });
        const seq = flowPositive ? layer : [...layer].reverse();
        const lineEdges: ElkEdge[] = seq.slice(1).map((n, i) => ({
          id: `${LAYOUT_EDGE_PREFIX}${node.id}__tb${idx}__${seq[i].id}->${n.id}`,
          sources: [seq[i].id],
          targets: [n.id],
          properties: { layoutOnly: true },
        }));
        return {
          id: `${node.id}__tb_line${idx}`,
          children: layer,
          edges: lineEdges,
          properties: { type: LAYOUT_LINE_TYPE },
          layoutOptions: {
            'elk.padding': formatElkPadding({
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
            }),
            'elk.spacing.nodeNode': '40',
            'elk.layered.spacing.nodeNodeBetweenLayers': String(
              resolved.gap.horizontal ?? 48
            ),
          },
        };
      });
      // Defer real edges between stacked layers inside this subnet so ELK
      // keeps them stacked vertically rather than spreading them horizontally.
      deferLineCrossingEdges(node, nonEmptyLayers, true, flowPositive, ctx);
      node.children = packedChildren;
      node.properties = {
        ...node.properties,
        stackAxis: 'vertical',
        mainAxis: 'vertical',
        stackGap: resolved.gap.vertical ?? 48,
      };
    }
  }

  // An unconfigured non-subnet group whose leaves have no internal edges
  // between each other (e.g. Shared services, AWS Managed Account, Data Layer)
  // otherwise stacks into a tall single column under ELK's layered algorithm;
  // pack it in a compact horizontal/grid box using ELK's box algorithm.
  const isUnarrangedLeafGroup =
    !own &&
    !resolved.arranged &&
    global.provenance.gap === undefined &&
    global.provenance.direction !== 'declared' &&
    !nodeCss.includes('vpc') &&
    node.children.length >= 2 &&
    node.children.every((k) => {
      const kl = ctx.visualById.get(k.id)?.layout;
      return (
        (k.children?.length ?? 0) === 0 &&
        kl?.order === undefined &&
        kl?.position === undefined
      );
    });
  if (isUnarrangedLeafGroup) {
    const childIds = new Map<string, string>();
    for (const child of node.children) {
      childIds.set(child.id, child.id);
      child.ports?.forEach((port) => childIds.set(port.id, child.id));
    }
    const connectedChildren = new Set<string>();
    let hasInternalEdge = false;
    for (const e of ctx.edges) {
      if (isLayoutOnlyEdge(e)) continue;
      const s = childIds.get(e.sources[0]);
      const t = childIds.get(e.targets[0]);
      if (s) connectedChildren.add(s);
      if (t) connectedChildren.add(t);
      if (s && t && s !== t) hasInternalEdge = true;
    }
    const hasChildEdge = connectedChildren.size > 0;
    if (!hasInternalEdge && !hasChildEdge && !nodeCss.includes('subnet')) {
      options['elk.algorithm'] = 'box';
      options['elk.box.packingMode'] = 'SIMPLE';
      options['elk.aspectRatio'] = node.children.length >= 5 ? '1.2' : '4.0';
      options['elk.spacing.nodeNode'] = '36';
    } else if (
      !hasInternalEdge &&
      hasChildEdge &&
      !nodeCss.includes('subnet')
    ) {
      // Leaves have cross-container edges (e.g. Shared services, AWS Managed
      // Account) so ELK requires `layered` instead of `box`. Pack them cleanly
      // as a horizontal chain or balanced grid using layout-only edges.
      const items = [...node.children];
      items.forEach((k) => {
        if (k.layoutOptions) {
          delete k.layoutOptions['elk.layered.layering.layerConstraint'];
        }
      });
      // Keep small groups familiar, but grow both axes for large accounts.
      const perRow =
        items.length <= 4
          ? items.length
          : Math.max(2, Math.round(Math.sqrt(items.length)));
      const rows = chunkIntoLines(items, { kind: 'max', count: perRow });
      const hGap = items.length >= 5 ? 115 : 64;
      if (rows.length === 1) {
        const edges = (node.edges ??= []);
        edges.push(
          ...rows[0].slice(1).map((n, i) => ({
            id: `${LAYOUT_EDGE_PREFIX}${node.id}__leaf__${rows[0][i].id}->${n.id}`,
            sources: [rows[0][i].id],
            targets: [n.id],
            properties: { layoutOnly: true },
          }))
        );
        options['elk.layered.spacing.nodeNodeBetweenLayers'] = String(hGap);
      } else {
        const groups: ElkNode[] = rows.map((row, rIdx) => ({
          id: `${node.id}__leaf_row${rIdx}`,
          children: row,
          edges: row.slice(1).map((n, i) => ({
            id: `${LAYOUT_EDGE_PREFIX}${node.id}__lr${rIdx}__${row[i].id}->${n.id}`,
            sources: [row[i].id],
            targets: [n.id],
            properties: { layoutOnly: true },
          })),
          properties: { type: LAYOUT_LINE_TYPE, declaredGapX: hGap },
          layoutOptions: {
            'elk.padding': formatElkPadding({
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
            }),
            'elk.layered.spacing.nodeNodeBetweenLayers': String(hGap),
            'elk.spacing.nodeNode': '40',
          },
        }));
        node.children = groups;
        node.properties = {
          ...node.properties,
          stackAxis: 'vertical',
          stackGap: 44,
        };
      }
    } else if (hasInternalEdge) {
      // Pack >= 3 completely disconnected siblings (e.g. IAM Role, ENI, KMS,
      // Autoscaling inside Private Subnet) into a compact horizontal sub-row
      // using layered layout-only chaining so ELK stays compatible with cross-container edges.
      const loose = node.children.filter((k) => !connectedChildren.has(k.id));
      if (loose.length >= 3) {
        const looseSet = new Set(loose.map((k) => k.id));
        const active = node.children.filter((k) => !looseSet.has(k.id));
        loose.forEach((k) => {
          if (k.layoutOptions) {
            delete k.layoutOptions['elk.layered.layering.layerConstraint'];
          }
        });
        const looseGroup: ElkNode = {
          id: `${node.id}__loose_leaves`,
          children: loose,
          edges: loose.slice(1).map((n, i) => ({
            id: `${LAYOUT_EDGE_PREFIX}${node.id}__loose__${loose[i].id}->${n.id}`,
            sources: [loose[i].id],
            targets: [n.id],
            properties: { layoutOnly: true },
          })),
          properties: { type: LAYOUT_LINE_TYPE },
          layoutOptions: {
            'elk.padding': formatElkPadding({
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
            }),
            'elk.layered.spacing.nodeNodeBetweenLayers': String(
              resolved.gap.horizontal ?? 48
            ),
            'elk.spacing.nodeNode': '40',
          },
        };
        node.children = [...active, looseGroup];
      }
    }
  }
}

/** `gap` resolved for this container, in ELK's layer / in-layer terms. */
function spacingOptions(
  resolved: InheritedLayout,
  flowAxis: 'horizontal' | 'vertical'
): Record<string, string> {
  const o: Record<string, string> = {};
  const cross = flowAxis === 'horizontal' ? 'vertical' : 'horizontal';
  if (resolved.gap[flowAxis] !== undefined)
    o['elk.layered.spacing.nodeNodeBetweenLayers'] = String(
      resolved.gap[flowAxis]
    );
  if (resolved.gap[cross] !== undefined)
    o['elk.spacing.nodeNode'] = String(resolved.gap[cross]);
  return o;
}

function applySizing(
  node: ElkNode,
  own: AdacElementLayout | undefined,
  ctx: DeclarativeLayoutContext
): void {
  if (!own) return;
  const unit = ctx.global.unitSize;
  const size = resolveSize(own.size, unit);
  const min = resolveSize(own.minSize, unit);
  const max = resolveSize(own.maxSize, unit);

  // An exact `size` is a floor and a ceiling; it cannot shrink a container
  // below its content because ELK grows containers to fit.
  const floorW = size.width ?? min.width;
  const floorH = size.height ?? min.height;
  const ceilW = size.width ?? max.width;
  const ceilH = size.height ?? max.height;
  const isContainer = (node.children?.length ?? 0) > 0;

  // An exact size sets the dimension; a minimum only raises it.
  if (size.width !== undefined) node.width = size.width;
  else if (min.width !== undefined)
    node.width = Math.max(node.width ?? 0, min.width);
  if (size.height !== undefined) node.height = size.height;
  else if (min.height !== undefined)
    node.height = Math.max(node.height ?? 0, min.height);

  if (isContainer) {
    if (floorW !== undefined || floorH !== undefined) {
      const options = (node.layoutOptions ??= {});
      options['elk.nodeSize.minimum'] =
        `(${node.width ?? 0}, ${node.height ?? 0})`;
    }
    if (ceilW !== undefined || ceilH !== undefined) {
      node.properties = {
        ...node.properties,
        maxSize: { width: ceilW, height: ceilH },
      };
    }
    return;
  }

  // Leaves have a definite size, so a ceiling can be applied directly.
  if (ceilW !== undefined && (node.width ?? 0) > ceilW) node.width = ceilW;
  if (ceilH !== undefined && (node.height ?? 0) > ceilH) node.height = ceilH;
  if (floorW !== undefined || floorH !== undefined || ceilW || ceilH) {
    const options = (node.layoutOptions ??= {});
    options['elk.nodeSize.minimum'] =
      `(${node.width ?? 0}, ${node.height ?? 0})`;
  }
}

// ── Ordering, positioning, line packing ─────────────────────────────────────

function orderAndArrange(
  parent: ElkNode,
  kids: ElkNode[],
  own: AdacElementLayout | undefined,
  resolved: InheritedLayout,
  ctx: DeclarativeLayoutContext,
  isRoot: boolean
): ElkNode[] {
  const { global } = ctx;
  const flow = global.direction;
  const flowAxis = axisOf(flow);

  const placementOf = (k: ElkNode) => {
    const l = ctx.visualById.get(k.id)?.layout;
    return { order: l?.order, position: l?.position };
  };
  if (
    resolved.arranged ||
    kids.some((k) => {
      const p = placementOf(k);
      return p.order !== undefined || p.position !== undefined;
    })
  ) {
    parent.properties = { ...parent.properties, preserveOrder: true };
  }
  const logical = sortByOrder(kids, placementOf);

  // Declaring `order` on a child only makes sense for a sequence, so it
  // arranges the parent along the inherited direction even if the parent
  // declared nothing itself.
  const orderDeclared = kids.some((k) => placementOf(k).order !== undefined);
  const arranged =
    !isRoot && logical.length >= 2 && (resolved.arranged || orderDeclared);

  if (!arranged) {
    // A lone child still honours `align` and `justify` (centred in a box
    // wider than it).
    if (
      !isRoot &&
      logical.length === 1 &&
      resolved.arranged &&
      (resolved.align !== undefined || needsJustify(resolved))
    ) {
      parent.properties = {
        ...parent.properties,
        arrangement: {
          mainAxis: axisOf(resolved.direction),
          align: resolved.align,
          justify: needsJustify(resolved) ? resolved.justify : undefined,
          padding: mergePadding(
            defaultContainerBox(
              ctx.visualById.get(parent.id)?.style?.containerStyle ??
                global.containerStyle
            ),
            global.containerPadding,
            resolvePadding(own?.padding, global.unitSize)
          ),
        },
      };
    }
    // Not arranged: the engine's flow decides placement, `position` pins an
    // element to the first / last layer of the flow axis.
    const isVpc = String(parent.properties?.cssClass ?? '').includes('vpc');
    const isCloudWrapper =
      String(parent.properties?.cssClass ?? '').includes('aws-cloud') ||
      /\baws-cloud\b/i.test(parent.id);
    const anyPositioned = logical.some(
      (k) => placementOf(k).position !== undefined
    );
    const isSubnetLike = (k: ElkNode) =>
      k.properties?.nodeRole === 'subnet' ||
      String(k.properties?.cssClass ?? '').includes('subnet');
    const isPublicSubnetNode = (k: ElkNode) => {
      if (!isSubnetLike(k)) return false;
      const css = String(k.properties?.cssClass ?? '');
      if (css.includes('subnet-public')) return true;
      const txt = `${k.id} ${k.labels?.[0]?.text ?? ''}`;
      return /\bpublic\b/i.test(txt);
    };
    const isPrivateSubnetNode = (k: ElkNode) =>
      isSubnetLike(k) && !isPublicSubnetNode(k);
    const publicSubnets = logical.filter(isPublicSubnetNode);
    const privateSubnets = logical.filter(isPrivateSubnetNode);
    const applyVpcSubnetFlow =
      isVpc &&
      !orderDeclared &&
      !anyPositioned &&
      publicSubnets.length > 0 &&
      privateSubnets.length > 0;
    const cloudChildren = logical.filter(
      (k) =>
        (k.children?.length ?? 0) > 0 &&
        (/account|aws-cloud/i.test(k.id) ||
          String(k.properties?.cssClass ?? '').includes('aws-cloud'))
    );
    const applyAccountFlow =
      isCloudWrapper &&
      !orderDeclared &&
      !anyPositioned &&
      cloudChildren.length === logical.length &&
      cloudChildren.length >= 2;
    const orderedLogical = applyVpcSubnetFlow
      ? [...publicSubnets, ...logical.filter((k) => !isPublicSubnetNode(k))]
      : logical;
    orderedLogical.forEach((k, idx) => {
      const constraint = layerConstraintFor(placementOf(k).position, flow);
      if (constraint) {
        (k.layoutOptions ??= {})['elk.layered.layering.layerConstraint'] =
          constraint;
      } else if (applyVpcSubnetFlow && isPublicSubnetNode(k)) {
        // FIRST is always the entry side of ELK's active flow (left in LR,
        // right in RL, top in TB, bottom in BT).
        (k.layoutOptions ??= {})['elk.layered.layering.layerConstraint'] =
          'FIRST';
      } else if (applyAccountFlow && idx === 0) {
        (k.layoutOptions ??= {})['elk.layered.layering.layerConstraint'] =
          'FIRST';
      }
    });
    if (applyAccountFlow) {
      // Account-to-account return edges are routed later. Keep the isolated
      // accounts on one row/column instead of a diagonal staircase.
      if (!own && global.align === undefined && !isRoot) {
        parent.properties = {
          ...parent.properties,
          arrangement: {
            mainAxis: flowAxis,
            align: 'center',
            padding: mergePadding(
              defaultContainerBox(global.containerStyle),
              global.containerPadding,
              undefined
            ),
          },
        };
      }
      const parentEdges = (parent.edges ??= []);
      const childOwner = new Map<string, number>();
      orderedLogical.forEach((c, idx) => {
        const collect = (n: ElkNode) => {
          childOwner.set(n.id, idx);
          n.ports?.forEach((p) => childOwner.set(p.id, idx));
          n.children?.forEach(collect);
        };
        collect(c);
      });
      for (let i = 1; i < orderedLogical.length; i++) {
        parentEdges.push({
          id: `${LAYOUT_EDGE_PREFIX}${parent.id}__acct__${orderedLogical[i - 1].id}->${orderedLogical[i].id}`,
          sources: [orderedLogical[i - 1].id],
          targets: [orderedLogical[i].id],
          properties: { layoutOnly: true },
        });
      }
      const deferred: ElkEdge[] = [];
      for (let i = ctx.edges.length - 1; i >= 0; i--) {
        const e = ctx.edges[i];
        if (isLayoutOnlyEdge(e)) continue;
        const sIdx = childOwner.get(e.sources[0]);
        const tIdx = childOwner.get(e.targets[0]);
        if (sIdx !== undefined && tIdx !== undefined && sIdx > tIdx) {
          ctx.edges.splice(i, 1);
          deferred.unshift(e);
        }
      }
      if (deferred.length > 0) {
        parent.properties = {
          ...parent.properties,
          deferredEdges: [
            ...(parent.properties?.deferredEdges ?? []),
            ...deferred,
          ],
        };
      }
    }
    if (applyVpcSubnetFlow) {
      const parentEdges = (parent.edges ??= []);
      for (const pub of publicSubnets) {
        for (const priv of privateSubnets) {
          parentEdges.push({
            id: `${LAYOUT_EDGE_PREFIX}${parent.id}__${pub.id}->${priv.id}`,
            sources: [pub.id],
            targets: [priv.id],
            properties: { layoutOnly: true },
          });
        }
      }
      // Defer return edges running from private subnets back to public subnets
      // (e.g. Fargate -> NAT Gateway) so ELK places Public before Private.
      const pubIds = new Set<string>();
      const privIds = new Set<string>();
      const collectIds = (n: ElkNode, into: Set<string>) => {
        into.add(n.id);
        n.ports?.forEach((p) => into.add(p.id));
        n.children?.forEach((c) => collectIds(c, into));
      };
      publicSubnets.forEach((s) => collectIds(s, pubIds));
      privateSubnets.forEach((s) => collectIds(s, privIds));
      const deferred: ElkEdge[] = [];
      for (let i = ctx.edges.length - 1; i >= 0; i--) {
        const e = ctx.edges[i];
        if (isLayoutOnlyEdge(e)) continue;
        if (privIds.has(e.sources[0]) && pubIds.has(e.targets[0])) {
          ctx.edges.splice(i, 1);
          deferred.unshift(e);
        }
      }
      if (deferred.length > 0) {
        parent.properties = {
          ...parent.properties,
          deferredEdges: [
            ...(parent.properties?.deferredEdges ?? []),
            ...deferred,
          ],
        };
      }
    }
    if (anyPositioned) deferBackwardEdges(parent, ctx);
    return orderedLogical;
  }

  // ── Arranged container: realise direction / wrapping with layout-only
  // structure, because ELK ignores per-container direction when edges cross
  // container boundaries.
  const mainAxis = axisOf(resolved.direction);
  const reversed = isReversed(resolved.direction);
  const flowPositive = !isReversed(flow);

  // The builder's automatic first/last-layer pins would fight the declared
  // sequence.
  logical.forEach((k) => {
    if (k.layoutOptions) {
      delete k.layoutOptions['elk.layered.layering.layerConstraint'];
    }
  });

  const lines = chunkIntoLines(logical, lineLimitOf(own)).map((line) =>
    partitionByPosition(
      reversed ? [...line].reverse() : line,
      placementOf,
      mainAxis
    )
  );

  const chain = (items: ElkNode[], owner: string): ElkEdge[] => {
    const seq = flowPositive ? items : [...items].reverse();
    return seq.slice(1).map((n, i) => ({
      id: `${LAYOUT_EDGE_PREFIX}${owner}__${seq[i].id}->${n.id}`,
      sources: [seq[i].id],
      targets: [n.id],
      properties: { layoutOnly: true },
    }));
  };

  const itemsFollowFlow = mainAxis === flowAxis;
  // Siblings that share an ELK layer are stacked perpendicular to the flow.
  const stackAxis = flowAxis === 'horizontal' ? 'vertical' : 'horizontal';
  const effectiveContainerStyle =
    ctx.visualById.get(parent.id)?.style?.containerStyle ??
    global.containerStyle;
  const padding = mergePadding(
    defaultContainerBox(effectiveContainerStyle),
    global.containerPadding,
    resolvePadding(own?.padding, global.unitSize)
  );

  parent.properties = {
    ...parent.properties,
    ...(reversed ? { reversedByDeclarative: true } : {}),
    ...(resolved.align !== undefined || needsJustify(resolved)
      ? {
          arrangement: {
            mainAxis,
            align: resolved.align,
            justify: needsJustify(resolved) ? resolved.justify : undefined,
            padding,
          },
        }
      : {}),
  };

  const edges = (parent.edges ??= []);
  deferLineCrossingEdges(parent, lines, itemsFollowFlow, flowPositive, ctx);

  if (lines.length === 1) {
    if (itemsFollowFlow) edges.push(...chain(lines[0], parent.id));
    else {
      parent.properties.stackAxis = stackAxis;
      if (resolved.gap[stackAxis] !== undefined) {
        parent.properties.stackGap = resolved.gap[stackAxis];
      }
    }
    return lines[0];
  }

  const groups: ElkNode[] = lines.map((line, i) => ({
    id: `${parent.id}__line${i}`,
    children: line,
    edges: itemsFollowFlow ? chain(line, `${parent.id}__line${i}`) : [],
    properties: {
      type: LAYOUT_LINE_TYPE,
      mainAxis,
      declaredGapX: resolved.gap.horizontal,
      declaredGapY: resolved.gap.vertical,
      ...(itemsFollowFlow
        ? {}
        : {
            stackAxis,
            ...(resolved.gap[stackAxis] !== undefined
              ? { stackGap: resolved.gap[stackAxis] }
              : {}),
          }),
    },
    layoutOptions: {
      'elk.padding': formatElkPadding({ top: 0, right: 0, bottom: 0, left: 0 }),
      ...spacingOptions(resolved, flowAxis),
      ...edgeOptions(global),
    },
  }));
  // Lines run along the axis perpendicular to the items. If that is the flow
  // axis, chain them; otherwise they share a layer and are stacked.
  if (itemsFollowFlow) {
    parent.properties.stackAxis = stackAxis;
    if (resolved.gap[stackAxis] !== undefined) {
      parent.properties.stackGap = resolved.gap[stackAxis];
    }
  } else edges.push(...chain(groups, parent.id));
  return groups;
}

/**
 * Real edges between two items that share a layer (or, for wrapped lines,
 * between two lines) would force ELK to put them in different layers and break
 * the declared arrangement. Those edges are taken out of the layout and routed
 * afterwards (see post-layout.ts).
 */
function deferLineCrossingEdges(
  parent: ElkNode,
  lines: ElkNode[][],
  itemsFollowFlow: boolean,
  flowPositive: boolean,
  ctx: DeclarativeLayoutContext
): void {
  // top-level child of `parent` that contains each descendant id
  const childOf = new Map<string, string>();
  const lineOf = new Map<string, number>();
  const placeOf = new Map<string, number>();
  lines.forEach((line, i) =>
    line.forEach((item, place) => {
      lineOf.set(item.id, i);
      placeOf.set(item.id, place);
      const index = (n: ElkNode) => {
        childOf.set(n.id, item.id);
        n.ports?.forEach((p) => childOf.set(p.id, item.id));
        n.children?.forEach(index);
      };
      index(item);
    })
  );

  const deferred: ElkEdge[] = [];
  for (let i = ctx.edges.length - 1; i >= 0; i--) {
    const e = ctx.edges[i];
    const s = childOf.get(e.sources[0]);
    const t = childOf.get(e.targets[0]);
    if (!s || !t || s === t) continue;
    const sameLine = lineOf.get(s) === lineOf.get(t);
    // items follow the flow: only edges between different lines are a problem;
    // items share a layer: edges within a line are the problem.
    // items that follow the flow are chained in order, so an edge running
    // against that order would fight the chain as well
    const against =
      itemsFollowFlow &&
      sameLine &&
      (flowPositive
        ? placeOf.get(t)! < placeOf.get(s)!
        : placeOf.get(t)! > placeOf.get(s)!);
    const againstLineOrder = flowPositive
      ? lineOf.get(t)! < lineOf.get(s)!
      : lineOf.get(t)! > lineOf.get(s)!;
    if (itemsFollowFlow ? !sameLine || against : sameLine || againstLineOrder) {
      ctx.edges.splice(i, 1);
      deferred.unshift(e);
    }
  }
  if (deferred.length > 0) {
    parent.properties = {
      ...parent.properties,
      deferredEdges: [...(parent.properties?.deferredEdges ?? []), ...deferred],
    };
  }
}

function needsJustify(resolved: InheritedLayout): boolean {
  return resolved.justify !== undefined && resolved.justify !== 'start';
}

// ── Connections ─────────────────────────────────────────────────────────────

export interface ConnectionLayoutResult {
  sourceRef: string;
  targetRef: string;
  properties?: ElkEdge['properties'];
}

/**
 * Resolves a connection's `layout` / `bidirectional` into ELK ports (for side
 * constraints) and edge properties (for the renderer). Endpoints stay node ids
 * when the side is `auto`.
 */
export function layoutConnection(
  conn: AdacConnection,
  edgeId: string,
  from: ElkNode | undefined,
  to: ElkNode | undefined,
  global: NormalizedLayoutOptions
): ConnectionLayoutResult {
  const fromId = from?.id ?? conn.from ?? conn.source ?? '';
  const toId = to?.id ?? conn.to ?? conn.target ?? '';
  const result: ConnectionLayoutResult = {
    sourceRef: fromId,
    targetRef: toId,
  };

  const attach = (
    node: ElkNode | undefined,
    role: 'out' | 'in',
    side: string | undefined
  ): string | undefined => {
    if (!node || !side) return undefined;
    const port = {
      id: `${node.id}__${edgeId}__${role}`,
      width: 0,
      height: 0,
      layoutOptions: { 'elk.port.side': side },
    };
    (node.ports ??= []).push(port);
    (node.layoutOptions ??= {})['elk.portConstraints'] = 'FIXED_SIDE';
    return port.id;
  };

  // A port on the top or bottom makes ELK rearrange the node's whole column,
  // so those sides are realised after layout (see post-layout.ts).
  const vertical = (side: string | undefined): 'N' | 'S' | undefined =>
    side === 'top' ? 'N' : side === 'bottom' ? 'S' : undefined;
  const sideHint = {
    source: vertical(conn.layout?.fromSide),
    target: vertical(conn.layout?.toSide),
  };
  result.sourceRef =
    attach(
      from,
      'out',
      sideHint.source ? undefined : sideToElk(conn.layout?.fromSide)
    ) ?? fromId;
  result.targetRef =
    attach(
      to,
      'in',
      sideHint.target ? undefined : sideToElk(conn.layout?.toSide)
    ) ?? toId;

  const routing = conn.layout?.routing ?? global.edgeRouting;
  const properties: NonNullable<ElkEdge['properties']> = {};
  if (sideHint.source) properties.sideHintSource = sideHint.source;
  if (sideHint.target) properties.sideHintTarget = sideHint.target;
  if (conn.bidirectional) properties.bidirectional = true;
  if (conn.style !== undefined) properties.style = conn.style;
  if (conn.color !== undefined) properties.color = conn.color;
  if (conn.style === 'dashed') properties.dashed = true;
  // ELK routes a whole graph one way; the renderer realises a connection's
  // own routing (including `orthogonal` under a non-orthogonal default)
  if (conn.layout?.routing || (routing && routing !== 'orthogonal'))
    properties.routing = routing;
  if (Object.keys(properties).length > 0) result.properties = properties;
  return result;
}
