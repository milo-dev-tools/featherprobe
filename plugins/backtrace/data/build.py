"""Build the embedded IPv4 table from IPtoASN's ip2asn-v4-u32.tsv.gz."""
import gzip
import hashlib
from pathlib import Path
import struct
import sys
import zlib


def build(source):
    # Input ranges are inclusive, contiguous and sorted. Coalesce adjacent
    # equal AS entries. Store the cumulative end so lookups need no index.
    result = bytearray()
    last, previous = -1, None
    with gzip.open(source, 'rb') as stream:
        for line in stream:
            start, end, number, region, _ = line.split(b'\t', 4)
            start, end, number = int(start), int(end), int(number)
            if not last < start <= end <= 0xffffffff:
                raise ValueError('invalid IP range')
            if start > last + 1:
                result.extend(struct.pack('>II2s', start - 1, 0, b'--'))
                previous = None
            if not number or len(region) != 2 or not region.isalpha():
                region = b'--'
            if previous == (number, region):
                del result[-10:]
            result.extend(struct.pack('>II2s', end, number, region))
            previous = number, region
            last = end
    if last < 0xdf000000 or len(result) > 8 * 1024 * 1024:
        raise ValueError('incomplete or oversized dataset')
    return zlib.compress(result, level=9)


if __name__ == '__main__':
    source = Path(sys.argv[1])
    packed = build(source)
    print('Source SHA-256', hashlib.sha256(source.read_bytes()).hexdigest())
    print('Compressed bytes', len(packed))
    Path(__file__).with_name('ip2asn.zlib').write_bytes(packed)
