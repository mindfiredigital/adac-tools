import { describe, it, expect } from 'vitest';
import {
  applyLayoutPostProcessing,
  spreadAlongSide,
} from '../src/post-layout.js';
import { LAYOUT_LINE_TYPE } from '../src/declarative-layout.js';
import type { ElkNode } from '../src/types.js';

/**
 * A laid-out graph (as returned by ELK): an icon node `a` inside a container
 * with a 60px title band, linked side to side to an icon node `b` beside it.
 * ELK attaches the edge at the middle of both boxes (y + 45).
 */
function graph(aY: number, bY: number): ElkNode {
  return {
    id: 'root',
    x: 0,
    y: 0,
    width: 700,
    height: 400,
    children: [
      {
        id: 'vpc',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        layoutOptions: { 'elk.padding': '[top=60,left=20,bottom=20,right=20]' },
        properties: { type: 'container' },
        children: [
          {
            id: 'a',
            x: 20,
            y: aY,
            width: 52,
            height: 90,
            properties: { type: 'service' },
          },
        ],
      },
      {
        id: 'b',
        x: 500,
        y: bY,
        width: 52,
        height: 90,
        properties: { type: 'service' },
      },
    ],
    edges: [
      {
        id: 'e',
        sources: ['a'],
        targets: ['b'],
        sections: [
          {
            id: 's',
            startPoint: { x: 72, y: aY + 45 },
            endPoint: { x: 500, y: bY + 45 },
          },
        ],
      },
    ],
  };
}

const child = (g: ElkNode, id: string) =>
  g.children![0].children!.find((c) => c.id === id)!;
const pointsOf = (g: ElkNode) => {
  const s = g.edges![0].sections![0];
  return [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
};

describe('straightening links between icon nodes', () => {
  it('keeps the edge attached when the node moves further than half its height', () => {
    // b's icon is 50px below a's: a moves down 50px, past ELK's end point
    const g = graph(100, 150);
    g.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(g);
    const a = child(g, 'a');
    expect(a.y).toBe(150);
    const pts = pointsOf(g);
    expect(pts).toHaveLength(2);
    // starts on a's right side, at its icon, and runs straight to b's icon
    expect(pts[0]).toEqual({ x: 72, y: 150 + 31 });
    expect(pts[1]).toEqual({ x: 500, y: 150 + 31 });
  });

  it("never moves a node into its container's title band", () => {
    // b's icon is 50px above a's: a would have to move up to y=20
    const g = graph(70, 20);
    applyLayoutPostProcessing(g);
    const a = child(g, 'a');
    expect(a.y).toBe(70);
    // the edge still starts on a, at its icon
    const start = pointsOf(g)[0];
    expect(start.x).toBe(72);
    expect(start.y).toBeGreaterThanOrEqual(70 + 5);
    expect(start.y).toBeLessThanOrEqual(70 + 57);
  });
});

describe('straightening and a declared align', () => {
  // a row aligned to its bottom edge: a (80px) and b (120px) joined side to
  // side; moving one of them to line up the icons would undo the alignment
  const row = (align?: 'end'): ElkNode => ({
    id: 'root',
    x: 0,
    y: 0,
    width: 600,
    height: 400,
    children: [
      {
        id: 'row',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        layoutOptions: { 'elk.padding': '[top=20,left=20,bottom=20,right=20]' },
        properties: {
          type: 'container',
          arrangement: {
            mainAxis: 'horizontal',
            align,
            padding: { top: 20, right: 20, bottom: 20, left: 20 },
          },
        } as never,
        children: [
          {
            id: 'a',
            x: 20,
            y: 20,
            width: 52,
            height: 80,
            properties: { type: 'service' },
          },
          {
            id: 'b',
            x: 200,
            y: 20,
            width: 52,
            height: 120,
            properties: { type: 'service' },
          },
        ],
        edges: [
          {
            id: 'e',
            sources: ['a'],
            targets: ['b'],
            container: 'row',
            sections: [
              {
                id: 's',
                startPoint: { x: 72, y: 50 },
                endPoint: { x: 200, y: 50 },
              },
            ],
          },
        ],
      },
    ],
  });
  const bottoms = (g: ElkNode) =>
    g.children![0].children!.map((n) => n.y! + n.height!);

  it('keeps the bottoms aligned for align: end', () => {
    const g = row('end');
    applyLayoutPostProcessing(g);
    expect(bottoms(g)).toEqual([140, 140]);
  });

  // the same two items placed directly on the root, which declares the align
  const onRoot = (align?: 'end'): ElkNode => ({
    id: 'root',
    x: 0,
    y: 0,
    width: 600,
    height: 400,
    properties: {
      type: 'container',
      arrangement: {
        mainAxis: 'horizontal',
        align,
        padding: { top: 20, right: 20, bottom: 20, left: 20 },
      },
    } as never,
    children: [
      {
        id: 'a',
        x: 20,
        y: 60,
        width: 52,
        height: 80,
        properties: { type: 'service' },
      },
      {
        id: 'b',
        x: 200,
        y: 20,
        width: 52,
        height: 120,
        properties: { type: 'service' },
      },
    ],
    edges: [
      {
        id: 'e',
        sources: ['a'],
        targets: ['b'],
        container: 'root',
        sections: [
          {
            id: 's',
            startPoint: { x: 72, y: 91 },
            endPoint: { x: 200, y: 51 },
          },
        ],
      },
    ],
  });

  it('keeps the align declared on the root', () => {
    const g = onRoot('end');
    applyLayoutPostProcessing(g);
    // both sit on the root's inner bottom (400 - 20 padding)
    expect(g.children!.map((n) => n.y! + n.height!)).toEqual([380, 380]);
  });

  it('still lets top-level items meet their partners when the root declares no align', () => {
    const g = onRoot();
    applyLayoutPostProcessing(g);
    // the icons (31px below each box top) now line up, so the link is flat
    const [a, b] = g.children!;
    expect(a.y! + 31).toBeCloseTo(b.y! + 31, 1);
  });

  it('keeps the bottoms aligned when wrapping groups the items into lines', () => {
    const g = row('end');
    const container = g.children![0];
    const [a, b] = container.children!;
    // the same two items, now inside one synthetic layout-line group
    container.children = [
      {
        id: 'line-0',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        properties: { type: LAYOUT_LINE_TYPE },
        children: [a, b],
      },
    ];
    applyLayoutPostProcessing(g);
    const line = container.children![0];
    // arrange() aligned them; straightening must not move either back
    // a lone line aligns to the container's inner bottom (300 - 20)
    expect(line.children!.map((n) => n.y! + n.height!)).toEqual([280, 280]);
  });

  it('keeps the spacing of a vertical stack that declares a justify', () => {
    // two 50px items spaced to the ends of a 150px column (inner box 20..130):
    // a sits at y=20 and b at y=80; meeting b's icon would move a down by 60
    const g: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 600,
      height: 400,
      children: [
        {
          id: 'col',
          x: 0,
          y: 0,
          width: 400,
          height: 150,
          layoutOptions: {
            'elk.padding': '[top=20,left=20,bottom=20,right=20]',
          },
          properties: {
            type: 'container',
            arrangement: {
              mainAxis: 'vertical',
              justify: 'space-between',
              padding: { top: 20, right: 20, bottom: 20, left: 20 },
            },
          } as never,
          children: [
            {
              id: 'a',
              x: 20,
              y: 20,
              width: 52,
              height: 50,
              properties: { type: 'service' },
            },
            {
              id: 'b',
              x: 200,
              y: 20,
              width: 52,
              height: 50,
              properties: { type: 'service' },
            },
          ],
          edges: [
            {
              id: 'e',
              sources: ['a'],
              targets: ['b'],
              container: 'col',
              sections: [
                {
                  id: 's',
                  startPoint: { x: 72, y: 45 },
                  endPoint: { x: 200, y: 45 },
                },
              ],
            },
          ],
        },
      ],
    };
    applyLayoutPostProcessing(g);
    const [a, b] = g.children![0].children!;
    expect([a.y, b.y]).toEqual([20, 80]);
  });
});

describe('top-level nodes under a global align', () => {
  it('keeps the bottoms aligned instead of moving a node to meet its partner', () => {
    // the root declares layoutOptions.align: end; a (80px) and b (120px) are
    // joined side to side, and moving a up to meet b's icon would undo the align
    const g: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 600,
      height: 400,
      properties: {
        type: 'container',
        arrangement: {
          mainAxis: 'horizontal',
          align: 'end',
          padding: { top: 0, right: 0, bottom: 0, left: 0 },
          fitToItems: true,
        },
      } as never,
      children: [
        {
          id: 'a',
          x: 20,
          y: 60,
          width: 52,
          height: 80,
          properties: { type: 'service' },
        },
        {
          id: 'b',
          x: 200,
          y: 20,
          width: 52,
          height: 120,
          properties: { type: 'service' },
        },
      ],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          container: 'root',
          sections: [
            {
              id: 's',
              startPoint: { x: 72, y: 100 },
              endPoint: { x: 200, y: 80 },
            },
          ],
        },
      ],
    };
    applyLayoutPostProcessing(g);
    const [a, b] = g.children!;
    expect(a.y! + a.height!).toBe(b.y! + b.height!);
  });
});

describe('re-attaching edge ends to the icon', () => {
  // ELK leaves a collinear point at the end of each run; moving only the end
  // and the corner beside it used to leave a diagonal segment behind
  const graphWithCollinearRuns = (): ElkNode => ({
    id: 'root',
    x: 0,
    y: 0,
    width: 700,
    height: 500,
    children: [
      {
        id: 'wrap',
        x: 0,
        y: 0,
        width: 700,
        height: 500,
        properties: { type: 'container' },
        children: [
          {
            id: 'a',
            x: 20,
            y: 100,
            width: 52,
            height: 90,
            properties: { type: 'service' },
          },
          {
            id: 'b',
            x: 500,
            y: 300,
            width: 52,
            height: 90,
            properties: { type: 'service' },
          },
        ],
      },
    ],
    edges: [
      {
        id: 'e',
        sources: ['a'],
        targets: ['b'],
        sections: [
          {
            id: 's',
            startPoint: { x: 72, y: 145 },
            bendPoints: [
              { x: 150, y: 145 },
              { x: 300, y: 145 },
              { x: 300, y: 345 },
              { x: 400, y: 345 },
            ],
            endPoint: { x: 500, y: 345 },
          },
        ],
      },
    ],
  });

  it('keeps every segment horizontal or vertical', () => {
    const g = graphWithCollinearRuns();
    applyLayoutPostProcessing(g);
    const s = g.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    pts.slice(1).forEach((p, i) => {
      const q = pts[i];
      expect(Math.abs(p.x - q.x) < 0.5 || Math.abs(p.y - q.y) < 0.5).toBe(true);
    });
    // both ends meet the icon (31px below the top of the box), not the box middle
    expect(pts[0]).toEqual({ x: 72, y: 100 + 31 });
    expect(pts[pts.length - 1]).toEqual({ x: 500, y: 300 + 31 });
  });
});

describe('keeping routes out of unrelated containers', () => {
  const graphWithObstacle = (): ElkNode => ({
    id: 'root',
    x: 0,
    y: 0,
    width: 800,
    height: 500,
    children: [
      {
        id: 'wrap',
        x: 0,
        y: 0,
        width: 800,
        height: 500,
        properties: { type: 'container' },
        children: [
          {
            id: 'a',
            x: 20,
            y: 100,
            width: 52,
            height: 90,
            properties: { type: 'service' },
          },
          {
            id: 'b',
            x: 600,
            y: 300,
            width: 52,
            height: 90,
            properties: { type: 'service' },
          },
          {
            id: 'other',
            x: 250,
            y: 180,
            width: 100,
            height: 140,
            properties: { type: 'container' },
            children: [],
          },
        ],
      },
    ],
    edges: [
      {
        id: 'e',
        sources: ['a'],
        targets: ['b'],
        sections: [
          {
            id: 's',
            startPoint: { x: 72, y: 131 },
            bendPoints: [
              { x: 300, y: 131 },
              { x: 300, y: 331 },
            ],
            endPoint: { x: 600, y: 331 },
          },
        ],
      },
    ],
  });

  it('moves the vertical run of a Z clear of a container it would cross', () => {
    const root = graphWithObstacle();
    applyLayoutPostProcessing(root);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    pts.slice(1).forEach((p, i) => {
      const q = pts[i];
      expect(Math.abs(p.x - q.x) < 0.5 || Math.abs(p.y - q.y) < 0.5).toBe(true);
    });
    const x = s.bendPoints![0].x;
    expect(x <= 250 - 8 || x >= 350 + 8).toBe(true);
  });

  it('leaves a route that crosses nothing alone', () => {
    const root = graphWithObstacle();
    const wrap = root.children![0];
    wrap.children = wrap.children!.filter((c) => c.id !== 'other');
    applyLayoutPostProcessing(root);
    expect(root.edges![0].sections![0].bendPoints![0].x).toBe(300);
  });
});

describe('a container that is trimmed', () => {
  // a row that arranges one 90px item, left 300px tall by ELK; trimming
  // shrinks it to 130px
  const trimmedRow = (maxSize?: { height: number }): ElkNode => ({
    id: 'root',
    x: 0,
    y: 0,
    width: 600,
    height: 600,
    children: [
      {
        id: 'row',
        x: 0,
        y: 0,
        width: 400,
        height: 300,
        properties: {
          type: 'container',
          arrangement: {
            mainAxis: 'horizontal',
            align: 'start',
            padding: { top: 20, right: 20, bottom: 20, left: 20 },
          },
          maxSize,
        } as never,
        children: [
          {
            id: 'a',
            x: 20,
            y: 20,
            width: 52,
            height: 90,
            properties: { type: 'service' },
          },
        ],
      },
      {
        id: 'b',
        x: 174,
        y: 400,
        width: 52,
        height: 90,
        properties: { type: 'service' },
      },
    ],
    edges: [
      {
        id: 'e',
        sources: ['row'],
        targets: ['b'],
        sections: [
          {
            id: 's',
            startPoint: { x: 200, y: 300 },
            endPoint: { x: 200, y: 400 },
          },
        ],
      },
    ],
  });

  it('carries the edge leaving its bottom to the new border', () => {
    const root = trimmedRow();
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    expect(root.children![0].height).toBe(130);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    expect(s.startPoint.y).toBe(130);
    // the other end stays on b
    expect(s.endPoint.y).toBeGreaterThanOrEqual(400);
    expect(s.endPoint.y).toBeLessThanOrEqual(400 + 90);
    pts.slice(1).forEach((p, i) => {
      const q = pts[i];
      expect(Math.abs(p.x - q.x) < 0.5 || Math.abs(p.y - q.y) < 0.5).toBe(true);
    });
  });

  it('checks maxSize against the trimmed size', () => {
    // 300px before trimming, 130px after: within a 200px maximum
    const root = trimmedRow({ height: 200 });
    expect(applyLayoutPostProcessing(root)).toEqual([]);
  });

  it('still warns when the trimmed size exceeds maxSize', () => {
    const root = trimmedRow({ height: 100 });
    expect(applyLayoutPostProcessing(root)).toEqual([
      expect.stringContaining('"row" is 130px tall'),
    ]);
  });
});

describe('a node standing on its own at the top level', () => {
  it('moves the whole way to line up with the node it links to', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 700,
      height: 500,
      children: [
        {
          id: 'a',
          x: 20,
          y: 100,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
        {
          id: 'b',
          x: 500,
          y: 300,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
      ],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          sections: [
            {
              id: 's',
              startPoint: { x: 72, y: 131 },
              bendPoints: [
                { x: 300, y: 131 },
                { x: 300, y: 331 },
              ],
              endPoint: { x: 500, y: 331 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    expect(root.children![0].y).toBe(300);
    const s = root.edges![0].sections![0];
    expect(s.startPoint.y).toBe(s.endPoint.y);
  });
});

describe('a route that has to cross a container', () => {
  it('bends in the gap nearest its target, not inside the container', () => {
    // `wall` spans the whole height between a and b, so the horizontal runs
    // cannot avoid it; the vertical run must still fall outside it
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 900,
      height: 500,
      children: [
        {
          id: 'wrap',
          x: 0,
          y: 0,
          width: 900,
          height: 500,
          properties: { type: 'container' },
          children: [
            {
              id: 'a',
              x: 20,
              y: 300,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
            {
              id: 'b',
              x: 800,
              y: 100,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
            {
              id: 'wall',
              x: 200,
              y: 20,
              width: 300,
              height: 460,
              properties: { type: 'container' },
              children: [],
            },
          ],
        },
      ],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          sections: [
            {
              id: 's',
              startPoint: { x: 72, y: 331 },
              bendPoints: [
                { x: 300, y: 331 },
                { x: 300, y: 131 },
              ],
              endPoint: { x: 800, y: 131 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const x = root.edges![0].sections![0].bendPoints![0].x;
    expect(x >= 500 + 8).toBe(true);
    expect(x).toBeLessThan(800);
  });
});

describe('an edge that runs back against the flow', () => {
  it('is routed around the containers between its ends', () => {
    const wall = { x: 200, y: 300, w: 300, h: 160 };
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 900,
      height: 700,
      properties: {
        deferredEdges: [{ id: 'back', sources: ['nat'], targets: ['third'] }],
      },
      children: [
        {
          id: 'third',
          x: 20,
          y: 40,
          width: 140,
          height: 140,
          properties: { type: 'container' },
          children: [],
        },
        {
          id: 'wall',
          x: wall.x,
          y: wall.y,
          width: wall.w,
          height: wall.h,
          properties: { type: 'container' },
          children: [],
        },
        {
          id: 'nat',
          x: 700,
          y: 330,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
      ],
    };
    applyLayoutPostProcessing(root);
    const edge = root.edges!.find((e) => e.id === 'back')!;
    const s = edge.sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    pts.slice(1).forEach((p, i) => {
      const q = pts[i];
      expect(Math.abs(p.x - q.x) < 0.5 || Math.abs(p.y - q.y) < 0.5).toBe(true);
      const crosses =
        Math.max(p.x, q.x) > wall.x &&
        Math.min(p.x, q.x) < wall.x + wall.w &&
        Math.max(p.y, q.y) > wall.y &&
        Math.min(p.y, q.y) < wall.y + wall.h;
      expect(crosses).toBe(false);
    });
    // leaves the node on its left side and enters the box from below
    expect(s.startPoint.x).toBeLessThanOrEqual(700 + 1);
    expect(s.endPoint.y).toBe(180);
  });
});

describe('an edge that asks for the top of a node', () => {
  it('leaves the top edge and joins the old route at its first corner', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 700,
      height: 500,
      children: [
        {
          id: 'wrap',
          x: 0,
          y: 0,
          width: 700,
          height: 500,
          properties: { type: 'container' },
          children: [
            {
              id: 'a',
              x: 20,
              y: 300,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
            {
              id: 'b',
              x: 600,
              y: 100,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
          ],
        },
      ],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          properties: { sideHintSource: 'N' },
          sections: [
            {
              id: 's',
              startPoint: { x: 72, y: 331 },
              bendPoints: [
                { x: 300, y: 331 },
                { x: 300, y: 131 },
              ],
              endPoint: { x: 600, y: 131 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    // the end sits on the icon at the top of the box, not inside the caption
    expect(s.startPoint.y).toBeGreaterThanOrEqual(300);
    expect(s.startPoint.y).toBeLessThan(320);
    pts.slice(1).forEach((p, i) => {
      const q = pts[i];
      expect(Math.abs(p.x - q.x) < 0.5 || Math.abs(p.y - q.y) < 0.5).toBe(true);
    });
    expect(pts[1].y).toBeLessThan(s.startPoint.y);
  });

  it('clears a foreign leaf obstacle along the top corridor instead of crossing it', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 800,
      height: 500,
      children: [
        {
          id: 'a',
          x: 100,
          y: 236,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
        {
          id: 'blocker',
          x: 350,
          y: 160,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
        {
          id: 'b',
          x: 650,
          y: 220,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
      ],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          properties: { sideHintSource: 'N' },
          sections: [
            {
              id: 's',
              startPoint: { x: 152, y: 267 },
              bendPoints: [
                { x: 380, y: 267 },
                { x: 380, y: 251 },
              ],
              endPoint: { x: 650, y: 251 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    // Horizontal run clears above blocker (y=160) rather than cutting through it
    expect(pts[1].y).toBeLessThanOrEqual(160 - 12);
    // Target leaf b on root aligns with the cleared corridor
    expect(root.children![2].y! + 31).toBeCloseTo(pts[1].y, 1);
  });
});

describe('aligning smaller root containers with taller neighbors', () => {
  it('shifts a smaller root container so its connected nodes align horizontally', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 900,
      height: 500,
      children: [
        {
          id: 'edge-layer',
          x: 40,
          y: 115,
          width: 250,
          height: 250,
          properties: { type: 'container' },
          children: [
            {
              id: 'waf',
              x: 150,
              y: 109,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
          ],
        },
        {
          id: 'vpc',
          x: 360,
          y: 40,
          width: 400,
          height: 400,
          properties: { type: 'container' },
          children: [
            {
              id: 'alb',
              x: 40,
              y: 196.5,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
          ],
        },
      ],
      edges: [
        {
          id: 'e',
          sources: ['waf'],
          targets: ['alb'],
          sections: [
            {
              id: 's',
              startPoint: { x: 242, y: 255 },
              bendPoints: [
                { x: 320, y: 255 },
                { x: 320, y: 267.5 },
              ],
              endPoint: { x: 400, y: 267.5 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    expect(root.children![0].y).toBeCloseTo(127.5, 1);
    const s = root.edges![0].sections![0];
    expect(s.startPoint.y).toBeCloseTo(s.endPoint.y, 1);
  });
});

describe('default-theme dynamic container sizing and iterative compaction', () => {
  it('equalizes sibling container heights and trims bloated main-axis gaps dynamically', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 1400,
      height: 500,
      properties: { theme: 'default', labelSize: 12 },
      children: [
        {
          id: 'vpc',
          x: 40,
          y: 40,
          width: 1100,
          height: 400,
          properties: {
            type: 'container',
            contentMinWidth: 80,
            arrangement: {
              mainAxis: 'horizontal',
              align: 'center',
              padding: { top: 55, right: 25, bottom: 25, left: 25 },
            },
          },
          children: [
            {
              id: 'sub-short',
              x: 25,
              y: 120,
              width: 280,
              height: 250,
              properties: {
                type: 'container',
                contentMinWidth: 150,
                arrangement: {
                  mainAxis: 'horizontal',
                  align: 'center',
                  padding: { top: 50, right: 25, bottom: 25, left: 25 },
                },
              },
              children: [
                {
                  id: 'alb',
                  x: 25,
                  y: 50,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
              ],
            },
            {
              id: 'sub-tall',
              x: 500,
              y: 55,
              width: 260,
              height: 300,
              properties: {
                type: 'container',
                contentMinWidth: 190,
                arrangement: {
                  mainAxis: 'vertical',
                  align: 'center',
                  padding: { top: 50, right: 25, bottom: 25, left: 25 },
                },
              },
              children: [
                {
                  id: 'db1',
                  x: 25,
                  y: 50,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
                {
                  id: 'db2',
                  x: 25,
                  y: 180,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
              ],
            },
          ],
        },
        {
          id: 's3',
          x: 1300,
          y: 100,
          width: 52,
          height: 90,
          properties: { type: 'service' },
        },
      ],
      edges: [
        {
          id: 'e-label',
          sources: ['sub-tall'],
          targets: ['s3'],
          labels: [{ text: 'via VPC endpoint' }],
          properties: { sideHintSource: 'N' },
          sections: [
            {
              id: 's0',
              startPoint: { x: 760, y: 120 },
              endPoint: { x: 1300, y: 131 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);
    const vpc = root.children![0];
    const subShort = vpc.children![0];
    const subTall = vpc.children![1];
    const s3 = root.children![1];

    // Sibling subnets dynamically match height without hardcoded minSize
    expect(subShort.height).toBeCloseTo(subTall.height!, 1);
    // Bloated subnet widths & inter-subnet gaps are compacted
    expect(subShort.width!).toBe(150);
    expect(subTall.width!).toBe(190);
    expect(subTall.x! - (subShort.x! + subShort.width!)).toBeLessThan(60);
    // Gap before s3 stays wide enough for the "via VPC endpoint" edge label
    expect(s3.x! - (vpc.x! + vpc.width!)).toBeGreaterThanOrEqual(110);
    expect(vpc.width!).toBeLessThan(500);
  });

  it('lets each inner container fit its own content height when equalContainerHeights is false', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 1400,
      height: 500,
      properties: {
        theme: 'default',
        equalContainerHeights: false,
        labelSize: 12,
      },
      children: [
        {
          id: 'vpc',
          x: 40,
          y: 40,
          width: 900,
          height: 400,
          properties: {
            type: 'container',
            contentMinWidth: 80,
            arrangement: {
              mainAxis: 'horizontal',
              align: 'center',
              padding: { top: 55, right: 25, bottom: 25, left: 25 },
            },
          },
          children: [
            {
              id: 'sub-short',
              x: 25,
              y: 120,
              width: 220,
              height: 250,
              properties: {
                type: 'container',
                contentMinWidth: 150,
                arrangement: {
                  mainAxis: 'horizontal',
                  align: 'center',
                  padding: { top: 50, right: 25, bottom: 25, left: 25 },
                },
              },
              children: [
                {
                  id: 'alb',
                  x: 25,
                  y: 50,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
              ],
            },
            {
              id: 'sub-tall',
              x: 350,
              y: 55,
              width: 240,
              height: 300,
              properties: {
                type: 'container',
                contentMinWidth: 190,
                arrangement: {
                  mainAxis: 'vertical',
                  align: 'center',
                  padding: { top: 50, right: 25, bottom: 25, left: 25 },
                },
              },
              children: [
                {
                  id: 'db1',
                  x: 25,
                  y: 50,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
                {
                  id: 'db2',
                  x: 25,
                  y: 180,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
              ],
            },
          ],
        },
      ],
      edges: [],
    };

    applyLayoutPostProcessing(root);
    const vpc = root.children![0];
    const subShort = vpc.children![0];
    const subTall = vpc.children![1];

    // Shorter subnet shrinks to its own content height (50 + 90 + 25 = 165)
    expect(subShort.height).toBe(165);
    expect(subTall.height).toBe(295);
    expect(subShort.width).toBe(150);
    expect(subTall.width).toBe(190);
  });

  it('keeps root containers at natural height while centering children inside stretched inner sibling containers', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 1200,
      height: 500,
      properties: { theme: 'default', labelSize: 12 },
      children: [
        {
          id: 'edge-layer',
          x: 40,
          y: 40,
          width: 240,
          height: 150,
          properties: { type: 'container' },
          children: [
            {
              id: 'cf',
              x: 30,
              y: 36,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
          ],
        },
        {
          id: 'vpc',
          x: 360,
          y: 40,
          width: 700,
          height: 400,
          properties: { type: 'container' },
          children: [
            {
              id: 'sub-short',
              x: 30,
              y: 36,
              width: 150,
              height: 156,
              properties: { type: 'container' },
              children: [
                {
                  id: 'alb',
                  x: 30,
                  y: 36,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
              ],
            },
            {
              id: 'sub-tall',
              x: 240,
              y: 36,
              width: 150,
              height: 320,
              properties: { type: 'container' },
              children: [
                {
                  id: 'db1',
                  x: 30,
                  y: 36,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
                {
                  id: 'db2',
                  x: 30,
                  y: 190,
                  width: 52,
                  height: 90,
                  properties: { type: 'service' },
                },
              ],
            },
          ],
        },
      ],
      edges: [],
    };

    applyLayoutPostProcessing(root);
    const edgeLayer = root.children![0];
    const vpc = root.children![1];
    const subShort = vpc.children![0];
    const subTall = vpc.children![1];
    const alb = subShort.children![0];

    expect(edgeLayer.height).toBe(150);
    expect(subShort.height).toBeCloseTo(subTall.height!, 1);
    // Child inside stretched inner container is centered vertically rather than pinned at top
    expect(alb.y!).toBeGreaterThan(80);
  });

  it('compacts non-arranged horizontal containers while keeping labeled edge clearance', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 1200,
      height: 400,
      properties: { theme: 'default', labelSize: 12 },
      children: [
        {
          id: 'app-subnet',
          x: 40,
          y: 40,
          width: 900,
          height: 180,
          properties: { type: 'container', contentMinWidth: 160 },
          children: [
            {
              id: 'api',
              x: 30,
              y: 40,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
            {
              id: 'queue',
              x: 350,
              y: 40,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
            {
              id: 'worker',
              x: 680,
              y: 40,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
          ],
        },
      ],
      edges: [
        {
          id: 'e1',
          sources: ['api'],
          targets: ['queue'],
          labels: [{ text: 'message-publish' }],
          sections: [
            {
              id: 's1',
              startPoint: { x: 82, y: 71 },
              endPoint: { x: 350, y: 71 },
            },
          ],
        },
        {
          id: 'e2',
          sources: ['queue'],
          targets: ['worker'],
          sections: [
            {
              id: 's2',
              startPoint: { x: 402, y: 71 },
              endPoint: { x: 680, y: 71 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);
    const subnet = root.children![0];
    const [api, queue, worker] = subnet.children!;
    const labeledGap = queue.x! - (api.x! + api.width!);
    const unlabeledGap = worker.x! - (queue.x! + queue.width!);

    expect(labeledGap).toBeGreaterThanOrEqual(105);
    expect(unlabeledGap).toBeLessThan(labeledGap);
    expect(subnet.width!).toBeLessThan(600);
  });
});

describe('edges that share a run', () => {
  // two Z routes whose vertical runs share the line x=300
  const sharedRun = (extra: ElkNode[] = []): ElkNode => {
    const edge = (
      id: string,
      from: string,
      to: string,
      y0: number,
      y1: number
    ) => ({
      id,
      sources: [from],
      targets: [to],
      sections: [
        {
          id: `${id}_s`,
          startPoint: { x: 72, y: y0 },
          bendPoints: [
            { x: 300, y: y0 },
            { x: 300, y: y1 },
          ],
          endPoint: { x: 600, y: y1 },
        },
      ],
    });
    const node = (id: string, x: number, y: number) => ({
      id,
      x,
      y,
      width: 52,
      height: 90,
      properties: { type: 'service' },
    });
    return {
      id: 'root',
      x: 0,
      y: 0,
      width: 700,
      height: 600,
      children: [
        {
          id: 'wrap',
          x: 0,
          y: 0,
          width: 700,
          height: 600,
          properties: { type: 'container' },
          children: [
            node('a', 20, 400),
            node('c', 20, 500),
            node('b', 600, 100),
            node('d', 600, 200),
            ...extra,
          ],
        },
      ],
      edges: [edge('e1', 'a', 'b', 431, 131), edge('e2', 'c', 'd', 531, 231)],
    };
  };
  const runX = (root: ElkNode, i: number) =>
    root.edges![i].sections![0].bendPoints![0].x;

  it('moves one of two inner runs on the same line apart', () => {
    const root = sharedRun();
    applyLayoutPostProcessing(root);
    expect(Math.abs(runX(root, 0) - runX(root, 1))).toBeGreaterThanOrEqual(8);
  });

  it('does not move a run into a box the edge has nothing to do with', () => {
    // `blk` sits just right of the shared line, where the first try (x=316)
    // would put the moved run
    const root = sharedRun([
      {
        id: 'blk',
        x: 310,
        y: 250,
        width: 20,
        height: 100,
        properties: { type: 'container' },
        children: [],
      },
    ]);
    applyLayoutPostProcessing(root);
    const xs = [runX(root, 0), runX(root, 1)];
    expect(Math.abs(xs[0] - xs[1])).toBeGreaterThanOrEqual(8);
    xs.forEach((x) => {
      expect(x <= 310 - 8 || x >= 330 + 8).toBe(true);
    });
  });
});

describe('spreadAlongSide on a short side', () => {
  // 52 is the height of the icon band: too short to keep the minimum gap
  // between three or more edge ends, so they are spread evenly instead
  const SIDE = 52;
  const expectPositions = (actual: number[], expected: number[]) => {
    expect(actual).toHaveLength(expected.length);
    expected.forEach((e, i) => expect(actual[i]).toBeCloseTo(e, 5));
  };

  it.each([[[0, 0, 0]], [[5, 26, 50]], [[100, 200, 300]]])(
    'spreads three ends evenly wherever they are wanted (%j)',
    (wanted) => {
      expectPositions(spreadAlongSide(wanted, SIDE), [13, 26, 39]);
    }
  );

  it.each([[[0, 1, 2, 3]], [[10, 20, 30, 40]], [[52, 52, 52, 52]]])(
    'spreads four ends evenly wherever they are wanted (%j)',
    (wanted) => {
      expectPositions(spreadAlongSide(wanted, SIDE), [10.4, 20.8, 31.2, 41.6]);
    }
  );

  it.each([[[0, 0, 0, 0, 0]], [[3, 12, 26, 40, 49]]])(
    'spreads five ends evenly wherever they are wanted (%j)',
    (wanted) => {
      expectPositions(spreadAlongSide(wanted, SIDE), [
        52 / 6,
        104 / 6,
        156 / 6,
        208 / 6,
        260 / 6,
      ]);
    }
  );

  it('keeps two ends 13 from the ends of the side', () => {
    expectPositions(spreadAlongSide([10, 40], SIDE), [13, 39]);
  });

  it('centres a single end', () => {
    expectPositions(spreadAlongSide([7], SIDE), [26]);
  });
});

describe('global stacking gap and obstacle-free orthogonal routing', () => {
  it('preserves declared stackGap in restack and grows parent when needed', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 600,
      height: 500,
      children: [
        {
          id: 'col',
          x: 20,
          y: 20,
          width: 200,
          height: 240,
          properties: {
            type: 'container',
            stackAxis: 'vertical',
            stackGap: 90,
            arrangement: {
              mainAxis: 'vertical',
              padding: { top: 20, right: 20, bottom: 20, left: 20 },
            },
          } as never,
          children: [
            {
              id: 'c1',
              x: 20,
              y: 20,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
            {
              id: 'c2',
              x: 20,
              y: 120,
              width: 52,
              height: 90,
              properties: { type: 'service' },
            },
          ],
        },
      ],
      edges: [],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const col = root.children![0];
    const [c1, c2] = col.children!;
    expect(c2.y! - (c1.y! + c1.height!)).toBeCloseTo(90, 1);
    expect(col.height!).toBeGreaterThanOrEqual(c2.y! + c2.height! + 20);
  });

  it('re-routes a top-hinted cross-container edge around foreign container headers and icons', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 900,
      height: 500,
      properties: {
        theme: 'default',
        containerStyle: 'corner-icon',
        labelSize: 12,
      },
      children: [
        {
          id: 'ext',
          x: 20,
          y: 120,
          width: 140,
          height: 110,
          labels: [{ text: 'Third Party' }],
          properties: { type: 'container' },
          children: [],
        },
        {
          id: 'mon',
          x: 220,
          y: 100,
          width: 200,
          height: 140,
          labels: [{ text: 'Monitoring' }],
          properties: { type: 'container' },
          children: [
            {
              id: 'cw',
              x: 70,
              y: 36,
              width: 52,
              height: 90,
              labels: [{ text: 'Cloudwatch' }],
              properties: { type: 'service' },
            },
          ],
        },
        {
          id: 'nat',
          x: 500,
          y: 140,
          width: 52,
          height: 90,
          labels: [{ text: 'NAT Gateway' }],
          properties: { type: 'service' },
        },
      ],
      edges: [
        {
          id: 'nat-to-ext',
          sources: ['nat'],
          targets: ['ext'],
          properties: { sideHintSource: 'N', sideHintTarget: 'N' },
          sections: [
            {
              id: 's',
              startPoint: { x: 526, y: 145 },
              bendPoints: [
                { x: 526, y: 125 },
                { x: 320, y: 125 },
                { x: 320, y: 150 },
                { x: 90, y: 150 },
                { x: 90, y: 100 },
              ],
              endPoint: { x: 90, y: 120 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);
    const mon = root.children!.find((c) => c.id === 'mon')!;
    const mx0 = mon.x ?? 0;
    const my0 = mon.y ?? 0;
    const mx1 = mx0 + (mon.width ?? 0);
    const my1 = my0 + (mon.height ?? 0);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    // Every inner segment must stay completely outside mon's final bounds
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const x0 = Math.min(a.x, b.x);
      const x1 = Math.max(a.x, b.x);
      const y0 = Math.min(a.y, b.y);
      const y1 = Math.max(a.y, b.y);
      const hitsMon = x1 > mx0 && x0 < mx1 && y1 > my0 && y0 < my1;
      expect(hitsMon).toBe(false);
    }
  });

  it('attaches bidirectional leaf bottom edges below the caption box and keeps facing narrow gaps straight', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 600,
      height: 500,
      properties: {
        theme: 'default',
        containerStyle: 'corner-icon',
        labelSize: 12,
      },
      children: [
        {
          id: 'sqs',
          x: 200,
          y: 40,
          width: 72,
          height: 90,
          labels: [{ text: 'SQS' }],
          properties: { type: 'service' },
        },
        {
          id: 'fargate',
          x: 100,
          y: 162,
          width: 280,
          height: 150,
          labels: [{ text: 'Fargate Services' }],
          properties: { type: 'container' },
        },
      ],
      edges: [
        {
          id: 'sqs-fargate',
          sources: ['sqs'],
          targets: ['fargate'],
          properties: {
            bidirectional: true,
            sideHintSource: 'S',
            sideHintTarget: 'N',
          },
          sections: [
            {
              id: 's0',
              startPoint: { x: 256, y: 130 },
              endPoint: { x: 256, y: 162 },
              bendPoints: [],
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    // Attaches at bottom of SQS box (40 + 90 = 130) below caption, and stays razor-straight
    expect(pts[0].y).toBe(130);
    expect(pts[pts.length - 1].y).toBe(162);
    expect(pts.length).toBe(2);
    expect(pts[0].x).toBe(pts[1].x);
  });

  it('aligns lone edges on macro containers with their remote partners', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 900,
      height: 700,
      properties: { theme: 'default' },
      children: [
        {
          id: 'mon',
          x: 40,
          y: 50,
          width: 200,
          height: 180,
          properties: { type: 'container' },
        },
        {
          id: 'vpc',
          x: 340,
          y: 50,
          width: 400,
          height: 550,
          properties: { type: 'container' },
        },
      ],
      edges: [
        {
          id: 'vpc-to-mon',
          sources: ['vpc'],
          targets: ['mon'],
          sections: [
            {
              id: 's0',
              startPoint: { x: 340, y: 325 },
              bendPoints: [
                { x: 290, y: 325 },
                { x: 290, y: 140 },
              ],
              endPoint: { x: 240, y: 140 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const s = root.edges![0].sections![0];
    // Both endpoints align at y = 140 (center of mon) instead of dropping from vpc's y = 325
    expect(s.startPoint.y).toBeCloseTo(140, 1);
    expect(s.endPoint.y).toBeCloseTo(140, 1);
  });

  it('allows edges to cross empty wash inside a borderless zone while avoiding its title and children', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 900,
      height: 600,
      properties: {
        theme: 'default',
        containerStyle: 'corner-icon',
        labelSize: 12,
      },
      children: [
        {
          id: 'ecr',
          x: 40,
          y: 420,
          width: 72,
          height: 90,
          labels: [{ text: 'ECR' }],
          properties: { type: 'service' },
        },
        {
          id: 'pub-subnet',
          x: 240,
          y: 60,
          width: 200,
          height: 460,
          labels: [{ text: 'Public subnet' }],
          properties: { type: 'container', borderless: true },
          children: [
            {
              id: 'lb',
              x: 64,
              y: 120,
              width: 72,
              height: 90,
              labels: [{ text: 'LB' }],
              properties: { type: 'service' },
            },
          ],
        },
        {
          id: 'fargate',
          x: 560,
          y: 340,
          width: 200,
          height: 120,
          labels: [{ text: 'Fargate Services' }],
          properties: { type: 'container' },
        },
      ],
      edges: [
        {
          id: 'ecr-to-fargate',
          sources: ['ecr'],
          targets: ['fargate'],
          sections: [
            {
              id: 's0',
              startPoint: { x: 112, y: 451 },
              bendPoints: [
                { x: 500, y: 451 },
                { x: 500, y: 400 },
              ],
              endPoint: { x: 560, y: 400 },
            },
          ],
        },
      ],
    };
    root.properties = { theme: 'dotted' };
    applyLayoutPostProcessing(root);
    const s = root.edges![0].sections![0];
    const pts = [s.startPoint, ...(s.bendPoints ?? []), s.endPoint];
    // Stays horizontally aligned around y ~ 451 across pub-subnet's empty lower wash,
    // instead of plunging below pub-subnet's bottom at y = 520.
    const pub = root.children!.find((c) => c.id === 'pub-subnet')!;
    const px0 = pub.x ?? 0;
    const px1 = px0 + (pub.width ?? 0);
    const py0 = pub.y ?? 0;
    const lb = pub.children![0];
    const lx0 = px0 + (lb.x ?? 0);
    const lx1 = lx0 + (lb.width ?? 0);
    const ly0 = py0 + (lb.y ?? 0);
    const ly1 = ly0 + (lb.height ?? 0);
    let crossesWash = false;
    for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i];
      const b = pts[i + 1];
      const x0 = Math.min(a.x, b.x);
      const x1 = Math.max(a.x, b.x);
      const y0 = Math.min(a.y, b.y);
      const y1 = Math.max(a.y, b.y);
      expect(x1 > lx0 && x0 < lx1 && y1 > ly0 && y0 < ly1).toBe(false);
      expect(x1 > px0 && x0 < px1 && y1 > py0 && y0 < py0 + 30).toBe(false);
      if (x0 <= px0 && x1 >= px1 && y0 >= ly1 && y1 < py0 + (pub.height ?? 0)) {
        crossesWash = true;
      }
    }
    expect(crossesWash).toBe(true);
    for (const p of pts) {
      expect(p.y).toBeLessThan(500);
    }
  });

  it('reroutes crossing edges around open corridors to minimize crossings', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 600,
      height: 400,
      properties: { theme: 'default' },
      children: [
        {
          id: 'a1',
          x: 40,
          y: 150,
          width: 60,
          height: 80,
          properties: { type: 'service' },
        },
        {
          id: 'b1',
          x: 240,
          y: 150,
          width: 60,
          height: 80,
          properties: { type: 'service' },
        },
        {
          id: 'b2',
          x: 240,
          y: 260,
          width: 60,
          height: 80,
          properties: { type: 'service' },
        },
        {
          id: 'c1',
          x: 460,
          y: 260,
          width: 60,
          height: 80,
          properties: { type: 'service' },
        },
      ],
      edges: [
        // Vertical straight link at x = 270 from b1 (south) to b2 (north)
        {
          id: 'b1-to-b2',
          sources: ['b1'],
          targets: ['b2'],
          sections: [
            {
              id: 's0',
              startPoint: { x: 270, y: 202 },
              endPoint: { x: 270, y: 260 },
            },
          ],
        },
        // Long edge routed directly across b1-to-b2 through the middle corridor
        {
          id: 'a1-to-c1',
          sources: ['a1'],
          targets: ['c1'],
          sections: [
            {
              id: 's1',
              startPoint: { x: 100, y: 181 },
              bendPoints: [
                { x: 160, y: 181 },
                { x: 160, y: 245 },
                { x: 390, y: 245 },
                { x: 390, y: 291 },
              ],
              endPoint: { x: 460, y: 291 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);

    const e0 = root.edges![0].sections![0];
    const p0 = [e0.startPoint, ...(e0.bendPoints ?? []), e0.endPoint];
    const e1 = root.edges![1].sections![0];
    const p1 = [e1.startPoint, ...(e1.bendPoints ?? []), e1.endPoint];

    let crossings = 0;
    for (let i = 0; i < p0.length - 1; i++) {
      for (let j = 0; j < p1.length - 1; j++) {
        const a1 = p0[i],
          a2 = p0[i + 1],
          b1 = p1[j],
          b2 = p1[j + 1];
        const aV = Math.abs(a1.x - a2.x) < 1;
        const bH = Math.abs(b1.y - b2.y) < 1;
        if (
          aV &&
          bH &&
          a1.x > Math.min(b1.x, b2.x) + 1 &&
          a1.x < Math.max(b1.x, b2.x) - 1 &&
          b1.y > Math.min(a1.y, a2.y) + 1 &&
          b1.y < Math.max(a1.y, a2.y) - 1
        ) {
          crossings++;
        }
      }
    }
    expect(crossings).toBe(0);
  });

  it('keeps parent-to-child inward connectors straight without outside detours', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 400,
      height: 300,
      properties: { theme: 'default' },
      children: [
        {
          id: 'group',
          x: 60,
          y: 40,
          width: 220,
          height: 200,
          properties: { type: 'container' },
          children: [
            {
              id: 'worker',
              x: 40,
              y: 69,
              width: 82,
              height: 110,
              properties: { type: 'service' },
            },
          ],
        },
      ],
      edges: [
        {
          id: 'group-to-worker',
          sources: ['group'],
          targets: ['worker'],
          sections: [
            {
              id: 's0',
              startPoint: { x: 60, y: 140 },
              endPoint: { x: 100, y: 140 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);
    const sec = root.edges![0].sections![0];
    expect(sec.bendPoints ?? []).toHaveLength(0);
    expect(sec.startPoint.x).toBe(60);
    expect(sec.endPoint.x).toBe(100);
  });

  it('equalizes sibling container widths and compacts vertical row spacing in TB/BT diagrams', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 500,
      height: 700,
      properties: { theme: 'default', mainAxis: 'vertical' },
      layoutOptions: { 'elk.direction': 'DOWN' },
      children: [
        {
          id: 'vpc',
          x: 40,
          y: 40,
          width: 420,
          height: 620,
          properties: {
            type: 'container',
            mainAxis: 'vertical',
            arrangement: {
              mainAxis: 'vertical',
              padding: { top: 44, right: 30, bottom: 30, left: 30 },
            },
          },
          children: [
            {
              id: 'top-sub',
              x: 40,
              y: 44,
              width: 180,
              height: 150,
              properties: { type: 'container', cssClass: 'aws-subnet-public' },
              children: [
                {
                  id: 'alb',
                  x: 40,
                  y: 44,
                  width: 52,
                  height: 80,
                  properties: { type: 'service' },
                },
              ],
            },
            {
              id: 'bot-sub',
              x: 40,
              y: 400,
              width: 340,
              height: 150,
              properties: { type: 'container', cssClass: 'aws-subnet-private' },
              children: [
                {
                  id: 'ecs',
                  x: 40,
                  y: 44,
                  width: 52,
                  height: 80,
                  properties: { type: 'service' },
                },
                {
                  id: 'db',
                  x: 200,
                  y: 44,
                  width: 52,
                  height: 80,
                  properties: { type: 'service' },
                },
              ],
            },
          ],
        },
      ],
      edges: [
        {
          id: 'e0',
          sources: ['alb'],
          targets: ['ecs'],
          sections: [
            {
              id: 's0',
              startPoint: { x: 106, y: 208 },
              endPoint: { x: 106, y: 484 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);
    const vpc = root.children![0];
    const topSub = vpc.children![0];
    const botSub = vpc.children![1];
    expect(topSub.width).toBe(botSub.width);
    expect(topSub.x).toBe(botSub.x);
    // Bloated 206px vertical gap between top-sub (bottom=194) and bot-sub (y=400) was compacted
    expect(
      (botSub.y ?? 0) - ((topSub.y ?? 0) + (topSub.height ?? 0))
    ).toBeLessThan(80);
  });

  it('straightens vertical N/S leaf links horizontally in TB layouts', () => {
    const root: ElkNode = {
      id: 'root',
      x: 0,
      y: 0,
      width: 400,
      height: 500,
      properties: { theme: 'default', mainAxis: 'vertical' },
      layoutOptions: { 'elk.direction': 'DOWN' },
      children: [
        {
          id: 'a',
          x: 100,
          y: 40,
          width: 52,
          height: 80,
          properties: { type: 'service' },
        },
        {
          id: 'b',
          x: 112,
          y: 220,
          width: 52,
          height: 80,
          properties: { type: 'service' },
        },
      ],
      edges: [
        {
          id: 'e0',
          sources: ['a'],
          targets: ['b'],
          sections: [
            {
              id: 's0',
              startPoint: { x: 126, y: 120 },
              bendPoints: [
                { x: 126, y: 170 },
                { x: 138, y: 170 },
              ],
              endPoint: { x: 138, y: 220 },
            },
          ],
        },
      ],
    };

    applyLayoutPostProcessing(root);
    expect(root.children![0].x).toBe(root.children![1].x);
  });
});

it('repairs sibling overlap after nested container resizing', () => {
  const root: ElkNode = {
    id: 'root',
    width: 400,
    height: 300,
    children: [
      {
        id: 'group',
        width: 250,
        height: 200,
        x: 0,
        y: 0,
        children: [
          { id: 'a', x: 20, y: 60, width: 120, height: 100 },
          { id: 'b', x: 115, y: 60, width: 120, height: 100 },
        ],
      },
    ],
  };
  const warnings = applyLayoutPostProcessing(root);
  const [a, b] = root.children![0].children!;
  expect(b.x!).toBeGreaterThanOrEqual(a.x! + a.width!);
  expect(warnings).toEqual([]);
});
