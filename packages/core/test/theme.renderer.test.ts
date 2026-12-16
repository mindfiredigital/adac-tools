import { describe, it, expect } from 'vitest';
import { generateDiagramSvg } from '../src/generator.js';
import { renderSvg } from '../src/renderer.js';

const BASE_YAML = `
version: "0.2"
metadata:
  name: Request Pipeline
  created: "2026-01-01"
infrastructure:
  clouds:
    - id: aws-main
      provider: aws
      region: us-east-1
      services:
        - id: users
          service: iam
          name: Users
        - id: vpc
          service: vpc
          name: VPC
        - id: pub
          service: subnet
          name: Public subnet
          configuration:
            vpc: vpc
            type: public
        - id: alb
          service: alb
          name: Load Balancer
          configuration:
            subnet: pub
        - id: priv
          service: subnet
          name: Private subnet
          configuration:
            vpc: vpc
            type: private
        - id: api
          service: ecs-fargate
          name: API Service
          configuration:
            subnet: priv
        - id: queue
          service: sqs
          name: Queue
          configuration:
            subnet: priv
connections:
  - id: c1
    from: users
    to: alb
    type: api-call
    label: HTTPS
  - id: c2
    from: alb
    to: api
    type: api-call
  - id: c3
    from: api
    to: queue
    type: api-call
    style: dashed
    color: "#16A34A"
    label: Async messaging
`;

describe('Issue #105 Theme & Palette Rendering', () => {
  it('renders clean default format when theme is omitted', async () => {
    const { svg } = await generateDiagramSvg(BASE_YAML, 'elk', true);

    expect(svg).toContain(
      'class="theme-clean theme-corner-icon theme-has-label-size"'
    );
    expect(svg).toContain('--canvas-bg: #FFFFFF;');
    expect(svg).toContain('--aws-edge: #232F3E;');
    expect(svg).toContain('--label-size: 12px;');
    expect(svg).not.toContain('fill="url(#dotGrid)"');
    expect(svg).toContain(
      '<text x="24" y="30" class="diagram-title">Request Pipeline</text>'
    );
    expect(svg).not.toMatch(/class="[^"]*title-pill/);
    expect(svg).toContain('<g id="legend">');
    expect(svg).not.toContain('class="legend-box"');
  });

  it('renders dotted theme with dotGrid, pill headers, and boxed legend when theme: dotted is set', async () => {
    const dottedYaml = `${BASE_YAML}
layoutOptions:
  theme: dotted
`;
    const { svg } = await generateDiagramSvg(dottedYaml, 'elk', true);

    expect(svg).toContain('background-color: #EEF2F7;');
    expect(svg).toContain('fill="url(#dotGrid)"');
    expect(svg).toMatch(/class="[^"]*aws-vpc title-pill"/);
    expect(svg).toContain('class="legend-box"');
    expect(svg).not.toMatch(/<svg[^>]*class="[^"]*theme-clean/);
    expect(svg).not.toContain('<text x="24" y="30" class="diagram-title">');
  });

  it('renders default theme with corner-icon, diagram title, palette, edge styles, and unboxed legend', async () => {
    const defaultYaml = `${BASE_YAML}
layoutOptions:
  theme: default
  containerStyle: corner-icon
  labelSize: 12
  palette:
    canvas: "#FFFFFF"
    edge: "#232F3E"
    text: "#232F3E"
    container:
      vpc:
        border: "#8C4FFF"
      subnet-public:
        fill: "#E9F3E6"
      subnet-private:
        fill: "#E6F6F7"
`;
    const { svg } = await generateDiagramSvg(defaultYaml, 'elk', true);

    // SVG theme classes and CSS vars
    expect(svg).toContain(
      'class="theme-clean theme-corner-icon theme-has-label-size"'
    );
    expect(svg).toContain('--canvas-bg: #FFFFFF;');
    expect(svg).toContain('--aws-edge: #232F3E;');
    expect(svg).toContain('--label-size: 12px;');

    // No dotGrid rect on canvas
    expect(svg).not.toContain('fill="url(#dotGrid)"');

    // Diagram title top-left
    expect(svg).toContain(
      '<text x="24" y="30" class="diagram-title">Request Pipeline</text>'
    );

    // Corner-icon container headers (no title-pill)
    expect(svg).not.toMatch(/class="[^"]*title-pill/);
    expect(svg).toContain('text-anchor="start"');

    // Palette container overrides
    expect(svg).toContain('stroke: #8C4FFF;');
    expect(svg).toContain('fill: #E9F3E6;');
    expect(svg).toContain('fill: #E6F6F7;');

    // Per-connection dashed + custom color + label
    expect(svg).toContain('stroke: #16A34A; stroke-dasharray: 6 4;');
    expect(svg).toContain('Async messaging');
    expect(svg).toContain('id="arrow-custom-0"');

    // Clean unboxed horizontal legend (no legend-box)
    expect(svg).toContain('<g id="legend">');
    expect(svg).not.toContain('class="legend-box"');

    // Sharp container corners (0px radius) and container accent label colors in clean theme
    expect(svg).toContain('rx="0" ry="0"');
    expect(svg).not.toContain('rx="14" ry="14"');
    expect(svg).toContain('style="fill: #0073BB; font-size: 12px;"');
    expect(svg).toContain('style="fill: #8C4FFF; font-size: 12px;"');

    // Public subnet (public_access: true) receives #3F7D20 label color in clean theme
    const publicSubnetSvg = await generateDiagramSvg(
      defaultYaml.replace('type: public', 'public_access: true'),
      'elk',
      true
    );
    expect(publicSubnetSvg.svg).toContain(
      'style="fill: #3F7D20; font-size: 12px;"'
    );

    // .node-icon-bg-plain overrides .node-icon-bg in stylesheet order
    const bgIdx = svg.indexOf('.node-icon-bg {');
    const plainIdx = svg.indexOf('.node-icon-bg-plain {');
    expect(bgIdx).toBeGreaterThan(-1);
    expect(plainIdx).toBeGreaterThan(bgIdx);
  });

  it('applies per-element visual.style overrides on top of palette', async () => {
    const yaml = `
version: "0.2"
metadata:
  name: Override Test
  created: "2026-01-01"
layoutOptions:
  theme: default
  palette:
    container:
      vpc:
        border: "#8C4FFF"
        fill: "#FFFFFF"
infrastructure:
  clouds:
    - id: aws-main
      provider: aws
      region: us-east-1
      services:
        - id: vpc
          service: vpc
          name: Custom VPC
          visual:
            style:
              border: "#DC2626"
              fill: "#FEF2F2"
              textColor: "#991B1B"
              labelSize: 14
        - id: api
          service: lambda
          name: Lambda
          configuration:
            vpc: vpc
          visual:
            style:
              fill: "#FFF7ED"
              border: "#EA580C"
              textColor: "#9A3412"
              labelSize: 13
connections: []
`;
    const { svg } = await generateDiagramSvg(yaml, 'elk', true);

    expect(svg).toContain('fill: #FEF2F2; stroke: #DC2626;');
    expect(svg).toContain('style="fill: #991B1B; font-size: 14px;"');
    expect(svg).toContain('fill: #FFF7ED; stroke: #EA580C;');
    expect(svg).toContain('style="fill: #9A3412; font-size: 13px;"');
  });

  it('supports corner-icon and clean theme on orthogonal layout without title-pill collisions', async () => {
    const cleanOrthoYaml = `${BASE_YAML}
layoutOptions:
  theme: default
  containerStyle: corner-icon
  labelSize: 12
`;
    const { svg } = await generateDiagramSvg(
      cleanOrthoYaml,
      'orthogonal',
      true
    );

    expect(svg).toContain('data-layout="orthogonal"');
    expect(svg).toContain('theme-clean theme-corner-icon');
    expect(svg).not.toMatch(/class="[^"]*title-pill/);
    expect(svg).not.toContain('class="legend-box"');

    // Verify no rendered edge path crosses any corner-header text anchor band
    const headerMatches = [
      ...svg.matchAll(
        /<text[^>]*x="([0-9.]+)"[^>]*y="([0-9.]+)"[^>]*class="[^"]*container-label[^"]*"[^>]*>([^<]+)<\/text>/g
      ),
    ];
    expect(headerMatches.length).toBeGreaterThan(0);
    const pathMatches = [...svg.matchAll(/<path[^>]*d="M([^"]+)"/g)];
    for (const hm of headerMatches) {
      const hx = Number(hm[1]);
      const hy = Number(hm[2]);
      const hw = hm[3].length * 7;
      for (const pm of pathMatches) {
        const coords = [...pm[1].matchAll(/([0-9.]+),([0-9.]+)/g)].map((m) => ({
          x: Number(m[1]),
          y: Number(m[2]),
        }));
        for (let i = 0; i < coords.length - 1; i++) {
          const a = coords[i];
          const b = coords[i + 1];
          const x0 = Math.min(a.x, b.x);
          const x1 = Math.max(a.x, b.x);
          const y0 = Math.min(a.y, b.y);
          const y1 = Math.max(a.y, b.y);
          const crossesHeader =
            x1 > hx && x0 < hx + hw && y1 > hy - 8 && y0 < hy + 8;
          expect(crossesHeader).toBe(false);
        }
      }
    }
  });

  it('applies labelSize to dotted-theme edge labels, per-container corner-icon class, and escapes style attributes', async () => {
    const svg = await renderSvg(
      {
        id: 'root',
        width: 400,
        height: 240,
        properties: {
          theme: 'dotted',
          labelSize: 24,
          palette: {
            edge: 'red" onpointerover="alert(1)',
          },
          cssClass: 'aws-root',
        },
        children: [
          {
            id: 'vpc',
            x: 20,
            y: 20,
            width: 320,
            height: 180,
            labels: [{ text: 'Mixed VPC' }],
            properties: {
              type: 'container',
              cssClass: 'aws-vpc',
              containerStyle: 'corner-icon',
            },
            children: [
              {
                id: 'a',
                x: 20,
                y: 50,
                width: 60,
                height: 90,
                labels: [{ text: 'A' }],
                properties: { type: 'service', cssClass: 'aws-service' },
              },
            ],
          },
        ],
        edges: [
          {
            id: 'e1',
            sources: ['a'],
            targets: ['a'],
            properties: { color: 'blue" onclick="alert(2)' },
            sections: [
              {
                id: 's1',
                startPoint: { x: 40, y: 70 },
                endPoint: { x: 80, y: 70 },
              },
            ],
          },
        ],
      },
      'orthogonal'
    );

    expect(svg).toContain('svg.theme-has-label-size .edge-label');
    expect(svg).toContain('corner-icon-label');
    expect(svg).not.toContain('onpointerover="alert(1)"');
    expect(svg).not.toContain('onclick="alert(2)"');
    expect(svg).toContain('&quot;');
  });

  it('renders clean theme directly via renderSvg', async () => {
    const svg = await renderSvg(
      {
        id: 'root',
        width: 400,
        height: 240,
        properties: {
          theme: 'default',
          containerStyle: 'corner-icon',
          labelSize: 12,
          diagramTitle: 'Direct Render',
          cssClass: 'aws-root',
        },
        children: [
          {
            id: 'n1',
            x: 40,
            y: 60,
            width: 80,
            height: 80,
            labels: [{ text: 'Service A' }],
            properties: { type: 'node' },
          },
          {
            id: 'n2',
            x: 220,
            y: 60,
            width: 80,
            height: 80,
            labels: [{ text: 'Service B' }],
            properties: { type: 'node' },
          },
        ],
        edges: [
          {
            id: 'e1',
            sources: ['n1'],
            targets: ['n2'],
            labels: [{ text: 'gRPC' }],
            properties: { style: 'dashed', dashed: true, color: '#2563EB' },
            sections: [
              {
                id: 's1',
                startPoint: { x: 120, y: 100 },
                endPoint: { x: 220, y: 100 },
              },
            ],
          },
        ],
      },
      'elk'
    );

    expect(svg).toContain('Direct Render');
    expect(svg).toContain('stroke: #2563EB; stroke-dasharray: 6 4;');
    expect(svg).toContain('gRPC');
  });

  it('scales leaf icons, node boxes, container height, and canvas bounds from global layoutOptions.iconSize and supports borderStyle/showIcon', async () => {
    const smallYaml = `
version: "0.2"
metadata:
  name: Scaled Diagram
  created: "2026-01-01"
layoutOptions:
  theme: default
  containerStyle: corner-icon
  iconSize:
    width: 42
    height: 42
infrastructure:
  clouds:
    - id: aws-main
      provider: aws
      region: us-east-1
      services:
        - id: vpc
          type: container
          subtype: vpc
          name: VPC
          runs: [api, db]
          visual:
            layout:
              direction: TB
              gap: 0.3
            style:
              border: "#E6A100"
              borderStyle: dashed
        - id: hidden-wrap
          type: container
          subtype: custom
          name: " "
          runs: [user]
          visual:
            style:
              borderless: true
              showIcon: false
        - id: api
          service: lambda
          name: API
        - id: db
          service: s3
          name: Database
        - id: user
          service: iam
          name: Users
connections:
  - id: c1
    from: user
    to: api
    type: api-call
  - id: c2
    from: api
    to: db
    type: database-query
`;
    const largeYaml = smallYaml.replace(
      'width: 42\n    height: 42',
      'width: 72\n    height: 72'
    );
    const [smallRes, largeRes] = await Promise.all([
      generateDiagramSvg(smallYaml, 'elk', true),
      generateDiagramSvg(largeYaml, 'elk', true),
    ]);

    expect(largeRes.svg).toContain('width="72" height="72"');
    expect(largeRes.svg).toContain('stroke-dasharray: 5 3;');

    const canvasSize = (svg: string) => {
      const m = /<svg width="([\d.]+)" height="([\d.]+)"/.exec(svg);
      return m ? { w: +m[1], h: +m[2] } : { w: 0, h: 0 };
    };
    const smallCanvas = canvasSize(smallRes.svg);
    const largeCanvas = canvasSize(largeRes.svg);
    expect(largeCanvas.w).toBeGreaterThan(smallCanvas.w);
    expect(largeCanvas.h).toBeGreaterThan(smallCanvas.h);
  });

  it('renders a decent SVG with inline CSS fallbacks when YAML omits all layout and style config', async () => {
    for (const engine of ['elk', 'orthogonal', 'custom'] as const) {
      const { svg } = await generateDiagramSvg(BASE_YAML, engine, true);
      const dims = /<svg width="([\d.]+)" height="([\d.]+)"/.exec(svg);
      expect(Number(dims?.[1])).toBeGreaterThan(100);
      expect(Number(dims?.[2])).toBeGreaterThan(100);

      expect(svg).toContain(
        'class="theme-clean theme-corner-icon theme-has-label-size"'
      );
      expect(svg).toContain('--canvas-bg: #FFFFFF;');
      expect(svg).toContain('--aws-edge: #232F3E;');
      expect(svg).toContain('--text-900: #232F3E;');
      expect(svg).toContain('--aws-vpc-border: #8C4FFF;');
      expect(svg).toContain('--label-size: 12px;');
      expect(svg).not.toMatch(/var\(--[a-z0-9-]+\)/);
    }
  });

  it('resolves clean default theme, palette, and CSS fallbacks when renderSvg is called with empty properties', async () => {
    const svg = await renderSvg(
      {
        id: 'root',
        width: 400,
        height: 240,
        children: [
          {
            id: 'vpc',
            x: 20,
            y: 20,
            width: 320,
            height: 180,
            labels: [{ text: 'Bare VPC' }],
            properties: { type: 'container', cssClass: 'aws-vpc' },
            children: [
              {
                id: 'svc',
                x: 20,
                y: 50,
                width: 60,
                height: 90,
                labels: [{ text: 'API' }],
                properties: { type: 'service' },
              },
            ],
          },
        ],
        edges: [
          {
            id: 'e1',
            sources: ['svc'],
            targets: ['svc'],
            sections: [
              {
                id: 's1',
                startPoint: { x: 40, y: 70 },
                endPoint: { x: 80, y: 70 },
              },
            ],
          },
        ],
      },
      'elk'
    );

    expect(svg).toContain(
      'class="theme-clean theme-corner-icon theme-has-label-size"'
    );
    expect(svg).toContain('--canvas-bg: #FFFFFF;');
    expect(svg).toContain('--aws-edge: #232F3E;');
    expect(svg).toContain('--text-900: #232F3E;');
    expect(svg).toContain('--aws-vpc-border: #8C4FFF;');
    expect(svg).not.toMatch(/var\(--[a-z0-9-]+\)/);
  });
});
