import { deprecatedLayoutOptionWarning } from '@mindfiredigital/adac-validator';
import type {
  AdacElementLayout,
  AdacGap,
  AdacIconSize,
  AdacLayoutAlign,
  AdacLayoutDirection,
  AdacLayoutJustify,
  AdacLayoutOptions,
  AdacLayoutPosition,
  AdacPadding,
  AdacSize,
  AdacConnectionSide,
  AdacContainerStyle,
  AdacEdgeRouting,
  AdacPalette,
  AdacTheme,
} from '@mindfiredigital/adac-validator';

/**
 * Engine-independent resolution of the declarative layout properties
 * (`layoutOptions`, `visual.layout`, `visual.style`, connection `layout`).
 *
 * Nothing in here knows about ELK option names; `elk-builder` translates the
 * resolved values into engine constraints.
 *
 * Inheritance (documented per property, see docs/DECLARATIVE_LAYOUT.md):
 *
 *   inherited    direction, gap, align, justify
 *   local        padding, wrap, itemsPerLine, maxItemsPerLine,
 *                size, minSize, maxSize
 *   placement    order, position  (describe the element itself, never inherited)
 */

export const DEFAULT_UNIT_SIZE = 100;

export type Warn = (message: string) => void;

export interface PartialGap {
  horizontal?: number;
  vertical?: number;
}

export interface PartialBox {
  top?: number;
  right?: number;
  bottom?: number;
  left?: number;
}

export interface SizeConstraint {
  width?: number;
  height?: number;
}

/**
 * The single logical-unit → pixel conversion. Every length declared in ADAC
 * layout properties goes through here so no property mixes units and pixels.
 */
export function resolveUnit(
  value: number,
  unitSize: number = DEFAULT_UNIT_SIZE
): number {
  return Math.round(value * unitSize * 100) / 100;
}

export function resolveGap(
  gap: AdacGap | undefined,
  unitSize: number
): PartialGap | undefined {
  if (gap === undefined) return undefined;
  if (typeof gap === 'number') {
    const px = resolveUnit(gap, unitSize);
    return { horizontal: px, vertical: px };
  }
  const out: PartialGap = {};
  if (gap.horizontal !== undefined)
    out.horizontal = resolveUnit(gap.horizontal, unitSize);
  if (gap.vertical !== undefined)
    out.vertical = resolveUnit(gap.vertical, unitSize);
  return out;
}

export function resolvePadding(
  padding: AdacPadding | undefined,
  unitSize: number
): PartialBox | undefined {
  if (padding === undefined) return undefined;
  if (typeof padding === 'number') {
    const px = resolveUnit(padding, unitSize);
    return { top: px, right: px, bottom: px, left: px };
  }
  const out: PartialBox = {};
  for (const side of ['top', 'right', 'bottom', 'left'] as const) {
    const v = padding[side];
    if (v !== undefined) out[side] = resolveUnit(v, unitSize);
  }
  return out;
}

/** `auto` (or an absent dimension) resolves to "no constraint". */
export function resolveSize(
  size: AdacSize | undefined,
  unitSize: number
): SizeConstraint {
  const out: SizeConstraint = {};
  if (!size) return out;
  if (typeof size.width === 'number')
    out.width = resolveUnit(size.width, unitSize);
  if (typeof size.height === 'number')
    out.height = resolveUnit(size.height, unitSize);
  return out;
}

// ── Global options ──────────────────────────────────────────────────────────

/**
 * The `layoutOptions` properties a default profile may fill in. Everything
 * else is either already defaulted (`unitSize`, `background`, `edgeLabels`)
 * or must stay an explicit author decision (see docs/DECLARATIVE_LAYOUT.md).
 */
export const DEFAULTABLE_OPTIONS = [
  'direction',
  'gap',
  'containerPadding',
  'align',
  'justify',
  'edgeSpacing',
  'edgeRouting',
] as const;
export type DefaultableOption = (typeof DEFAULTABLE_OPTIONS)[number];

/** Where a resolved option came from. Absent: neither declared nor defaulted. */
export type OptionSource = 'declared' | 'default';
export type OptionProvenance = Partial<Record<DefaultableOption, OptionSource>>;

/** A default profile: values for undeclared `layoutOptions`, in logical units. */
export type LayoutDefaults = Partial<
  Pick<AdacLayoutOptions, DefaultableOption>
>;

/**
 * Named default profiles for undeclared `layoutOptions` (elk only). Chosen by
 * trial over the sample corpus; see docs/DECLARATIVE_LAYOUT.md ("Defaults").
 *
 * Deliberately absent: `gap`, `edgeSpacing`, `align`, `justify` and
 * `edgeRouting` (mixed or harmful), and everything structural (`order`,
 * `position`, `wrap`, `itemsPerLine`, sizes, connection `layout`), which would
 * invent placement.
 */
export const LAYOUT_DEFAULT_PROFILES: Record<
  NonNullable<AdacLayoutOptions['defaults']>,
  LayoutDefaults
> = {
  none: {},
  v1: {
    direction: 'LR',
    // logical units: at unitSize 100, the builder's 60px title band and
    // slightly tighter sides (30px, was 40px); see MIN_DEFAULT_TOP_PADDING
    containerPadding: { top: 0.6, right: 0.3, bottom: 0.3, left: 0.3 },
  },
};

/**
 * Container titles sit in the top padding band, so a *defaulted* top padding
 * never resolves below the builder's 60px, whatever the `unitSize`. A declared
 * `containerPadding` is the author's own and is used as written.
 */
export const MIN_DEFAULT_TOP_PADDING = 60;

/** Default node icon width and height in pixels. */
export const DEFAULT_ICON_SIZE = 42;

export interface ResolvedIconSize {
  width: number;
  height: number;
}

export function resolveIconSize(
  iconSize: AdacIconSize | undefined
): ResolvedIconSize {
  if (iconSize === undefined) {
    return { width: DEFAULT_ICON_SIZE, height: DEFAULT_ICON_SIZE };
  }
  if (typeof iconSize === 'number') {
    const px = Math.max(16, Math.min(256, iconSize));
    return { width: px, height: px };
  }
  const w = iconSize.width ?? iconSize.height ?? DEFAULT_ICON_SIZE;
  const h = iconSize.height ?? iconSize.width ?? DEFAULT_ICON_SIZE;
  return {
    width: Math.max(16, Math.min(256, w)),
    height: Math.max(16, Math.min(256, h)),
  };
}

/** Derived leaf card dimensions for a given icon size and label font size. */
export function computeLeafBoxGeometry(
  iconSize: ResolvedIconSize,
  labelSize?: number
): { width: number; height: number; implicitHeight: number } {
  const width = Math.round(iconSize.width + 10);
  const px = labelSize ?? 12;
  const extraLabelH = px > 12 ? Math.round((px - 12) * 2.5) : 0;
  const height = Math.round(10 + iconSize.height + 9 + 29 + extraLabelH);
  const implicitHeight = Math.max(64, height - 10);
  return { width, height, implicitHeight };
}

/**
 * Compact top strip padding used when `containerStyle === 'corner-icon'`
 * unless `containerPadding` is explicitly declared by the author.
 */
export const COMPACT_DEFAULT_TOP_PADDING = 36;

/** Default palette applied when `theme === 'default'` (overridden by `palette`). */
export const DEFAULT_PALETTE: AdacPalette = {
  canvas: '#FFFFFF',
  edge: '#232F3E',
  text: '#232F3E',
};

/**
 * The profile for a build: the file's own `layoutOptions.defaults` first, then
 * a caller override, then `v1`. An unknown name (the document was not
 * validated) warns and falls back to `v1` rather than silently dropping the
 * defaults.
 */
export function resolveLayoutDefaults(
  declared: unknown,
  override?: LayoutDefaults,
  warn: Warn = () => {}
): LayoutDefaults {
  if (declared !== undefined) {
    if (
      typeof declared === 'string' &&
      Object.prototype.hasOwnProperty.call(LAYOUT_DEFAULT_PROFILES, declared)
    ) {
      return LAYOUT_DEFAULT_PROFILES[
        declared as keyof typeof LAYOUT_DEFAULT_PROFILES
      ];
    }
    warn(
      `layoutOptions.defaults "${String(declared)}" is not a known profile ` +
        `(${Object.keys(LAYOUT_DEFAULT_PROFILES).join(', ')}); using v1`
    );
    return LAYOUT_DEFAULT_PROFILES.v1;
  }
  return override ?? LAYOUT_DEFAULT_PROFILES.v1;
}

export interface NormalizedLayoutOptions {
  engine?: 'elk' | 'custom' | 'orthogonal' | 'tsm';
  unitSize: number;
  /** Always set (`LR` unless overridden); see `provenance.direction` for its source. */
  direction: AdacLayoutDirection;
  /**
   * Per property: `declared` (the author wrote it) or `default` (filled in
   * from the default profile). A property in neither state is absent here and
   * the engine's own behaviour applies. Explicit values always win.
   */
  provenance: OptionProvenance;
  gap?: PartialGap;
  containerPadding?: PartialBox;
  align?: AdacLayoutAlign;
  justify?: AdacLayoutJustify;
  /** Pixels. */
  edgeSpacing?: number;
  edgeRouting?: AdacEdgeRouting;
  background: boolean;
  /** Draw each connection's `type` as a label on its edge. */
  edgeLabels: boolean;
  /** Most characters on one line of a node label (undefined: fit the caption). */
  labelMaxChars?: number;
  theme: AdacTheme;
  palette?: AdacPalette;
  containerStyle: AdacContainerStyle;
  /** Label font size in pixels (defaults to 12 when `theme === 'default'`). */
  labelSize?: number;
  /** Resolved node icon dimensions in pixels (defaults to 42×42). */
  iconSize: ResolvedIconSize;
  /** Match heights of sibling containers in a horizontal row (defaults to true in `default` theme). */
  equalContainerHeights: boolean;
}

/**
 * Fills undeclared defaultable options from a profile and records where each
 * came from. The parsed document is never modified; the validator and the
 * non-ELK warning keep seeing only what the author wrote. `routing` counts as
 * a declared `edgeRouting`.
 */
export function applyLayoutDefaults(
  declared: AdacLayoutOptions,
  defaults: LayoutDefaults = {}
): { merged: AdacLayoutOptions; provenance: OptionProvenance } {
  const merged: AdacLayoutOptions = { ...declared };
  const provenance: OptionProvenance = {};
  const mergedRecord = merged as Record<string, unknown>;
  for (const key of DEFAULTABLE_OPTIONS) {
    const own =
      key === 'edgeRouting'
        ? (declared.edgeRouting ?? declared.routing)
        : declared[key];
    if (own !== undefined) {
      provenance[key] = 'declared';
    } else if (defaults[key] !== undefined) {
      mergedRecord[key] = defaults[key];
      provenance[key] = 'default';
    }
  }
  return { merged, provenance };
}

/** The defaulted options, for the once-per-generation log line. */
export function describeAppliedDefaults(
  provenance: OptionProvenance,
  defaults: LayoutDefaults | undefined
): string | undefined {
  const applied = DEFAULTABLE_OPTIONS.filter(
    (key) => provenance[key] === 'default'
  );
  if (applied.length === 0 || !defaults) return undefined;
  return applied
    .map((key) => `${key}=${JSON.stringify(defaults[key])}`)
    .join(', ');
}

/**
 * Applies the deprecated aliases (`unit` → `unitSize`, `routing` →
 * `edgeRouting`), emitting a warning when they are used.
 */
export function normalizeLayoutOptions(
  options: AdacLayoutOptions | undefined,
  warn: Warn = () => {},
  defaults?: LayoutDefaults
): NormalizedLayoutOptions {
  const declared = options ?? {};
  const { merged: o, provenance } = applyLayoutDefaults(declared, defaults);

  if (o.unit !== undefined) {
    warn(deprecatedLayoutOptionWarning('unit'));
  }
  if (o.routing !== undefined) {
    warn(deprecatedLayoutOptionWarning('routing'));
  }

  const unitSize = o.unitSize ?? o.unit ?? DEFAULT_UNIT_SIZE;
  const edgeRouting = o.edgeRouting ?? o.routing;
  const theme: AdacTheme = o.theme ?? 'default';
  const isDottedTheme = theme === 'dotted';
  const containerStyle: AdacContainerStyle =
    o.containerStyle ?? (isDottedTheme ? 'pill' : 'corner-icon');
  const labelSize: number | undefined =
    o.labelSize ?? (isDottedTheme ? undefined : 12);
  const iconSize = resolveIconSize(o.iconSize);
  const equalContainerHeights = o.equalContainerHeights ?? !isDottedTheme;

  const palette: AdacPalette | undefined = !isDottedTheme
    ? {
        ...DEFAULT_PALETTE,
        ...o.palette,
        ...(o.palette?.container
          ? { container: { ...o.palette.container } }
          : {}),
      }
    : o.palette
      ? {
          ...o.palette,
          ...(o.palette.container
            ? { container: { ...o.palette.container } }
            : {}),
        }
      : undefined;

  let containerPadding = resolvePadding(o.containerPadding, unitSize);
  if (
    provenance.containerPadding === 'default' &&
    containerPadding?.top !== undefined
  ) {
    containerPadding = {
      ...containerPadding,
      top:
        containerStyle === 'corner-icon'
          ? COMPACT_DEFAULT_TOP_PADDING
          : Math.max(containerPadding.top, MIN_DEFAULT_TOP_PADDING),
    };
  }

  return {
    engine: o.engine,
    unitSize,
    direction: o.direction ?? 'LR',
    provenance,
    gap: resolveGap(o.gap, unitSize),
    containerPadding,
    align: o.align,
    justify: o.justify,
    edgeSpacing:
      o.edgeSpacing !== undefined
        ? resolveUnit(o.edgeSpacing, unitSize)
        : undefined,
    edgeRouting,
    background: o.background ?? false,
    edgeLabels: o.edgeLabels ?? true,
    labelMaxChars: o.labelMaxChars,
    theme,
    palette,
    containerStyle,
    labelSize,
    iconSize,
    equalContainerHeights,
  };
}

// ── Per-element resolution ──────────────────────────────────────────────────

/** Layout state that flows from a container down to its children. */
export interface InheritedLayout {
  direction: AdacLayoutDirection;
  gap: PartialGap;
  align?: AdacLayoutAlign;
  justify?: AdacLayoutJustify;
  /**
   * True when this element, or its nearest layout-declaring ancestor,
   * declared how children are arranged. Only then are children placed by
   * the declared arrangement; otherwise the engine's own flow is kept.
   */
  arranged: boolean;
}

export function rootInheritedLayout(
  global: NormalizedLayoutOptions
): InheritedLayout {
  return {
    direction: global.direction,
    gap: { ...(global.gap ?? {}) },
    align: global.align,
    justify: global.justify,
    arranged: false,
  };
}

/** Properties that declare an arrangement of the element's children. */
const ARRANGEMENT_KEYS: (keyof AdacElementLayout)[] = [
  'direction',
  'wrap',
  'itemsPerLine',
  'maxItemsPerLine',
  'align',
  'justify',
];

export function declaresArrangement(
  layout: AdacElementLayout | undefined
): boolean {
  return !!layout && ARRANGEMENT_KEYS.some((k) => layout[k] !== undefined);
}

/**
 * Global → nearest layout-declaring ancestor → element's own properties.
 */
export function inheritLayout(
  parent: InheritedLayout,
  own: AdacElementLayout | undefined,
  unitSize: number
): InheritedLayout {
  if (!own) return parent;
  const ownGap = resolveGap(own.gap, unitSize);
  return {
    direction: own.direction ?? parent.direction,
    gap: { ...parent.gap, ...(ownGap ?? {}) },
    align: own.align ?? parent.align,
    justify: own.justify ?? parent.justify,
    arranged: parent.arranged || declaresArrangement(own),
  };
}

export interface LineLimit {
  kind: 'exact' | 'max';
  count: number;
}

/** Local (non-inherited) child-packing properties of one element. */
export function lineLimitOf(
  layout: AdacElementLayout | undefined
): LineLimit | undefined {
  if (!layout) return undefined;
  if (layout.wrap === false) return undefined;
  // the schema requires a whole number >= 1, but validation is optional;
  // anything else is ignored rather than allowed to stall line packing
  const usable = (n: number | undefined): n is number =>
    typeof n === 'number' && Number.isFinite(n) && n >= 1;
  if (usable(layout.itemsPerLine))
    return { kind: 'exact', count: Math.floor(layout.itemsPerLine) };
  if (usable(layout.maxItemsPerLine))
    return { kind: 'max', count: Math.floor(layout.maxItemsPerLine) };
  return undefined;
}

// ── Direction helpers ───────────────────────────────────────────────────────

export type Axis = 'horizontal' | 'vertical';

export function axisOf(direction: AdacLayoutDirection): Axis {
  return direction === 'LR' || direction === 'RL' ? 'horizontal' : 'vertical';
}

export function isReversed(direction: AdacLayoutDirection): boolean {
  return direction === 'RL' || direction === 'BT';
}

export function crossAxis(axis: Axis): Axis {
  return axis === 'horizontal' ? 'vertical' : 'horizontal';
}

const ELK_DIRECTION: Record<AdacLayoutDirection, string> = {
  LR: 'RIGHT',
  RL: 'LEFT',
  TB: 'DOWN',
  BT: 'UP',
};

export function directionToElk(direction: AdacLayoutDirection): string {
  return ELK_DIRECTION[direction];
}

const ELK_SIDE: Record<Exclude<AdacConnectionSide, 'auto'>, string> = {
  left: 'WEST',
  right: 'EAST',
  top: 'NORTH',
  bottom: 'SOUTH',
};

/** `undefined` for `auto`: the engine picks the port side. */
export function sideToElk(
  side: AdacConnectionSide | undefined
): string | undefined {
  if (!side || side === 'auto') return undefined;
  return ELK_SIDE[side];
}

// ── Ordering, position, packing ─────────────────────────────────────────────

export interface Placement {
  order?: number;
  position?: AdacLayoutPosition;
}

/** Splits `top-left` into its vertical/horizontal components. */
export function positionComponents(position: AdacLayoutPosition): {
  horizontal: 'start' | 'center' | 'end';
  vertical: 'start' | 'center' | 'end';
} {
  if (position === 'center')
    return { horizontal: 'center', vertical: 'center' };
  const [v, h] = position.split('-') as [string, string];
  const pick = (x: string, lo: string, hi: string) =>
    x === lo ? 'start' : x === hi ? 'end' : 'center';
  return {
    vertical: pick(v, 'top', 'bottom'),
    horizontal: pick(h, 'left', 'right'),
  };
}

/**
 * Deterministic sibling order: explicit `order` first (ascending), then
 * declaration index. Elements without `order` follow the ordered ones.
 */
export function sortByOrder<T>(
  items: T[],
  placementOf: (item: T) => Placement
): T[] {
  return items
    .map((item, index) => ({ item, index, order: placementOf(item).order }))
    .sort((a, b) => {
      const oa = a.order ?? Number.POSITIVE_INFINITY;
      const ob = b.order ?? Number.POSITIVE_INFINITY;
      if (oa !== ob) return oa < ob ? -1 : 1;
      return a.index - b.index;
    })
    .map((x) => x.item);
}

/**
 * Moves elements whose `position` asks for the start (`left` / `top`) or the
 * end (`right` / `bottom`) of `axis` to that side of the sequence. Everything
 * else keeps its relative order in the middle. Positions are screen regions,
 * so call this on the *visual* sequence (after any RL / BT reversal).
 */
export function partitionByPosition<T>(
  items: T[],
  placementOf: (item: T) => Placement,
  axis: Axis
): T[] {
  const bucket = (item: T): number => {
    const position = placementOf(item).position;
    if (!position) return 1;
    const side = positionComponents(position)[axis];
    return side === 'start' ? 0 : side === 'end' ? 2 : 1;
  };
  return items
    .map((item, index) => ({ item, index, b: bucket(item) }))
    .sort((x, y) => x.b - y.b || x.index - y.index)
    .map((x) => x.item);
}

/**
 * `FIRST`/`LAST` when `position` pins the element to the start or end of the
 * flow axis (e.g. `top-*` in a top-to-bottom diagram).
 */
export function layerConstraintFor(
  position: AdacLayoutPosition | undefined,
  flow: AdacLayoutDirection
): 'FIRST' | 'LAST' | undefined {
  if (!position) return undefined;
  const parts = positionComponents(position);
  const side = parts[axisOf(flow)];
  if (side === 'center') return undefined;
  const atStart = side === 'start';
  // Layers run left→right / top→bottom unless the flow is reversed.
  const first = isReversed(flow) ? !atStart : atStart;
  return first ? 'FIRST' : 'LAST';
}

/**
 * Splits items into lines. `exact` fills each line to `count`; `max` uses the
 * fewest lines that respect `count` and balances them (5 items, max 4 → 3+2).
 */
export function chunkIntoLines<T>(items: T[], limit?: LineLimit): T[][] {
  if (!limit || items.length === 0 || !(limit.count >= 1))
    return items.length ? [items] : [];
  const lineCount = Math.ceil(items.length / limit.count);
  const lines: T[][] = [];
  if (limit.kind === 'exact') {
    for (let i = 0; i < items.length; i += limit.count) {
      lines.push(items.slice(i, i + limit.count));
    }
    return lines;
  }
  // balanced: line lengths differ by at most one (10 items, 3 lines → 4+3+3)
  const base = Math.floor(items.length / lineCount);
  const extra = items.length % lineCount;
  let start = 0;
  for (let i = 0; i < lineCount; i++) {
    const len = base + (i < extra ? 1 : 0);
    lines.push(items.slice(start, start + len));
    start += len;
  }
  return lines;
}

// ── Padding ─────────────────────────────────────────────────────────────────

export interface Box {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export function mergePadding(
  base: Box,
  ...overrides: (PartialBox | undefined)[]
): Box {
  return overrides.reduce<Box>((acc, o) => ({ ...acc, ...(o ?? {}) }), base);
}

export function formatElkPadding(box: Box): string {
  return `[top=${box.top},left=${box.left},bottom=${box.bottom},right=${box.right}]`;
}
