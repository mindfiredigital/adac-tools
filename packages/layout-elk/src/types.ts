// These types are self-contained on purpose. Extending the types of 'elkjs'
// would make every published declaration file import 'elkjs', whose own typings
// do not compile under 'skipLibCheck: false'. They stay assignable to the ELK
// graph types, so a graph is passed to the layout engine unchanged.

import type {
  AdacBorderStyle,
  AdacConnectionLineStyle,
  AdacContainerStyle,
  AdacPalette,
  AdacTheme,
} from '@mindfiredigital/adac-validator';

export interface ElkPoint {
  x: number;
  y: number;
}

export interface ElkPort {
  id: string;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  labels?: { text: string }[];
  layoutOptions?: Record<string, string>;
}

export interface ElkNode {
  id: string;
  width?: number;
  height?: number;
  labels?: { text: string }[];
  children?: ElkNode[];
  ports?: ElkPort[];
  edges?: ElkEdge[];
  layoutOptions?: Record<string, string>;
  x?: number;
  y?: number;
  // Visual properties used by renderer
  properties?: {
    adaptiveFlow?: boolean;
    preserveOrder?: boolean;
    type?: string;
    iconPath?: string;
    description?: string;
    cssClass?: string;
    nodeRole?: string;
    title?: string;
    insight_tags?: string[];
    /** Resolved `visual.style.background` (falls back to the global default). */
    background?: boolean;
    /** Resolved most characters on one line of the label. */
    labelMaxChars?: number;
    /** Declared `maxSize` in pixels; ELK cannot enforce it, so it is checked after layout. */
    maxSize?: { width?: number; height?: number };
    /** Minimum width required to display a container's own header label without clipping. */
    contentMinWidth?: number;
    /** True when the author explicitly set `size` or `minSize` on this node. */
    explicitSize?: boolean;
    /** Child arrangement that is realised after layout (align / justify). */
    arrangement?: ElkArrangement;
    /**
     * The children are stacked along this axis inside a single ELK layer,
     * where ELK does not honour their declared order; post-layout restores it.
     */
    stackAxis?: 'horizontal' | 'vertical';
    /**
     * Connections between items of one arranged container that must not take
     * part in layering (it would stagger wrapped lines). They are routed after
     * layout and moved into `edges`.
     */
    deferredEdges?: ElkEdge[];
    isStacked?: boolean;
    direction?: string;
    contents?: string[];
    /** Resolved theme (`'default' | 'dotted'`), set on root node. */
    theme?: AdacTheme;
    /** Resolved color palette (theme defaults -> declared palette), set on root node. */
    palette?: AdacPalette;
    /** Resolved container header style (`'pill' | 'corner-icon'`), on root or container node. */
    containerStyle?: AdacContainerStyle;
    /** Resolved label font size in pixels. */
    labelSize?: number;
    /** Resolved global node icon dimensions in pixels, set on root node. */
    iconSize?: { width: number; height: number };
    /** Match heights of sibling containers in a horizontal row. */
    equalContainerHeights?: boolean;
    /** Declared gap (in px) along stackAxis for stacked siblings restored by post-layout. */
    stackGap?: number;
    /** Declared horizontal gap (in px) for this container or root; compaction preserves at least this gap. */
    declaredGapX?: number;
    /** Declared vertical gap (in px) for this container or root; compaction preserves at least this gap. */
    declaredGapY?: number;
    /** Effective flow axis ('horizontal' | 'vertical') for root container equalization. */
    mainAxis?: 'horizontal' | 'vertical';
    /** True when declarative layout already reversed children into visual RL/BT order. */
    reversedByDeclarative?: boolean;
    /** Diagram title (`adac.metadata?.name`), set on root node. */
    diagramTitle?: string;
    /** Per-element `visual.style.fill` override. */
    fill?: string;
    /** Per-element `visual.style.border` override. */
    border?: string;
    /** Per-element `visual.style.borderless` override. */
    borderless?: boolean;
    /** Per-element `visual.style.borderStyle` override. */
    borderStyle?: AdacBorderStyle;
    /** Per-element `visual.style.showIcon` override. */
    showIcon?: boolean;
    /** Per-element `visual.style.textColor` override. */
    textColor?: string;
  };
}

/** Post-layout child arrangement of a container (see post-layout.ts). */
export interface ElkArrangement {
  mainAxis: 'horizontal' | 'vertical';
  align?: 'start' | 'center' | 'end';
  justify?: 'start' | 'center' | 'end' | 'space-between' | 'space-around';
  padding: { top: number; right: number; bottom: number; left: number };
  /** Align against the extent of the items themselves, not the container's inner box. */
  fitToItems?: boolean;
}

export interface ElkEdge {
  id: string;
  sources: string[];
  targets: string[];
  container?: string;
  labels?: { text: string }[];
  sections?: ElkEdgeSection[];
  junctionPoints?: ElkPoint[];
  layoutOptions?: Record<string, string>;
  properties?: {
    /** Invisible edge that only exists to steer the layout; never rendered. */
    layoutOnly?: boolean;
    /** Label the private branch of a shared fan route. */
    labelBranch?: 'source' | 'target';
    /**
     * Top / bottom side an end of the edge must meet. ELK would rearrange the
     * whole node around a port, so post-layout re-attaches the end instead.
     */
    sideHintSource?: 'N' | 'S';
    sideHintTarget?: 'N' | 'S';
    /** Draw arrowheads on both ends. */
    bidirectional?: boolean;
    /** Per-connection routing override. */
    routing?: 'orthogonal' | 'polyline' | 'splines' | 'straight';
    /** Connection line style (`'solid' | 'dashed'`). */
    style?: AdacConnectionLineStyle;
    /** Connection stroke/arrow color. */
    color?: string;
    /** Convenience flag when `style === 'dashed'`. */
    dashed?: boolean;
    /** Custom legend group label for clean theme. */
    legendLabel?: string;
  };
}

export interface ElkEdgeSection {
  id: string;
  startPoint: { x: number; y: number };
  endPoint: { x: number; y: number };
  bendPoints?: { x: number; y: number }[];
}

export interface LayoutNodeData {
  width: number;
  height: number;
  parent?: string;
  [key: string]: unknown;
}

export interface LayoutEdgeData {
  label?: string;
  [key: string]: unknown;
}

export interface LayoutNodePosition {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LayoutEdgePath {
  points: { x: number; y: number }[];
}

export interface LayoutBounds {
  width: number;
  height: number;
}

export interface LayoutResult {
  nodes: Record<string, LayoutNodePosition>;
  edges: Record<string, LayoutEdgePath>;
  bounds: LayoutBounds;
}

export interface LayoutOptions {
  rankdir?: 'TB' | 'LR';
  nodesep?: number;
  ranksep?: number;
  marginx?: number;
  marginy?: number;
  edgeMargin?: number;
  maxIterations?: number;
  nodePlacementStrategy?: string;
}

export interface LayoutEngine {
  addNode(id: string, data: LayoutNodeData): void;
  addEdge(from: string, to: string, data?: LayoutEdgeData): void;
  layout(): LayoutResult | Promise<LayoutResult>;
}
