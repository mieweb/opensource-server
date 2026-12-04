"""Acceptance checks inside the disposable Linux fixture created by lxc.sh."""
import base64
import json
import os
from pathlib import Path
import subprocess
import time
import unittest


GUEST = {
    "siteId": 1, "containerId": 42, "vmid": 1541, "hostname": "os541-lxc-guest",
    "macAddress": "02:00:00:00:15:41", "owner": "fixture",
}
ROOTFS = Path("/var/lib/lxc/1541/rootfs")


def execute(argv, site_domain="site1.test", **guest):
    request = {**GUEST, **guest, "argv": argv}
    reply = subprocess.run(
        ["/usr/local/sbin/mieweb-guest-exec", "1", site_domain],
        input=json.dumps(request), text=True, capture_output=True, check=True,
        timeout=45, env={**os.environ, "SSH_ORIGINAL_COMMAND": "mieweb-guest-exec"},
    )
    return json.loads(reply.stdout)


class GuestExecTests(unittest.TestCase):
    def test_version_and_denial(self):
        guest_pid = subprocess.check_output(["lxc-info", "-n", "1541", "-pH"], text=True).strip()
        self.assertEqual(Path(f"/proc/{guest_pid}/uid_map").read_text().split(), ["0", "100000", "65536"])
        self.assertEqual(execute(["node", "--version"], site_domain="other.test"), {"error": "exec_forbidden"})
        result = execute(["node", "--version"])
        self.assertEqual(result["exitCode"], 0)
        self.assertRegex(base64.b64decode(result["stdout"]), rb"^v24\.")
        self.assertEqual(execute(["node", "--version"], owner="someone-else"), {"error": "guest_identity_mismatch"})

    def test_arguments_user_and_nonzero(self):
        args = ["two words", "", "--site", "$HOME", "a\nb"]
        script = """process.stdout.write(JSON.stringify([process.getuid(),process.getgid(),...process.argv.slice(1)]));
                    process.stderr.write(Buffer.from([255,0])); process.exitCode = 7"""
        result = execute(["node", "-e", script, "--", *args])
        self.assertEqual(result["exitCode"], 7)
        self.assertEqual(json.loads(base64.b64decode(result["stdout"])), [1000, 1000, *args])
        self.assertEqual(base64.b64decode(result["stderr"]), bytes([255, 0]))
        self.assertFalse(result["stdoutTruncated"])
        self.assertFalse(result["stderrTruncated"])

    def test_grant_matches_guest_identity(self):
        grant = Path("/etc/mieweb/guest-exec-root/1/42.json")
        grant.parent.mkdir(parents=True, exist_ok=True)
        identity = {key: GUEST[key] for key in ["vmid", "hostname", "macAddress", "owner"]}
        try:
            for owner, expected in [("previous-owner", b"1000\n"), (GUEST["owner"], b"0\n")]:
                grant.write_text(json.dumps({**identity, "owner": owner}))
                result = execute(["id", "-u"])
                self.assertEqual(base64.b64decode(result["stdout"]), expected)
        finally:
            grant.unlink(missing_ok=True)

    def test_stream_limits(self):
        script = "process.stdout.write(Buffer.alloc(65537, 65)); process.stderr.write(Buffer.alloc(65536, 66))"
        result = execute(["node", "-e", script])
        self.assertEqual(result["exitCode"], 0)
        self.assertEqual(base64.b64decode(result["stdout"]), b"A" * 65536)
        self.assertEqual(base64.b64decode(result["stderr"]), b"B" * 65536)
        self.assertTrue(result["stdoutTruncated"])
        self.assertFalse(result["stderrTruncated"])

    def test_detached_children_and_timeout(self):
        # A detached child that outlives the runner would create this file.
        marker = ROOTFS / "tmp" / "detached-marker"
        for timeout in [False, True]:
            with self.subTest(timeout=timeout):
                delay = 32000 if timeout else 1200
                child = f"setTimeout(() => require('fs').writeFileSync('/tmp/detached-marker','ran'), {delay})"
                script = ("require('child_process').spawn(process.execPath, ['-e', "
                          + json.dumps(child) + "], {detached:true, stdio:'inherit'}).unref()")
                if timeout:
                    script += "; setTimeout(() => {}, 45000)"
                start = time.monotonic()
                result = execute(["node", "-e", script])
                if timeout:
                    self.assertEqual(result, {"error": "exec_timeout"})
                else:
                    self.assertEqual(result["exitCode"], 0)
                time.sleep(max(0, delay / 1000 + 1 - (time.monotonic() - start)))
                self.assertFalse(marker.exists())
                self.assertFalse(list(Path("/sys/fs/cgroup").rglob("mieweb-exec-*")))


if __name__ == "__main__":
    unittest.main(verbosity=2)
