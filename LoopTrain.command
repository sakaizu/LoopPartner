#!/bin/bash
# ============================================================
#  LoopTrain 실행 스크립트 — Finder 에서 더블클릭하면 된다.
#    · 서버를 켜고
#    · 준비되면 브라우저를 자동으로 연다
#  이 창을 닫거나 Ctrl+C 를 누르면 서버가 종료된다.
# ============================================================

cd "$(dirname "$0")" || exit 1
URL="http://localhost:4178"

printf '\n  \033[1mLoopTrain\033[0m — 연주 연습용 루프 플레이어\n\n'

# ── Node 찾기 (GUI 로 실행되면 PATH 가 짧을 수 있다) ──
if ! command -v node >/dev/null 2>&1; then
  for p in /usr/local/bin/node /opt/homebrew/bin/node "$HOME"/.nvm/versions/node/*/bin/node; do
    if [ -x "$p" ]; then PATH="$(dirname "$p"):$PATH"; export PATH; break; fi
  done
fi

if ! command -v node >/dev/null 2>&1; then
  echo "  ❌ Node.js 를 찾을 수 없습니다."
  echo "     https://nodejs.org 에서 설치한 뒤 다시 실행해 주세요."
  echo
  echo "  창을 닫으려면 아무 키나 누르세요."
  read -r -n 1
  exit 1
fi

# ── 이미 떠 있으면 브라우저만 연다 ──
if curl -s -m 1 -o /dev/null "$URL/api/projects" 2>/dev/null; then
  echo "  이미 실행 중입니다  →  $URL"
  open "$URL"
  exit 0
fi

# ── 서버가 준비되면 브라우저를 연다 (백그라운드 감시) ──
(
  for _ in $(seq 1 60); do
    sleep 0.3
    if curl -s -m 1 -o /dev/null "$URL/api/projects" 2>/dev/null; then
      open "$URL"
      exit 0
    fi
  done
) &

exec node server.js
