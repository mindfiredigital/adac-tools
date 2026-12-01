import { defineConfig } from 'tsup';

// The ES module bundle contains CommonJS modules (the layout builder, fs-extra
// and what it uses) that call require(), and ES modules have no require: esbuild
// replaces each call with a shim that throws "Dynamic require of ... is not
// supported", so the file could not even be loaded in Node. In Node this gives
// the bundle a real require, and the __dirname that the icon lookup reads (an ES
// module has none). In a browser both are skipped (no process.versions.node
// there), so loading the file runs nothing from Node and the bundle gets no Node
// import that a browser bundler would reject. tsup's own `shims` option is not
// used for this: it puts `import ... from "path"` and "url" at the top of the
// bundle and calls them while it loads.
const ESM_NODE_GLOBALS = [
  "const require = typeof process !== 'undefined' && process.versions && process.versions.node",
  "  ? (await import('node:module')).createRequire(import.meta.url)",
  '  : undefined;',
  'const __dirname = require',
  "  ? require('node:path').dirname(require('node:url').fileURLToPath(import.meta.url))",
  '  : undefined;',
].join('\n');

export default defineConfig({
  entry: ['src/index.ts'],
  format: ['cjs', 'esm'],
  // the published types must not import the unpublished workspace packages;
  // the validator is a dependency, so its import stays. The second pattern
  // lets the bundler follow the relative imports inside those packages' own
  // declaration files; without it they stay as './types.js' in the output.
  dts: {
    resolve: [
      /^@mindfiredigital\/adac-(parser|layout-core|layout-elk)$/,
      /^\.\.?\//,
    ],
  },
  clean: true,
  splitting: false,
  sourcemap: false,
  minify: false,
  // the ES module build reads __dirname to find the icon packages; the banner
  // defines it (see above), the CommonJS build has its own
  esbuildOptions(options, { format }) {
    if (format === 'esm') options.banner = { js: ESM_NODE_GLOBALS };
  },
  // Bundle internal workspace packages and key external dependencies
  noExternal: [
    '@mindfiredigital/adac-parser',
    '@mindfiredigital/adac-layout-core',
    '@mindfiredigital/adac-layout-elk',
    'elkjs',
    'fs-extra',
  ],
  external: ['web-worker'],
});
