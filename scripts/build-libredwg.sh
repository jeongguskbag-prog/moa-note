#!/usr/bin/env bash
# DWG 열기: GNU LibreDWG 의 dwg2dxf(DWG → DXF 변환 프로그램)를 Emscripten 으로 WebAssembly 로 빌드해 assets/www/libredwg/ 에 넣는다.
# - LibreDWG 는 GPL-3.0-or-later. 앱 안에서 "별도 프로그램"으로 돌림: 웹 워커(dwg-worker.js)가 DWG 파일을 넣고 DXF 파일을 받아 옴.
# - 소스는 GNU 공식 배포본을 버전·sha256 고정으로 받음 (서명: Reini Urban, 2895 A881 D342 70FA BFE8 F747 B4F6 3339 E65D 6414 로 확인함)
# - 이 스크립트와 아래 소스 주소가 GPL 의 "대응 소스(Corresponding Source)" 안내가 됨 (www/libredwg/SOURCE.txt 에도 적음)
# 필요한 것: emcc (Emscripten). CI 에서는 mymindstorm/setup-emsdk 로 설치
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/app/src/main/assets/www/libredwg"
VER="0.13.3"
SHA256="83f1f6e78a744777a481ff4520e4cef3f8ac4b2c1c25671077ca12fe81e8816e"
STAMP="$VER/2"   # 빌드 옵션을 바꾸면 뒤 숫자를 올림

if [ -f "$OUT/dwg2dxf.wasm" ] && [ "$(cat "$OUT/VERSION" 2>/dev/null)" = "$STAMP" ]; then
  echo "libredwg $STAMP already in place"; exit 0
fi
command -v emcc >/dev/null || { echo "emcc (Emscripten) 가 필요해요" >&2; exit 1; }

work="$(mktemp -d)"
tgz="$work/libredwg-$VER.tar.xz"
for url in "https://ftpmirror.gnu.org/libredwg/libredwg-$VER.tar.xz" "https://ftp.gnu.org/gnu/libredwg/libredwg-$VER.tar.xz"; do
  curl -fsSL --retry 5 --retry-delay 3 -o "$tgz" "$url" && break
done
echo "$SHA256  $tgz" | sha256sum -c -
tar xf "$tgz" -C "$work"
cd "$work/libredwg-$VER"

emconfigure ./configure --host=wasm32-unknown-emscripten --build="$(./build-aux/config.guess)" \
  --disable-shared --enable-static --disable-bindings --disable-write --enable-release --disable-werror \
  CFLAGS="-O2 -Wno-format" >/dev/null
emmake make -C src -j"$(nproc)" >/dev/null 2>"$work/make.err" || { tail -40 "$work/make.err"; exit 1; }

mkdir -p "$OUT"
emcc -O2 -I. -Iinclude -Isrc -Iprograms programs/dwg2dxf.c src/.libs/libredwg.a -o "$OUT/dwg2dxf.js" \
  -sMODULARIZE=1 -sEXPORT_NAME=createDwg2Dxf -sENVIRONMENT=worker \
  -sALLOW_MEMORY_GROWTH=1 -sMAXIMUM_MEMORY=2GB -sSTACK_SIZE=8MB \
  -sINVOKE_RUN=0 -sEXIT_RUNTIME=1 -sFORCE_FILESYSTEM=1 \
  -sEXPORTED_RUNTIME_METHODS=callMain,FS -lm

cp COPYING "$OUT/COPYING"
cat > "$OUT/SOURCE.txt" <<TXT
GNU LibreDWG $VER — dwg2dxf (DWG → DXF converter), compiled to WebAssembly
License: GNU General Public License v3.0 or later (see COPYING)
Copyright (C) Free Software Foundation, Inc. and LibreDWG contributors

모아노트는 이 프로그램을 앱 안의 별도 프로그램으로 실행해 DWG 파일을 DXF 파일로 바꿉니다 (고치지 않은 원본).
This program runs as a separate program inside MoaNote: it receives a DWG file and returns a DXF file. Unmodified upstream source.

Corresponding source / 대응 소스:
  https://ftp.gnu.org/gnu/libredwg/libredwg-$VER.tar.xz   (sha256 $SHA256)
  Build script: https://github.com/jeongguskbag-prog/moa-note/blob/main/scripts/build-libredwg.sh
  Emscripten $(emcc --version | head -1 | sed 's/^emcc //')
If these links stop working, ask the developer for a copy of the source (provided for at least three years).
TXT
echo "$STAMP" > "$OUT/VERSION"
ls -l "$OUT"
