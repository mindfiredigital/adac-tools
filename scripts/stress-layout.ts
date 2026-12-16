// Run with pnpm exec tsx scripts/stress-layout.ts
import assert from 'node:assert/strict';
import { dump } from 'js-yaml';
import { generateDiagramSvg } from '../packages/core/src/generator.js';

for (const count of [250, 500, 1000]) {
  const services = Array.from({ length: count }, (_, i) => ({
    id: 'worker-' + i,
    name: 'Worker ' + i,
    service: 'lambda',
  }));
  for (const shape of ['path', 'fan', 'pairs']) {
    const connections = [];
    for (let i = 1; i < count; i += shape === 'pairs' ? 2 : 1) {
      connections.push({
        id: 'call-' + i,
        from: services[shape === 'fan' ? 0 : i - 1].id,
        to: services[i].id,
        type: 'api-call',
      });
    }
    const yaml = dump({
      version: '0.2',
      metadata: { name: shape, created: '2026-01-01' },
      infrastructure: {
        clouds: [
          { id: 'cloud', provider: 'aws', region: 'us-east-1', services },
        ],
      },
      connections,
    });
    const start = performance.now();
    const { svg } = await generateDiagramSvg(
      yaml,
      'elk',
      false,
      undefined,
      'monthly',
      true
    );
    const ids = new Set(
      [...svg.matchAll(/id="node-(worker-\d+)"/g)].map((m) => m[1])
    );
    assert.equal(ids.size, count);
    assert.equal(svg.match(/class="aws-edge"/g)?.length, connections.length);
    assert.doesNotMatch(svg, /(?:NaN|Infinity)\b/);
    const [, w, h] = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg)!;
    assert.ok(+w > 0 && +h > 0 && Math.max(+w / +h, +h / +w) < 5);
    console.log(
      shape,
      count,
      w + 'x' + h,
      Math.round(performance.now() - start) + 'ms'
    );
  }
}
