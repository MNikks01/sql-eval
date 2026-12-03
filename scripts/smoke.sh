#!/usr/bin/env bash
# Smoke test a deployed stack: health, readiness, public reads, and (with an API key) the main flow end to end:
# ingest a schema, add question/SQL pairs, submit predictions as an eval (with an idempotent retry),
# wait for the worker to execute them in the sandbox, and check the score on the public leaderboard.
# Usage: scripts/smoke.sh <base-url> [api-key]
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [api-key]}"
KEY="${2:-}"
fail() { echo "SMOKE FAIL: $*" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
field() { sed -n "s/.*\"$1\":\([0-9][0-9]*\).*/\1/p"; }

[ "$(status "$BASE/healthz")" = 200 ] || fail "healthz"
[ "$(status "$BASE/readyz")" = 200 ] || fail "readyz"
curl -sf "$BASE/public/datasets" | grep -q '"datasets"' || fail "public datasets"

if [ -n "$KEY" ]; then
  AUTH=(-H "authorization: Bearer $KEY" -H "content-type: application/json")
  DS=$(curl -sf -X POST "$BASE/v1/datasets" "${AUTH[@]}" -d '{"name":"smoke","public":true,
    "ddl":"CREATE TABLE t (id INTEGER, v INTEGER);","seed":"INSERT INTO t VALUES (1, 10), (2, 20), (3, 30);"}' | field id)
  [ -n "$DS" ] || fail "create dataset"
  curl -sf -X POST "$BASE/v1/datasets/$DS/pairs" "${AUTH[@]}" -d '{"pairs":[
    {"question":"What is the total of v?","sql":"SELECT sum(v) FROM t"},
    {"question":"How many rows are there?","sql":"SELECT count(*) FROM t"}]}' | grep -q '"added":2' || fail "add pairs"
  IDS=$(curl -sf "$BASE/v1/datasets/$DS/pairs" "${AUTH[@]}" | grep -o '"id":[0-9]*' | cut -d: -f2)
  P1=$(echo "$IDS" | sed -n 1p); P2=$(echo "$IDS" | sed -n 2p)
  # One right answer, one wrong: accuracy must come out at 0.5.
  BODY="{\"model\":\"smoke-model\",\"predictions\":[{\"pairId\":$P1,\"sql\":\"SELECT 60\"},{\"pairId\":$P2,\"sql\":\"SELECT 4\"}]}"
  IDEM="smoke-$RANDOM-$RANDOM"
  EVAL=$(curl -sf -X POST "$BASE/v1/datasets/$DS/evals" "${AUTH[@]}" -H "idempotency-key: $IDEM" -d "$BODY" | field id)
  [ -n "$EVAL" ] || fail "start eval"
  AGAIN=$(curl -sf -X POST "$BASE/v1/datasets/$DS/evals" "${AUTH[@]}" -H "idempotency-key: $IDEM" -d "$BODY" | field id)
  [ "$AGAIN" = "$EVAL" ] || fail "idempotent retry started a second eval"
  for _ in $(seq 1 60); do
    curl -sf "$BASE/v1/evals/$EVAL" "${AUTH[@]}" | grep -q '"status":"done"' && break
    sleep 1
  done
  REPORT=$(curl -sf "$BASE/v1/evals/$EVAL" "${AUTH[@]}")
  echo "$REPORT" | grep -q '"status":"done"' || fail "eval $EVAL did not finish: $REPORT"
  echo "$REPORT" | grep -q '"accuracy":0.5' || fail "eval $EVAL scored wrong: $REPORT"
  curl -sf "$BASE/public/datasets/$DS" | grep -q '"model":"smoke-model"' || fail "eval missing from public leaderboard"
fi
echo "smoke ok: $BASE"
