import { describe, expect, it, vi } from 'vitest';
import { layoutQuality, selectLayout } from '../src/layout-quality.js';
import type { ElkNode } from '../src/types.js';

function fixture(): ElkNode {
  return {
    id: 'root',
    width: 700,
    height: 1400,
    children: Array.from({ length: 16 }, (_, i) => ({
      id: 'n' + i,
      x: i % 2 ? 480 : 40,
      y: 40 + Math.floor(i / 2) * 160,
      width: 52,
      height: 90,
    })),
    edges: Array.from({ length: 8 }, (_, i) => ({
      id: 'e' + i,
      sources: ['n' + i * 2],
      targets: ['n' + (i * 2 + 1)],
      sections: [
        {
          id: 's' + i,
          startPoint: { x: 92, y: 71 + i * 160 },
          endPoint: { x: 480, y: 71 + i * 160 },
        },
      ],
    })),
  };
}

describe('layout comparison', () => {
  it('counts crossings in absolute coordinates and ignores endpoint contacts', () => {
    const g = fixture();
    const second = g.edges![1];
    second.container = 'n0';
    second.sections = [
      {
        id: 'vertical',
        startPoint: { x: 110, y: 0 },
        endPoint: { x: 110, y: 80 },
      },
    ];
    expect(layoutQuality(g).crossings).toBe(1);
    second.sections[0].startPoint.y = 31;
    expect(layoutQuality(g).crossings).toBe(0);
  });

  it('prefers shorter routes and fewer bends', () => {
    const g = fixture();
    const original = layoutQuality(g);
    g.edges![0].sections![0].bendPoints = [
      { x: 92, y: 120 },
      { x: 480, y: 120 },
    ];
    const detour = layoutQuality(g);
    expect(detour.score).toBeGreaterThan(original.score);
    expect(detour.bends).toBe(2);
  });

  it('keeps a usable baseline if the second pass fails or loses an edge', async () => {
    for (const fail of [false, true]) {
      const run = vi.fn(async (g: ElkNode) => {
        if (g.layoutOptions) {
          if (fail) throw new Error('unsupported placement');
          g.edges!.pop();
        }
        return g;
      });
      const result = await selectLayout(fixture(), run);
      expect(run).toHaveBeenCalledTimes(2);
      expect(result.layout.edges).toHaveLength(8);
    }
  });

  it('selects a compact alternative without mutating explicit sibling order', async () => {
    const g = fixture();
    g.properties = { preserveOrder: true };
    g.children!.reverse();
    const order = g.children!.map((n) => n.id);
    const result = await selectLayout(g, async (input) => {
      expect(input.children!.map((n) => n.id)).toEqual(order);
      if (!input.layoutOptions) input.height = 5000;
      return input;
    });
    expect(result.layout.height!).toBeLessThan(5000);
  });

  it('bypasses ELK for a pure fan and retains all branches without mutating input', async () => {
    const g = fixture();
    g.properties = { adaptiveFlow: true };
    g.edges = g
      .children!.slice(1)
      .map((n) => ({ id: 'to-' + n.id, sources: ['n0'], targets: [n.id] }));
    const run = vi.fn(async (input: ElkNode) => input);
    const result = await selectLayout(g, run);
    expect(run).not.toHaveBeenCalled();
    expect(result.layout.edges!.every((e) => e.sections?.length === 1)).toBe(
      true
    );
    expect(g.edges[0].sections).toBeUndefined();
  });
});
