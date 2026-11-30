"""Check what an agent can discover starting from the built homepage."""

import hashlib
import json
import re
import unittest
import zipfile
from html.parser import HTMLParser
from urllib.parse import unquote, urljoin, urlsplit

from publish_skill import SITE, SOURCE


class HomepageLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = set()

    def handle_starttag(self, tag, attrs):
        href = dict(attrs).get("href")
        if tag == "a" and href:
            self.paths.add(unquote(urlsplit(urljoin("/", href)).path))


class PublishedSkillTest(unittest.TestCase):
    def test_homepage_and_discovery_lead_to_the_same_skill(self):
        homepage = HomepageLinks()
        homepage.feed((SITE / "index.html").read_text())
        raw = "/skills/mieweb-os/SKILL.md"
        self.assertIn(raw, homepage.paths)
        self.assertIn(raw, (SITE / "llms.txt").read_text())
        skill = (SITE / raw[1:]).read_bytes()
        self.assertEqual(skill, (SOURCE / "SKILL.md").read_bytes())

        index = json.loads((SITE / ".well-known/agent-skills/index.json").read_text())
        self.assertEqual(index["$schema"], "https://schemas.agentskills.io/discovery/0.2.0/schema.json")
        entry, = index["skills"]
        self.assertEqual((entry["name"], entry["type"]), ("mieweb-os", "archive"))
        package = SITE / entry["url"].lstrip("/")
        digest = hashlib.sha256(package.read_bytes()).hexdigest()
        self.assertEqual(entry["digest"], f"sha256:{digest}")
        self.assertIn(digest, package.name)
        stable = "/skills/mieweb-os.zip"
        self.assertIn(stable, homepage.paths)
        self.assertEqual((SITE / stable[1:]).read_bytes(), package.read_bytes())

        with zipfile.ZipFile(package) as archive:
            self.assertEqual(archive.read("SKILL.md"), skill)
            for target in re.findall(r"\]\(([^)]+)\)", skill.decode()):
                link = urlsplit(target)
                if not link.scheme and link.path:
                    self.assertIn(link.path, archive.namelist())
            for name in archive.namelist():
                self.assertEqual(archive.read(name), (SOURCE / name).read_bytes())
                self.assertEqual(archive.read(name), (SITE / "skills/mieweb-os" / name).read_bytes())
