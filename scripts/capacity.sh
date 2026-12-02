#!/usr/bin/env bash
# CBC-01 capacity campaign: 40 / 80 / 160 / 320 concurrent workers, three server processes
# sharing one SQLite file. Each level gets a freshly seeded database and an independent integrity
# audit afterwards, so a level cannot inherit a previous level's damage.
set -u
cd "$(dirname "$0")/.."

# serve.mjs refuses to start without one (by design); the campaign runs against synthetic data.
export VH_KEY_PASSPHRASE="${VH_KEY_PASSPHRASE:-vh-capacity-campaign-passphrase}"

LEVELS="${LEVELS:-40 80 160 320}"
OPS="${OPS:-10}"
OUTDIR=docs/baseline
PORT_BASE=4200

stop_servers() {
  powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { \$_.CommandLine -like '*scripts/serve.mjs*' } | ForEach-Object { Stop-Process -Id \$_.ProcessId -Force }" >/dev/null 2>&1
  sleep 2
}

for W in $LEVELS; do
  echo "=================== level: $W workers x $OPS ops ==================="
  stop_servers
  node scripts/seed-stress.mjs --reset --patients 400 >/dev/null 2>&1 || { echo "seed failed"; exit 1; }

  for i in 1 2 3; do
    PORT=$((PORT_BASE + i)) VH_DB=data/stress.db node scripts/serve.mjs >/tmp/vh-serve-$i.log 2>&1 &
    sleep 2
  done
  for i in 1 2 3; do
    for attempt in 1 2 3 4 5 6 7 8 9 10; do
      code=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$((PORT_BASE + i))/api/ready" || true)
      [ "$code" = "200" ] && break
      sleep 1
    done
    echo "server on $((PORT_BASE + i)): $code"
  done

  node scripts/stress.mjs \
    --bases http://127.0.0.1:4201,http://127.0.0.1:4202,http://127.0.0.1:4203 \
    --workers "$W" --ops "$OPS" --creds data/stress-credentials.txt \
    --out "$OUTDIR/capacity-$W.json" 2>&1 | grep -vE 'Experimental|trace-warnings' | tail -4

  node scripts/verify-stress.mjs --db data/stress.db --out "$OUTDIR/capacity-verify-$W.json" 2>&1 \
    | grep -vE 'Experimental|trace-warnings' | tail -3

  cp data/stress.db "data/capacity-$W.db" 2>/dev/null || true
done

stop_servers
echo "capacity campaign complete"
