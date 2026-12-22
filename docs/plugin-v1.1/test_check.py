"""Black-box tests for the v1.1 validator. All signing keys are ephemeral."""

import hashlib
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

ROOT = Path(__file__).resolve().parent
DRAFT = ROOT / "template/plugin.draft.json"
REPORT = ROOT / "template/report.example.json"


class CheckTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.plugin = json.loads(DRAFT.read_bytes())

    def check(self, *args, valid=True):
        proc = subprocess.run([sys.executable, "check.py", *args], cwd=ROOT,
                              text=True, capture_output=True, timeout=30)
        self.assertNotIn("Traceback", proc.stderr)
        self.assertEqual(proc.returncode == 0, valid, (args, proc.stdout, proc.stderr))

    def test_draft(self):
        self.check("--draft", DRAFT)
        draft = self.tmp / "plugin.draft.json"
        draft.write_text(json.dumps({**self.plugin, "standard_version": "2.0"}))
        self.check("--draft", draft, valid=False)
        self.plugin["views"][0]["columns"].append("missing")
        draft.write_text(json.dumps(self.plugin))
        self.check("--draft", draft, valid=False)

    def test_risk_budgets(self):
        path = self.tmp / "benchmark.json"
        def validate(valid):
            path.write_text(json.dumps(self.plugin))
            self.check("--draft", path, valid=valid)

        self.plugin["manifest"]["permissions"].append("cpu.benchmark")
        validate(False)  # missing budget
        self.plugin["cost"] = {"cpu_threads": 2}
        validate(False)  # cache still enabled
        self.plugin["manifest"]["cache_ttl_sec"] = 0
        validate(True)
        self.plugin["cost"]["temporary_bytes"] = 1024
        validate(False)  # no disk permission

    def test_strict_json(self):
        args = ("--draft", DRAFT)
        for params in ('{"windows":["1"],"windows":["5"]}', '{"windows":["1","1"]}',
                       '{"windows":["60"]}', '{"extra":true}'):
            self.check(*args, "--params", params, valid=False)
        draft = self.tmp / "draft.json"
        self.plugin["manifest"]["manifest_version"] = 1.0
        draft.write_text(json.dumps(self.plugin))
        self.check("--draft", draft, valid=False)
        path = self.tmp / "report.json"
        data = REPORT.read_bytes()
        for invalid in (data.rstrip(), data + b"\n", data.replace(b'0.42', b'NaN'),
                        data.replace(b'0.42', b'true'), data.replace(b'"schema_version":1', b'"schema_version":1.0')):
            path.write_bytes(invalid)
            self.check(*args, "--report", path, valid=False)

    def test_report_coverage(self):
        self.check("--draft", DRAFT, "--report", REPORT)
        report = json.loads(REPORT.read_bytes())
        path = self.tmp / "report.json"
        args = ("--draft", DRAFT, "--report", path)
        rows = report["results"]
        report["results"] = [rows[-1]]
        path.write_text(json.dumps(report) + "\n")
        self.check(*args, valid=False)
        self.check(*args, "--params", '{"windows":["15"]}')
        self.check(*args, "--params", '{"windows":["5"]}', valid=False)
        report["results"] = [rows[0], rows[0], rows[-1]]
        path.write_text(json.dumps(report) + "\n")
        self.check(*args, valid=False)

    def test_signed_release(self):
        key = Ed25519PrivateKey.generate()
        public = key.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw)
        key_path = self.tmp / "key.hex"
        key_path.write_text(public.hex() + "\n")
        path = self.tmp / "plugin.json"
        args = ("--release", path, "--key", key_path)
        manifest = self.plugin["manifest"]
        manifest["artifacts"] = {}
        (self.tmp / "dist").mkdir()
        for platform in ("linux-x86_64", "linux-aarch64"):
            data = platform.encode()
            (self.tmp / "dist" / f"nodepulse-load-{platform}").write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            payload = (f"nodepulse-release-v1\n{manifest['id']}\n{manifest['version']}\n"
                       f"{manifest['schema_version']}\n{platform}\n{len(data)}\n{digest}\n")
            manifest["artifacts"][platform] = {
                "bytes": len(data), "sha256": digest, "signature": key.sign(payload.encode()).hex()
            }

        def sign_descriptor():
            path.write_text(json.dumps(self.plugin) + "\n")
            sig = key.sign(b"nodepulse-plugin-v1.1\n" + path.read_bytes())
            (self.tmp / "plugin.json.sig").write_text(sig.hex() + "\n")

        sign_descriptor()
        self.check(*args)
        binary = self.tmp / "dist/nodepulse-load-linux-aarch64"
        data = binary.read_bytes()
        binary.write_bytes(b"X" + data[1:])  # Same size, different digest.
        self.check(*args, valid=False)
        binary.write_bytes(data)
        self.plugin["metadata"]["description"] = "Changed"
        path.write_text(json.dumps(self.plugin) + "\n")
        self.check(*args, valid=False)
        manifest["artifacts"]["linux-x86_64"]["signature"] = "0" * 128
        sign_descriptor()  # A valid descriptor cannot replace a valid binary signature.
        self.check(*args, valid=False)


if __name__ == "__main__":
    unittest.main()
