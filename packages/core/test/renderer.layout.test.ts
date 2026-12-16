import { describe, it, expect } from 'vitest';
import {
  drawnPoints,
  renderSvg,
  separateOpposingEdges,
} from '../src/renderer.js';
import { generateDiagramSvg } from '../src/generator.js';
import { type ElkEdge, type ElkNode } from '@mindfiredigital/adac-layout-elk';
import fs from 'fs';
import path from 'path';

const leaf = (
  id: string,
  properties: Record<string, unknown> = {}
): ElkNode => ({
  id,
  width: 100,
  height: 100,
  labels: [{ text: id }],
  properties: { type: 'service', ...properties },
});

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** First rect drawn for a node (its card or container frame). */
function nodeRect(svg: string, id: string): Rect {
  const m = new RegExp(
    `<g id="node-${id}">(?:<title>[\\s\\S]*?</title>)?\\s*<rect x="([\\d.-]+)" y="([\\d.-]+)"\\s+width="([\\d.-]+)" height="([\\d.-]+)"`
  ).exec(svg);
  if (!m) throw new Error(`no rect for ${id}`);
  return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] };
}

describe('renderer: node background', () => {
  const graph = (background?: boolean): ElkNode => ({
    id: 'root',
    children: [leaf('a', background === undefined ? {} : { background })],
  });

  it('draws no card or icon pill by default', async () => {
    const svg = await renderSvg(graph());
    expect(svg).toContain('class="node-card node-card-plain"');
    expect(svg).not.toMatch(/class="node-card"/);
  });

  it('restores the legacy card when background is true', async () => {
    const svg = await renderSvg(graph(true));
    expect(svg).toMatch(/class="node-card"/);
    expect(svg).not.toContain('node-card-plain"/>');
  });

  it('keeps the plain card hit-testable so tooltips still work', async () => {
    const svg = await renderSvg(graph());
    expect(svg).toMatch(/\.node-card-plain\s*\{[^}]*pointer-events:\s*all/);
    expect(svg).toMatch(/\.node-card-plain\s*\{[^}]*fill:\s*transparent/);
  });

  it('applies per node, not per diagram', async () => {
    const svg = await renderSvg({
      id: 'root',
      children: [leaf('on', { background: true }), leaf('off')],
    });
    expect(svg).toMatch(/id="node-on">\s*<rect[^>]*class="node-card"/);
    expect(svg).toMatch(
      /id="node-off">\s*<rect[^>]*class="node-card node-card-plain"/
    );
  });
});

describe('renderer: layout artifacts', () => {
  it('never draws layout-only edges', async () => {
    const svg = await renderSvg({
      id: 'root',
      children: [leaf('a'), leaf('b')],
      edges: [
        {
          id: '__adac_layout__a->b',
          sources: ['a'],
          targets: ['b'],
          properties: { layoutOnly: true },
        },
        { id: 'real', sources: ['a'], targets: ['b'] },
      ],
    });
    expect(svg.match(/class="aws-edge"/g)?.length).toBe(1);
  });

  it('renders the children of an invisible line group, not the group', async () => {
    const svg = await renderSvg({
      id: 'root',
      children: [
        {
          id: 'box',
          properties: { type: 'container', cssClass: 'aws-vpc' },
          children: [
            {
              id: 'box__line0',
              properties: { type: 'layout-line' },
              children: [leaf('a'), leaf('b')],
            },
          ],
        },
      ],
    });
    expect(svg).toContain('id="node-a"');
    expect(svg).toContain('id="node-b"');
    expect(svg).not.toContain('box__line0');
  });
});

describe('renderer: edges', () => {
  const pair = (properties?: ElkNode['properties'] | Record<string, unknown>) =>
    renderSvg({
      id: 'root',
      children: [leaf('a'), leaf('b')],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          ...(properties ? { properties } : {}),
        } as never,
      ],
    });

  it('draws an arrowhead at both ends for bidirectional connections', async () => {
    const svg = await pair({ bidirectional: true });
    expect(svg).toMatch(
      /marker-start="url\(#arrow\)"\s+marker-end="url\(#arrow\)"/
    );
  });

  it('draws one arrowhead for ordinary connections', async () => {
    const svg = await pair();
    expect(svg).not.toContain('marker-start');
    expect(svg).toContain('marker-end');
  });

  it('draws a straight line for routing: straight', async () => {
    const svg = await pair({ routing: 'straight' });
    const d = /<path d="([^"]+)" class="aws-edge"/.exec(svg)![1];
    expect(d.match(/ L /g)?.length).toBe(1);
  });
});

describe('renderer: custom engine ignores ELK-only structure', () => {
  it('resolves port references and drops layout-only edges', async () => {
    const svg = await renderSvg(
      {
        id: 'root',
        children: [
          { ...leaf('a'), ports: [{ id: 'a__e__out' }] },
          { ...leaf('b'), ports: [{ id: 'b__e__in' }] },
        ],
        edges: [
          { id: 'e', sources: ['a__e__out'], targets: ['b__e__in'] },
          {
            id: '__adac_layout__x',
            sources: ['a'],
            targets: ['b'],
            properties: { layoutOnly: true },
          },
        ],
      },
      'custom'
    );
    expect(svg.match(/class="aws-edge"/g)?.length).toBe(1);
  });
});

describe('end to end: YAML → SVG', () => {
  const yaml = (extra: string, services = '', connections = '') => `
version: "0.2"
metadata:
  name: "Layout"
  created: "2026-01-01"
${extra}
infrastructure:
  clouds:
    - id: "aws-1"
      provider: "aws"
      region: "us-east-1"
      services:
        - id: "vpc"
          service: "vpc"
          name: "VPC"
          visual:
            layout:
              direction: TB
        - id: "public"
          service: "subnet"
          name: "Public"
          configuration: { vpc: "vpc" }
        - id: "private"
          service: "subnet"
          name: "Private"
          configuration: { vpc: "vpc" }
          visual:
            layout:
              direction: LR
        - id: "ecs"
          service: "ec2"
          name: "ECS"
          configuration: { subnets: ["private"] }
        - id: "db"
          service: "rds-postgres"
          name: "DB"
          configuration: { subnets: ["private"] }
${services}
${connections}
`;

  it('renders the declared structure', async () => {
    const { svg } = await generateDiagramSvg(yaml(''), undefined, true);
    const pub = nodeRect(svg, 'public');
    const priv = nodeRect(svg, 'private');
    const ecs = nodeRect(svg, 'ecs');
    const db = nodeRect(svg, 'db');
    const vpc = nodeRect(svg, 'vpc');

    // Private Subnet is below Public Subnet
    expect(pub.y + pub.h).toBeLessThanOrEqual(priv.y + 0.5);
    // ECS is left of DB, both inside the Private Subnet
    expect(ecs.x + ecs.w).toBeLessThanOrEqual(db.x + 0.5);
    for (const r of [ecs, db]) {
      expect(r.x).toBeGreaterThanOrEqual(priv.x);
      expect(r.x + r.w).toBeLessThanOrEqual(priv.x + priv.w + 0.5);
    }
    expect(priv.x + priv.w).toBeLessThanOrEqual(vpc.x + vpc.w + 0.5);
  });

  it('is deterministic', async () => {
    const a = await generateDiagramSvg(yaml(''), undefined, true);
    const b = await generateDiagramSvg(yaml(''), undefined, true);
    expect(a.svg).toBe(b.svg);
  });

  it('flows right-to-left when the global direction asks for it', async () => {
    const { svg } = await generateDiagramSvg(
      yaml(
        'layoutOptions:\n  direction: RL',
        '',
        `connections:
  - id: c1
    from: ecs
    to: db
    type: database-query`
      ),
      undefined,
      true
    );
    // within the (LR) private subnet the declared direction still wins
    expect(nodeRect(svg, 'ecs').x).toBeLessThan(nodeRect(svg, 'db').x);
  });

  it('applies the global background default and per-element override', async () => {
    const GLOBAL_BG = ['layoutOptions:', '  background: true'].join('\n');
    const card = /<rect[^>]*class="node-card"/;
    const plain = /<rect[^>]*class="node-card node-card-plain"/;
    const node = (svg: string, id: string) =>
      new RegExp(
        `id="node-${id}">(?:<title>[\\s\\S]*?</title>)?\\s*(<rect[^>]*>)`
      ).exec(svg)![1];

    const defaults = await generateDiagramSvg(yaml(''), undefined, true);
    expect(node(defaults.svg, 'db')).toMatch(plain);

    const global = await generateDiagramSvg(yaml(GLOBAL_BG), undefined, true);
    expect(node(global.svg, 'db')).toMatch(card);

    const extra = `        - id: "cards"
          service: "dynamodb"
          name: "Cards"
          configuration: { subnets: ["private"] }
          visual:
            style:
              background: true`;
    const mixed = await generateDiagramSvg(yaml('', extra), undefined, true);
    expect(node(mixed.svg, 'cards')).toMatch(card);
    expect(node(mixed.svg, 'db')).toMatch(plain);

    const overridden = await generateDiagramSvg(
      yaml(GLOBAL_BG, extra.replace('true', 'false')),
      undefined,
      true
    );
    expect(node(overridden.svg, 'cards')).toMatch(plain);
    expect(node(overridden.svg, 'db')).toMatch(card);
  });

  it('reports deprecated aliases in the generation log', async () => {
    const { logs } = await generateDiagramSvg(
      yaml('layoutOptions:\n  unit: 100'),
      undefined,
      true
    );
    expect(logs.join('\n')).toMatch(/layoutOptions\/unit is deprecated/);
  });

  it('rejects invalid layout declarations when validating', async () => {
    await expect(
      generateDiagramSvg(
        yaml('layoutOptions:\n  direction: sideways'),
        undefined,
        true
      )
    ).rejects.toThrow(/Schema validation failed/);
  });

  it('renders the same hierarchy with every engine', async () => {
    for (const engine of ['elk', 'custom', 'orthogonal', 'tsm'] as const) {
      const { svg } = await generateDiagramSvg(
        yaml(
          '',
          '',
          `connections:
  - id: c1
    from: ecs
    to: db
    type: database-query
    bidirectional: true
    layout:
      fromSide: right
      toSide: left`
        ),
        engine,
        true
      );
      for (const id of ['vpc', 'public', 'private', 'ecs', 'db']) {
        expect(svg, `${engine}: ${id}`).toContain(`id="node-${id}"`);
      }
    }
  });
});

describe('renderer: edges inside nested containers', () => {
  // Edges routed between children of nested containers are stored relative to
  // that container; they must land on the node borders, not be offset by the
  // canvas padding a second time.
  const graph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    },
    children: [
      leaf('user'),
      {
        id: 'outer',
        properties: { type: 'container', cssClass: 'aws-cloud' },
        layoutOptions: { 'elk.padding': '[top=60,left=40,bottom=40,right=40]' },
        children: [
          leaf('gate'),
          {
            id: 'cluster',
            properties: { type: 'container', cssClass: 'aws-compute-cluster' },
            layoutOptions: {
              'elk.padding': '[top=60,left=40,bottom=40,right=40]',
            },
            children: [leaf('svc')],
          },
        ],
      },
    ],
    edges: [
      { id: 'e1', sources: ['user'], targets: ['gate'] },
      { id: 'e2', sources: ['gate'], targets: ['cluster'] },
    ],
  };

  const endpoints = (svg: string) =>
    [...svg.matchAll(/<path d="(M [^"]+)" class="aws-edge"/g)].map((m) => {
      const nums = m[1].match(/-?[\d.]+/g)!.map(Number);
      return {
        start: { x: nums[0], y: nums[1] },
        end: { x: nums[nums.length - 2], y: nums[nums.length - 1] },
      };
    });

  it('ends a nested edge on the border of its target container', async () => {
    const svg = await renderSvg(graph);
    const gate = nodeRect(svg, 'gate');
    const cluster = nodeRect(svg, 'cluster');
    const [, e2] = endpoints(svg);

    expect(e2.start.x).toBeCloseTo(gate.x + gate.w, 0);
    expect(e2.end.x).toBeCloseTo(cluster.x, 0);
    expect(e2.end.y).toBeGreaterThanOrEqual(cluster.y);
    expect(e2.end.y).toBeLessThanOrEqual(cluster.y + cluster.h);
  });

  it('keeps edges attached however far the canvas is shifted', async () => {
    // A root-level node far from the origin changes the padding shift.
    const shifted: ElkNode = {
      ...graph,
      children: [{ ...leaf('far'), x: -300, y: -200 }, ...graph.children!],
    };
    const svg = await renderSvg(shifted);
    const cluster = nodeRect(svg, 'cluster');
    const [, e2] = endpoints(svg);
    expect(e2.end.x).toBeCloseTo(cluster.x, 0);
  });
});

describe('renderer: edge labels', () => {
  const overlaps = (a: Rect, b: Rect) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  const rects = (svg: string, pattern: RegExp): Rect[] =>
    [...svg.matchAll(pattern)].map((m) => ({
      x: +m[1],
      y: +m[2],
      w: +m[3],
      h: +m[4],
    }));

  it('places a vertical connection label beside its stroke', async () => {
    const svg = await renderSvg({
      id: 'root',
      layoutOptions: { 'elk.algorithm': 'layered', 'elk.direction': 'DOWN' },
      children: [leaf('a'), leaf('b')],
      edges: [
        {
          id: 'ab',
          sources: ['a'],
          targets: ['b'],
          labels: [{ text: 'Read' }],
        },
      ],
    });
    const labels = rects(
      svg,
      /<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)" rx="2" [^>]*fill-opacity="0.85"/g
    );
    expect(labels).toHaveLength(1);
    const [label] = labels;
    const a = nodeRect(svg, 'a');
    const x = a.x + a.w / 2;
    expect(label.x > x || label.x + label.w < x).toBe(true);
  });

  it('never draws a label on top of a node or another label', async () => {
    const yamlText = fs
      .readFileSync(
        path.resolve(
          __dirname,
          '../../../yamls/aws_ecs_microservices_layout.adac.yaml'
        ),
        'utf8'
      )
      // labels need room: the shipped file packs boxes tightly and has no labels
      .replace('edgeLabels: false', 'edgeLabels: true')
      .replace(/gap: 0\.(15|2|3)(?!\d)/g, 'gap: 0.6');
    const { svg } = await generateDiagramSvg(yamlText, 'elk');

    const labels = rects(
      svg,
      /<rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)" rx="2" fill="(?:white|#FFFFFF)" fill-opacity="0.85"\/>/g
    );
    const cards = rects(
      svg,
      /<rect x="([\d.-]+)" y="([\d.-]+)"\s+width="([\d.-]+)" height="([\d.-]+)"\s+class="node-card/g
    );
    expect(labels.length).toBe(11);
    expect(cards.length).toBeGreaterThan(5);

    for (const label of labels) {
      for (const card of cards) expect(overlaps(label, card)).toBe(false);
    }
    labels.forEach((a, i) =>
      labels.slice(i + 1).forEach((b) => expect(overlaps(a, b)).toBe(false))
    );
  });

  it('draws no edge labels when edgeLabels is false', async () => {
    const yamlText = fs.readFileSync(
      path.resolve(
        __dirname,
        '../../../yamls/aws_ecs_microservices_layout.adac.yaml'
      ),
      'utf8'
    );
    const { svg } = await generateDiagramSvg(yamlText, 'elk');
    expect(svg).not.toContain('class="edge-label"');
  });

  it('balances two-line captions when multiple word breaks fit', async () => {
    const svg = await renderSvg({
      id: 'root',
      children: [leaf('AWS Order Event Queue', { labelMaxChars: 17 })],
    });
    expect(svg).toContain('>AWS Order</text>');
    expect(svg).toContain('>Event Queue</text>');
  });

  it('limits characters on a label line with labelMaxChars', async () => {
    const long = 'abcdefghijklmnopqrstuvwxyz';
    const text = async (properties: Record<string, unknown>) =>
      (
        await renderSvg({
          id: 'root',
          children: [leaf(long, properties)],
        })
      ).includes(`>${long}</text>`);
    const svg = await renderSvg({
      id: 'root',
      children: [leaf(long, { labelMaxChars: 10 })],
    });
    expect(svg).toContain('>abcdefghij…</text>');
    // unset: truncated to what fits the caption, not to 10
    expect(
      await renderSvg({ id: 'root', children: [leaf(long)] })
    ).not.toContain('>abcdefghij…</text>');
    // long enough: shown in full
    expect(await text({ labelMaxChars: 40 })).toBe(true);
  });

  it('truncates a short label only when it exceeds labelMaxChars by more than 2', async () => {
    const labelOf = async (properties: Record<string, unknown>) => {
      const svg = await renderSvg({
        id: 'root',
        children: [
          { ...leaf('redis', properties), labels: [{ text: 'Redis' }] },
        ],
      });
      // the "?" is the placeholder drawn when a node has no icon
      return [
        ...svg
          .slice(svg.indexOf('id="node-redis"'))
          .matchAll(/aws-node-label"[^>]*>([^<]*)</g),
      ]
        .map((m) => m[1])
        .find((t) => t !== '?');
    };
    expect(await labelOf({})).toBe('Redis');
    expect(await labelOf({ labelMaxChars: 8 })).toBe('Redis');
    // 5 characters are within a limit of 3 plus the 2 character allowance
    expect(await labelOf({ labelMaxChars: 3 })).toBe('Redis');
    expect(await labelOf({ labelMaxChars: 2 })).toBe('Re…');
  });

  describe('links in the ECS microservices diagram', () => {
    type Pt = { x: number; y: number };
    const paths = (svg: string): Pt[][] =>
      [...svg.matchAll(/<path[^>]*\sd="(M [^"]*)"/g)].map((m) =>
        [...m[1].matchAll(/(-?[\d.]+) (-?[\d.]+)/g)].map((p) => ({
          x: +p[1],
          y: +p[2],
        }))
      );
    const render = async () =>
      (
        await generateDiagramSvg(
          fs.readFileSync(
            path.resolve(
              __dirname,
              '../../../yamls/aws_ecs_microservices_layout.adac.yaml'
            ),
            'utf8'
          ),
          'elk'
        )
      ).svg;

    // the icon is centred 31px below the top of a 52px wide node box
    const iconCentre = (b: Rect) => ({ x: b.x + b.w / 2, y: b.y + 31 });

    // The file declares `align: center`, so items stay centred where they are
    // and straightening must not move them to meet their link partner.
    it('keeps the declared alignment of Users, the Edge Layer and the ALB', async () => {
      const svg = await render();
      const users = nodeRect(svg, 'users');
      const alb = nodeRect(svg, 'alb');
      const edgeLayer = nodeRect(svg, 'edge-layer');
      // Users is centred on the Edge Layer's middle, so their link is flat
      expect(
        Math.abs(users.y + users.h / 2 - (edgeLayer.y + edgeLayer.h / 2))
      ).toBeLessThanOrEqual(1);
      const fromUsers = paths(svg).find(
        (p) => Math.abs(p[0].x - (users.x + users.w)) < 1
      )!;
      expect(fromUsers).toHaveLength(2);
      expect(fromUsers[0].y).toBeCloseTo(fromUsers[1].y, 1);

      // the ALB sits at its own centre, off the Edge Layer's middle, so the
      // link into it steps with square corners instead of one flat line
      const intoAlb = paths(svg).find(
        (p) => Math.abs(p[p.length - 1].x - alb.x) < 1
      )!;
      intoAlb.slice(1).forEach((p, i) => {
        const q = intoAlb[i];
        expect(Math.abs(p.x - q.x) < 0.5 || Math.abs(p.y - q.y) < 0.5).toBe(
          true
        );
      });
    });

    it('attaches the CloudWatch and Secrets Manager arrows at the icon centre', async () => {
      const svg = await render();
      const cw = nodeRect(svg, 'cloudwatch');
      const sm = nodeRect(svg, 'secrets-manager');
      const intoCloudwatch = paths(svg).find((p) => {
        const end = p[p.length - 1];
        return Math.abs(end.x - (cw.x + cw.w)) < 1;
      })!;
      expect(intoCloudwatch[intoCloudwatch.length - 1].y).toBeCloseTo(
        iconCentre(cw).y,
        1
      );
      const fromSecrets = paths(svg).find(
        (p) =>
          Math.abs(p[0].x - iconCentre(sm).x) < 1 &&
          Math.abs(p[0].y - (sm.y + 57)) < 1
      );
      expect(fromSecrets).toBeDefined();
    });
  });

  it('escapes label text', async () => {
    const svg = await renderSvg({
      id: 'root',
      children: [leaf('a'), leaf('b')],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          labels: [{ text: 'a<b&c' }],
        },
      ],
    });
    expect(svg).toContain('a&lt;b&amp;c');
  });
});

describe('renderer: per-connection routing', () => {
  const section = (...pts: [number, number][]) => ({
    id: 's',
    startPoint: { x: pts[0][0], y: pts[0][1] },
    endPoint: { x: pts[pts.length - 1][0], y: pts[pts.length - 1][1] },
    bendPoints: pts.slice(1, -1).map(([x, y]) => ({ x, y })),
  });

  it('draws an orthogonal override of a sloped route with right angles', () => {
    expect(drawnPoints(section([0, 0], [100, 50]), 'orthogonal')).toEqual([
      { x: 0, y: 0 },
      { x: 50, y: 0 },
      { x: 50, y: 50 },
      { x: 100, y: 50 },
    ]);
  });

  it('draws a polyline override of an orthogonal route with slanted segments', () => {
    expect(
      drawnPoints(section([0, 0], [50, 0], [50, 50], [100, 50]), 'polyline')
    ).toEqual([
      { x: 0, y: 0 },
      { x: 50, y: 25 },
      { x: 100, y: 50 },
    ]);
  });

  it('reports the line actually drawn for straight edges', () => {
    expect(
      drawnPoints(section([0, 0], [50, 0], [50, 50], [100, 50]), 'straight')
    ).toEqual([
      { x: 0, y: 0 },
      { x: 100, y: 50 },
    ]);
  });

  it('follows the drawn curve for splines', () => {
    const pts = drawnPoints(
      section([0, 0], [50, 0], [50, 50], [100, 50]),
      'splines'
    );
    expect(pts[0]).toEqual({ x: 0, y: 0 });
    expect(pts[pts.length - 1]).toEqual({ x: 100, y: 50 });
    // the curve never passes through the sharp corner at (50, 0)
    expect(pts).not.toContainEqual({ x: 50, y: 0 });
  });
});

describe('renderer: opposing connections', () => {
  const edge = (
    id: string,
    from: string,
    to: string,
    pts: [number, number][]
  ): ElkEdge => ({
    id,
    sources: [from],
    targets: [to],
    sections: [
      {
        id: `${id}-s`,
        startPoint: { x: pts[0][0], y: pts[0][1] },
        endPoint: { x: pts[pts.length - 1][0], y: pts[pts.length - 1][1] },
        bendPoints: pts.slice(1, -1).map(([x, y]) => ({ x, y })),
      },
    ],
  });
  const ends = (e: ElkEdge) => {
    const s = e.sections![0];
    return [s.startPoint, s.endPoint];
  };

  it('leaves opposing edges alone when they are already apart', () => {
    const ab = edge('ab', 'a', 'b', [
      [100, 40],
      [200, 40],
    ]);
    const ba = edge('ba', 'b', 'a', [
      [200, 70],
      [100, 70],
    ]);
    separateOpposingEdges([ab, ba], (r) => r);
    expect(ends(ab)).toEqual([
      { x: 100, y: 40 },
      { x: 200, y: 40 },
    ]);
    expect(ends(ba)).toEqual([
      { x: 200, y: 70 },
      { x: 100, y: 70 },
    ]);
  });

  it('slides overlapping edges apart along the sides they meet', () => {
    const ab = edge('ab', 'a', 'b', [
      [100, 40],
      [200, 40],
    ]);
    const ba = edge('ba', 'b', 'a', [
      [200, 40],
      [100, 40],
    ]);
    separateOpposingEdges([ab, ba], (r) => r);
    // x stays on the node borders; only y moves
    expect(ends(ab)).toEqual([
      { x: 100, y: 44 },
      { x: 200, y: 44 },
    ]);
    expect(ends(ba)).toEqual([
      { x: 200, y: 36 },
      { x: 100, y: 36 },
    ]);
  });
});

describe('renderer: legend placement (elk)', () => {
  const container = (
    id: string,
    x: number,
    y: number,
    w: number,
    h: number,
    children: ElkNode[]
  ): ElkNode => ({
    id,
    x,
    y,
    width: w,
    height: h,
    labels: [{ text: id }],
    properties: { type: 'container' },
    children,
  });
  const at = (id: string, x: number, y: number): ElkNode => ({
    ...leaf(id),
    x,
    y,
  });

  const legendRect = (svg: string): Rect => {
    const m =
      /<g id="legend"><rect x="([\d.-]+)" y="([\d.-]+)" width="([\d.-]+)" height="([\d.-]+)"/.exec(
        svg
      );
    if (!m) throw new Error('no legend');
    return { x: +m[1], y: +m[2], w: +m[3], h: +m[4] };
  };
  const svgHeight = (svg: string) =>
    +/<svg width="[\d.]+" height="([\d.]+)"/.exec(svg)![1];
  const hits = (a: Rect, b: Rect) =>
    a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;

  // AWS -> VPC -> subnet, each filling nearly the whole canvas
  const nested = (leaves: ElkNode[]): ElkNode => ({
    id: 'root',
    width: 1000,
    height: 800,
    properties: { theme: 'dotted' },
    children: [
      container('aws', 20, 20, 960, 760, [
        container('vpc', 20, 40, 920, 700, [
          container('subnet', 20, 40, 880, 640, leaves),
        ]),
      ]),
    ],
  });

  it('is not pushed over the AWS/VPC borders by full-canvas containers', async () => {
    // a wide node beside a tall one leaves free space under the wide one
    const wide: ElkNode = { ...at('a', 40, 60), width: 400 };
    const tall: ElkNode = { ...at('b', 700, 60), height: 500 };
    const svg = await renderSvg(nested([wide, tall]));
    const l = legendRect(svg);
    const aws = nodeRect(svg, 'aws');
    // a clear spot existed, so the legend sits inside the canvas as drawn
    expect(l.y + l.h).toBeLessThanOrEqual(svgHeight(svg));
    expect(l.y).toBeLessThan(aws.y + aws.h);
    for (const f of [aws, nodeRect(svg, 'vpc'), nodeRect(svg, 'subnet')]) {
      const inside =
        l.x > f.x &&
        l.y > f.y &&
        l.x + l.w < f.x + f.w &&
        l.y + l.h < f.y + f.h;
      const outside = !hits(l, f);
      expect(inside || outside).toBe(true);
    }
    expect(hits(l, nodeRect(svg, 'a'))).toBe(false);
    expect(hits(l, nodeRect(svg, 'b'))).toBe(false);
  });

  const svgWidth = (svg: string) => +/<svg width="([\d.]+)"/.exec(svg)![1];

  /** The text of the SVG elements with this class, as boxes around their anchor. */
  const textBoxes = (svg: string, className: string): Rect[] => {
    const boxes: Rect[] = [];
    const pattern = new RegExp(
      `<text\\s+x="([\\d.-]+)"\\s+y="([\\d.-]+)"\\s+class="[^"]*${className}[^"]*"[^>]*>([^<]*)</text>`,
      'g'
    );
    for (const m of svg.matchAll(pattern)) {
      // generous: wider than the 9-11px fonts, centred on the anchor
      const w = m[3].length * 7 + 4;
      boxes.push({ x: +m[1] - w / 2, y: +m[2] - 12, w, h: 16 });
    }
    return boxes;
  };

  /** Every drawn edge, as thin boxes along its segments. */
  const edgeBoxes = (svg: string): Rect[] => {
    const boxes: Rect[] = [];
    for (const m of svg.matchAll(/<path d="([^"]+)"[^>]*marker-end=/g)) {
      const nums = (m[1].match(/-?\d+(?:\.\d+)?/g) ?? []).map(Number);
      const points: { x: number; y: number }[] = [];
      for (let i = 0; i + 1 < nums.length; i += 2) {
        points.push({ x: nums[i], y: nums[i + 1] });
      }
      for (let i = 0; i + 1 < points.length; i++) {
        const [a, b] = [points[i], points[i + 1]];
        boxes.push({
          x: Math.min(a.x, b.x) - 1,
          y: Math.min(a.y, b.y) - 1,
          w: Math.abs(a.x - b.x) + 2,
          h: Math.abs(a.y - b.y) + 2,
        });
      }
    }
    return boxes;
  };

  it('keeps the legend on the canvas, and clear of everything, when the diagram is narrower than it', async () => {
    // two nodes in one column joined by a labelled edge: 180px of diagram
    // against a legend that needs 200px
    const svg = await renderSvg({
      id: 'root',
      properties: { theme: 'dotted' },
      layoutOptions: { 'elk.algorithm': 'layered', 'elk.direction': 'DOWN' },
      children: [leaf('a'), leaf('b')],
      edges: [
        {
          id: 'e',
          sources: ['a'],
          targets: ['b'],
          labels: [{ text: 'calls' }],
        },
      ],
    });
    const l = legendRect(svg);
    const w = svgWidth(svg);

    // this really is the narrow case: the diagram fits in less than the
    // legend needs, and the canvas was sized from it, not the 800x600 fallback
    const a = nodeRect(svg, 'a');
    expect(a.x + a.w + 40).toBeLessThan(l.w + 40);
    expect(w).toBeLessThan(800);
    expect(svgHeight(svg)).toBeLessThan(600);

    // the legend is on the canvas ...
    expect(l.x).toBeGreaterThanOrEqual(0);
    expect(l.x + l.w).toBeLessThanOrEqual(w);
    expect(l.y + l.h).toBeLessThanOrEqual(svgHeight(svg));

    // ... and covers no node, edge, edge label or caption
    for (const id of ['a', 'b']) expect(hits(l, nodeRect(svg, id))).toBe(false);
    const edges = edgeBoxes(svg);
    const edgeLabels = textBoxes(svg, 'edge-label');
    const captions = textBoxes(svg, 'node-label');
    expect(edges.length).toBeGreaterThan(0);
    expect(edgeLabels.length).toBe(1);
    expect(captions.length).toBeGreaterThanOrEqual(2);
    for (const box of [...edges, ...edgeLabels, ...captions]) {
      expect(hits(l, box)).toBe(false);
    }
  });

  it('grows the canvas instead of covering the diagram when nothing is clear', async () => {
    // a wall of leaves across the whole subnet leaves no free 160x80 spot
    const wall: ElkNode[] = [];
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 5; y++) {
        wall.push(at(`n${x}-${y}`, 10 + x * 108, 10 + y * 120));
      }
    }
    const svg = await renderSvg(nested(wall));
    const l = legendRect(svg);
    const aws = nodeRect(svg, 'aws');
    expect(l.y).toBeGreaterThanOrEqual(aws.y + aws.h); // below the diagram
    expect(l.y + l.h).toBeLessThanOrEqual(svgHeight(svg));
    for (const n of wall) expect(hits(l, nodeRect(svg, n.id))).toBe(false);
  });
});

describe('renderer: unified direction support on non-ELK engines', () => {
  const directedYaml = (direction: 'LR' | 'RL' | 'TB' | 'BT') => `
version: "0.2"
metadata:
  name: "Direction Test"
  created: "2026-01-01"
layoutOptions:
  direction: ${direction}
infrastructure:
  clouds:
    - id: "aws-1"
      provider: "aws"
      region: "us-east-1"
      services:
        - id: "edge"
          service: "route53"
          name: "Edge"
        - id: "api"
          service: "lambda"
          name: "API"
connections:
  - id: "c1"
    from: "edge"
    to: "api"
    type: "api-call"
`;

  it.each(['custom', 'orthogonal'] as const)(
    'honours LR, RL, TB, and BT directions on %s engine',
    async (engine) => {
      const lr = await generateDiagramSvg(directedYaml('LR'), engine, false);
      expect(nodeRect(lr.svg, 'edge').x).toBeLessThan(
        nodeRect(lr.svg, 'api').x
      );

      const rl = await generateDiagramSvg(directedYaml('RL'), engine, false);
      expect(nodeRect(rl.svg, 'edge').x).toBeGreaterThan(
        nodeRect(rl.svg, 'api').x
      );

      const tb = await generateDiagramSvg(directedYaml('TB'), engine, false);
      expect(nodeRect(tb.svg, 'edge').y).toBeLessThan(
        nodeRect(tb.svg, 'api').y
      );

      const bt = await generateDiagramSvg(directedYaml('BT'), engine, false);
      expect(nodeRect(bt.svg, 'edge').y).toBeGreaterThan(
        nodeRect(bt.svg, 'api').y
      );
    }
  );

  const containerGridYaml = (direction: 'LR' | 'RL' | 'TB' | 'BT') => `
version: "0.2"
metadata:
  name: "Container Grid Direction"
  created: "2026-01-01"
infrastructure:
  clouds:
    - id: "aws-1"
      provider: "aws"
      region: "us-east-1"
      services:
        - id: "vpc"
          service: "vpc"
          name: "VPC"
          visual:
            layout:
              direction: ${direction}
        - id: "first"
          service: "route53"
          name: "First"
          configuration: { vpc: "vpc" }
        - id: "second"
          service: "lambda"
          name: "Second"
          configuration: { vpc: "vpc" }
`;

  it.each(['custom', 'orthogonal'] as const)(
    'honours explicit per-container direction without local edges on %s engine',
    async (engine) => {
      const lr = await generateDiagramSvg(
        containerGridYaml('LR'),
        engine,
        false
      );
      expect(nodeRect(lr.svg, 'first').x).toBeLessThan(
        nodeRect(lr.svg, 'second').x
      );

      const rl = await generateDiagramSvg(
        containerGridYaml('RL'),
        engine,
        false
      );
      expect(nodeRect(rl.svg, 'first').x).toBeGreaterThan(
        nodeRect(rl.svg, 'second').x
      );

      const tb = await generateDiagramSvg(
        containerGridYaml('TB'),
        engine,
        false
      );
      expect(nodeRect(tb.svg, 'first').y).toBeLessThan(
        nodeRect(tb.svg, 'second').y
      );

      const bt = await generateDiagramSvg(
        containerGridYaml('BT'),
        engine,
        false
      );
      expect(nodeRect(bt.svg, 'first').y).toBeGreaterThan(
        nodeRect(bt.svg, 'second').y
      );
    }
  );
});

it('keeps cost badges below captions and inside ELK cards', async () => {
  const service = leaf('Billing', { background: true });
  service.width = 52;
  service.height = 90;
  service.layoutOptions = {
    'elk.nodeSize.constraints': 'NODE_LABELS MINIMUM_SIZE',
    'elk.nodeSize.minimum': '(52, 90)',
  };
  const svg = await renderSvg(
    { id: 'root', children: [service] },
    'elk',
    undefined,
    undefined,
    { Billing: 0.31 }
  );
  const card = nodeRect(svg, 'Billing');
  const baseline = Number(
    /<text[^>]* y="([\d.]+)"[^>]*>Billing<\/text>/.exec(svg)?.[1]
  );
  const top = Number(
    /<rect[^>]* y="([\d.]+)"[^>]*height="14"[^>]*fill="#1E293B"/.exec(svg)?.[1]
  );
  expect(top).toBeGreaterThan(baseline + 4);
  expect(top + 14).toBeLessThanOrEqual(card.y + card.h);
});
