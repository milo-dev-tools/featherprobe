#!/bin/sh
# Start a separate Agent using a loopback-only mock panel, never the live service.
# stdout: one final JSON report. stderr: progress and diagnostics.
set -eu
umask 077
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
if [ "$(uname -s)" != Linux ]; then
    echo "Run this test on Linux." >&2
    exit 2
fi
case "$(uname -m)" in
    aarch64|arm64) arch=aarch64 ;;
    x86_64|amd64) arch=x86_64 ;;
    *) echo "Unsupported architecture." >&2; exit 2 ;;
esac
agent=$here/../bin/featherprobe-agent-$arch
if [ "$#" -ge 1 ]; then agent=$1; fi
if [ ! -x "$agent" ]; then
    echo "Usage: $0 /path/to/test-agent" >&2
    exit 2
fi
seconds=${FP_SOAK_SECONDS:-86400}
echo "FeatherProbe idle test, $(uname -m), $seconds seconds, 5 s interval, local WS only" >&2
exec python3 -I -B -u "$here/perf_agent.py" --agent "$agent" --case idle \
    --interval 5 --seconds "$seconds" --check
