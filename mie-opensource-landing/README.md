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

The homepage links to the deployment guide, raw Markdown and downloadable skill. Edit the skill in [docs/skills/mieweb-os](docs/skills/mieweb-os/SKILL.md). The build generates its ZIP, the discovery index at `/.well-known/agent-skills/index.json` and the `/llms.txt` entry from that source.

For a different cluster, build the docs package with its public Manager origin, for example `MANAGER_URL=https://manager.example.org make deb`. When building the docs image from the repository's `images/` directory, use `docker buildx bake --set builder.args.MANAGER_URL=https://manager.example.org docs`. This setting is baked into the published HTML.
