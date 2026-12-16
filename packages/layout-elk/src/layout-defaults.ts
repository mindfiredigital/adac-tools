import type {
  AdacLayoutOptions,
  AdacPalette,
  AdacTheme,
} from '@mindfiredigital/adac-validator';
import type { Box, LayoutDefaults } from './layout-properties.js';

export const DEFAULT_LAYOUT_ENGINE = 'elk';
export const DEFAULT_PROFILE = 'v1';
export const DEFAULT_DIRECTION = 'LR';
export const DEFAULT_THEME = 'default';
export const DEFAULT_BACKGROUND = false;
export const DEFAULT_EDGE_LABELS = true;
export const DEFAULT_LABEL_SIZE = 12;

export const THEME_DEFAULTS = {
  default: {
    containerStyle: 'corner-icon',
    labelSize: DEFAULT_LABEL_SIZE,
    equalContainerHeights: true,
  },
  dotted: {
    containerStyle: 'pill',
    labelSize: undefined,
    equalContainerHeights: false,
  },
} satisfies Record<AdacTheme, AdacLayoutOptions>;

export const DEFAULT_UNIT_SIZE = 100;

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
    direction: DEFAULT_DIRECTION,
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

/**
 * Compact top strip padding used when `containerStyle === 'corner-icon'`
 * unless `containerPadding` is explicitly declared by the author.
 */
export const COMPACT_DEFAULT_TOP_PADDING = 36;

/** Default palette applied when `theme === 'default'` (overridden by `palette`). */
export const DEFAULT_PALETTE = {
  canvas: '#FFFFFF',
  edge: '#232F3E',
  text: '#232F3E',
} satisfies AdacPalette;

/** SVG fallbacks used when graph properties are absent. */
export const SVG_DEFAULTS = {
  dottedCanvas: '#EEF2F7',
  vpcBorder: '#8C4FFF',
  labelMaxChars: 16,
  dottedLabelSize: 11,
  containerPadding: 40,
  pillTopPadding: 44,
  nodeGapX: 140,
  nodeGapY: 120,
};

/** Builder default for container padding (labels sit in the top band). */
export const DEFAULT_CONTAINER_BOX: Box = {
  top: MIN_DEFAULT_TOP_PADDING,
  right: 40,
  bottom: 40,
  left: 40,
};

/** Compact container padding when `containerStyle === 'corner-icon'`. */
export const COMPACT_CONTAINER_BOX: Box = {
  ...DEFAULT_CONTAINER_BOX,
  top: COMPACT_DEFAULT_TOP_PADDING,
};
