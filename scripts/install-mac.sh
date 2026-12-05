#!/bin/bash
# 빌드한 LoopPartner.app 을 /Applications 에 설치(덮어쓰기)한다.
#   npm run build:install   → 빌드 + 설치
#   npm run install-app     → 이미 빌드된 dist/ 결과만 설치
set -euo pipefail

cd "$(dirname "$0")/.."
SRC="dist/mac-universal/LoopPartner.app"
DEST="/Applications/LoopPartner.app"

[ -d "$SRC" ] || { echo "✗ $SRC 가 없습니다 — 먼저 npm run build 를 실행하세요" >&2; exit 1; }

# 실행 중이면 정상 종료 (최대 5초 대기)
if pgrep -x LoopPartner >/dev/null; then
  echo "• 실행 중인 LoopPartner 를 종료합니다"
  osascript -e 'tell application "LoopPartner" to quit' >/dev/null 2>&1 || true
  for _ in $(seq 1 25); do pgrep -x LoopPartner >/dev/null || break; sleep 0.2; done
  pgrep -x LoopPartner >/dev/null && { echo "✗ 종료되지 않았습니다 — 직접 종료한 뒤 다시 실행하세요" >&2; exit 1; }
fi

rm -rf "$DEST"
ditto "$SRC" "$DEST"
VER=$(plutil -extract CFBundleShortVersionString raw "$DEST/Contents/Info.plist")
echo "✓ LoopPartner $VER → $DEST"

# 예전 이름의 앱이 남아 있으면 알려만 준다 (같은 4178 포트를 써서 충돌한다)
[ -d /Applications/LoopTrain.app ] && echo "! /Applications/LoopTrain.app 이 남아 있습니다 — 동시에 켜면 포트(4178)가 충돌하니 삭제를 권장합니다"
exit 0
