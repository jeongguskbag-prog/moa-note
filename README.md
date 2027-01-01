# 모아노트 (MoaNote)

손글씨 노트에 **HWP·PDF·사진**을 그대로 가져와 그 위에 S펜으로 쓰는 안드로이드 노트 앱.
광고 없음, 외부 서버로 보내지 않음 — 노트는 휴대폰 안(앱 전용 저장 공간)에만 저장됩니다. (함께 쓰기를 켰을 때만 근처 휴대폰·사용자가 켠 PC 서버와 주고받음)

사용 설명서: [`docs/manual/index.html`](docs/manual/index.html) — 앱 안에도 들어 있음(`www/manual/`, 앱 정보 ⓘ → 📖 사용 설명서). 설명서를 고치면 `www/manual/` 에도 복사

## 1단계 기능
- **노트**: 무지·줄 노트·모눈·점 종이, 쪽 추가·지우기, 제목, 자동 저장
- **펜**: S펜 필압(누르는 힘에 따라 굵기), 색 6가지·굵기 3단계 / **형광펜**(반투명) / **지우개**(문지른 획 지우기) / **글자**(누른 자리에 글자 상자)
- **S펜만** 켜기: 펜으로만 쓰고 손가락·손바닥은 화면 넘기기. 끄면 손가락으로 씀
- **두 손가락으로 확대·축소·이동** (모든 도구에서, 최대 4배)
- 되돌리기·다시 하기
- **가져오기**: HWP·HWPX(rhwp 엔진), PDF(pdf.js), 사진, 삼성 노트 .sdocx(본문 글자·쪽 수·손글씨 획(색·굵기·압력) — 지우고 이어 쓸 수 있는 필기로) → 쪽마다 노트 한 장(쪽 그림 위에 필기). 여러 파일 한 번에, 다른 앱의 "열기·공유"로도
- **HWP 원본 글자 고치기**: 가져온 HWP 는 원본도 함께 보관. 도구 줄의 "HWP 고치기"(또는 노트 ⋮ → "원본 글자 고치기")를 누르면 HWP 편집기가 앱 안에서 열리고, 💾 를 누르면 쪽 그림이 고친 내용으로 바뀜(펜 필기는 같은 쪽 번호에 그대로). "HWP 로 저장" 으로 고친 원본을 내보냄.
  편집기는 `www/hwp/` (hwp-editor 저장소의 `index.html`·`editor.js`·`editor.css` 를 그대로 복사, `?embed=1&engine=../engine/` 로 띄움)
- **캐드 도면(DXF)**: `www/dxf.js` 가 앱 안에서 직접 읽어 쪽 그림으로 (선·폴리선(볼록)·원·호·타원·스플라인·해치·TEXT/MTEXT·치수·블록(INSERT 배열·대칭)·레이어 색/끄기/선 굵기·점선, 모델 공간만, UTF-8/CP949). 도면 글자는 검색·읽어주기용.
- **캐드 도면(DWG)**: GNU LibreDWG 0.13.3 의 `dwg2dxf`(GPL-3.0-or-later)를 `scripts/build-libredwg.sh` 가 공식 배포본(sha256 고정)에서 Emscripten 으로 빌드 → `www/libredwg/`(저장소에 넣지 않음, CI 캐시). `www/dwg-worker.js` 가 별도 프로그램으로 실행해 DWG 파일을 DXF 파일로 바꾸고, 그림은 `dxf.js` 가 그림. 앱 정보에 GPL 전문·대응 소스 안내
- **현장에서 함께 쓰기 (최대 4명)**: 노트 ⋮ → 👥. 펜을 뗄 때마다 바뀐 획·글자 상자·쪽 목록·제목만 주고받음(되돌리기는 내 것만). 통로 두 가지
  - 📡 근처 휴대폰끼리 직접: Google Nearby Connections(P2P_STAR, 블루투스·와이파이 직접). 방 연 휴대폰이 가운데서 전달, 방 번호 4자리
  - 💻 PC 서버: `server/` 의 Go 프로그램 `moanote-server`(표준 라이브러리만, 설치 없이 실행). SSE + POST 로 같은 방(6자리) 사람에게 전달만 하고 저장 안 함. 기본은 서버·앱 모두 사설 IP 만 허용. 외부 접속(`-external`)은 접속 암호 필수 + AES-256-GCM, 공유기 포트는 UPnP 로 염
  - 앱 쪽: `www/app.js` (함께 쓰기 부분), `Collab.kt` (통로), 받은 메시지는 `/__collab__/번호` 로 웹에 넘김
- **내보내기**: 노트 전체를 PDF 로 저장하거나 카톡·메일·삼성 노트 등으로 보내기
- **폴더**(칩을 길게 누르면 이름 바꾸기·지우기), **검색**(제목·글자 상자), 목록에서 노트를 길게 누르면 메뉴

## 구조
- `app/src/main/assets/www/` — 화면(웹): `index.html`, `app.css`, `app.js`
  - 저장: WebView 의 IndexedDB (`notes`·`folders`·`blobs`). 쪽 배경 그림과 썸네일은 Blob
  - 쪽 = 크기 + 배경(종이 무늬 또는 가져온 쪽 그림) + 획(점마다 x, y, 필압) + 글자 상자
  - 화면에 가까운 쪽만 캔버스를 그리고 멀어지면 놓아 줌(긴 PDF 도 가볍게)
- `MainActivity.kt` — WebView 하나. 가져오기(시스템 파일 선택, HWP·PDF·사진 형식만), 저장(다른 이름으로 저장), PDF 보내기(FileProvider)
- 엔진은 저장소에 넣지 않고 `scripts/fetch-engines.sh` 가 빌드 때 받음 (버전·sha512 고정)
  - HWP: [@rhwp/core](https://www.npmjs.com/package/@rhwp/core) 0.9.0 (MIT)
  - PDF: [pdfjs-dist](https://www.npmjs.com/package/pdfjs-dist) 5.4.449 (Apache-2.0, Mozilla pdf.js)

## PC 서버 (moanote-server)
```bash
cd server && go build -o moanote-server .   # 또는 Actions → "Server build" 의 Artifacts (Windows·Mac·Linux)
./moanote-server            # 켤 때 같은 와이파이/외부를 물음. -local, -external, -newcode, -port 8765 (기본)
```

## PC 프로그램 (pc/)
휴대폰 앱의 화면(`assets/www`)을 그대로 담은 Go 프로그램 하나. `127.0.0.1:47865` 로 화면을 내주고 Edge·Chrome 의 전용 창(`--app`, 별도 프로필)으로 띄움. 노트는 `LocalAppData\MoaNote`(Mac `~/Library/Application Support/MoaNote`)에 저장. `pc/host.js` 가 안드로이드의 `MoaHost` 자리를, `pc/link.go` 가 `LanLink.kt` 자리를 맡음.
```bash
bash pc/build.sh windows mac linux   # → dist/pc/  (Actions → "PC build" 는 실제 Windows·Mac 에서 시험까지)
node pc/e2e.cjs dist/pc/moanote-linux <moanote-server>   # 켜서 해 보는 시험
```

## 빌드
```bash
bash scripts/fetch-engines.sh   # 엔진 받기 (한 번)
./gradlew assembleDebug
```
GitHub Actions: 푸시·PR 마다 `Build`(Artifacts `MoaNote-debug`), 출시용은 Actions → **Release build** (`MoaNote-release`: AAB·APK).
서명 정보는 GitHub Secrets 로만: `MOANOTE_KEYSTORE_BASE64`, `MOANOTE_KEYSTORE_PASSWORD`, `MOANOTE_KEY_ALIAS`, `MOANOTE_KEY_PASSWORD`

## 알아 둘 점
- 가져온 HWP·PDF 는 쪽 그림(약 192dpi)이 되어 그 위에 쓰는 방식 — HWP 는 "원본 글자 고치기" 로 원문을 고칠 수 있음 (이 기능 전에 가져온 HWP 는 원본이 없어 다시 가져와야 함). 쪽 수가 바뀌면 필기는 같은 쪽 번호에 남음
- 내보낸 PDF 의 글자는 그림이라 검색·복사 안 됨
- 노트는 앱을 지우면 함께 지워짐 → 백업·복원은 2단계
- 개인정보처리방침: `docs/privacy/index.html` → https://jeongguskbag-prog.github.io/moa-note/privacy/ (Settings → Pages → `main` / `docs`)

## 다음 단계
2단계: 가져온 PDF 의 글자 고치기, 워드·엑셀·파워포인트 가져오기, 올가미 선택·옮기기, 노트 백업·복원
3단계: 녹음하면서 필기, 서명 저장, 템플릿 더하기
