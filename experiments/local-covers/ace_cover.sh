#!/usr/bin/env bash
# ACE-Step 1.5 "Remaster": audio-conditioned cover at several strengths, through its local REST API (MLX).
#   ./ace_cover.sh <results-folder containing source.wav and style.txt>
set -euo pipefail
source "$(dirname "$0")/config.sh"
OUT="$1"; STYLE="$(cat "$OUT/style.txt")"; API="http://127.0.0.1:$ACE_PORT"
mkdir -p "$OUT/ace-step"

started=0
if ! curl -sf "$API/health" >/dev/null; then
  echo "Starting the ACE-Step API server (first start downloads models; this can take a while) ..."
  # Launch acestep-api directly (the bundled launcher asks interactive update questions).
  (cd "$ACE_DIR" && ACESTEP_LM_BACKEND=mlx TOKENIZERS_PARALLELISM=false ACESTEP_INIT_LLM=false \
    uv run acestep-api --host 127.0.0.1 --port "$ACE_PORT" < /dev/null > "$OUT/ace-step/server.log" 2>&1) &
  server_pid=$!
  started=1
  for _ in $(seq 1 360); do curl -sf "$API/health" >/dev/null && break; sleep 5; done
  curl -sf "$API/health" >/dev/null || die "ACE-Step server didn't come up; see $OUT/ace-step/server.log"
fi

for s in $ACE_STRENGTHS; do
  echo "Cover at strength $s ..."
  t0=$(date +%s)
  task=$(curl -sf -X POST "$API/release_task" \
    --form-string "prompt=$STYLE" --form-string "lyrics=[Instrumental]" \
    --form-string "task_type=cover" --form-string "audio_cover_strength=$s" \
    --form-string "batch_size=1" --form-string "audio_format=wav" \
    -F "src_audio=@$OUT/source.wav" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"]["task_id"])')
  while :; do
    sleep 5
    resp=$(curl -sf -X POST "$API/query_result" -H 'Content-Type: application/json' \
      -d "{\"task_id_list\": [\"$task\"]}")
    status=$(printf '%s' "$resp" | python3 -c 'import json,sys; print(json.load(sys.stdin)["data"][0]["status"])')
    [[ "$status" == 0 ]] || break
  done
  [[ "$status" == 1 ]] || { printf '%s\n' "$resp" > "$OUT/ace-step/strength-$s-failure.json"; die "Cover at $s failed"; }
  printf '%s' "$resp" > "$OUT/ace-step/strength-$s.json"
  file=$(printf '%s' "$resp" | python3 -c 'import json,sys; print(json.loads(json.load(sys.stdin)["data"][0]["result"])[0]["file"])')
  curl -sf "$API$file" -o "$OUT/ace-step/cover-strength-$s.wav"
  echo "  saved cover-strength-$s.wav in $(( $(date +%s) - t0 ))s"
done

if [[ $started == 1 ]]; then
  (cd "$ACE_DIR" && ./close_api_server.sh --port "$ACE_PORT" >/dev/null 2>&1) || kill "$server_pid" 2>/dev/null || true
fi
