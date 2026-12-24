"""Offline checks. After cargo build --locked, run with the plugin-v1.1 Python environment."""
from ipaddress import IPv4Address
from itertools import groupby
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import unittest
import zlib

PLUGIN = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(PLUGIN.parents[1] / "docs/plugin-v1.1"))
import check

DRAFT = check.parse(check.read(PLUGIN / "plugin.draft.json", 32768))
MANIFEST = DRAFT["manifest"]
EXAMPLE = PLUGIN / "report.example.json"
TARGET = Path(os.environ.get("CARGO_TARGET_DIR", PLUGIN / "target"))
BINARY = Path(os.environ.get("BACKTRACE_BIN", TARGET / "debug" / "featherprobe-backtrace"))


class CliTests(unittest.TestCase):
    # Direct mode is only used for metadata and malformed requests.
    # All valid measurement inputs below are supplied over stdin.
    def invoke(self, *args):
        return subprocess.run([BINARY, *args], env={}, stdin=subprocess.DEVNULL,
                              capture_output=True, timeout=5)

    def test_metadata_matches_manifest(self):
        version = self.invoke("--version")
        self.assertEqual((version.returncode, version.stderr), (0, b""))
        self.assertEqual(version.stdout.decode(), f"{MANIFEST['id']} {MANIFEST['version']}\n")
        help_result = self.invoke("--help")
        self.assertEqual((help_result.returncode, help_result.stderr), (0, b""))
        help_text = help_result.stdout.decode()
        self.assertIn("--json", help_text)
        for key in MANIFEST["parameters"]:
            self.assertIn("--" + key.replace("_", "-"), help_text)
        endpoints = re.findall(r"^ *(\w+) +([0-9.]+)$", help_text, re.MULTILINE)
        choices = MANIFEST["parameters"]["targets"]["choices"]
        self.assertEqual([key for key, _ in endpoints], choices)
        addresses = {key: IPv4Address(ip) for key, ip in endpoints}
        self.assertEqual(len(set(addresses.values())), len(choices))
        for row in check.parse(EXAMPLE.read_bytes())["results"]:
            if row["status"] == "reached":
                self.assertEqual(row["address"], str(addresses[row["target"]]))

    def test_agent_input_reproduces_sample_and_never_retries_malformed_input(self):
        # Don't feed a valid probe command to a pre-0.2 binary that ignores stdin.
        self.assertEqual(self.invoke("--version").stdout,
                         f"{MANIFEST['id']} {MANIFEST['version']}\n".encode())

        def supplied(raw):
            return subprocess.run([BINARY, "--json"],
                                  env={"FEATHERPROBE_ICMP_INPUT": "1"}, input=raw,
                                  capture_output=True, timeout=5)

        rows = check.parse(EXAMPLE.read_bytes())["results"]
        raw = json.dumps([{key: row[key] for key in ("target", "hop", "address", "rtt_ms", "status")}
                          for row in rows]).encode()
        result = supplied(raw)
        self.assertEqual((result.returncode, result.stderr), (0, b""))
        report = check.parse(result.stdout)
        self.assertEqual(report["results"], rows)
        self.assertEqual(report["version"], MANIFEST["version"])
        for malformed in (b"", raw[:-1], raw + b"[]"):
            failure = supplied(malformed)
            self.assertEqual((failure.returncode, failure.stdout), (1, b""))

    def rejected(self, *args):
        with self.subTest(args=args):
            result = self.invoke(*args)
            self.assertEqual(result.returncode, 2)
            self.assertEqual(result.stdout, b"")
            self.assertEqual(result.stderr, b"Invalid arguments. Run featherprobe-backtrace --help\n")

    def test_missing_extra_and_duplicate_arguments(self):
        for args in [
            (), ("--targets", "bj_ct"), ("--help", "--json"), ("--version", "--help"),
            ("--json", "--json"), ("--json", "--port", "443"), ("--json", "bj_ct"),
            ("--json", "--targets", "bj_ct", "--targets", "sh_ct"),
            ("--json", "--max-hops", "1", "--max-hops", "30"),
            ("--json", "--timeout-ms", "100", "--timeout-ms", "800"),
            ("--json", "--targets", "bj_ct,sh_cm", "--max-hops", "30",
             "--timeout-ms", "600", "--json"),
        ]:
            self.rejected(*args)
        for flag in ("--targets", "--max-hops", "--timeout-ms"):
            self.rejected("--json", flag)

    def test_rejects_arbitrary_addresses_and_malformed_lists(self):
        for value in [
            "", "localhost", "192.0.2.1", "::1", "https://example.org", "BJ_CT",
            "bj_ct,not_a_target", "bj_ct,sh_cm,bj_ct", "bj_ct, sh_cm", ",bj_ct",
            "bj_ct,", "bj_ct,,sh_cm", "bj_ct\n", b"\xff", "x" * 4097,
        ]:
            self.rejected("--json", "--targets", value)

    def test_rejects_out_of_range_and_non_decimal_arguments(self):
        for flag, low, high in [("--max-hops", 1, 30), ("--timeout-ms", 100, 800)]:
            for value in [
                "", str(low - 1), str(high + 1), f"0{low}", f"+{low}", f"-{low}",
                f"{low}.0", f" {low}", f"{low} ", "999999999999999999999",
            ]:
                self.rejected("--json", flag, value)


class DataTests(unittest.TestCase):
    def test_draft_and_default_report(self):
        validators = check.validators()
        check.validate(validators["draft"], DRAFT)
        check.check_descriptor(DRAFT)
        defaults = check.parameters(MANIFEST, {})
        check.check_report(DRAFT, EXAMPLE, defaults, validators["report"])
        params, report = MANIFEST["parameters"], DRAFT["report"]
        targets = params["targets"]["choices"]
        self.assertEqual(len(targets), 13)
        self.assertEqual(MANIFEST["permissions"], ["network.icmp"])
        self.assertEqual(defaults, {"targets": targets, "max_hops": 30, "timeout_ms": 600})
        self.assertEqual(report["fields"]["target"]["choices"], targets)
        self.assertEqual(report["row_key"], ["target", "hop"])
        self.assertEqual(report["max_rows"], len(targets) * 30)
        for field, bounds in [(params["max_hops"], (1, 30)), (params["timeout_ms"], (100, 800)),
                              (report["fields"]["hop"], (1, 30))]:
            self.assertEqual((field["minimum"], field["maximum"]), bounds)

        rows = check.parse(EXAMPLE.read_bytes())["results"]
        seen = []
        for target, group in groupby(rows, lambda row: row["target"]):
            seen.append(target)
            path = list(group)
            self.assertEqual([r["hop"] for r in path], list(range(1, len(path) + 1)), target)
            for row in path[:-1]:
                self.assertIn(row["status"], ("hop", "timeout", "unknown"))
        self.assertEqual(seen, targets)

    def test_sample_matches_embedded_asn_ranges(self):
        rows = check.parse(EXAMPLE.read_bytes())["results"]
        # Walk the inclusive IPv4 range ends once, retaining only sample matches.
        ips = sorted({IPv4Address(r["address"]) for r in rows if r["address"]}, reverse=True)
        data = zlib.decompress((PLUGIN / "data/ip2asn.zlib").read_bytes())
        self.assertLessEqual(len(data), 8 * 1024 * 1024)
        matches = {None: (None, None)}
        last = -1
        for end, asn, country in struct.iter_unpack(">II2s", data):
            self.assertGreater(end, last)
            last = end
            while ips and int(ips[-1]) <= end:
                matches[str(ips.pop())] = (asn or None, None if country == b"--" else country.decode("ascii"))
        self.assertFalse(ips)
        lines = {4134: "ct163", 4809: "cn2", 4837: "cu4837", 9929: "cu9929", 10099: "cug",
                 58453: "cmi", 58807: "cmin2", 9808: "cmnet", 4538: "cernet"}
        self.assertEqual(set(DRAFT["report"]["fields"]["line"]["choices"]), {"unknown", *lines.values()})
        for row in rows:
            with self.subTest(target=row["target"], hop=row["hop"]):
                self.assertEqual((row["asn"], row["country"]), matches[row["address"]])
                if row["status"] == "timeout":
                    self.assertIsNone(row["address"])
                    self.assertIsNone(row["rtt_ms"])
                if row["status"] in ("hop", "reached"):
                    self.assertIsNotNone(row["address"])
                    self.assertIsNotNone(row["rtt_ms"])
                # A destination's access network is not evidence of a transit line.
                transit = row["asn"] if row["status"] == "hop" else None
                self.assertEqual(row["line"], lines.get(transit, "unknown"))


if __name__ == "__main__":
    unittest.main()
