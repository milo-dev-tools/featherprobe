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

    def test_parallel_benchmark_requires_selected_items(self):
        folder = ROOT.parent.parent / "plugins/benchmark/deep"
        args = ["--draft", folder / "plugin.draft.json"]
        self.check(*args, "--report", folder / "report.example.json", "--params",
                   '{"cpu_threads":4,"memory_mode":"deep"}')
        for params in ({"items": ["disk"], "cpu_threads": 2}, {"items": ["cpu"], "memory_mode": "deep"},
                       {"cpu_threads": 5}):
            self.check(*args, "--params", json.dumps(params), valid=False)
        doc = json.loads((folder / "plugin.draft.json").read_bytes())
        doc["manifest"]["id"] = "featherprobe-other"
        draft = self.tmp / "other.json"
        draft.write_text(json.dumps(doc))
        self.check("--draft", draft, valid=False)

    def test_community_interval_scope(self):
        path = self.tmp / "interval.json"
        doc = json.loads((ROOT.parents[1] / "plugins/regionspeed/plugin.draft.json").read_bytes())
        limits = doc["manifest"]["limits"]
        self.assertEqual(limits.pop("community_min_interval_sec"), 0)
        path.write_text(json.dumps(doc))
        self.check("--draft", path, valid=False)
        limits["community_min_interval_sec"] = 1
        path.write_text(json.dumps(doc))
        self.check("--draft", path, valid=False)
        self.plugin["manifest"]["limits"]["community_min_interval_sec"] = 0
        path.write_text(json.dumps(self.plugin))
        self.check("--draft", path, valid=False)

    def test_community_speed_reports(self):
        folder = ROOT.parents[1] / "plugins/regionspeed"
        args = ["--draft", folder / "plugin.draft.json"]
        params = json.loads((folder / "params.community.example.json").read_bytes())
        self.check(*args, "--report", folder / "report.example.json")
        for suffix in ("community", "community.busy"):
            self.check(*args, "--params", json.dumps(params), "--report", folder / f"report.{suffix}.example.json")
        for patch in ({"ip": "6"}, {"direction": "both"}, {"targets": ["tokyo", "community_hk"]}):
            self.check(*args, "--params", json.dumps({**params, **patch}), valid=False)
        report = json.loads((folder / "report.community.busy.example.json").read_bytes())
        row = report["results"][0]
        path = self.tmp / "speed.json"
        for target in ("community_uk", "community_us", "community_fi"):
            country = {**params, "targets": [target]}
            path.write_text(json.dumps({**report, "results": [{**row, "target": target}]}) + "\n")
            self.check(*args, "--params", json.dumps(country), "--report", path)
            self.check(*args, "--params", json.dumps(params), "--report", path, valid=False)
            self.check(*args, "--params", json.dumps({**country, "ip": "6"}), valid=False)
        for changes in ({"ip": "4"}, {"reason": "node_limited"}, {"target": "tokyo"}):
            path.write_text(json.dumps({**report, "results": [{**row, **changes}]}) + "\n")
            target = changes.get("target", row["target"])
            self.check(*args, "--params", json.dumps({**params, "targets": [target]}), "--report", path, valid=False)

    def test_netdiag_only_reports_selected_observations(self):
        folder = ROOT.parent.parent / "plugins/netdiag"
        draft = folder / "plugin.draft.json"
        sample = folder / "report.example.json"
        self.check("--draft", draft, "--report", sample)
        report = json.loads(sample.read_bytes())
        path = self.tmp / "diagnostics.json"
        args = ["--draft", draft, "--report", path]

        def verify(params, valid):
            path.write_text(json.dumps(report) + "\n")
            self.check(*args, "--params", json.dumps(params), valid=valid)

        base = report["results"][0]
        bgp = dict(base, kind="bgp", ip="4", source="ripe", value=None, asn=24940, samples=4)
        neighbor = dict(bgp, kind="neighbor", rank=1, asn=1299, samples=3)
        nat = dict(bgp, kind="nat", source="stun", asn=None, samples=2, translation="translated", mapping="changed")
        report["results"] = [bgp, neighbor, nat]
        params = {"checks": ["bgp", "nat"], "ip": "4"}
        verify(params, True)
        verify({}, False)
        verify({"checks": ["nat", "bgp"], "ip": "4"}, False)
        for row, field, value in [(bgp, "value", "203.0.113.1"), (neighbor, "samples", 5),
                                  (neighbor, "asn", 64512), (nat, "translation", "unchanged"),
                                  (nat, "samples", 1)]:
            with self.subTest(field=field, value=value):
                previous = row[field]
                row[field] = value
                verify(params, False)
                row[field] = previous

    def test_mailcheck_requires_passive_greetings_and_matching_sources(self):
        folder = ROOT.parents[1] / "plugins/mailcheck"
        draft = folder / "plugin.draft.json"
        path = self.tmp / "mail.json"
        report = json.loads((folder / "report.example.json").read_bytes())
        smtp = report["results"]

        def verify(rows, params, valid):
            path.write_text(json.dumps(dict(report, results=rows)) + "\n")
            self.check("--draft", draft, "--report", path, "--params", json.dumps(params), valid=valid)

        verify(smtp, {}, True)
        verify(smtp, {"host": "example.invalid"}, False)
        for idx, change in [(0, {"code": 220}), (1, {"tls": "failed"}), (1, {"tcp_ms": 1520}),
                            (2, {"source": "gmail"}), (2, {"ip": "6"}), (2, {"code": 250})]:
            with self.subTest(change=change):
                rows = smtp.copy()
                rows[idx] = {**rows[idx], **change}
                verify(rows, {}, False)
        dns = dict(smtp[0], kind="dns", source="google", status="ok", reason="none", ptr="confirmed")
        rep = dict(dns, kind="reputation", source="ipto", ptr=None, abuse="clear", blocklist="clear")
        params = {"checks": ["smtp", "dns", "reputation"]}
        verify([*smtp, dns, rep], params, True)
        verify([*smtp, rep, dns], params, False)
        verify([*smtp, dns, dict(rep, abuse=None)], params, False)
        verify([dict(rep, ip="6")], {"checks": ["reputation"], "ip": "6"}, False)
        failed = dict(smtp[0], kind="dns", source="ipify")
        verify([*smtp, failed, rep], params, False)
        verify([*smtp, failed, dict(failed, kind="reputation")], params, True)

    def test_mailcheck_permission_is_reserved(self):
        path = self.tmp / "mail.draft.json"
        for field in ("id", "parameters"):
            doc = json.loads((ROOT.parents[1] / "plugins/mailcheck/plugin.draft.json").read_bytes())
            if field == "id":
                doc["manifest"]["id"] = "featherprobe-other"
            else:
                doc["manifest"]["parameters"]["checks"]["default"] = ["reputation"]
            path.write_text(json.dumps(doc))
            self.check("--draft", path, valid=False)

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

    def test_trinet_coverage(self):
        folder = ROOT.parents[1] / "plugins/trinet"
        path = self.tmp / "trinet.json"
        args = ("--draft", folder / "plugin.draft.json", "--report", path)
        data = json.loads((folder / "report.example.json").read_bytes())
        rows = data["results"]
        path.write_text(json.dumps(data) + "\n")
        self.check(*args)
        self.check(*args, "--params", '{"ip":"6"}', valid=False)
        for invalid in (rows[1:], rows[::-1], [{**rows[0], "successful": 1}, *rows[1:]]):
            path.write_text(json.dumps({**data, "results": invalid}) + "\n")
            self.check(*args, valid=False)

    def test_tcp_route_coverage(self):
        folder = ROOT.parents[1] / "plugins/tcproute"
        path = self.tmp / "route.json"
        args = ("--draft", folder / "plugin.draft.json", "--report", path)
        report = json.loads((folder / "report.example.json").read_bytes())
        rows = report["results"]
        path.write_text(json.dumps(report) + "\n")
        self.check(*args)
        self.check(*args, "--params", '{"ip":"6"}', valid=False)
        self.check(*args, "--params", '{"rounds":3}', valid=False)
        for patch in ({"target": "gd_ct"}, {"address": "::1"}, {"rtt_ms": 0.233},
                      {"status": "timeout"}, {"hop": 3}, {"line": "cn2"}):
            changed = [{**rows[0], **patch}, *rows[1:]]
            path.write_text(json.dumps({**report, "results": changed}) + "\n")
            self.check(*args, valid=False)
        for invalid in (rows[:-1], rows[::-1]):
            path.write_text(json.dumps({**report, "results": invalid}) + "\n")
            self.check(*args, valid=False)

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
            (self.tmp / "dist" / f"featherprobe-load-{platform}").write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            payload = (f"featherprobe-release-v1\n{manifest['id']}\n{manifest['version']}\n"
                       f"{manifest['schema_version']}\n{platform}\n{len(data)}\n{digest}\n")
            manifest["artifacts"][platform] = {
                "bytes": len(data), "sha256": digest, "signature": key.sign(payload.encode()).hex()
            }

        def sign_descriptor():
            path.write_text(json.dumps(self.plugin) + "\n")
            sig = key.sign(b"featherprobe-plugin-v1.1\n" + path.read_bytes())
            (self.tmp / "plugin.json.sig").write_text(sig.hex() + "\n")

        sign_descriptor()
        self.check(*args)
        binary = self.tmp / "dist/featherprobe-load-linux-aarch64"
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
