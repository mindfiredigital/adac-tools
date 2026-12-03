# Changelog

All notable changes to the ADAC (Architecture Diagram As Code) project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Initial public release features coming soon

### Changed

- Licensed under Apache-2.0: the root `LICENSE` and the published packages carry the Apache License 2.0
- Improved package.json structure across all 23 packages
- Enhanced commit message validation with package scopes
- Azure layout containers now emit renamed CSS classes together with legacy aliases; consumers should migrate to `azure-vnet`, `azure-subscription`, and `azure-subnet`.

### Fixed

- Fixed handlebars version vulnerability (CVE GHSA-2w6w-674q-4c4q)

### Deprecated

- Non-standard commit types removed from commitlint configuration

### Removed

- Removed ISC license references

### Security

- Added pnpm audit checks in CI/CD pipeline
- Upgraded vulnerable dependencies

## [@mindfiredigital/adac-diagram 0.2.0] - 2026-12-01

This is the only package published in this release. The validator is bundled into it, AWS icons come from the `@mindfiredigital/adac-icons-aws` 0.0.1 already on npm, and `@mindfiredigital/adac-core` stays at 0.1.0.

### Added

- Declarative layout and styling (ADAC 0.2): global `layoutOptions`, per-element `visual.layout` and `visual.style`, connection `layout` and `bidirectional`, and lengths in logical units resolved through `unitSize`. See the [declarative layout guide](docs/DECLARATIVE_LAYOUT.md).
- A default layout profile for ELK, `layoutOptions.defaults: v1` (the default) or `none`. Values the file declares always win.
- `layoutOptions.engine` picks the layout engine from the file. The command-line `--layout` wins over it, and it wins over the top-level `layout`. When none is set, the engine is `elk`, as in 0.1.0.
- One warning per file from `adac diagram` and `adac validate` when declarative properties are used with the `custom`, `orthogonal` or `tsm` engine. `adac diagram --help` prints the engine support table.
- The legend is kept clear of the diagram. When there is no clear spot, the SVG canvas grows (height by up to 120 px, width by up to 200 px).

### Changed

- **Breaking (0.x minor):** the `dagre` layout engine is removed. `layout: dagre` and `--layout dagre` fail with `Unsupported layout engine`; use `elk` (the default) or `custom`.
- With `defaults: v1`, containers without declared padding are more compact: side and bottom padding go from 40 px to 30 px, and the top keeps a 60 px floor for the title.
- Edge ends on short sides are spaced differently, parallel edge runs are separated differently, `maxItemsPerLine` balances lines (7 items with a maximum of 3 become 3+2+2), and `minSize` no longer overwrites the size the builder computed.
- `adac diagram` prints every `Warning:` log line to stderr (exit codes are unchanged), and `adac validate` prints all validator warnings. Every ELK run logs one `Layout defaults applied:` line.
- AWS icons are in the separate package `@mindfiredigital/adac-icons-aws`. Install it next to `@mindfiredigital/adac-diagram` to get icons. GCP and Azure diagrams are drawn without icons in this release.
- The package declares no `@mindfiredigital/*` dependencies (only `elkjs` and `fs-extra`), ships self-contained type declarations and no sourcemaps, requires Node 20 or newer, and is licensed under Apache-2.0.

### Migration

- To get the 0.1.0 layout back (40 px padding and no default profile), set `layoutOptions.defaults: none`.
- Files that used `layout: dagre` must switch to `elk` or `custom`.
- To draw with the `custom` engine, set `layout: custom` or `layoutOptions.engine: custom` in the file, or pass `--layout custom`. Declarative properties that `custom` does not support then produce the one warning described above.

## [0.1.0] - 2026-01-15

### Added

- Initial monorepo setup with 23 packages
- Core diagram generation engine
- CLI interface for ADAC
- Multiple layout engines (ELK and Custom)
- AWS, GCP, and Azure icon support
- Compliance framework validation (PCI-DSS, SOC2, HIPAA)
- Cost analysis capabilities
- Export to Terraform, Kubernetes, CloudFormation
- Web UI for visual diagram creation
- VS Code extension

### Changed

- Improved documentation across all packages

### Fixed

- Various bug fixes and improvements

## Per-Package Changelogs

Individual package changelogs are maintained in:

- `packages/*/CHANGELOG.md`

For detailed changes in specific packages, refer to:

- [adac-core CHANGELOG](packages/core/CHANGELOG.md)
- [adac-diagram CHANGELOG](packages/diagram/CHANGELOG.md)
- [adac-icons-aws CHANGELOG](packages/icons-aws/CHANGELOG.md)
- [adac-parser CHANGELOG](packages/parser/CHANGELOG.md)
- [adac-validator CHANGELOG](packages/validator/CHANGELOG.md)
- [adac-compliance CHANGELOG](packages/compliance/CHANGELOG.md)
- [adac-cost CHANGELOG](packages/cost/CHANGELOG.md)
- [adac-layout-elk CHANGELOG](packages/layout-elk/CHANGELOG.md)

- [adac-web CHANGELOG](packages/web/CHANGELOG.md)
- [adac-web-server CHANGELOG](packages/web-server/CHANGELOG.md)

---

**Changelog maintained by:** ADAC Team
**Last Updated:** 2026-04-15
