"""Publish the deployment guide and its downloadable Agent Skills package."""

import argparse
import hashlib
import io
import json
import subprocess
import time
import zipfile
from pathlib import Path

import yaml

PROJECT = Path(__file__).resolve().parents[1]
SKILL_PATH = Path("skills/mieweb-os")
INDEX_PATH = Path(".well-known/agent-skills/index.json")
SITE = PROJECT / "site"
SOURCE = PROJECT / "docs" / SKILL_PATH

# List only reviewed public resources. A local log or cached credential in this
# directory must never become part of the downloadable skill.
RESOURCES = (
    "SKILL.md",
    "agents/openai.yaml",
    "references/automation.md",
    "references/manager.md",
    "scripts/check_manager.py",
)


def read_skill():
    return {name: (SOURCE / name).read_bytes() for name in RESOURCES}


def publish(files, site):
    header = files["SKILL.md"].decode().split("---\n", 2)
    if len(header) != 3 or header[0]:
        raise ValueError("SKILL.md must begin with YAML frontmatter")
    metadata = yaml.safe_load(header[1])
    if metadata["name"] != SKILL_PATH.name or not metadata["description"]:
        raise ValueError("SKILL.md needs a matching name and a description")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as archive:
        for path, content in sorted(files.items()):
            # ZipInfo has a fixed timestamp. Stored bytes avoid OS, filesystem
            # timestamp and compression library differences between releases.
            entry = zipfile.ZipInfo(path)
            entry.create_system = 3
            entry.external_attr = 0o100644 << 16
            archive.writestr(entry, content)

    package = buffer.getvalue()
    digest = hashlib.sha256(package).hexdigest()
    versioned = SKILL_PATH.with_name(f"{SKILL_PATH.name}-{digest}.zip")
    index = {
        "$schema": "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
        "skills": [{
            "name": metadata["name"],
            "description": metadata["description"],
            "type": "archive",
            "url": f"/{versioned.as_posix()}",
            "digest": f"sha256:{digest}",
        }],
    }
    for path, content in files.items():
        target = site / SKILL_PATH / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(content)
    (site / versioned).write_bytes(package)
    (site / SKILL_PATH.with_suffix(".zip")).write_bytes(package)
    (site / "llms.txt").write_text(
        "# MIE OpenSource Server\n\n"
        "> Deploy and operate applications on this cluster.\n\n"
        "## Deployment\n\n"
        f"- [Read the deployment skill](/{SKILL_PATH.as_posix()}/SKILL.md)\n"
        f"- [Discover installable skills](/{INDEX_PATH.as_posix()})\n",
        encoding="utf-8",
    )
    target = site / INDEX_PATH
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(index, indent=2) + "\n", encoding="utf-8")


def preview(address):
    # Zensical clears site/ at startup, then serves static files from it.
    # Let it handle docs live reload and refresh our small bundle on edits.
    with subprocess.Popen(["zensical", "serve", "--dev-addr", address], cwd=PROJECT) as server:
        previous = None
        try:
            while server.poll() is None:
                if (SITE / "index.html").exists():
                    files = read_skill()
                    if files != previous or not (SITE / INDEX_PATH).exists():
                        publish(files, SITE)
                        previous = files
                time.sleep(0.5)
        finally:
            if server.poll() is None:
                server.terminate()
        return server.wait()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dev", action="store_true", help="serve the site with live reload")
    parser.add_argument("--dev-addr", default="localhost:8000")
    args = parser.parse_args()
    if args.dev:
        try:
            raise SystemExit(preview(args.dev_addr))
        except KeyboardInterrupt:
            pass
    else:
        publish(read_skill(), SITE)
