# Changelog - @mindfiredigital/adac-diagram

All notable changes to the adac-diagram package will be documented in this file.

## [Unreleased]

## [0.2.0] - 2026-12-01

### Added

- Declarative layout and styling: global `layoutOptions`, per-element `visual.layout` and `visual.style`, connection `layout` and `bidirectional`, and lengths in logical units resolved through `unitSize`. See the [declarative layout guide](../../docs/DECLARATIVE_LAYOUT.md).
- A default layout profile for ELK, `layoutOptions.defaults: v1` (the default) or `none`. Values the file declares always win.
- One warning per file from `adac diagram` and `adac validate` when declarative properties are used with the `custom`, `orthogonal` or `tsm` engine. `adac diagram --help` prints the engine support table.
- The legend is kept clear of the diagram. When there is no clear spot, the SVG grows (height by up to 120 px, width by up to 200 px).

### Changed

- **Breaking (0.x minor):** the `dagre` layout engine is removed. `layout: dagre` and `--layout dagre` fail with `Unsupported layout engine`; use `elk` (the default) or `custom`.
- Containers without declared padding are more compact: side and bottom padding go from 40 px to 30 px, and the top keeps a 60 px floor for the title.
- Edge ends on short sides are spaced differently, parallel edge runs are separated differently, `maxItemsPerLine` balances lines (7 items with a maximum of 3 become 3+2+2), and `minSize` no longer overwrites the size the builder computed.
- `adac diagram` prints every `Warning:` log line to stderr (exit codes are unchanged), and `adac validate` prints all validator warnings. Every ELK run logs one `Layout defaults applied:` line.
- AWS icons are in the separate package `@mindfiredigital/adac-icons-aws`. Install it next to `@mindfiredigital/adac-diagram` to get icons. GCP and Azure diagrams are drawn without icons in this release.
- The package declares no `@mindfiredigital/*` dependencies (its only dependencies are `elkjs` and `fs-extra`), ships self-contained type declarations and no sourcemaps, and requires Node 20 or newer.
- Licensed under Apache-2.0.

### Migration

- To get the 0.1.0 layout back (40 px padding and no default profile), set `layoutOptions.defaults: none`.
- Files that used `layout: dagre` must switch to `elk` or `custom`.
- To draw with the `custom` engine, set `layout: custom` or `layoutOptions.engine: custom` in the file, or pass `--layout custom`. When nothing is set the engine is `elk`, as in 0.1.0.

---

See [root CHANGELOG](../../CHANGELOG.md) for project-level changes.
