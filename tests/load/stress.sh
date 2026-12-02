#!/usr/bin/env bash
set -euo pipefail
out=${OUT_DIR:-load-results}
mkdir -p "$out"
for rate in ${RATES:-10 25 50 100 150 200 300}; do
	k6 run -q -e RATE="$rate" -e DURATION="${DURATION:-60s}" -e USERS="${USERS:-200}" -e OUT="$out/rate-$rate.json" tests/load/flows.js >/dev/null
	echo "rate $rate done"
done
