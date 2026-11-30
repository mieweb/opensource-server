# Opensource at MIE - Documentation

Documentation site for MIE's opensource Proxmox cluster, built with [Zensical](https://zensical.org/) and [Material for MkDocs](https://squidfunk.github.io/mkdocs-material/).

## Quick Start

```bash
make dev
```

Open http://localhost:8000 to preview the site.

## Build

```bash
make build
```

Output is in the `site/` directory.

Set `MANAGER_URL` when building for a different cluster so the homepage and sign-in guide link to its Manager. The build also publishes an installable agent skill at `skills/mieweb-os.zip`.
