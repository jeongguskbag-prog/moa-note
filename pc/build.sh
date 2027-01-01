#!/usr/bin/env bash
# PC 프로그램을 만든다: 휴대폰 앱의 화면 파일(assets/www)을 묶어 프로그램 안에 넣음 → dist/pc/
# 먼저 scripts/fetch-engines.sh 와 scripts/build-libredwg.sh 로 엔진을 받아 두어야 함
# 쓰기: pc/build.sh [windows] [mac] [linux]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WWW="$ROOT/app/src/main/assets/www"
for f in engine/rhwp_bg.wasm pdfjs/pdf.min.js qpdf/qpdf.wasm libredwg/dwg2dxf.wasm; do
  [ -f "$WWW/$f" ] || { echo "missing $f" >&2; exit 1; }
done
VERSION="$(sed -n 's/.*versionName = "\(.*\)".*/\1/p' "$ROOT/app/build.gradle.kts" | head -1)"
[ -n "$VERSION" ] || { echo "no version" >&2; exit 1; }
rm -f "$ROOT/pc/www.zip"
( cd "$WWW" && zip -q -9 -X -r "$ROOT/pc/www.zip" . )
OUT="$ROOT/dist/pc"; mkdir -p "$OUT"
cd "$ROOT/pc"
export CGO_ENABLED=0
LD="-s -w -X main.version=$VERSION"
for t in "${@:-windows}"; do
  case "$t" in
    windows)
      GOOS= GOARCH= go run github.com/tc-hib/go-winres@v0.3.3 simply --arch amd64 --manifest gui --icon icon.png \
        --product-name "MoaNote" --file-description "모아노트" --product-version "$VERSION.0" --file-version "$VERSION.0" --original-filename MoaNote.exe
      GOOS=windows GOARCH=amd64 go build -trimpath -ldflags "$LD -H=windowsgui" -o "$OUT/MoaNote.exe" . ;;
    mac)
      GOOS=darwin GOARCH=arm64 go build -trimpath -ldflags "$LD" -o "$OUT/mac-arm64" .
      GOOS=darwin GOARCH=amd64 go build -trimpath -ldflags "$LD" -o "$OUT/mac-amd64" . ;;
    linux) go build -trimpath -ldflags "$LD" -o "$OUT/moanote-linux" . ;;
  esac
done
ls -l "$OUT"
