"""Build the offline IPv6 ASN table from the approved IPtoASN snapshot.

Source https://iptoasn.com/data/ip2asn-v6.tsv.gz (PDDL 1.0)
Last-Modified Wed, 23 Dec 2026 19:25:41 GMT. No network access needed.
"""

import gzip
import hashlib
from ipaddress import IPv6Address
from pathlib import Path
import sys
import zlib

SOURCE_SHA256 = "b56314cd6bd088ab8312beff62f90a70a4de7b48cac62311b1a40e8503f22b22"
MAX_IP = (1 << 128) - 1
WIDTH = 22


def build(source):
    # Inclusive range ends make a binary search sufficient. Explicitly fill
    # gaps so an unlisted IP never inherits the next entry's ASN.
    table = bytearray()
    last = -1

    def append(end, asn=0, country=b"--"):
        suffix = asn.to_bytes(4, "big") + country
        if table and table[-6:] == suffix:
            del table[-WIDTH:]
        table.extend(end.to_bytes(16, "big") + suffix)

    with gzip.open(source, "rt", encoding="utf-8", errors="replace") as stream:
        for record in stream:
            start, end, number, region, _ = record.split("\t", 4)
            start, end = int(IPv6Address(start)), int(IPv6Address(end))
            number = int(number)
            if not last < start <= end or not 0 <= number <= 0xFFFFFFFF:
                raise ValueError("invalid input range")
            if start > last + 1:
                append(start - 1)
            country = region.encode("ascii")
            if not number or len(country) != 2 or not (country.isalpha() and country.isupper()):
                country = b"--"
            append(end, number, country)
            last = end
    if last != MAX_IP or not WIDTH <= len(table) <= 4 * 1024 * 1024:
        raise ValueError("incomplete or oversized dataset")
    return zlib.compress(table, level=9)


if __name__ == "__main__":
    source = Path(sys.argv[1])
    if hashlib.sha256(source.read_bytes()).hexdigest() != SOURCE_SHA256:
        raise ValueError("unexpected source SHA-256, review any new snapshot before updating")
    packed = build(source)
    print("Source SHA-256", SOURCE_SHA256)
    print("Compressed bytes", len(packed))
    print("Compressed SHA-256", hashlib.sha256(packed).hexdigest())
    Path(__file__).with_name("ip2asn-v6.zlib").write_bytes(packed)
