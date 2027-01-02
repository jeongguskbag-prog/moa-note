// 모아노트 — 화면(웹) 부분.
// - 노트는 WebView 의 IndexedDB 에 저장 (앱 전용 공간, 인터넷 없음). 쪽 배경 그림·썸네일은 Blob 으로 따로 저장.
// - 노트 = 쪽 목록. 쪽 = 크기 + 배경(무지·줄·모눈·점 또는 가져온 문서의 쪽 그림) + 획(펜·형광펜) + 글자 상자.
// - 가져오기: PDF(pdf.js), HWP·HWPX(rhwp 엔진), 사진 → 쪽마다 그림으로 그려 배경으로 씀 → 그 위에 펜으로 씀.
// - 내보내기: 쪽마다 배경+획+글자를 그림으로 그려 PDF 로 묶음 → 저장하거나 다른 앱(카톡·메일·삼성 노트)으로 보냄.
const $ = (id) => document.getElementById(id);
const host = window.MoaHost || null; // 안드로이드 앱이 넣어 주는 다리(MainActivity.kt). 브라우저에서는 없음
const PAGE_W = 794, PAGE_H = 1123;   // A4, 96dpi px
const BG_W = 1588;                   // 가져온 쪽 그림의 가로 픽셀 (쪽 너비의 2배, 약 192dpi)

// ---------- 공통 ----------
let toastTimer = 0;
function toast(msg, ms = 2600) {
  const t = $('toast');
  t.textContent = msg; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms);
}
function busy(on, text) { $('busy').hidden = !on; if (text) $('busyText').textContent = text; }
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clone = (o) => JSON.parse(JSON.stringify(o));
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function fmtDate(ms) {
  const d = new Date(ms), now = new Date();
  if (d.toDateString() === now.toDateString()) return `오늘 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
}
function bytesToBase64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return btoa(s);
}
/**
 * 손가락을 떼는 순간 반응하는 버튼. 손가락으로 그린 직후에는 브라우저가 click 을 한동안 보내지 않는 경우가 있어서
 * (그리기 → 바로 도구 바꾸기가 안 먹힘) pointerup 으로 처리하고, 뒤따르는 같은 자리 click 은 버림. 마우스는 click.
 */
let lastTap = { t: 0, x: 0, y: 0 };
function onTap(el, fn) {
  el.addEventListener('pointerup', (e) => {
    if (e.pointerType === 'mouse') return;
    const r = el.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return;
    lastTap = { t: performance.now(), x: e.clientX, y: e.clientY };
    fn(e);
  });
  el.addEventListener('click', (e) => { if (performance.now() - lastTap.t < 700) return; fn(e); });
}
document.addEventListener('click', (e) => {
  if (performance.now() - lastTap.t < 700 && Math.hypot(e.clientX - lastTap.x, e.clientY - lastTap.y) < 24) { e.stopPropagation(); e.preventDefault(); }
}, true);
const canvasBlob = (c, type = 'image/jpeg', q = 0.88) => new Promise((res) => c.toBlob(res, type, q));

// ---------- 저장소 (IndexedDB) ----------
let dbp = null;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('moanote', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('notes', { keyPath: 'id' });
      d.createObjectStore('folders', { keyPath: 'id' });
      d.createObjectStore('blobs', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const out = fn(t.objectStore(store));
    // 없는 것을 찾으면 undefined 를 돌려줘야 함 (예전에는 요청 객체가 나와 '있음'으로 착각 → 함께 쓰기에서 도면 그림을 달라고 하지 않았음)
    t.oncomplete = () => res(out instanceof IDBRequest ? out.result : out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
const dbAll = (s) => tx(s, 'readonly', (o) => o.getAll());
const dbGet = (s, k) => tx(s, 'readonly', (o) => o.get(k));
const dbPut = (s, v) => tx(s, 'readwrite', (o) => o.put(v));
const dbDel = (s, k) => tx(s, 'readwrite', (o) => o.delete(k));
async function putBlob(blob) { const id = uid(); await dbPut('blobs', { id, blob }); return id; }
const blobCache = new Map(); // blob id → {url, img?}
async function blobUrl(id) {
  if (!id) return null;
  if (blobCache.has(id)) return blobCache.get(id).url;
  const r = await dbGet('blobs', id);
  if (!r) return null;
  const url = URL.createObjectURL(r.blob);
  blobCache.set(id, { url });
  return url;
}
async function blobImage(id) {
  const c = blobCache.get(id);
  if (c && c.img) return c.img;
  const url = await blobUrl(id);
  if (!url) return null;
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = rej; img.src = url; });
  blobCache.get(id).img = img;
  return img;
}

// ---------- 첫 화면: 노트 목록 ----------
const H = { notes: [], folders: [], folder: 'all', query: '' };

async function loadHome() {
  [H.notes, H.folders] = await Promise.all([dbAll('notes'), dbAll('folders')]);
  H.folders.sort((a, b) => a.created - b.created);
  renderFolders(); renderGrid();
}
function renderFolders() {
  const el = $('folders');
  const chip = (id, name) => `<button class="chip${H.folder === id ? ' on' : ''}" data-f="${esc(id)}">${esc(name)}</button>`;
  el.innerHTML = chip('all', '전체') + H.folders.map((f) => chip(f.id, f.name)).join('') + '<button class="chip add" data-f="+">＋ 폴더</button>';
}
$('folders').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-f]');
  if (!b) return;
  if (b.dataset.f === '+') {
    const name = await ask({ title: '새 폴더 이름', value: '' });
    if (!name) return;
    const f = { id: uid(), name: name.trim(), created: Date.now() };
    await dbPut('folders', f); H.folders.push(f); H.folder = f.id;
  } else H.folder = b.dataset.f;
  renderFolders(); renderGrid();
});
// 폴더 칩을 길게 누르면 이름 바꾸기·지우기
longPress($('folders'), '[data-f]', async (b) => {
  const f = H.folders.find((x) => x.id === b.dataset.f);
  if (!f) return;
  const name = await ask({ title: `폴더 "${f.name}" 이름 바꾸기 (비우면 폴더 지우기)`, value: f.name });
  if (name === null) return;
  if (!name.trim()) {
    for (const n of H.notes.filter((x) => x.folderId === f.id)) { n.folderId = null; await dbPut('notes', n); }
    await dbDel('folders', f.id); H.folders = H.folders.filter((x) => x !== f); H.folder = 'all';
    toast('폴더를 지웠어요 (안의 노트는 "전체"에 남아요)');
  } else { f.name = name.trim(); await dbPut('folders', f); }
  renderFolders(); renderGrid();
});

$('search').addEventListener('input', () => { H.query = $('search').value.trim().toLowerCase(); renderGrid(); });

const KIND = { hwp: 'HWP', pdf: 'PDF', image: '사진', sdoc: 'S노트', html: '웹', text: '글', dxf: 'DXF', dwg: 'DWG' };
/** 목록에 보일 확장자 ('.dwg'). 가져온 파일 이름에서 찾고, 없으면 종류로 짐작. 새로 만든 노트는 '' */
function extOf(n) {
  if (!KIND[n.kind]) return '';
  const m = /\.([a-z0-9]{1,8})$/i.exec(n.source || '');
  const ext = m ? m[1].toLowerCase() : n.orig ? n.orig.fmt : /^(pdf|dxf|dwg)$/.test(n.kind) ? n.kind : '';
  return ext && !(n.title || '').toLowerCase().endsWith(`.${ext}`) ? `.${ext}` : '';
}
async function renderGrid() {
  const q = H.query;
  const list = H.notes
    .filter((n) => H.folder === 'all' || n.folderId === H.folder)
    .filter((n) => !q || (n.title || '').toLowerCase().includes(q) || (n.searchText || '').toLowerCase().includes(q))
    .sort((a, b) => b.modified - a.modified);
  $('emptyHome').hidden = list.length > 0 || !!q || H.notes.length > 0;
  const grid = $('grid');
  grid.innerHTML = list.map((n) => `<button class="card" data-id="${n.id}"><div class="thumb" data-thumb="${n.thumb || ''}">${KIND[n.kind] ? `<span class="kind">${KIND[n.kind]}</span>` : ''}</div>
    <div class="name"><span class="nm">${esc(n.title || '제목 없음')}</span><span class="ext">${esc(extOf(n))}</span></div><div class="date">${fmtDate(n.modified)} · ${n.pages.length}쪽</div></button>`).join('')
    || (q ? '<p class="muted" style="grid-column:1/-1;text-align:center">찾는 노트가 없어요</p>' : '');
  for (const t of grid.querySelectorAll('.thumb[data-thumb]')) {
    const id = t.dataset.thumb;
    if (id) blobUrl(id).then((u) => { if (u) t.style.backgroundImage = `url("${u}")`; });
  }
}
$('grid').addEventListener('click', (e) => {
  const c = e.target.closest('.card');
  if (c && !c.dataset.longed) openNote(c.dataset.id);
  if (c) delete c.dataset.longed;
});
longPress($('grid'), '.card', (c) => { c.dataset.longed = '1'; openNoteMenu(H.notes.find((n) => n.id === c.dataset.id)); });

/** 길게 누르기 (550ms) */
function longPress(root, sel, fn) {
  let t = 0, sx = 0, sy = 0;
  root.addEventListener('pointerdown', (e) => {
    const el = e.target.closest(sel);
    if (!el) return;
    sx = e.clientX; sy = e.clientY;
    t = setTimeout(() => { t = 0; fn(el); }, 550);
  });
  const cancel = () => { if (t) { clearTimeout(t); t = 0; } };
  root.addEventListener('pointerup', cancel);
  root.addEventListener('pointercancel', cancel);
  root.addEventListener('pointermove', (e) => { if (Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
  root.addEventListener('contextmenu', (e) => { if (e.target.closest(sel)) e.preventDefault(); });
}

// ---------- 새 노트 ----------
$('fab').onclick = () => { $('newSheet').hidden = false; };
$('newSheet').addEventListener('click', async (e) => {
  const sheet = $('newSheet');
  const b = e.target.closest('button');
  if (e.target === sheet || (b && b.dataset.c === 'cancel')) { sheet.hidden = true; return; }
  if (!b) return;
  if (b.dataset.tpl) { sheet.hidden = true; const n = await createNote(b.dataset.tpl); openNote(n.id); }
  if (b.dataset.c === 'import') { sheet.hidden = true; importFiles(); }
  if (b.dataset.c === 'collabJoin') { sheet.hidden = true; openCollab('home'); }
});
const TPL_NAME = { blank: '무지', lined: '줄 노트', grid: '모눈', dots: '점' };
function blankPage(tpl) { return { id: uid(), w: PAGE_W, h: PAGE_H, bg: { t: tpl || 'blank' }, strokes: [], texts: [] }; }
async function createNote(tpl, extra = {}) {
  const now = Date.now();
  const n = { id: uid(), title: `${TPL_NAME[tpl] || '노트'} ${fmtDate(now)}`, folderId: H.folder !== 'all' ? H.folder : null,
    created: now, modified: now, kind: 'note', tpl: tpl || 'blank', pages: [blankPage(tpl)], thumb: null, searchText: '', ...extra };
  await dbPut('notes', n);
  H.notes.push(n);
  return n;
}

// ---------- 가져오기 (HWP·PDF·사진 → 노트) ----------
function importFiles() {
  HW.link = null;
  if (host) host.importFile(); else $('fileInput').click();
}
$('fileInput').addEventListener('change', async (e) => {
  const files = [...e.target.files];
  e.target.value = '';
  if (HW.link) { const n = HW.link; HW.link = null; if (files[0]) await linkOrig(n, new Uint8Array(await files[0].arrayBuffer()), files[0].name, files[0].type); return; }
  await importAll(files);
});
async function importAll(files) {
  let last = null;
  for (const f of files) last = await importBytes(new Uint8Array(await f.arrayBuffer()), f.name, f.type) || last;
  if (last) { renderGrid(); openNote(last.id); }
}

function detectKind(bytes, name, mime) {
  const ext = (/\.([^.]+)$/.exec(name || '') || [])[1]?.toLowerCase() || '';
  const head = String.fromCharCode(...bytes.subarray(0, 8));
  if (ext === 'dwg' || /^(AC10\d\d|AC[12]\.\d\d)/.test(head)) return 'dwg';                                         // 오토캐드 DWG (형식 비공개)
  if (ext === 'dxf' || /dxf/i.test(mime || '') || /^\s*0\r?\n\s*SECTION/.test(new TextDecoder('latin1').decode(bytes.subarray(0, 40))) ||
    new TextDecoder('latin1').decode(bytes.subarray(0, 18)) === 'AutoCAD Binary DXF') return 'dxf';    // 캐드 DXF
  if (head.startsWith('%PDF') || ext === 'pdf' || mime === 'application/pdf') return 'pdf';
  if (/^(html?|xhtml|mhtml?)$/.test(ext) || mime === 'text/html' || /^\s*(<!doctype html|<html)/i.test(new TextDecoder().decode(bytes.subarray(0, 200)))) return 'html';
  if (/^(txt|md|markdown|text|log|csv)$/.test(ext) || /^text\/plain/.test(mime || '')) return 'text';
  if (ext === 'sdocx' || ext === 'sdoc' || (head.startsWith('PK') && zipHas(bytes, 'note.note'))) return 'sdoc'; // 삼성 노트
  if (ext === 'hwp' || ext === 'hwpx' || /hwp/i.test(mime || '')) return 'hwp';
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0) return 'hwp'; // HWP 5.0 (OLE)
  if (head.startsWith('PK') && ext !== 'zip') return 'hwp';                                            // HWPX (ZIP)
  if (/^image\//.test(mime || '') || /^(jpe?g|png|webp|gif|heic|bmp)$/.test(ext)) return 'image';
  if ((bytes[0] === 0xff && bytes[1] === 0xd8) || head.startsWith('\x89PNG')) return 'image';
  if (looksText(bytes)) return 'text'; // 그 밖의 글 파일은 글자 노트로
  return '';
}

/** 파일 하나를 새 노트로 가져옴. 성공하면 노트, 아니면 null */
/** 뒤에서 이어 그리는 PDF 가져오기: 앞 파일이 다 끝나야 다음 파일을 시작 */
const IMPORT = {
  tail: Promise.resolve(), note: null,
  progress(i, total) { toast(`나머지 쪽을 그리는 중… ${i} / ${total}`, 60000); },
  /** 그려진 쪽 그림을 노트(와 되돌리기 기록 속 같은 쪽)에 채우고, 보이는 쪽이면 다시 그림 */
  fill(id, bg, say, h) {
    const n = this.note;
    if (!n || !H.notes.some((x) => x.id === n.id)) return; // 가져오는 중에 노트를 지웠으면 그만
    const patch = (pg) => { if (pg && pg.id === id && pg.bg.loading) { pg.bg = { ...bg }; pg.h = h; if (say != null) pg.say = say; } };
    n.pages.forEach(patch);
    if (E.note === n) {
      for (const st of [E.undo, E.redo]) for (const e of st) { patch(e.page); (e.pages || []).forEach(patch); }
      const i = n.pages.findIndex((p) => p.id === id);
      if (i >= 0 && E.els[i]) { E.els[i].el.style.height = `${h * E.scale}px`; if (E.els[i].drawn) drawPageEl(i); }
    }
    saveNote(n);
  },
};
async function importBytes(bytes, name, mime) {
  await IMPORT.tail; // 앞에서 가져오던 PDF 가 아직 그리는 중이면 기다림
  const kind = detectKind(bytes, name, mime);
  const title = (name || '문서').replace(/\.[^.]+$/, '');
  if (kind !== 'pdf') busy(false);
  if (!kind) { toast(`가져올 수 없는 파일이에요: ${name}`, 4000); return null; }
  busy(true, `${name} 가져오는 중…`);
  try {
    let pages;
    if (kind === 'pdf') {
      // 첫 쪽만 그리면 바로 노트를 만들어 돌려줌. 나머지 쪽은 뒤에서 그려 채움
      let resolveFirst;
      const firstReady = new Promise((r) => { resolveFirst = r; });
      const all = pdfPages(bytes, name, async (slots) => {
        const n = await createNote('blank', { title, kind, pages: slots, source: name, orig: null });
        await saveNote(n, true);
        // 암호를 넣고 가져온 PDF: 암호 없는 사본을 만들어 노트에 함께 보관 (암호 자체는 저장하지 않음)
        const pw = pdfPages.lastPassword;
        pdfPages.lastPassword = null;
        if (pw != null) unlockPdf(bytes, pw).then(async (blob) => {
          n.unlocked = { blob: await putBlob(blob), name: `${title}_암호없음.pdf` };
          await saveNote(n);
        }).catch((e) => toast(`암호 없는 사본을 만들지 못했어요: ${String(e.message || e)}`, 5000));
        IMPORT.note = n;
        busy(false);
        resolveFirst(n);
      });
      IMPORT.tail = all.then(async () => {
        const n = IMPORT.note;
        if (n) { await saveNote(n, true); if (E.note === n) for (let i = 0; i < n.pages.length; i++) if (E.els[i]?.drawn) drawPageEl(i); }
        toast(`${n ? n.pages.length : ''}쪽을 모두 가져왔어요 · 펜으로 써 보세요`);
      }).catch((e) => toast(`나머지 쪽을 가져오지 못했어요: ${String(e.message || e)}`, 5000)).finally(() => { IMPORT.note = null; });
      const n = await Promise.race([firstReady, all.then(() => null)]);
      if (n) { if (n.pages.length > 1) IMPORT.progress(2, n.pages.length); else toast('1쪽을 가져왔어요 · 펜으로 써 보세요'); return n; }
      pages = await all;
    }
    else if (kind === 'hwp') pages = await hwpPages(bytes, name);
    else if (kind === 'sdoc') pages = await sdocPages(bytes);
    else if (kind === 'dxf') pages = [await cadCheck(await dxfPage(bytes))];
    else if (kind === 'dwg') { busy(true, `${name} 도면 바꾸는 중… (DWG → DXF)`); pages = [await dwgPage(bytes)]; }
    else if (kind === 'html' || kind === 'text') pages = await textPages(bytes, kind, name);
    else pages = [await imagePage(bytes, mime)];
    if (!pages.length) throw new Error('쪽이 없어요');
    // HWP 는 원본도 같이 보관 → 나중에 "원본 글자 고치기"·"HWP 로 저장"
    let orig = null;
    if (kind === 'hwp') {
      const fmt = (bytes[0] === 0x50 && bytes[1] === 0x4b) || /\.hwpx$/i.test(name || '') ? 'hwpx' : 'hwp';
      orig = { blob: await putBlob(new Blob([bytes])), name: name || `${title}.${fmt}`, fmt };
    }
    // 캐드 도면은 원본 파일도 보관 → "다른 이름으로 저장" 에서 원본(.dwg·.dxf)으로 다시 저장
    const src = (kind === 'dxf' || kind === 'dwg') ? { blob: await putBlob(new Blob([bytes])), name: name || `${title}.${kind}`, ext: kind } : null;
    const n = await createNote('blank', { title, kind, pages, source: name, orig, src });
    await saveNote(n, true);
    toast(`${pages.length}쪽을 가져왔어요 · 펜으로 써 보세요`);
    return n;
  } catch (e) {
    toast(`가져오지 못했어요 (${name}): ${String(e.message || e)}`, 5000);
    return null;
  } finally {
    busy(false);
  }
}

async function pageFromCanvas(c, wPage) {
  const blob = await canvasBlob(c, 'image/jpeg', 0.86);
  const id = await putBlob(blob);
  const w = wPage || PAGE_W;
  return { id: uid(), w, h: Math.round(w * c.height / c.width), bg: { t: 'img', blob: id }, strokes: [], texts: [] };
}

let pdfjs = null, pdfWorker = null;
/** pdf.js 와 일꾼(worker)을 한 번만 띄워 두고 계속 씀 (휴대폰에서 일꾼을 매번 새로 띄우면 1MB 스크립트를 다시 읽느라 느림) */
async function loadPdfJs() {
  if (!pdfjs) {
    pdfjs = await import('./pdfjs/pdf.min.js');
    pdfjs.GlobalWorkerOptions.workerSrc = new URL('./pdfjs/pdf.worker.min.js', import.meta.url).href;
  }
  if (!pdfWorker || pdfWorker.destroyed) pdfWorker = new pdfjs.PDFWorker({ name: 'moa-pdf' });
  return pdfjs;
}
// ---------- 소리로 읽을 글 (가져올 때 쪽마다 page.say 에 저장) ----------
/** pdf.js 글 조각 → 줄 단위 글 */
function pdfPageText(tc) {
  let out = '';
  for (const it of tc.items) { if (it.str != null) { out += it.str; if (it.hasEOL) out += '\n'; } }
  return out.replace(/[ \t]+\n/g, '\n').trim();
}
/** rhwp 쪽 SVG(글자마다 <text x y>) → 같은 높이의 글자를 줄로 묶고, 떨어진 글자 사이는 띄어 씀 */
function svgText(svg) {
  const doc = new DOMParser().parseFromString(svg, 'image/svg+xml');
  const rows = new Map();
  for (const t of doc.querySelectorAll('text')) {
    const tx = t.textContent;
    if (!tx) continue;
    // 위치는 x·y 또는 transform="translate(x,y) …" (장평·자간을 바꾼 글자)
    const tr = /translate\(\s*([-\d.e]+)[ ,]+([-\d.e]+)/.exec(t.getAttribute('transform') || '');
    const x = (parseFloat(t.getAttribute('x')) || 0) + (tr ? +tr[1] : 0), y = (parseFloat(t.getAttribute('y')) || 0) + (tr ? +tr[2] : 0);
    if (!tr && t.getAttribute('x') == null) continue;
    const fs = parseFloat(t.getAttribute('font-size')) || 12;
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const key = Math.round(y / 3);
    if (!rows.has(key)) rows.set(key, []);
    rows.get(key).push({ x, tx, fs });
  }
  return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, r]) => {
    r.sort((a, b) => a.x - b.x);
    let line = '', end = -1e9;
    for (const g of r) {
      if (line && g.x - end > g.fs * 0.45) line += ' ';
      line += g.tx;
      end = g.x + g.fs * (g.tx.length > 1 ? g.tx.length * 0.55 : /[\u0000-\u024f]/.test(g.tx) ? 0.55 : 1);
    }
    // 글자 사이를 띄운 제목("사 업 계 획 서")은 붙여서 한 낱말로 읽게
    return line.trim().replace(/(?<![가-힣])[가-힣](?: [가-힣](?![가-힣])){2,}/g, (m) => m.replace(/ /g, ''));
  }).filter(Boolean).join('\n');
}

/**
 * PDF → 쪽들. onFirst 가 있으면 첫 쪽을 그리자마자 (모든 쪽 자리를 만든 채) 부르고, 나머지 쪽은 뒤에서 그려 채움.
 * 돌려주는 값: 모든 쪽이 다 그려진 뒤의 쪽 목록
 */
async function pdfPages(bytes, name, onFirst) {
  const lib = await loadPdfJs();
  const task = lib.getDocument({
    data: bytes.slice(), // pdf.js 가 넘겨받은 버퍼를 비워 버리므로 사본을 줌 (원본은 암호 없는 사본 만들기에 씀) cMapUrl: new URL('./pdfjs/cmaps/', import.meta.url).href, cMapPacked: true,
    standardFontDataUrl: new URL('./pdfjs/standard_fonts/', import.meta.url).href, isEvalSupported: false,
    worker: pdfWorker,
  });
  // 열기 암호가 걸린 PDF: 물어봄 (틀리면 다시). 암호는 어디에도 저장하지 않음
  let canceled = false;
  pdfPages.lastPassword = null;
  task.onPassword = async (update, reason) => {
    busy(false);
    const wrong = reason === lib.PasswordResponses.INCORRECT_PASSWORD;
    const pw = await ask({ title: wrong ? '암호가 맞지 않아요. 다시 넣어 주세요.' : `🔒 ${name} 은(는) 열기 암호가 있어요. 암호를 넣어 주세요.`, secret: true });
    if (pw == null) { canceled = true; task.destroy(); return; }
    busy(true, `${name} 가져오는 중…`);
    pdfPages.lastPassword = pw;
    update(pw);
  };
  let doc;
  try { doc = await task.promise; } catch (e) { if (canceled) throw new Error('암호를 넣지 않아 가져오지 않았어요'); throw e; }
  try {
    const n = doc.numPages;
    // 모든 쪽 자리 (크기만) 먼저: 쪽 수·크기는 금방 알 수 있음
    const slots = [];
    for (let i = 1; i <= n; i++) {
      const v1 = (await doc.getPage(i)).getViewport({ scale: 1 });
      slots.push({ id: uid(), w: PAGE_W, h: Math.round(PAGE_W * v1.height / v1.width), bg: { t: 'blank', loading: true }, strokes: [], texts: [] });
    }
    const jobs = [];
    let first = true;
    // 쪽 그림을 JPEG 로 바꿔 저장하는 동안 다음 쪽을 미리 그림 (한꺼번에 2쪽까지)
    for (let i = 1; i <= n; i++) {
      if (jobs.length >= 2) await jobs[jobs.length - 2];
      if (first || !onFirst) busy(true, `${name} 가져오는 중… ${i} / ${n}`);
      else IMPORT.progress(i, n);
      const pg = await doc.getPage(i);
      const v1 = pg.getViewport({ scale: 1 });
      const vp = pg.getViewport({ scale: BG_W / v1.width });
      const c = document.createElement('canvas');
      c.width = Math.round(vp.width); c.height = Math.round(vp.height);
      const g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      await pg.render({ canvasContext: g, viewport: vp }).promise;
      let say = null;
      try { say = pdfPageText(await pg.getTextContent()); } catch { /* 글이 없는 그림 PDF */ }
      pg.cleanup();
      const slot = slots[i - 1];
      const job = pageFromCanvas(c).then((made) => {
        c.width = c.height = 0;
        IMPORT.fill(slot.id, made.bg, say, made.h);
        slot.bg = made.bg; slot.h = made.h; if (say != null) slot.say = say;
      });
      jobs.push(job);
      if (first && onFirst) { await job; first = false; await onFirst(slots); }
    }
    await Promise.all(jobs);
    return slots;
  } finally { doc.destroy(); }
}

let rhwp = null;
async function loadRhwp() {
  if (!rhwp) {
    let mctx = null, mfont = '';
    globalThis.measureTextWidth = (font, text) => {
      if (!mctx) mctx = document.createElement('canvas').getContext('2d');
      if (font !== mfont) { mctx.font = font; mfont = font; }
      return mctx.measureText(text).width;
    };
    const m = await import('./engine/rhwp.js');
    await m.default({ module_or_path: new URL('./engine/rhwp_bg.wasm', import.meta.url) });
    rhwp = m;
  }
  return rhwp;
}
async function svgToCanvas(svg, w, h, k) {
  svg = svg.replace(/<svg\b([^>]*)>/, (m, a) => `<svg${a.replace(/\s(width|height)="[^"]*"/g, '')} width="${w}" height="${h}">`);
  if (!/xmlns=/.test(svg.slice(0, 300))) svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  const url = URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }));
  try {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('쪽을 그리지 못했어요')); img.src = url; });
    const c = document.createElement('canvas');
    c.width = Math.round(w * k); c.height = Math.round(h * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return c;
  } finally { URL.revokeObjectURL(url); }
}
async function hwpPages(bytes, name) {
  const m = await loadRhwp();
  const doc = new m.HwpDocument(bytes);
  const n = doc.pageCount();
  const pages = [];
  for (let i = 0; i < n; i++) {
    busy(true, `${name} 가져오는 중… ${i + 1} / ${n}`);
    let w = PAGE_W, h = PAGE_H;
    try { const info = JSON.parse(doc.getPageInfo(i)); w = info.width; h = info.height; } catch { /* 기본 A4 */ }
    const svg = doc.renderPageSvg(i);
    const c = await svgToCanvas(svg, w, h, BG_W / w);
    const page = await pageFromCanvas(c);
    try { page.say = svgText(svg); } catch { /* 읽을 글 없음 */ }
    pages.push(page);
  }
  try { doc.free(); } catch { /* 무시 */ }
  return pages;
}
// ---------- 삼성 노트 (.sdocx: ZIP 안에 note.note·<쪽 id>.page) ----------
/** ZIP 안에 이 이름의 파일이 있는지 (중앙 목록에서 이름만 찾음) */
function zipHas(bytes, name) {
  const want = new TextEncoder().encode(name);
  outer: for (let i = Math.max(0, bytes.length - 65536); i < bytes.length - want.length; i++) {
    for (let k = 0; k < want.length; k++) if (bytes[i + k] !== want[k]) continue outer;
    return true;
  }
  return false;
}
/** 아주 작은 ZIP 읽기: 이름 → Uint8Array (stored·deflate) */
async function unzip(bytes) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let e = bytes.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('ZIP 이 아니에요');
  let p = dv.getUint32(e + 16, true);
  const n = dv.getUint16(e + 10, true), out = new Map(), dec = new TextDecoder();
  for (let k = 0; k < n; k++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const fname = dec.decode(bytes.subarray(p + 46, p + 46 + nlen));
    const data = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
    const raw = bytes.subarray(data, data + csize);
    if (method === 0) out.set(fname, raw);
    else if (method === 8) out.set(fname, new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer()));
    p += 46 + nlen + xlen + clen;
  }
  return out;
}
/** note.note 안의 본문 글자: [글자 수(u32)][UTF-16 글자] 꼴 중 가장 긴 것 */
function sdocText(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let best = '';
  for (let i = 0; i + 8 < b.length; i++) {
    const n = dv.getUint32(i, true);
    if (n < 1 || n > 200000 || i + 4 + n * 2 > b.length || n <= best.length) continue;
    let ok = true, s = '';
    for (let k = 0; k < n; k++) {
      const c = dv.getUint16(i + 4 + k * 2, true);
      if ((c < 0x20 && c !== 10 && c !== 9) || (c >= 0xd800 && c < 0xe000) || c === 0xfffd) { ok = false; break; }
      s += String.fromCharCode(c);
    }
    if (ok && /[가-힣A-Za-z0-9]/.test(s)) best = s;
  }
  return best;
}
/**
 * .page 안의 펜 획. 획마다 [ASCII uuid "$\0"+36자] 머리 뒤 79바이트에
 * 점 수(u16), 첫 점 x·y(f64), 나머지 점은 (dx, dy) 차이(부호+크기 16비트, 1/32 px),
 * 이어서 첫 압력(f32)과 압력 차이(16비트, 1/1024). 꼬리에 색(BGRA)·굵기(f32, 0, 같은 굵기) */
function sdocStrokes(b, k) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const sm = (v) => (v & 0x8000 ? -(v & 0x7fff) : v);
  const isId = (i) => {
    if (b[i] !== 0x24 || b[i + 1] !== 0) return false;
    for (let j = 0; j < 36; j++) {
      const c = b[i + 2 + j];
      if ([8, 13, 18, 23].includes(j) ? c !== 0x2d : !((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
    }
    return true;
  };
  const starts = [];
  for (let i = 26; i + 38 < b.length; i++) if (isId(i)) starts.push(i);
  const out = [];
  starts.forEach((s, j) => {
    const end = Math.min(b.length, j + 1 < starts.length ? starts[j + 1] - 26 : b.length);
    const at = s + 38 + 79;
    if (at + 18 > end) return;
    const n = dv.getUint16(at, true), x0 = dv.getFloat64(at + 2, true), y0 = dv.getFloat64(at + 10, true);
    const pEnd = at + 18 + 4 * (n - 1);
    if (n < 1 || pEnd + 4 + 2 * (n - 1) > end || !Number.isFinite(x0) || !Number.isFinite(y0) || Math.abs(x0) > 1e5 || Math.abs(y0) > 1e6) return;
    let x = x0, y = y0, pr = dv.getFloat32(pEnd, true);
    if (!(pr >= -1 && pr <= 2)) pr = 0.5;
    const clampP = (v) => Math.round(Math.max(0.1, Math.min(1, v)) * 100) / 100;
    const pts = [[x * k, y * k, clampP(pr)]];
    for (let q = 1; q < n; q++) {
      x += sm(dv.getUint16(at + 18 + 4 * (q - 1), true)) / 32;
      y += sm(dv.getUint16(at + 20 + 4 * (q - 1), true)) / 32;
      pr += sm(dv.getUint16(pEnd + 4 + 2 * (q - 1), true)) / 1024;
      pts.push([Math.round(x * k * 10) / 10, Math.round(y * k * 10) / 10, clampP(pr)]);
    }
    // 꼬리에서 색·굵기 찾기: [색 4][굵기 f32][0 u32][같은 굵기 f32]
    let color = '#111827', width = 2.4, hl = false;
    for (let t = end - 16; t > pEnd; t--) {
      const a = dv.getFloat32(t + 4, true);
      if (a > 0 && a < 300 && a === dv.getFloat32(t + 12, true) && dv.getUint32(t + 8, true) === 0) {
        color = '#' + [b[t + 2], b[t + 1], b[t]].map((v) => v.toString(16).padStart(2, '0')).join('');
        hl = b[t + 3] < 200; // 반투명 → 형광펜
        width = Math.max(0.6, a * k * (hl ? 1 : 0.8));
        break;
      }
    }
    out.push({ tool: hl ? 'hl' : 'pen', color, width, pts });
  });
  return out;
}
/** 글자를 첫 쪽부터 글자 상자로 채움. 쪽이 모자라면 같은 크기의 빈 쪽을 더함. marks: 굵게·제목 자리 */
function fillText(pages, text, marks = []) {
  text = String(text || '').replace(/\s+$/, '');
  if (!text) return;
  if (!pages.length) pages.push(blankPage('blank'));
  const size = 20, lineH = size * 1.35, perPage = Math.max(1, Math.floor((pages[0].h - 120) / lineH));
  // 긴 줄은 화면에서 접혀 여러 줄이 되므로, 접힌 줄 수로 세어 쪽을 나눔
  const cpl = Math.floor((PAGE_W - 120) / (size * 0.95));
  let pi = 0, used = 0, buf = [], from = 0, at = 0;
  const flush = () => {
    if (!buf.length) { from = at; return; }
    if (!pages[pi]) pages.push({ ...blankPage('blank'), h: pages[0].h });
    const t = { id: uid(), x: 60, y: 60, text: buf.join('\n'), size, color: '#111827', w: PAGE_W - 120 };
    const m = marks.map(([s, e, k]) => [Math.max(0, s - from), Math.min(t.text.length, e - from), k]).filter(([s, e]) => e > s);
    if (m.length) t.m = m;
    pages[pi].texts.push(t);
    pi++; used = 0; buf = []; from = at;
  };
  for (const whole of text.split('\n')) {
    // 한 쪽보다 긴 문단은 쪽 크기만큼 잘라서
    const max = cpl * perPage;
    for (let o = 0; o === 0 || o < whole.length; o += max) {
      const ln = whole.slice(o, o + max);
      const z = markScale(marks, at), need = Math.max(1, Math.ceil(ln.length * z / cpl)) * z;
      if (used + need + (z > 1 ? 3 : 0) > perPage) flush(); // 제목만 쪽 끝에 남지 않게
      buf.push(ln); used += need; at += ln.length;
    }
    at++; // 줄 바꿈
  }
  flush();
}

// ---------- 웹 문서(.html)·글 파일(.txt·.md) → 글자 노트 ----------
function decodeText(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  const u = new TextDecoder('utf-8').decode(bytes);
  // 깨진 글자가 많으면 옛 한글 파일(EUC-KR)로 다시 읽음
  if ((u.match(/\ufffd/g) || []).length > 3) { try { return new TextDecoder('euc-kr').decode(bytes); } catch { /* utf-8 그대로 */ } }
  return u;
}
/** HTML 에서 눈에 보이는 글만 (줄 바꿈 유지). 글이 거의 없고 스크립트로 움직이는 웹 앱이면 알려 줌 */
function htmlToText(src) {
  const doc = new DOMParser().parseFromString(src, 'text/html');
  const code = [...doc.querySelectorAll('script')].map((el) => el.textContent).join('\n'); // 프로그램 코드
  for (const el of doc.querySelectorAll('script,style,noscript,template,svg,canvas,iframe,button,select,head')) el.remove();
  for (const el of doc.querySelectorAll('br')) el.replaceWith('\n');
  for (const el of doc.querySelectorAll('li')) el.prepend('• ');
  for (const el of doc.querySelectorAll('p,div,li,tr,h1,h2,h3,h4,h5,h6,section,article,header,footer,blockquote,pre,table,ul,ol,dd,dt')) { el.prepend('\n'); el.append('\n'); }
  for (const el of doc.querySelectorAll('td,th')) el.append('\t');
  const text = (doc.body ? doc.body.textContent : '').replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  // 보이는 글은 거의 없고 프로그램 코드가 훨씬 많으면 웹 앱(계산기·게임 등):
  // 화면 글·설명서 같은 사람이 읽는 글은 코드 안 문자열에 들어 있으므로 그걸 꺼냄
  if (text.length < 300 && code.length > Math.max(2000, text.length * 10)) {
    const more = scriptStrings(code);
    if (!more.trim() && !text.trim()) throw new Error('알아볼 수 있는 글이 없어요');
    return [text, more].filter((x) => x.trim()).join('\n\n');
  }
  return text;
}
/** 프로그램 코드 안의 문자열 중 한글이 든 것(화면 글·안내·설명서)만 꺼내 읽을 수 있는 글로 */
function scriptStrings(code) {
  const out = [], re = /"((?:[^"\\\n]|\\.)*)"|'((?:[^'\\\n]|\\.)*)'|`((?:[^`\\]|\\.)*)`/g;
  const unesc = (x) => x.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\(.)/g, (_, c) => ({ n: '\n', t: '\t', r: '' }[c] ?? c));
  let m;
  while ((m = re.exec(code))) {
    let t = m[1] ?? m[2] ?? m[3];
    if (!/[가-힣]/.test(t)) continue;
    t = unesc(t).replace(/\$\{[^}]*\}/g, '');
    if (/<[a-z][^>]*>/i.test(t)) { // HTML 조각이면 태그를 빼고 줄 바꿈은 살림
      t = t.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h\d|tr|ul|ol|section)>/gi, '\n').replace(/<li[^>]*>/gi, '• ').replace(/<[^>]+>/g, '');
      t = new DOMParser().parseFromString(`<body>${t.replace(/</g, '&lt;')}`, 'text/html').body.textContent; // &amp; 같은 것 풀기
    }
    t = t.replace(/[ \t\u00a0]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    if (t.replace(/[^가-힣]/g, '').length >= 2 && out[out.length - 1] !== t) out.push(t);
  }
  return out.join('\n');
}
/** 처음 부분이 사람이 읽을 수 있는 글(UTF-8·UTF-16)인지: 아무 확장자의 글 파일(.json·.csv·.xml·.js 등)도 받기 위해 */
function looksText(bytes) {
  const head = bytes.subarray(0, 8192);
  if (!head.length) return false;
  if ((head[0] === 0xff && head[1] === 0xfe) || (head[0] === 0xfe && head[1] === 0xff)) return true;
  if (head.includes(0)) return false;
  const t = new TextDecoder('utf-8').decode(head);
  const bad = (t.match(/[\ufffd\u0001-\u0008\u000e-\u001f]/g) || []).length;
  return bad <= Math.max(2, t.length / 200);
}
// ---------- 마크다운(AI 가 쓴 글의 #·** 같은 기호) → 제목·굵은 글씨 ----------
// 글자 상자의 m: [[시작, 끝, 종류]…] 종류 0 굵게, 1~3 제목(큰 것부터)
const MARK_K = [1, 1.5, 1.25, 1.1];
function markScale(m, at) { const h = m && m.find(([s, e, k]) => k && s <= at && at < e); return h ? MARK_K[h[2]] : 1; }
/** 기호를 쓴 글인지: 굵게(**글**)나 작은 제목(## 글)이 둘 이상. 이름이 .md 면 언제나 */
function isMarkdown(text, ext) {
  if (/^(md|markdown)$/.test(ext || '')) return true;
  if (ext && !/^(txt|text)$/.test(ext)) return false; // 프로그램 코드·설정 파일의 # 은 그대로
  return (text.match(/\*\*[^\s*](?:[^*\n]*[^\s*])?\*\*|^ {0,3}#{2,6} +\S/gm) || []).length >= 2;
}
/** 기호를 빼고 { text, m } 으로 */
function mdText(src) {
  const lines = [], m = [];
  let at = 0, code = false, rule = false;
  const push = (t) => { if (rule && !t.trim() && (!lines.length || !lines[lines.length - 1].trim())) return; rule = false; lines.push(t); at += t.length + 1; };
  // 한 줄 안의 기호. 굵은 자리는 m 에 (앞에 붙는 pre 만큼 밀어서)
  const inline = (t, pre = 0, bold = true) => {
    let out = '', i = 0, open = -1;
    const word = /[\p{L}\p{N}_]/u;
    while (i < t.length) {
      const c = t[i], rest = t.slice(i);
      let r;
      if (c === '\\' && /[\\`*_{}[\]()#+\-.!~|>]/.test(t[i + 1] || '')) { out += t[i + 1]; i += 2; continue; }
      if (c === '`' && (r = /^(`+)(.+?)\1(?!`)/.exec(rest))) { out += r[2]; i += r[0].length; continue; }
      if ((r = /^!?\[([^\]]*)\]\(\s*<?([^\s)>]*)>?[^)]*\)/.exec(rest))) { // 링크는 글과 주소를 함께, 그림은 설명만
        const s = r[1].replace(/\*\*|`/g, '');
        out += c === '!' || !/^(https?:|mailto:)/.test(r[2]) || s === r[2] ? s : `${s} (${r[2]})`; i += r[0].length; continue;
      }
      const two = rest.slice(0, 2);
      if (two === '**' || (two === '__' && (open >= 0 || !word.test(t[i - 1] || '')))) {
        if (open >= 0) { if (bold && out.length > open) m.push([at + pre + open, at + pre + out.length, 0]); open = -1; i += 2; continue; }
        if (/\S/.test(t[i + 2] || '') && t.indexOf(two, i + 3) > 0) { open = out.length; i += 2; continue; }
      }
      if (two === '~~' && (r = /^~~(\S(?:.*?\S)?)~~/.exec(rest))) { t = t.slice(0, i) + r[1] + t.slice(i + r[0].length); continue; }
      if ((c === '*' || c === '_') && t[i + 1] !== c && !word.test(t[i - 1] || '') && (r = (c === '*' ? /^\*([^\s*](?:[^*]*[^\s*])?)\*(?!\*)/ : /^_([^\s_](?:[^_]*[^\s_])?)_(?![\p{L}\p{N}_])/u).exec(rest))) { // 기울임은 기호만 뺌
        t = t.slice(0, i) + r[1] + t.slice(i + r[0].length); continue;
      }
      out += c; i++;
    }
    return out;
  };
  for (const ln of src.split('\n')) {
    let r;
    if (/^ {0,3}(```|~~~)/.test(ln)) { code = !code; continue; }
    if (code) { push(ln); continue; }
    if ((r = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/.exec(ln))) {
      const t = inline(r[2], 0, false);
      if (t) m.push([at, at + t.length, Math.min(3, r[1].length)]);
      push(t); continue;
    }
    if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(ln)) { rule = true; continue; } // 구분선(---)은 그리지 않음
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(ln)) continue; // 표의 가로줄
    if ((r = /^\s*\|(.+)\|\s*$/.exec(ln))) { push(inline(r[1].split('|').map((x) => x.trim()).join('  │  '))); continue; }
    if ((r = /^(\s*)[-*+][ \t]+(?:\[([ xX])\][ \t]+)?(.*)$/.exec(ln))) { const pre = `${r[1]}${r[2] == null ? '•' : r[2] === ' ' ? '☐' : '☑'} `; push(pre + inline(r[3], pre.length)); continue; }
    if ((r = /^ {0,3}>[ \t]?(.*)$/.exec(ln))) { push(`  ${inline(r[1].replace(/^(>[ \t]?)+/, ''), 2)}`); continue; }
    push(inline(ln).replace(/[ \t]+$/, ''));
  }
  const text = lines.join('\n');
  return { text, m: m.map(([s, e, k]) => [s, Math.min(e, text.length), k]).filter(([s, e]) => e > s) };
}
/** 글자 상자를 고쳤을 때 굵게·제목 자리를 따라 옮김 */
function moveMarks(m, old, now) {
  let p = 0, q = 0;
  old = old.replace(/\n+$/, ''); now = now.replace(/\n+$/, ''); // 끝의 빈 줄 수는 화면에서 읽을 때 달라짐
  while (p < old.length && p < now.length && old[p] === now[p]) p++;
  while (q < old.length - p && q < now.length - p && old[old.length - 1 - q] === now[now.length - 1 - q]) q++;
  const oe = old.length - q, ne = now.length - q, d = ne - oe;
  return m.map(([s, e, k]) => {
    s = s < p || (s === p && oe > p) ? s : s >= oe ? s + d : ne;
    e = e >= oe ? e + d : e < p ? e : p;
    const br = k ? now.slice(s, e).indexOf('\n') : -1; // 제목은 한 줄까지만
    return [s, br >= 0 ? s + br : e, k];
  }).filter(([s, e]) => e > s);
}
/** 글을 모양이 같은 조각으로: [{ s, k, b }] k 는 제목 종류, b 는 굵게 */
function textRuns(t, from, to) {
  const m = (t.m || []).filter(([s, e]) => e > from && s < to), cut = [...new Set([from, to, ...m.flatMap(([s, e]) => [s, e])])].filter((x) => x >= from && x <= to).sort((a, b) => a - b), out = [];
  for (let i = 0; i + 1 < cut.length; i++) {
    const on = m.filter(([s, e]) => s <= cut[i] && e >= cut[i + 1]);
    out.push({ s: t.text.slice(cut[i], cut[i + 1]), k: (on.find((x) => x[2]) || [0, 0, 0])[2], b: on.length > 0 });
  }
  return out;
}
const OLD_RULE = /^─{30}$/m; // 1.8.1~1.9.0 이 --- 대신 넣던 줄
const hasMarkdown = (n) => { const all = n.pages.flatMap((p) => p.texts.map((t) => t.text)).join('\n'); return OLD_RULE.test(all) || isMarkdown(all); };
function dropRules(t) {
  while (OLD_RULE.test(t.text)) {
    const now = t.text.replace(/(^|\n)\n─{30}\n(?=\n)|^─{30}(?:\n+|$)|\n─{30}$/m, '$1');
    if (now === t.text) break;
    if (t.m) t.m = moveMarks(t.m, t.text, now);
    t.text = now;
  }
}
/** 이미 들어 있는 글자 상자의 기호를 제목·굵은 글씨로. 커진 제목 때문에 쪽을 넘치면 그 상자 글자를 조금 줄임 */
async function cleanMarkdown(n) {
  const open = E.note && E.note.id === n.id;
  if (open) { n = E.note; E.undo.push({ pages: clone(n.pages) }); E.redo = []; updateUndo(); }
  const g = document.createElement('canvas').getContext('2d');
  for (const p of n.pages) for (const t of p.texts) {
    const before = drawText(g, t), max = Math.max(p.h - 30, before);
    dropRules(t);
    if (!t.m || !t.m.length || isMarkdown(t.text)) { const r = mdText(t.text); t.text = r.text; t.m = r.m; } // 이미 바꾼 글의 굵은 글씨는 그대로
    while (t.size > 12 && drawText(g, t) > max) t.size -= 0.5;
  }
  if (open) { buildPages(); scheduleSave(); } else { await saveNote(n, true); renderGrid(); }
  toast('글 속 기호와 줄을 정리했어요');
}
async function textPages(bytes, kind, name) {
  const src = decodeText(bytes);
  const text = kind === 'html' ? htmlToText(src) : src.replace(/\r\n?/g, '\n');
  if (!text.trim()) throw new Error('글자가 없어요');
  const pages = [blankPage('blank')];
  const ext = (/\.([^.]+)$/.exec(name || '') || [])[1]?.toLowerCase() || '';
  const md = kind !== 'html' && isMarkdown(text, ext) ? mdText(text) : null;
  if (md && md.text.trim()) fillText(pages, md.text, md.m); else fillText(pages, text);
  return pages;
}

async function sdocPages(bytes) {
  const z = await unzip(bytes);
  const note = z.get('note.note');
  if (!note) throw new Error('삼성 노트 파일이 아니에요');
  // 쪽 순서: pageIdInfo.dat 에 [길이 u16][UTF-16 id] 로 들어 있음. 없으면 ZIP 순서
  let ids = [];
  const info = z.get('pageIdInfo.dat');
  if (info) ids = (new TextDecoder('utf-16le').decode(info.subarray(0, info.length & ~1)).match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) || []).filter((id) => z.has(`${id}.page`));
  if (!ids.length) ids = [...z.keys()].filter((k) => k.endsWith('.page')).map((k) => k.slice(0, -5));
  const pages = ids.map((id) => {
    const pg = z.get(`${id}.page`), dv = new DataView(pg.buffer, pg.byteOffset, pg.byteLength);
    const w = pg.length > 30 ? dv.getUint32(22, true) : 0, h = pg.length > 30 ? dv.getUint32(26, true) : 0;
    const okSize = w > 100 && h > 100 && w < 20000 && h < 40000;
    const page = { ...blankPage('blank'), h: Math.round(okSize ? PAGE_W * h / w : PAGE_H) };
    try { page.strokes = sdocStrokes(pg, PAGE_W / (okSize ? w : 1440)); } catch { /* 획을 못 읽어도 쪽은 가져옴 */ }
    return page;
  });
  if (!pages.length) pages.push(blankPage('blank'));
  // 본문 글자는 첫 쪽부터 글자 상자로 (쪽 높이에 맞춰 나눔)
  fillText(pages, sdocText(note));
  return pages;
}

/** 캐드 도면(DXF) → 쪽 한 장. 가로 도면은 가로 쪽(A4 가로 너비)으로, 선이 또렷하게 PNG 로 */
/** DWG → DXF: LibreDWG dwg2dxf(GPL, 별도 프로그램)를 웹 워커에서 돌려 DXF 파일을 받아 옴 */
function dwgToDxf(bytes) {
  return new Promise((resolve, reject) => {
    let w;
    try { w = new Worker('dwg-worker.js'); } catch (e) { reject(new Error(`DWG 변환기를 띄우지 못했어요: ${e.message || e}`)); return; }
    const fail = (why) => reject(new Error(`DWG 도면을 읽지 못했어요 (${why}). 파일이 손상되었거나 아직 읽지 못하는 버전일 수 있어요 — 캐드에서 DXF 로 저장해 가져오면 열 수 있어요`));
    const timer = setTimeout(() => { w.terminate(); fail('시간 초과: 도면이 너무 크거나 복잡해요'); }, 180000);
    w.onmessage = (e) => {
      clearTimeout(timer); w.terminate();
      if (e.data.ok) resolve(new Uint8Array(e.data.dxf)); else { console.warn('dwg2dxf', e.data.err, e.data.log); fail(String(e.data.err).slice(0, 120)); }
    };
    w.onerror = (e) => { clearTimeout(timer); w.terminate(); fail(e.message || '변환기 오류'); };
    const copy = bytes.slice();
    w.postMessage({ bytes: copy.buffer }, [copy.buffer]);
  });
}
/** DWG 한 장. 변환기가 도중에 멈추면 DXF 가 끝표시(EOF) 없이 잘려 나옴 → 다 바꾼 것처럼 보이지 않게 알려 줌 */
async function dwgPage(bytes) {
  const dxf = await dwgToDxf(bytes);
  const whole = /\bEOF\s*$/.test(new TextDecoder('latin1').decode(dxf.subarray(-64)));
  const cut = 'DWG 변환기가 이 도면을 끝까지 바꾸지 못했어요. 캐드에서 DXF 로 저장해 가져와 주세요';
  let pg;
  try { pg = await dxfPage(dxf); } catch (e) { throw whole ? e : new Error(cut); }
  return cadCheck(pg, whole);
}
/** 도면에서 빠지거나 다르게 보이는 것이 있으면 가져오기 전에 알림 (빠진 줄 모르고 쓰지 않게) */
async function cadCheck(pg, whole = true) {
  const { hidden, flat } = pg.solid, say = [];
  delete pg.solid;
  if (!whole) say.push('DWG 변환기가 이 도면을 끝까지 바꾸지 못했어요. 정확한 도면이 필요하면 캐드에서 DXF 로 저장해 가져와 주세요.');
  if (hidden) say.push(`입체(3D) ${hidden}개는 보이지 않아요. 필요하면 캐드에서 평면 도면이나 PDF 로 저장해 가져와 주세요.`);
  if (flat >= 3) say.push('입체로 그린 선·면은 위에서 내려다본 모양으로 납작하게 보여요.');
  if (!say.length) return pg;
  busy(false); // '읽는 중' 가림막이 물음창을 덮으면 누를 수 없음
  const head = !whole ? '도면 일부가 빠졌을 수 있어요' : hidden ? '입체 부분은 보이지 않아요' : '입체 도면을 평면으로 보여 줘요';
  if (await ask({ title: `${head}\n\n${say.join('\n\n')}\n\n이대로 가져올까요?`, confirm: true })) return pg;
  await dbDel('blobs', pg.bg.blob);
  throw new Error('가져오기를 취소했어요');
}
async function dxfPage(bytes) {
  const { dxfToCanvas } = await import('./dxf.js');
  const { canvas: c, text, solid } = dxfToCanvas(bytes);
  const blob = await canvasBlob(c, 'image/png');
  const w = c.width >= c.height ? PAGE_H : PAGE_W;
  const pg = { id: uid(), w, h: Math.round(w * c.height / c.width), bg: { t: 'img', blob: await putBlob(blob) }, strokes: [], texts: [], solid };
  if (text.trim()) pg.say = text.slice(0, 20000);
  return pg;
}
async function imagePage(bytes, mime) {
  const bmp = await createImageBitmap(new Blob([bytes], { type: mime || 'image/*' }));
  const k = Math.min(1, BG_W / bmp.width);
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.drawImage(bmp, 0, 0, c.width, c.height);
  return pageFromCanvas(c);
}

// ---------- 쪽 그리기 (화면·썸네일·PDF 공통) ----------
function drawTemplate(g, t, w, h) {
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.save();
  if (t === 'lined') {
    g.strokeStyle = '#c7d2fe'; g.lineWidth = 1;
    for (let y = 96; y < h - 40; y += 32) { g.beginPath(); g.moveTo(40, y + 0.5); g.lineTo(w - 40, y + 0.5); g.stroke(); }
  } else if (t === 'grid') {
    g.strokeStyle = '#e0e7ff'; g.lineWidth = 1;
    for (let x = 22; x < w; x += 25) { g.beginPath(); g.moveTo(x + 0.5, 0); g.lineTo(x + 0.5, h); g.stroke(); }
    for (let y = 22; y < h; y += 25) { g.beginPath(); g.moveTo(0, y + 0.5); g.lineTo(w, y + 0.5); g.stroke(); }
  } else if (t === 'dots') {
    g.fillStyle = '#a5b4fc';
    for (let y = 22; y < h; y += 25) for (let x = 22; x < w; x += 25) { g.beginPath(); g.arc(x, y, 1.3, 0, Math.PI * 2); g.fill(); }
  }
  g.restore();
}
/** 획 하나: 펜은 필압에 따라 굵기가 바뀌고, 형광펜은 반투명 고정 굵기 */
function drawStroke(g, s) {
  if (s.dmg) { drawDamage(g, s); return; }
  const p = s.pts;
  if (!p.length) return;
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = s.color; g.fillStyle = s.color;
  if (s.tool === 'hl') {
    g.globalAlpha = 0.35; g.lineWidth = s.width;
    g.beginPath(); g.moveTo(p[0][0], p[0][1]);
    for (let i = 1; i < p.length; i++) g.lineTo(p[i][0], p[i][1]);
    if (p.length === 1) g.lineTo(p[0][0] + 0.1, p[0][1]);
    g.stroke();
  } else if (p.length === 1) {
    g.beginPath(); g.arc(p[0][0], p[0][1], widthAt(s, p[0][2]) / 2, 0, Math.PI * 2); g.fill();
  } else {
    for (let i = 1; i < p.length; i++) {
      g.lineWidth = widthAt(s, (p[i - 1][2] + p[i][2]) / 2);
      g.beginPath(); g.moveTo(p[i - 1][0], p[i - 1][1]); g.lineTo(p[i][0], p[i][1]); g.stroke();
    }
  }
  g.restore();
}
const widthAt = (s, pr) => s.width * (0.35 + 1.0 * (pr == null ? 0.5 : pr));
function drawText(g, t) {
  g.save();
  g.fillStyle = t.color || '#111827';
  g.font = `${t.size}px "Noto Sans KR", sans-serif`;
  g.textBaseline = 'top';
  const lh = t.size * 1.35, maxW = Math.max(40, t.w || 9999);
  let y = t.y + 2;
  if (t.m && t.m.length) { // 제목·굵은 글씨가 섞인 글
    let at = 0;
    for (const para of String(t.text).split('\n')) {
      const z = markScale(t.m, at), fs = t.size * z;
      let x = 0;
      for (const r of para ? textRuns(t, at, at + para.length) : []) {
        g.font = `${r.b ? 'bold ' : ''}${fs}px "Noto Sans KR", sans-serif`;
        let part = '';
        for (const ch of r.s) {
          if (x + g.measureText(part + ch).width > maxW && (x || part)) { g.fillText(part, t.x + 4 + x, y); y += fs * 1.35; x = 0; part = ch; } else part += ch;
        }
        g.fillText(part, t.x + 4 + x, y); x += g.measureText(part).width;
      }
      y += fs * 1.35; at += para.length + 1;
    }
    g.restore();
    return y;
  }
  for (const para of String(t.text).split('\n')) {
    let line = '';
    for (const ch of para) {
      if (line && g.measureText(line + ch).width > maxW) { g.fillText(line, t.x + 4, y); y += lh; line = ch; } else line += ch;
    }
    g.fillText(line, t.x + 4, y); y += lh;
  }
  g.restore();
  return y; // 글이 끝난 높이
}
/** 쪽 하나를 캔버스에 (배경 포함 여부, 배율) */
async function renderPageTo(page, k, withInk = true) {
  const c = document.createElement('canvas');
  c.width = Math.round(page.w * k); c.height = Math.round(page.h * k);
  const g = c.getContext('2d');
  g.setTransform(k, 0, 0, k, 0, 0);
  if (page.bg.t === 'img') {
    g.fillStyle = '#fff'; g.fillRect(0, 0, page.w, page.h);
    const img = await blobImage(page.bg.blob);
    if (img) g.drawImage(img, 0, 0, page.w, page.h);
  } else drawTemplate(g, page.bg.t, page.w, page.h);
  if (withInk) { for (const s of page.strokes) drawStroke(g, s); for (const t of page.texts) drawText(g, t); }
  return c;
}

// ---------- 노트 편집 ----------
const E = {
  note: null, tool: 'pen', penOnly: false, scale: 1, els: [], undo: [], redo: [],
  style: { pen: { color: '#111827', width: 2.4 }, hl: { color: '#facc15', width: 18 }, eraser: { width: 14 } },
  pointers: new Map(), pan: null, saveTimer: 0, thumbTimer: 0, penHinted: false,
};
try { E.penOnly = localStorage.getItem('moa.penOnly') === '1'; Object.assign(E.style, JSON.parse(localStorage.getItem('moa.style') || '{}')); } catch { /* 처음 */ }

const PALETTE = {
  pen: { colors: ['#111827', '#1d4ed8', '#dc2626', '#16a34a', '#9333ea', '#ea580c'], widths: [1.4, 2.4, 4] },
  hl: { colors: ['#facc15', '#4ade80', '#f472b6', '#60a5fa'], widths: [12, 18, 28] },
  eraser: { colors: [], widths: [8, 14, 28] },
};

async function openNote(id) {
  const n = H.notes.find((x) => x.id === id) || await dbGet('notes', id);
  if (!n) { toast('노트를 찾지 못했어요'); return; }
  E.note = n; E.undo = []; E.redo = []; WHO.on = false;
  $('noteTitle').value = n.title || '';
  $('home').hidden = true; $('editor').hidden = false;
  document.body.dataset.screen = 'editor';
  setTool('pen'); // 노트를 열면 늘 펜부터
  $('hwpEdit').hidden = n.kind !== 'hwp';
  document.body.classList.toggle('penOnly', E.penOnly);
  $('penOnly').setAttribute('aria-pressed', String(E.penOnly));
  updateUndo();
  dmgShowTool();
  D.seen = new Set(phIds(n.pages));
  buildPages();
  $('pages').scrollTop = 0;
}
async function closeNote() {
  if (!E.note) return;
  HW.link = null;
  readerClose();
  document.activeElement && document.activeElement.blur && document.activeElement.blur();
  await flushSave();
  await dmgSweep(E.note);
  pageObserver.disconnect();
  $('pages').innerHTML = ''; E.els = [];
  E.note = null;
  $('editor').hidden = true; $('home').hidden = false;
  document.body.dataset.screen = 'home';
  renderGrid();
}
onTap($('back'), closeNote);
$('noteTitle').addEventListener('input', () => { if (E.note) { E.note.title = $('noteTitle').value; scheduleSave(); } });

function computeFitScale() {
  const maxW = Math.max(...E.note.pages.map((p) => p.w));
  return Math.min(2, Math.max(0.3, ($('pages').clientWidth - 20) / maxW));
}
const computeScale = computeFitScale;
const pageObserver = new IntersectionObserver((entries) => {
  for (const en of entries) {
    const i = +en.target.dataset.i;
    if (en.isIntersecting) drawPageEl(i); else releasePageEl(i);
  }
}, { root: $('pages'), rootMargin: '600px 0px' });

function buildPages() {
  const box = $('pages');
  pageObserver.disconnect();
  box.innerHTML = ''; E.els = [];
  E.scale = computeScale();
  lastW = $('pages').clientWidth;
  E.note.pages.forEach((pg, i) => {
    const el = document.createElement('div');
    el.className = 'page'; el.dataset.i = String(i);
    el.style.width = `${pg.w * E.scale}px`; el.style.height = `${pg.h * E.scale}px`;
    el.innerHTML = `<canvas class="bg"></canvas><canvas class="ink"></canvas><div class="pno">${i + 1} / ${E.note.pages.length}</div>`;
    const ink = el.querySelector('.ink');
    ink.addEventListener('pointerdown', onDown); ink.addEventListener('pointermove', onMove);
    ink.addEventListener('pointerup', onUp); ink.addEventListener('pointercancel', onUp);
    box.appendChild(el);
    E.els.push({ el, bg: el.querySelector('.bg'), ink, drawn: false });
    for (const t of pg.texts) addTextEl(i, t);
    pageObserver.observe(el);
  });
  const add = document.createElement('button');
  add.className = 'addPage'; add.textContent = '＋ 빈 쪽 추가';
  onTap(add, () => addPage());
  box.appendChild(add);
}
function canvasK() { return Math.min(E.scale * (window.devicePixelRatio || 1), 3); }
async function drawPageEl(i) {
  const pe = E.els[i], pg = E.note.pages[i];
  if (!pe) return;
  const k = canvasK();
  for (const c of [pe.bg, pe.ink]) { c.width = Math.round(pg.w * k); c.height = Math.round(pg.h * k); }
  const g = pe.bg.getContext('2d');
  g.setTransform(k, 0, 0, k, 0, 0);
  if (pg.bg.t === 'img') {
    g.fillStyle = '#fff'; g.fillRect(0, 0, pg.w, pg.h);
    const img = await blobImage(pg.bg.blob);
    if (img && E.els[i] === pe) g.drawImage(img, 0, 0, pg.w, pg.h);
  } else drawTemplate(g, pg.bg.t, pg.w, pg.h);
  if (pg.bg.loading) { // PDF 의 이 쪽은 아직 그리는 중
    g.fillStyle = '#9ca3af'; g.font = '22px sans-serif'; g.textAlign = 'center';
    g.fillText('쪽을 그리는 중…', pg.w / 2, pg.h / 2);
  }
  redrawInk(i);
  pe.drawn = true;
}
function releasePageEl(i) {
  const pe = E.els[i];
  if (!pe || !pe.drawn) return;
  pe.bg.width = 0; pe.ink.width = 0; pe.drawn = false; // 멀리 있는 쪽은 메모리를 놓아 줌
}
function redrawInk(i) {
  if (dmgNumber(E.note)) { if ($('dmgTool').hidden) dmgShowTool(); E.els.forEach((x, k) => { if (k !== i && x.drawn) redrawInk(k); }); } // 손상 번호가 바뀌면 다른 쪽도 다시
  const pe = E.els[i], pg = E.note.pages[i];
  if (!pe || !pe.ink.width) return;
  const k = pe.ink.width / pg.w;
  const g = pe.ink.getContext('2d');
  g.setTransform(1, 0, 0, 1, 0, 0); g.clearRect(0, 0, pe.ink.width, pe.ink.height);
  g.setTransform(k, 0, 0, k, 0, 0);
  for (const s of pg.strokes) if (WHO.on) whoStroke(g, s); else drawStroke(g, s);
}
// 화면 너비가 바뀔 때(가로·세로 돌리기)만 맞춤 배율로 다시 배치. 키보드가 올라오는 건 무시(확대 상태 유지)
let lastW = 0;
window.addEventListener('resize', () => {
  if (!E.note) return;
  const w = $('pages').clientWidth;
  if (Math.abs(w - lastW) < 2) return;
  lastW = w;
  const y = $('pages').scrollTop / E.scale; buildPages(); $('pages').scrollTop = y * E.scale;
});

// 도구
function setTool(t) {
  if (WHO.on && t !== 'scroll') whoShow(false); // 다른 도구를 고르면 '누가 썼는지' 는 끔
  E.tool = t;
  document.body.dataset.tool = t;
  for (const b of document.querySelectorAll('#tools [data-tool]')) b.classList.toggle('on', b.dataset.tool === t);
  buildPenBar();
  if (t !== 'text' && document.activeElement && document.activeElement.classList.contains('tbox')) document.activeElement.blur();
}
function buildPenBar() {
  const bar = $('penBar'), t = E.tool;
  if (WHO.on) { bar.innerHTML = whoBar(); return; }
  if (t === 'text') { bar.innerHTML = '<span class="hint">글자를 넣을 곳을 누르세요 · 쓴 글자를 누르면 고칠 수 있어요</span>'; return; }
  if (t === 'dmg') {
    bar.innerHTML = `<button class="dl" data-dlist="1">📋 물량표·보고서</button><span class="vsep"></span>${Object.entries(DMG).map(([k, x]) => `<button class="dt${k === D.type ? ' on' : ''}" style="--c:${x.color}" data-dt="${k}">${x.name}</button>`).join('')}`;
    return;
  }
  if (t === 'scroll') { bar.innerHTML = '<span class="hint">손가락으로 쪽을 넘겨 보세요 (그려지지 않아요)</span>'; return; }
  const pal = PALETTE[t], st = E.style[t];
  let html = pal.colors.map((c) => `<button class="pc${c === st.color ? ' on' : ''}" style="--c:${c}" data-color="${c}" aria-label="색"></button>`).join('');
  if (pal.colors.length) html += '<span class="vsep"></span>';
  html += pal.widths.map((w) => `<button class="pw${w === st.width ? ' on' : ''}" data-w="${w}" aria-label="굵기"><i style="height:${Math.max(2, Math.min(9, t === 'pen' ? w * 1.6 : w / 3))}px"></i></button>`).join('');
  if (t === 'eraser') html += '<span class="hint">문지른 획이 지워져요</span>';
  bar.innerHTML = html;
}
onTap($('tools'), (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.id === 'penOnly') {
    E.penOnly = !E.penOnly;
    try { localStorage.setItem('moa.penOnly', E.penOnly ? '1' : '0'); } catch { /* 무시 */ }
    document.body.classList.toggle('penOnly', E.penOnly);
    b.setAttribute('aria-pressed', String(E.penOnly));
    toast(E.penOnly ? 'S펜으로만 써요 · 손가락은 화면을 넘겨요' : '손가락으로도 써요 · 화면 넘기기는 두 손가락');
    return;
  }
  if (b.id === 'hwpEdit') { startHwpEdit(E.note); return; }
  if (b.id === 'readBtn') { if ($('readBar').hidden) readerOpen(); else readerClose(); return; }
  if (b.dataset.tool) setTool(b.dataset.tool);
});
onTap($('penBar'), (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.who === 'off') { whoShow(false); return; }
  if (b.dataset.who === 'log') { openWorkLog(E.note); return; }
  if (b.dataset.dlist) { dmgOpenList(E.note); return; }
  if (b.dataset.dt) { D.type = b.dataset.dt; buildPenBar(); return; }
  const st = E.style[E.tool];
  if (b.dataset.color) st.color = b.dataset.color;
  if (b.dataset.w) st.width = +b.dataset.w;
  try { localStorage.setItem('moa.style', JSON.stringify(E.style)); } catch { /* 무시 */ }
  buildPenBar();
});

// 그리기 (펜·형광펜·지우개)
function pt(e, el) {
  const r = el.getBoundingClientRect();
  const pr = e.pointerType === 'pen' ? (e.pressure || 0.5) : 0.5;
  return [(e.clientX - r.left) / E.scale, (e.clientY - r.top) / E.scale, Math.round(pr * 100) / 100];
}
function onDown(e) {
  const i = +e.currentTarget.parentNode.dataset.i;
  if (E.tool === 'text') { e.preventDefault(); const [x, y] = pt(e, e.currentTarget); newText(i, x, y); return; }
  if (E.tool === 'scroll') return;
  if (e.pointerType === 'pen' && !E.penOnly && !E.penHinted) { E.penHinted = true; toast('S펜이 감지됐어요 · "S펜만"을 켜면 손바닥이 닿아도 그려지지 않아요', 4000); }
  if (E.penOnly && e.pointerType === 'touch') { e.preventDefault(); fingerPanStart(e); return; } // 손가락은 화면 넘기기 (직접 처리)
  e.preventDefault();
  if (e.pointerType === 'pen') fingerPanStop(); // 펜이 닿으면 손바닥·손가락 넘기기는 멈춤
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
  E.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, page: i, stroke: null, erased: null });
  if (E.pointers.size >= 2) {
    // 두 손가락: 그리던 획은 취소 (확대·축소·이동은 아래 손가락 확대 처리가 맡음)
    for (const p of E.pointers.values()) if (p.stroke) { const list = E.note.pages[p.page].strokes; const k = list.indexOf(p.stroke); if (k >= 0) list.splice(k, 1); redrawInk(p.page); p.stroke = null; }
    return;
  }
  const p = E.pointers.get(e.pointerId);
  checkpoint(i);
  if (E.tool === 'eraser') { p.erased = 0; eraseAt(i, pt(e, e.currentTarget)); return; }
  if (E.tool === 'dmg') {
    p.stroke = { tool: 'dmg', color: DMG[D.type].color, width: 2.4, pts: [pt(e, e.currentTarget)], dmg: { type: D.type }, ...byMe() };
    E.note.pages[i].strokes.push(p.stroke);
    return;
  }
  const st = E.style[E.tool];
  p.stroke = { tool: E.tool, color: st.color, width: st.width, pts: [pt(e, e.currentTarget)], ...byMe() };
  E.note.pages[i].strokes.push(p.stroke);
  redrawInk(i);
}
function onMove(e) {
  if (e.pointerId === FP.id) { e.preventDefault(); fingerPanMove(e); return; }
  const p = E.pointers.get(e.pointerId);
  if (!p) return;
  e.preventDefault();
  p.x = e.clientX; p.y = e.clientY;
  if (E.pointers.size >= 2 || pinch) return;
  const events = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  if (E.tool === 'eraser' && p.erased != null) { for (const ce of events) eraseAt(p.page, pt(ce, e.currentTarget)); return; }
  if (!p.stroke) return;
  const pe = E.els[p.page];
  const k = pe.ink.width / E.note.pages[p.page].w;
  const g = pe.ink.getContext('2d');
  for (const ce of events) {
    const q = pt(ce, e.currentTarget), last = p.stroke.pts[p.stroke.pts.length - 1];
    if (Math.hypot(q[0] - last[0], q[1] - last[1]) < 0.5) continue;
    p.stroke.pts.push(q);
    if (p.stroke.tool === 'pen') { // 펜은 이어 그리기, 형광펜은 겹침이 진해지지 않게 전체 다시 그림
      g.setTransform(k, 0, 0, k, 0, 0);
      drawStroke(g, { ...p.stroke, pts: [last, q] });
    }
  }
  if (p.stroke.tool !== 'pen') redrawInk(p.page);
}
function onUp(e) {
  if (e.pointerId === FP.id) { fingerPanEnd(e); return; }
  const p = E.pointers.get(e.pointerId);
  E.pointers.delete(e.pointerId);
  if (!p) return;
  if (p.stroke && p.stroke.dmg) { dmgUp(p.page, p.stroke); return; }
  if (p.stroke || (p.erased > 0)) scheduleSave();
  else if (p.erased === 0) E.undo.pop(), updateUndo(); // 지운 게 없으면 되돌리기 기록도 뺌
}

// ---------- S펜만 모드: 손가락 한 개로 화면 넘기기 ----------
// 쓰는 곳(canvas)은 늘 touch-action: none — 브라우저가 스스로 넘기게 두면 S펜으로 쓸 때도 화면이 함께 움직이고 획이 끊김.
// 그래서 손가락 넘기기는 직접 처리하고, 펜이 화면에 닿아 있는 동안(손바닥)은 넘기지 않음
const FP = { id: null, x: 0, y: 0, vx: 0, vy: 0, t: 0, raf: 0 };
const penDown = () => [...E.pointers.keys()].length > 0;
function fingerPanStart(e) {
  cancelAnimationFrame(FP.raf);
  if (FP.id != null || penDown() || pinch) return;
  try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
  Object.assign(FP, { id: e.pointerId, x: e.clientX, y: e.clientY, vx: 0, vy: 0, t: e.timeStamp });
}
function fingerPanMove(e) {
  if (pinch || penDown()) { fingerPanStop(); return; }
  const box = $('pages'), dx = e.clientX - FP.x, dy = e.clientY - FP.y, dt = Math.max(1, e.timeStamp - FP.t);
  box.scrollLeft -= dx; box.scrollTop -= dy;
  FP.vx = 0.8 * (dx / dt) + 0.2 * FP.vx; FP.vy = 0.8 * (dy / dt) + 0.2 * FP.vy;
  FP.x = e.clientX; FP.y = e.clientY; FP.t = e.timeStamp;
}
function fingerPanEnd(e) {
  const stale = e.timeStamp - FP.t > 80; // 멈췄다 떼면 미끄러지지 않음
  let vx = stale ? 0 : FP.vx, vy = stale ? 0 : FP.vy;
  FP.id = null;
  if (e.type === 'pointercancel' || penDown()) return;
  const box = $('pages');
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(40, now - last); last = now;
    box.scrollLeft -= vx * dt; box.scrollTop -= vy * dt;
    const f = Math.pow(0.995, dt); vx *= f; vy *= f;
    if (Math.hypot(vx, vy) > 0.02 && FP.id == null && !penDown()) FP.raf = requestAnimationFrame(step);
  };
  if (Math.hypot(vx, vy) > 0.1) FP.raf = requestAnimationFrame(step);
}
function fingerPanStop() { cancelAnimationFrame(FP.raf); FP.id = null; }

// ---------- 두 손가락으로 확대·축소·이동 (모든 도구, S펜만 모드에서도) ----------
let pinch = null;
const touchMid = (t) => ({ x: (t[0].clientX + t[1].clientX) / 2, y: (t[0].clientY + t[1].clientY) / 2 });
const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
$('pages').addEventListener('touchstart', (e) => {
  if (e.touches.length !== 2 || !E.note) return;
  const m = touchMid(e.touches);
  pinch = { d: touchDist(e.touches), s: E.scale, m };
  fingerPanStop();
}, { passive: true });
$('pages').addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2) return;
  if (e.cancelable) e.preventDefault();
  const m = touchMid(e.touches);
  const fit = computeFitScale();
  const s = Math.max(fit * 0.6, Math.min(4, pinch.s * touchDist(e.touches) / pinch.d));
  zoomAt(s, m.x, m.y, m.x - pinch.m.x, m.y - pinch.m.y);
  pinch.m = m;
}, { passive: false });
const endPinch = (e) => {
  if (!pinch || e.touches.length >= 2) return;
  pinch = null;
  // 확대가 끝나면 보이는 쪽을 새 배율로 선명하게 다시 그림
  E.els.forEach((pe, i) => { if (pe.drawn) drawPageEl(i); });
};
$('pages').addEventListener('touchend', endPinch);
$('pages').addEventListener('touchcancel', endPinch);

// 마우스·키보드 (PC 프로그램, 키보드를 붙인 태블릿): Ctrl+휠 확대, Ctrl+Z·Y, Ctrl+더하기·빼기·0, Esc
let wheelT = 0;
function zoomTo(s, x, y) {
  const fit = computeFitScale();
  zoomAt(Math.max(Math.min(fit * 0.6, 0.3), Math.min(4, s)), x, y);
  clearTimeout(wheelT);
  wheelT = setTimeout(() => { if (E.note) E.els.forEach((pe, i) => { if (pe.drawn) drawPageEl(i); }); }, 160);
}
$('pages').addEventListener('wheel', (e) => {
  if (!(e.ctrlKey || e.metaKey) || !E.note) return;
  e.preventDefault();
  zoomTo(E.scale * Math.exp(-Math.max(-60, Math.min(60, e.deltaY)) * 0.0035), e.clientX, e.clientY);
}, { passive: false });
window.addEventListener('keydown', (e) => {
  if (e.isComposing || HW.frame) return;
  const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '') || e.target.isContentEditable;
  if (e.key === 'Escape') { if (typing && !document.querySelector('.sheet:not([hidden])')) e.target.blur(); else if (document.querySelector('.sheet:not([hidden])') || !$('phView').hidden) window.moaApp.handleBack(); return; }
  if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 's') { e.preventDefault(); if (E.note) { flushSave(); toast('노트는 쓰는 대로 저장돼요'); } return; }
  if (k === 'p') { e.preventDefault(); if (E.note && !document.querySelector('.sheet:not([hidden])')) printNote(E.note); else if (!E.note) toast('프린트할 노트를 먼저 열어 주세요'); return; }
  if (!E.note) return;
  const r = $('pages').getBoundingClientRect(), mx = r.left + r.width / 2, my = r.top + r.height / 2;
  if (k === '=' || k === '+') { e.preventDefault(); zoomTo(E.scale * 1.2, mx, my); return; }
  if (k === '-') { e.preventDefault(); zoomTo(E.scale / 1.2, mx, my); return; }
  if (k === '0') { e.preventDefault(); zoomTo(computeFitScale(), mx, my); return; }
  if (typing || document.querySelector('.sheet:not([hidden])')) return;
  const back = k === 'z' && !e.shiftKey, fwd = k === 'y' || (k === 'z' && e.shiftKey);
  if (!back && !fwd) return;
  e.preventDefault();
  const b = $(back ? 'undo' : 'redo');
  if (!b.disabled) swapHistory(back ? E.undo : E.redo, back ? E.redo : E.undo);
});

/** 배율을 s 로 바꾸되 손가락 사이(ax, ay) 아래 내용이 그 자리에 머물게. (dx, dy) 만큼 함께 옮김 */
function zoomAt(s, ax, ay, dx = 0, dy = 0) {
  const box = $('pages'), r = box.getBoundingClientRect();
  const old = E.scale;
  const cx = box.scrollLeft + ax - r.left, cy = box.scrollTop + ay - r.top;
  applyScale(s);
  const k = s / old;
  box.scrollLeft = cx * k - (ax - r.left) - dx;
  box.scrollTop = cy * k - (ay - r.top) - dy;
}
/** 쪽 상자·글자 상자 크기만 바꿈 (그림은 CSS 로 늘어나 보이고, 손을 떼면 다시 그림) */
function applyScale(s) {
  E.scale = s;
  E.note.pages.forEach((pg, i) => {
    const pe = E.els[i];
    if (!pe) return;
    pe.el.style.width = `${pg.w * s}px`; pe.el.style.height = `${pg.h * s}px`;
    for (const el of pe.el.querySelectorAll('.tbox')) { const t = pg.texts.find((x) => x.id === el.dataset.id); if (t) placeTextEl(el, t, i); }
  });
}
function eraseAt(i, [x, y]) {
  const pg = E.note.pages[i], r = E.style.eraser.width;
  const before = pg.strokes.length;
  pg.strokes = pg.strokes.filter((s) => !s.pts.some((q, k) => {
    const prev = s.pts[k - 1] || q;
    return distSeg(x, y, prev[0], prev[1], q[0], q[1]) < r + (s.tool === 'hl' ? s.width / 2 : 2);
  }));
  if (pg.strokes.length !== before) {
    for (const p of E.pointers.values()) if (p.page === i && p.erased != null) p.erased += before - pg.strokes.length;
    redrawInk(i);
  }
}
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / L)) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

// 글자 상자
function addTextEl(i, t) {
  const el = document.createElement('div');
  el.className = 'tbox'; el.contentEditable = 'true'; el.spellcheck = false;
  const show = () => {
    if (!t.m || !t.m.length) { el.textContent = t.text; return; }
    el.replaceChildren(...textRuns(t, 0, t.text.length).map((r) => {
      if (!r.b) return document.createTextNode(r.s);
      const b = document.createElement('b'); b.textContent = r.s; if (r.k) b.style.fontSize = `${MARK_K[r.k]}em`;
      return b;
    }));
  };
  show();
  el.dataset.id = t.id;
  placeTextEl(el, t, i);
  if (WHO.on && whoOf(t)) el.style.boxShadow = `0 0 0 2px ${whoColor(whoOf(t))}`;
  let snap = null;
  el.addEventListener('focus', () => { snap = clone(E.note.pages[i]); });
  el.addEventListener('input', () => { const now = el.innerText.replace(/\n$/, ''); if (t.m) t.m = moveMarks(t.m, t.text, now); t.text = now; t.at = Date.now(); t.eb = t.by === myName() ? '' : myName(); t.w = el.offsetWidth / E.scale; scheduleSave(); });
  el.addEventListener('blur', () => {
    const pg = E.note.pages[i];
    if (!t.text.trim()) { pg.texts = pg.texts.filter((x) => x !== t); el.remove(); } else if (t.m) show();
    if (snap && JSON.stringify(snap.texts) !== JSON.stringify(pg.texts)) { E.undo.push({ i, page: snap }); E.redo = []; updateUndo(); scheduleSave(); }
    snap = null;
  });
  E.els[i].el.appendChild(el);
  return el;
}
function placeTextEl(el, t, i) {
  el.style.left = `${t.x * E.scale}px`; el.style.top = `${t.y * E.scale}px`;
  el.style.fontSize = `${t.size * E.scale}px`;
  el.style.maxWidth = `${Math.max(60, (E.note.pages[i].w - t.x - 8) * E.scale)}px`;
}
function newText(i, x, y) {
  const t = { id: uid(), x, y: y - 10, text: '', size: 18, color: E.style.pen.color, w: 0, ...byMe() };
  E.note.pages[i].texts.push(t);
  const el = addTextEl(i, t);
  setTimeout(() => el.focus(), 0);
}

// 되돌리기 (쪽 단위로 바뀌기 전 모습을 기억)
function checkpoint(i) { E.undo.push({ i, page: clone(E.note.pages[i]) }); if (E.undo.length > 80) E.undo.shift(); E.redo = []; updateUndo(); }
function updateUndo() { $('undo').disabled = !E.undo.length; $('redo').disabled = !E.redo.length; }
function swapHistory(from, to) {
  const h = from.pop();
  if (!h) return;
  if (h.pages) { to.push({ pages: clone(E.note.pages) }); E.note.pages = h.pages; buildPages(); }
  else { to.push({ i: h.i, page: clone(E.note.pages[h.i]) }); E.note.pages[h.i] = h.page; refreshPage(h.i); }
  updateUndo(); scheduleSave();
}
function refreshPage(i) {
  const pe = E.els[i];
  if (!pe) return;
  for (const el of pe.el.querySelectorAll('.tbox')) el.remove();
  for (const t of E.note.pages[i].texts) addTextEl(i, t);
  redrawInk(i);
}
onTap($('undo'), () => { if (!$('undo').disabled) swapHistory(E.undo, E.redo); });
onTap($('redo'), () => { if (!$('redo').disabled) swapHistory(E.redo, E.undo); });

// 쪽 추가·지우기
function currentPageIndex() {
  const box = $('pages'), mid = box.scrollTop + box.clientHeight / 2;
  let best = 0;
  E.els.forEach((pe, i) => { if (pe.el.offsetTop <= mid) best = i; });
  return best;
}
function addPage() {
  E.undo.push({ pages: clone(E.note.pages) }); E.redo = []; updateUndo();
  const last = E.note.pages[E.note.pages.length - 1];
  const tpl = E.note.kind === 'note' ? (E.note.tpl || 'blank') : 'blank';
  const pg = blankPage(tpl);
  if (last && last.bg.t !== 'img') { pg.w = last.w; pg.h = last.h; }
  E.note.pages.push(pg);
  buildPages(); scheduleSave();
  E.els[E.els.length - 1].el.scrollIntoView({ behavior: 'smooth', block: 'start' });
}
function deletePage() {
  if (E.note.pages.length <= 1) { toast('마지막 한 쪽은 지울 수 없어요'); return; }
  const i = currentPageIndex();
  E.undo.push({ pages: clone(E.note.pages) }); E.redo = []; updateUndo();
  E.note.pages.splice(i, 1);
  buildPages(); scheduleSave();
  toast(`${i + 1}쪽을 지웠어요 · 되돌리기(↶)로 살릴 수 있어요`);
}

// 저장 (잠깐 멈추면 자동 저장, 썸네일은 조금 더 뒤에)
function scheduleSave() {
  clearTimeout(E.saveTimer);
  E.saveTimer = setTimeout(() => saveNote(E.note), 700);
  if (C.on) collabLocalChanged(); // 함께 쓰는 중이면 바뀐 것을 바로 보냄
}
async function flushSave() { if (E.saveTimer) { clearTimeout(E.saveTimer); E.saveTimer = 0; await saveNote(E.note, true); } }
async function saveNote(n, withThumb = false) {
  if (!n) return;
  E.saveTimer = 0;
  n.modified = Date.now();
  n.searchText = n.pages.map((p) => p.texts.map((t) => t.text).join(' ')).join(' ').slice(0, 5000);
  if (withThumb) await makeThumb(n);
  else { clearTimeout(E.thumbTimer); E.thumbTimer = setTimeout(() => makeThumb(n).then(() => dbPut('notes', n)), 2500); }
  await dbPut('notes', n);
  if (C.on && n.id === C.noteId) collabLocalChanged();
  const k = H.notes.findIndex((x) => x.id === n.id);
  if (k >= 0) H.notes[k] = n; else H.notes.push(n);
}
async function makeThumb(n) {
  try {
    dmgNumber(n);
    const c = await renderPageTo(n.pages[0], 300 / n.pages[0].w);
    const old = n.thumb;
    n.thumb = await putBlob(await canvasBlob(c, 'image/jpeg', 0.8));
    if (old) { await dbDel('blobs', old); const ce = blobCache.get(old); if (ce) { URL.revokeObjectURL(ce.url); blobCache.delete(old); } }
  } catch { /* 썸네일은 없어도 됨 */ }
}

// ---------- 노트 메뉴 (보내기·폴더·지우기) ----------
let menuNote = null;
function openNoteMenu(n) {
  if (!n) return;
  menuNote = n;
  $('noteMenuTitle').textContent = n.title || '노트';
  for (const b of $('noteMenu').querySelectorAll('.hwpOnly')) b.hidden = !n.orig;
  for (const b of $('noteMenu').querySelectorAll('.unlockedOnly')) b.hidden = !n.unlocked;
  $('dmgToggle').textContent = dmgOn ? '🔧 손상 조사 도구 끄기' : '🔧 손상 조사 도구 켜기 (균열·백태·박락…)';
  for (const b of $('noteMenu').querySelectorAll('.mdOnly')) b.hidden = !hasMarkdown(n);
  const wrote = n.pages.some((p) => p.strokes.some(whoOf) || p.texts.some(whoOf));
  for (const b of $('noteMenu').querySelectorAll('.whoOnly')) b.hidden = !wrote || (b.classList.contains('editorOnly') && E.note !== n);
  for (const b of $('noteMenu').querySelectorAll('.logOnly')) b.hidden = !(n.log && n.log.length);
  for (const b of $('noteMenu').querySelectorAll('.dmgOnly')) b.hidden = !dmgHas(n);
  $('noteMenu').hidden = false;
}
onTap($('noteMenuBtn'), async () => { await flushSave(); openNoteMenu(E.note); });
onTap($('noteMenu'), async (e) => {
  const sheet = $('noteMenu');
  const b = e.target.closest('button');
  if (e.target === sheet || (b && b.dataset.c === 'cancel')) { sheet.hidden = true; return; }
  if (!b) return;
  sheet.hidden = true;
  const n = menuNote;
  switch (b.dataset.c) {
    case 'editHwp': openHwpEditor(n); break;
    case 'saveHwp': saveHwp(n); break;
    case 'saveUnlocked': saveUnlocked(n); break;
    case 'share': exportPdf(n, 'share'); break;
    case 'savePdf': exportPdf(n, 'save'); break;
    case 'print': printNote(n); break;
    case 'md': await cleanMarkdown(n); break;
    case 'who': whoShow(true); break;
    case 'log': openWorkLog(n); break;
    case 'collab': openCollab('editor'); break;
    case 'addPage': addPage(); break;
    case 'delPage': deletePage(); break;
    case 'move': {
      const pick = await ask({ title: '어느 폴더로 옮길까요?', list: [{ id: '', name: '폴더 없음 (전체)' }, ...H.folders], value: n.folderId || '' });
      if (pick === null) return;
      n.folderId = pick || null; await dbPut('notes', n); renderGrid();
      toast('옮겼어요');
      break;
    }
    case 'saveAs': openSaveAs(n); break;
    case 'dmgTool':
      dmgOn = !dmgOn;
      try { localStorage.setItem('moa.dmg', dmgOn ? '1' : '0'); } catch { /* 무시 */ }
      dmgShowTool();
      if (dmgOn) { setTool('dmg'); toast('손상 종류를 고르고 도면 위 손상을 따라 그어 주세요', 4000); }
      else toast(dmgHas(E.note) ? '이 노트에는 손상 표시가 있어서 도구가 계속 보여요' : '손상 도구를 숨겼어요');
      break;
    case 'dmgList': dmgOpenList(n); break;
    case 'rename': {
      const name = await ask({ title: '노트 이름', value: n.title });
      if (name === null || !name.trim()) return;
      n.title = name.trim(); await dbPut('notes', n); renderGrid();
      break;
    }
    case 'delete': {
      const ok = await ask({ title: `"${n.title}" 노트를 지울까요? 되돌릴 수 없어요.`, confirm: true });
      if (!ok) return;
      for (const p of n.pages) if (p.bg.blob) await dbDel('blobs', p.bg.blob);
      for (const id of phIds(n.pages)) await dbDel('blobs', id);
      if (n.thumb) await dbDel('blobs', n.thumb);
      if (n.orig) await dbDel('blobs', n.orig.blob);
      if (n.unlocked) await dbDel('blobs', n.unlocked.blob);
      if (n.src) await dbDel('blobs', n.src.blob);
      await dbDel('notes', n.id);
      H.notes = H.notes.filter((x) => x.id !== n.id);
      if (E.note && E.note.id === n.id) { E.note = null; E.saveTimer && clearTimeout(E.saveTimer); E.saveTimer = 0; await closeNote(); }
      renderGrid();
      toast('노트를 지웠어요');
      break;
    }
    default:
  }
});

/** 묻는 창: 글자 입력(value), 목록에서 고르기(list), 예/아니오(confirm). 취소하면 null */
function ask({ title, value = '', list = null, confirm = false, secret = false }) {
  return new Promise((resolve) => {
    const sheet = $('askSheet'), input = $('askInput'), lb = $('askList');
    $('askTitle').textContent = title;
    input.hidden = !!list || confirm; input.value = value;
    input.type = secret ? 'password' : 'text';
    lb.innerHTML = list ? list.map((f) => `<button data-v="${esc(f.id)}" class="${f.id === value ? 'on' : ''}">${esc(f.name)}</button>`).join('') : '';
    let chosen = value;
    sheet.hidden = false;
    if (!input.hidden) setTimeout(() => { input.focus(); input.select(); }, 50);
    const done = (v) => { sheet.hidden = true; sheet.onclick = null; input.onkeydown = null; resolve(v); };
    input.onkeydown = (e) => { if (e.key === 'Enter') done(input.value); };
    sheet.onclick = (e) => {
      const b = e.target.closest('button');
      if (e.target === sheet || (b && b.dataset.c === 'cancel')) { done(null); return; }
      if (!b) return;
      if (b.dataset.v != null) { chosen = b.dataset.v; for (const x of lb.children) x.classList.toggle('on', x === b); return; }
      if (b.dataset.c === 'ok') done(confirm ? true : list ? chosen : input.value);
    };
  });
}

// ---------- PDF 로 내보내기 ----------
function buildPdf(pages) {
  const enc = new TextEncoder();
  const chunks = []; let len = 0; const offs = [];
  const put = (x) => { const b = typeof x === 'string' ? enc.encode(x) : x; chunks.push(b); len += b.length; };
  const obj = (n, body) => { offs[n] = len; put(`${n} 0 obj\n`); for (const b of [].concat(body)) put(b); put('\nendobj\n'); };
  put('%PDF-1.4\n%\n');
  const n = pages.length;
  obj(1, '<< /Type /Catalog /Pages 2 0 R >>');
  obj(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${n} >>`);
  pages.forEach((pg, i) => {
    const po = 3 + i * 3, co = po + 1, io = po + 2;
    const w = pg.ptW.toFixed(2), h = pg.ptH.toFixed(2);
    obj(po, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] /Resources << /XObject << /Im0 ${io} 0 R >> >> /Contents ${co} 0 R >>`);
    const content = `q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q`;
    obj(co, [`<< /Length ${content.length} >>\nstream\n`, content, '\nendstream']);
    obj(io, [`<< /Type /XObject /Subtype /Image /Width ${pg.pxW} /Height ${pg.pxH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${pg.jpeg.length} >>\nstream\n`, pg.jpeg, '\nendstream']);
  });
  const xref = len, total = 3 + n * 3;
  let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let k = 1; k < total; k++) x += `${String(offs[k]).padStart(10, '0')} 00000 n \n`;
  put(x);
  put(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  const out = new Uint8Array(len); let o = 0;
  for (const b of chunks) { out.set(b, o); o += b.length; }
  return out;
}
let savingPdf = false;
/** 노트의 쪽들을 그림(JPEG)으로. PDF 저장과 프린트가 함께 씀 */
async function notePages(n, pxW, what) {
  if (E.note && E.note.id === n.id) await flushSave();
  const pages = [];
  dmgNumber(n);
  for (let i = 0; i < n.pages.length; i++) {
    busy(true, `${what} 만드는 중… ${i + 1} / ${n.pages.length}`);
    const pg = n.pages[i];
    const c = await renderPageTo(pg, pxW / pg.w);
    pages.push({ jpeg: new Uint8Array(await (await canvasBlob(c, 'image/jpeg', 0.88)).arrayBuffer()), pxW: c.width, pxH: c.height, ptW: pg.w * 0.75, ptH: pg.h * 0.75 });
    c.width = c.height = 0; // 큰 그림이라 바로 비움
  }
  return pages;
}
// ---------- 프린트 ----------
// 쪽마다 종이 한 장에 꽉 차게. 종이 크기·장수·쪽 범위·흑백은 휴대폰·PC 의 인쇄 창에서 고름
async function printNote(n) {
  if (!n) return;
  try {
    // 글씨가 또렷하게 A4 기준 약 270dpi. 쪽이 많거나 세로로 아주 긴 쪽은 메모리를 아껴 192dpi
    const big = n.pages.length > 30 || n.pages.some((p) => p.h / p.w > 2.2);
    await printPages(await notePages(n, big ? BG_W : 2200, '프린트할 쪽'), n.title || '노트');
  } catch (e) { toast(`프린트하지 못했어요: ${String(e.message || e)}`, 4000); } finally { busy(false); }
}
async function printPages(pages, title) {
  const wide = pages.filter((p) => p.pxW > p.pxH).length * 2 > pages.length;
  if (host && host.printShow) { // 안드로이드 인쇄 창
    host.printBegin(safeName(title));
    for (const p of pages) host.printPage(bytesToBase64(p.jpeg), p.pxW, p.pxH);
    host.printShow(wide);
    return;
  }
  if (host && !host.pc) { toast('앱을 새 버전으로 올려 주세요'); return; }
  // PC: 쪽 그림만 담은 숨은 화면을 만들어 인쇄 창을 띄움. 종이는 많은 쪽 방향으로 두고, 방향이 다른 쪽은 돌려서 채움
  const old = $('printFrame'); if (old) old.remove();
  const f = document.createElement('iframe');
  f.id = 'printFrame';
  f.style.cssText = 'position:fixed;left:-10000px;top:0;width:800px;height:1100px;border:0';
  document.body.appendChild(f);
  const d = f.contentDocument, urls = [];
  d.open();
  d.write(`<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>${esc(safeName(title))}</title><style>@page{size:${wide ? 'landscape' : 'portrait'};margin:8mm}html,body{margin:0;background:#fff}.p{height:calc(100vh - 2px);overflow:hidden;break-after:page}.p:last-child{break-after:auto}img{display:block;width:100%;height:100%;object-fit:contain}</style></head><body></body></html>`);
  d.close();
  for (const p of pages) {
    let blob = new Blob([p.jpeg], { type: 'image/jpeg' });
    if (p.pxW !== p.pxH && (p.pxW > p.pxH) !== wide) {
      const im = await createImageBitmap(blob), c = document.createElement('canvas');
      c.width = p.pxH; c.height = p.pxW;
      const g = c.getContext('2d'); g.translate(0, p.pxW); g.rotate(-Math.PI / 2); g.drawImage(im, 0, 0); im.close();
      blob = await canvasBlob(c, 'image/jpeg', 0.92);
      c.width = c.height = 0;
    }
    const url = URL.createObjectURL(blob), box = d.createElement('div'), img = d.createElement('img');
    urls.push(url); box.className = 'p'; img.src = url; box.appendChild(img); d.body.appendChild(box);
    await img.decode();
  }
  busy(false);
  const w = f.contentWindow;
  document.title = safeName(title); // 인쇄 목록과 "PDF 로 저장" 의 파일 이름
  w.addEventListener('afterprint', () => setTimeout(() => { document.title = '모아노트'; f.remove(); urls.forEach((u) => URL.revokeObjectURL(u)); }, 1000));
  w.focus(); w.print();
}

async function exportPdf(n, target, asName) {
  if (!n) return;
  let pages;
  try { pages = await notePages(n, BG_W, 'PDF'); }
  catch (e) { busy(false); toast(`PDF 를 만들지 못했어요: ${String(e.message || e)}`, 4000); return; }
  busy(false);
  const bytes = buildPdf(pages);
  const name = `${safeName(asName || n.title || '노트')}.pdf`;
  if (host && target === 'share') { host.sharePdf(bytesToBase64(bytes), name); return; }
  if (host) { savingPdf = true; host.saveFile(bytesToBase64(bytes), name, 'application/pdf'); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`PDF 를 만들었어요: ${name}`);
}

// ---------- HWP 원본 글자 고치기 (HWP 편집기를 화면 위에 띄움: hwp/index.html?embed=1) ----------
const HW = { frame: null, note: null, applying: null, link: null };
/** 편집 화면의 "HWP 고치기": 원본이 있으면 바로 열고, 없으면(이 기능 전에 가져온 노트) 원본 파일을 골라 연결 */
async function startHwpEdit(n) {
  if (!n) return;
  if (n.orig) { openHwpEditor(n); return; }
  const ok = await ask({ title: '이 노트에는 원본 HWP 가 저장돼 있지 않아요 (예전에 가져온 노트). 원본 HWP 파일을 골라 연결할까요? 펜 필기는 그대로 남아요.', confirm: true });
  if (!ok) return;
  HW.link = n;
  if (host) host.importFile(); else $('fileInput').click();
}
/** 고른 파일을 노트의 원본으로 붙이고 바로 고치기 화면을 엶 */
async function linkOrig(n, bytes, name, mime) {
  if (detectKind(bytes, name, mime) !== 'hwp') { toast('HWP·HWPX 파일을 골라 주세요', 4000); return; }
  const fmt = (bytes[0] === 0x50 && bytes[1] === 0x4b) || /\.hwpx$/i.test(name || '') ? 'hwpx' : 'hwp';
  n.orig = { blob: await putBlob(new Blob([bytes])), name: name || `${n.title || '문서'}.${fmt}`, fmt };
  await saveNote(n);
  openHwpEditor(n);
}
const HWP_MIME = { hwp: 'application/x-hwp', hwpx: 'application/hwp+zip' };
async function delBlob(id) {
  if (!id) return;
  await dbDel('blobs', id);
  const ce = blobCache.get(id);
  if (ce) { URL.revokeObjectURL(ce.url); blobCache.delete(id); }
}
async function openHwpEditor(n) {
  if (!n || !n.orig || HW.frame) return;
  if (E.note && E.note.id === n.id) await flushSave();
  HW.note = n;
  const f = document.createElement('iframe');
  f.id = 'hwpFrame'; f.title = 'HWP 원본 글자 고치기';
  f.src = 'hwp/index.html?embed=1&engine=../engine/';
  document.body.appendChild(f);
  HW.frame = f;
  toast('고친 뒤 💾 를 누르면 노트에 반영돼요 · 펜 필기는 그대로 남아요', 4000);
}
function closeHwpEditor() {
  if (!HW.frame) return;
  HW.frame.remove();
  HW.frame = null; HW.note = null;
}
window.addEventListener('message', async (e) => {
  if (!HW.frame || e.source !== HW.frame.contentWindow || e.origin !== location.origin || !e.data) return;
  const n = HW.note;
  if (e.data.type === 'hwp-ready') {
    const blob = (await dbGet('blobs', n.orig.blob))?.blob;
    if (!blob) { toast('원본 HWP 를 찾지 못했어요', 4000); closeHwpEditor(); return; }
    const buf = await blob.arrayBuffer();
    HW.frame.contentWindow.postMessage({ type: 'hwp-open', bytes: buf, name: n.orig.name }, location.origin, [buf]);
  } else if (e.data.type === 'hwp-saved') {
    HW.applying = applyHwpEdit(n, new Uint8Array(e.data.bytes), e.data.fmt).finally(() => { HW.applying = null; });
  } else if (e.data.type === 'hwp-close') {
    closeHwpEditor();
  }
});
/** 고친 HWP 로 쪽 그림을 새로 만들고, 같은 쪽 번호의 필기(펜·형광펜·글자)는 그대로 둠 */
async function applyHwpEdit(n, bytes, fmt) {
  let fresh;
  try { fresh = await hwpPages(bytes, n.title || '문서'); }
  catch (e) { busy(false); toast(`반영하지 못했어요: ${String(e.message || e)}`, 5000); return; }
  busy(true, '노트에 반영하는 중…');
  try {
    const old = n.pages, pages = [];
    const oldBg = [];
    fresh.forEach((np, i) => {
      const op = old[i];
      if (op) { if (op.bg.blob) oldBg.push(op.bg.blob); pages.push({ ...op, w: np.w, h: np.h, bg: np.bg, say: np.say }); }
      else pages.push(np);
    });
    let kept = 0;
    for (let i = fresh.length; i < old.length; i++) {
      const op = old[i];
      if (op.strokes.length || op.texts.length || op.bg.t !== 'img') { pages.push(op); kept++; }
      else if (op.bg.blob) oldBg.push(op.bg.blob);
    }
    const oldOrig = n.orig.blob;
    n.orig = { ...n.orig, blob: await putBlob(new Blob([bytes])), fmt: fmt || n.orig.fmt };
    n.pages = pages;
    await saveNote(n, true);
    for (const id of [...oldBg, oldOrig]) await delBlob(id);
    if (E.note && E.note.id === n.id) { E.note = n; E.undo = []; E.redo = []; updateUndo(); buildPages(); }
    toast(kept ? `반영했어요 · 문서가 짧아져서 필기가 있는 뒤쪽 ${kept}쪽은 그대로 두었어요` : `반영했어요 (${fresh.length}쪽)`, 4000);
  } catch (e) {
    toast(`반영하지 못했어요: ${String(e.message || e)}`, 5000);
  } finally { busy(false); }
}
// ---------- 암호 없는 PDF 사본 (QPDF WebAssembly, 휴대폰 안에서만) ----------
// 사용자가 넣어 맞힌 열기 암호로만 동작. 암호를 모르는 문서의 암호를 푸는 기능이 아님
let qpdfLoad = null;
async function unlockPdf(bytes, password) {
  if (!qpdfLoad) qpdfLoad = new Promise((res, rej) => {
    const sc = document.createElement('script');
    sc.src = new URL('./qpdf/qpdf.js', import.meta.url).href; sc.onload = res; sc.onerror = () => rej(new Error('qpdf'));
    document.head.appendChild(sc);
  });
  await qpdfLoad;
  const errs = [];
  const q = await window.Module({ locateFile: () => new URL('./qpdf/qpdf.wasm', import.meta.url).href, noInitialRun: true, print: () => {}, printErr: (m) => errs.push(m) });
  q.FS.writeFile('/in.pdf', bytes);
  let rc;
  try { rc = q.callMain([`--password=${password}`, '--decrypt', '/in.pdf', '/out.pdf']); } catch (e) { rc = e && e.status != null ? e.status : 2; }
  if (rc !== 0 && rc !== 3) throw new Error(errs.join(' ').slice(0, 160) || `qpdf ${rc}`); // 3 = 경고만 있음
  return new Blob([q.FS.readFile('/out.pdf')], { type: 'application/pdf' });
}
async function saveUnlocked(n) {
  if (!n || !n.unlocked) return;
  const blob = (await dbGet('blobs', n.unlocked.blob))?.blob;
  if (!blob) { toast('암호 없는 사본을 찾지 못했어요', 4000); return; }
  const name = n.unlocked.name;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (host) { savingPdf = true; host.saveFile(bytesToBase64(bytes), name, 'application/pdf'); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`저장했어요: ${name}`);
}

async function saveHwp(n, asName) {
  if (!n || !n.orig) return;
  if (HW.applying) await HW.applying;
  const blob = (await dbGet('blobs', n.orig.blob))?.blob;
  if (!blob) { toast('원본 HWP 를 찾지 못했어요', 4000); return; }
  const fmt = n.orig.fmt || 'hwp';
  const name = `${safeName(asName || n.title || '문서')}.${fmt}`;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  if (host) { host.saveFile(bytesToBase64(bytes), name, HWP_MIME[fmt]); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: HWP_MIME[fmt] }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`저장했어요: ${name}`);
}

// ---------- 다른 이름으로 저장 ----------
const safeName = (t) => String(t).trim().replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || '노트';
const CAD_MIME = { dwg: 'image/vnd.dwg', dxf: 'image/vnd.dxf' };
function saveBytes(bytes, name, mime) {
  if (host) { host.saveFile(bytesToBase64(bytes), name, mime); return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([bytes], { type: mime }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast(`저장했어요: ${name}`);
}
let saveAsNote = null;
function openSaveAs(n) {
  saveAsNote = n;
  $('saveAsName').value = n.title || '';
  const ext = n.src ? n.src.ext : '';
  $('saveAsOrig').hidden = !n.src;
  $('saveAsOrig').textContent = `📐 원본 도면 파일로 저장 (.${ext})`;
  $('saveAsDxf').hidden = !(n.src && n.src.ext === 'dwg');
  $('saveAsHwp').hidden = !n.orig;
  $('saveAsHwp').textContent = `📝 HWP 파일로 저장 (.${(n.orig && n.orig.fmt) || 'hwp'})`;
  $('saveAsSheet').hidden = false;
}
/** 모아노트 안에 사본 노트 만들기: 쪽 그림도 따로 복사 (한쪽을 지워도 다른 쪽은 그대로) */
async function copyNote(n, title) {
  if (E.note && E.note.id === n.id) await flushSave();
  busy(true, '사본 만드는 중…');
  try {
    const dup = async (id) => { if (!id) return id; const r = await dbGet('blobs', id); return r ? putBlob(r.blob) : id; };
    const pages = clone(n.pages);
    for (const p of pages) { p.id = uid(); for (const s of p.strokes) if (s.dmg) { s.dmg.key = uid(); if (s.dmg.ph) s.dmg.ph = await Promise.all(s.dmg.ph.map(dup)); } if (p.bg.blob) p.bg.blob = await dup(p.bg.blob); }
    const extra = { title, kind: n.kind, pages, source: n.source, folderId: n.folderId };
    if (n.orig) extra.orig = { ...n.orig, blob: await dup(n.orig.blob) };
    if (n.src) extra.src = { ...n.src, blob: await dup(n.src.blob) };
    if (n.unlocked) extra.unlocked = { ...n.unlocked, blob: await dup(n.unlocked.blob) };
    const c = await createNote(n.tpl || 'blank', extra);
    await saveNote(c, true);
    return c;
  } finally { busy(false); }
}
onTap($('saveAsSheet'), async (e) => {
  const sheet = $('saveAsSheet'), b = e.target.closest('button');
  if (e.target === sheet || (b && b.dataset.c === 'cancel')) { sheet.hidden = true; return; }
  if (!b || !b.dataset.c) return;
  const n = saveAsNote, name = safeName($('saveAsName').value || n.title);
  sheet.hidden = true;
  try {
    switch (b.dataset.c) {
      case 'copy': {
        const c = await copyNote(n, name);
        toast(`"${name}" 사본을 만들었어요`);
        if (E.note) await closeNote();
        renderGrid(); openNote(c.id);
        break;
      }
      case 'pdf': exportPdf(n, 'save', name); break;
      case 'hwp': saveHwp(n, name); break;
      case 'orig': {
        const r = await dbGet('blobs', n.src.blob);
        if (!r) { toast('원본 도면을 찾지 못했어요', 4000); return; }
        saveBytes(new Uint8Array(await r.blob.arrayBuffer()), `${name}.${n.src.ext}`, CAD_MIME[n.src.ext]);
        break;
      }
      case 'dxf': {
        const r = await dbGet('blobs', n.src.blob);
        if (!r) { toast('원본 도면을 찾지 못했어요', 4000); return; }
        busy(true, 'DXF 로 바꾸는 중…');
        try { saveBytes(await dwgToDxf(new Uint8Array(await r.blob.arrayBuffer())), `${name}.dxf`, CAD_MIME.dxf); } finally { busy(false); }
        break;
      }
      default:
    }
  } catch (err) { toast(`저장하지 못했어요: ${String(err.message || err)}`, 5000); }
});

// ---------- 소리로 읽기 (기호 건너뛰기) ----------
// 화살표·글머리표·네모·별·이모지 같은 기호는 "오른쪽 화살표"처럼 읽지 않고 잠깐 쉬었다가 다음 글을 읽음
const RD = { playing: false, page: 0, rate: 1, skip: true, token: 0, run: 0, waits: new Map() };
try { RD.skip = localStorage.getItem('moa.readSkip') !== '0'; RD.rate = +localStorage.getItem('moa.readRate') || 1; } catch { /* 처음 */ }
const RATES = [0.8, 1, 1.2, 1.5];
const LONG = '\u0001', SHORT = '\u0002'; // 쉼표 표시: 길게(화살표) / 짧게(그 밖의 기호·줄 바꿈)
const ARROWS = /-{1,2}>|={1,2}>|<-{1,2}|<={1,2}(?!\s*\d)|[\u2190-\u21ff\u27f0-\u27ff\u2900-\u297f\u2b00-\u2b2f\u2b60-\u2bff\u2794-\u27bf\u25b6\u25c0\u25ba\u25c4\u25b7\u25c1\u25b2\u25bc\u25b3\u25bd\u2023\u276f\u276e\u00bb\u00ab]/g;
const SYMBOLS = /[\u2500-\u257f\u2580-\u259f\u25a0-\u25ff\u2600-\u27bf\u2b50\u2b55\u3008-\u3011\u3014-\u301b\u203b\u2022\u2219\u2043\u3161\u318d\u30fb\uff65#*_|\\^`\u00a7\u00b6\u2020\u2021\u2605\u2606\u2713-\u2718]|\p{Extended_Pictographic}|[\ufe0e\ufe0f\u200d\u20e3]/gu;
/** 읽을 글 → [{t: 글} | {p: 쉬는 ms}] */
function speechParts(text, skip) {
  let x = String(text || '').replace(/\r/g, '');
  if (skip) {
    x = x.replace(ARROWS, LONG).replace(SYMBOLS, SHORT)
      .replace(/[\u00b7\u2027\u30fb]/g, SHORT)                 // 가운뎃점(·)
      .replace(/[\u2014\u2013\u2015\u2212](?!\s*\d)/g, SHORT)  // 줄표(—)
      .replace(/(^|[^\d])[~\/](?!\d)/g, `$1${SHORT}`)          // 숫자 사이가 아닌 ~ /
      .replace(/(^|\s)[-=+]+(?=\s|$)/gm, `$1${SHORT}`);         // 홀로 선 - = +
  }
  const parts = [];
  const pause = (ms) => { const l = parts[parts.length - 1]; if (!parts.length) return; if (l.p != null) l.p = Math.max(l.p, ms); else parts.push({ p: ms }); };
  const say = (t) => {
    t = t.replace(/\s+/g, ' ').trim();
    if (!/[\p{L}\p{N}]/u.test(t)) return;
    // 너무 긴 글은 문장·띄어쓰기에서 나눔 (TTS 한 번에 읽는 길이 제한)
    while (t.length > 900) { let k = Math.max(t.lastIndexOf('. ', 900), t.lastIndexOf(' ', 900)); if (k < 200) k = 900; parts.push({ t: t.slice(0, k + 1) }); t = t.slice(k + 1).trim(); }
    if (t) parts.push({ t });
  };
  for (const line of x.split('\n')) {
    for (const piece of line.split(/([\u0001\u0002]+)/)) {
      if (!piece) continue;
      if (piece[0] === LONG || piece[0] === SHORT) pause(piece.includes(LONG) ? 450 : 220);
      else say(piece);
    }
    pause(skip ? 300 : 150); // 줄 바꿈
  }
  while (parts.length && parts[parts.length - 1].p != null) parts.pop();
  return parts;
}
/** 쪽에서 읽을 글: 가져온 문서의 글 + 글자 도구로 쓴 글(위에서 아래로) */
function pageSpeech(pg) {
  const boxes = [...(pg.texts || [])].sort((a, b) => a.y - b.y || a.x - b.x).map((t) => t.text);
  return [pg.say || '', ...boxes].filter((t) => t && t.trim()).join('\n').replace(/─{3,}/g, '');
}
/** 이 기능 전에 가져온 HWP 노트: 원본이 있으면 지금 읽을 글을 만들어 둠 */
async function ensureSay(n) {
  if (n.kind !== 'hwp' || !n.orig || n.pages.some((p) => p.say != null)) return;
  const blob = (await dbGet('blobs', n.orig.blob))?.blob;
  if (!blob) return;
  busy(true, '읽을 글을 찾는 중…');
  try {
    const m = await loadRhwp();
    const doc = new m.HwpDocument(new Uint8Array(await blob.arrayBuffer()));
    const cnt = doc.pageCount();
    for (let i = 0; i < Math.min(cnt, n.pages.length); i++) { try { n.pages[i].say = svgText(doc.renderPageSvg(i)); } catch { n.pages[i].say = ''; } }
    try { doc.free(); } catch { /* 무시 */ }
    await saveNote(n);
  } catch { /* 못 만들면 글자 상자만 읽음 */ } finally { busy(false); }
}
/** 덩어리 하나를 읽고 끝나면 true. 멈추면 false */
function speakParts(parts) {
  const token = ++RD.token;
  if (host && host.speak) {
    return new Promise((res) => { RD.waits.set(token, res); host.speak(JSON.stringify(parts), RD.rate, token); });
  }
  const ss = window.speechSynthesis;
  if (!ss) { toast('이 기기에서는 소리로 읽을 수 없어요'); return Promise.resolve(false); }
  return (async () => {
    for (const part of parts) {
      if (token !== RD.token) return false;
      if (part.p != null) { await new Promise((r) => setTimeout(r, part.p / RD.rate)); continue; }
      const ok = await new Promise((r) => {
        const u = new SpeechSynthesisUtterance(part.t);
        u.lang = 'ko-KR'; u.rate = RD.rate;
        u.onend = () => r(true); u.onerror = () => r(false);
        ss.speak(u);
      });
      if (!ok) return false;
    }
    return token === RD.token;
  })();
}
function readerStop() {
  RD.playing = false; RD.token++;
  for (const r of RD.waits.values()) r(false);
  RD.waits.clear();
  if (host && host.stopSpeak) host.stopSpeak(); else if (window.speechSynthesis) speechSynthesis.cancel();
  for (const pe of E.els) pe.el.classList.remove('reading');
  readerUI();
}
async function readerPlay(from) {
  if (!E.note) return;
  readerStop();
  await ensureSay(E.note);
  const n = E.note;
  if (!n.pages.some((p) => pageSpeech(p).trim())) {
    toast(n.kind === 'pdf' || n.kind === 'image' ? '읽을 글이 없어요 · 글이 그림으로만 된 문서이거나, 이 기능 전에 가져온 PDF 예요(다시 가져오면 읽을 수 있어요)' : '읽을 글이 없어요', 5000);
    return;
  }
  const run = ++RD.run; // 새로 읽기 시작하면 이전 읽기는 멈춤
  RD.playing = true; readerUI();
  for (let i = from; i < n.pages.length; i++) {
    if (!RD.playing || RD.run !== run || E.note !== n) return;
    RD.page = i;
    const parts = speechParts(pageSpeech(n.pages[i]), RD.skip);
    if (!parts.length) continue;
    E.els.forEach((pe, k) => pe.el.classList.toggle('reading', k === i));
    E.els[i]?.el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    readerUI();
    const ok = await speakParts(parts);
    if (!ok || RD.run !== run) return;
  }
  if (RD.playing && RD.run === run) { readerStop(); toast('끝까지 읽었어요'); }
}
function readerUI() {
  const bar = $('readBar');
  if (bar.hidden) return;
  bar.querySelector('[data-r="play"]').textContent = RD.playing ? '⏸ 멈춤' : '▶ 읽기';
  bar.querySelector('[data-r="rate"]').textContent = `속도 ${RD.rate}배`;
  const sk = bar.querySelector('[data-r="skip"]');
  sk.setAttribute('aria-pressed', String(RD.skip));
  sk.textContent = RD.skip ? '✓ 기호 건너뛰기' : '기호 건너뛰기';
  bar.querySelector('.rinfo').textContent = E.note ? `${RD.page + 1} / ${E.note.pages.length}쪽` : '';
}
function readerOpen() {
  $('readBar').hidden = false;
  $('readBtn').setAttribute('aria-pressed', 'true');
  RD.page = currentPageIndex();
  readerUI();
}
function readerClose() {
  readerStop();
  $('readBar').hidden = true;
  $('readBtn').setAttribute('aria-pressed', 'false');
}
onTap($('readBar'), (e) => {
  const b = e.target.closest('[data-r]');
  if (!b || !E.note) return;
  switch (b.dataset.r) {
    case 'play': if (RD.playing) readerStop(); else readerPlay(RD.page = currentPageIndex()); break;
    case 'prev': { const i = Math.max(0, (RD.playing ? RD.page : currentPageIndex()) - 1); RD.page = i; if (RD.playing) readerPlay(i); else { E.els[i]?.el.scrollIntoView({ block: 'start' }); readerUI(); } break; }
    case 'next': { const i = Math.min(E.note.pages.length - 1, (RD.playing ? RD.page : currentPageIndex()) + 1); RD.page = i; if (RD.playing) readerPlay(i); else { E.els[i]?.el.scrollIntoView({ block: 'start' }); readerUI(); } break; }
    case 'rate': RD.rate = RATES[(RATES.indexOf(RD.rate) + 1) % RATES.length]; try { localStorage.setItem('moa.readRate', String(RD.rate)); } catch { /* 무시 */ } readerUI(); if (RD.playing) readerPlay(RD.page); break;
    case 'skip':
      RD.skip = !RD.skip;
      try { localStorage.setItem('moa.readSkip', RD.skip ? '1' : '0'); } catch { /* 무시 */ }
      readerUI();
      toast(RD.skip ? '화살표·특수문자는 읽지 않고 잠깐 쉬어요' : '기호도 그대로 읽어요');
      if (RD.playing) readerPlay(RD.page);
      break;
    default:
  }
});

// ---------- 앱 정보 ----------
$('infoBtn').onclick = () => { $('docText').hidden = true; $('infoSheet').hidden = false; };
// 앱 안에 넣어 둔 사용 설명서 (인터넷 없이 열림). 휴대폰 뒤로 가기 또는 위쪽 단추로 돌아옴
$('manualBtn').onclick = () => { location.href = 'manual/index.html'; };
$('infoSheet').addEventListener('click', async (e) => {
  const sheet = $('infoSheet');
  const b = e.target.closest('button');
  if (e.target === sheet || (b && b.dataset.c === 'cancel')) { sheet.hidden = true; return; }
  if (b && b.dataset.doc) {
    try { $('docText').textContent = await (await fetch(b.dataset.doc)).text(); } catch { $('docText').textContent = '불러오지 못했어요'; }
    $('docText').hidden = false;
  }
});

// ---------- 안드로이드 앱과 주고받는 함수 ----------
// ---------- 손상 표시 (시설물 외관조사 · 시험판) ----------
// 손상 하나 = 획 하나 + s.dmg {key, at, rev, type, w, l, b, n, part, memo}. 획이라서 함께 쓰기·되돌리기·지우개·PDF 가 그대로 됨.
// 고칠 때는 id 를 새로 붙임 (함께 쓰기가 "지움 + 더함"으로 보냄). 번호는 저장하지 않고 표시한 시각 순서로 매김 → 여럿이 동시에 표시해도 겹치지 않음
const DMG = {
  crack: { name: '균열', color: '#dc2626', line: true },
  map: { name: '망상균열', color: '#be185d' },
  efflo: { name: '백태', color: '#2563eb' },
  spall: { name: '박락', color: '#ea580c' },
  scale: { name: '박리', color: '#a16207' },
  rebar: { name: '철근노출', color: '#7c3aed' },
  leak: { name: '누수', color: '#0891b2' },
  etc: { name: '기타', color: '#4b5563' },
};
const DMG_PARTS = ['바닥판', '거더', '가로보', '교대', '교각', '받침', '신축이음', '난간'];
const D = { type: 'crack', part: '', num: new Map(), key: null, isNew: false, listNote: null, seen: new Set(), ask: new Map() };
const dmgType = (d) => DMG[d.type] || DMG.etc;
const dmgHas = (n) => !!n && n.pages.some((p) => p.strokes.some((s) => s.dmg));
let dmgOn = false;
try { dmgOn = localStorage.getItem('moa.dmg') === '1'; } catch { /* 무시 */ }
/** 손상 도구는 켠 사람에게만, 또는 손상 표시가 있는 노트에서 보임 */
function dmgShowTool() {
  const on = dmgOn || dmgHas(E.note);
  $('dmgTool').hidden = !on;
  if (!on && E.tool === 'dmg') setTool('pen');
}
/** 노트의 손상 목록 (번호 순서) */
function dmgList(n) {
  const out = [];
  n.pages.forEach((p, i) => { for (const s of p.strokes) if (s.dmg && s.dmg.key) out.push({ i, s, d: s.dmg }); });
  out.sort((a, b) => a.d.at - b.d.at || (a.d.key < b.d.key ? -1 : 1));
  out.forEach((x, k) => { x.no = k + 1; });
  return out;
}
/** 번호를 다시 매김. 바뀐 번호가 있으면 true */
function dmgNumber(n) {
  let changed = false;
  for (const x of dmgList(n)) if (D.num.get(x.d.key) !== x.no) { D.num.set(x.d.key, x.no); changed = true; }
  return changed;
}
/** 물량: 선 손상은 길이×개소 (m), 면 손상은 가로×세로×개소 (㎡). 반올림하지 않은 값, 덜 넣었으면 null */
function dmgQty(d) {
  const v = dmgType(d).line ? d.l : d.b && d.l ? d.b * d.l : 0;
  return v > 0 ? v * (d.n || 1) : null;
}
/** 물량 글자: 둘째 자리까지는 늘, 작은 값은 넷째 자리까지 (0.004). 그보다 작아도 0 으로 보이지 않게 함 */
function qtyText(v, max = 4) {
  if (v > 0 && v < 0.5 / 10 ** max) return `<${(1 / 10 ** max).toFixed(max)}`;
  const [a, b] = (Math.round(v * 10 ** max + 1e-6) / 10 ** max).toFixed(max).split('.');
  return `${a}.${b.replace(/0+$/, '').padEnd(2, '0')}`;
}
const dmgUnit = (d) => (dmgType(d).line ? 'm' : '㎡');
function dmgSize(d) {
  if (dmgType(d).line) return [d.w ? `${d.w}mm` : '', d.l ? `${d.l}m` : ''].filter(Boolean).join('×');
  return d.b && d.l ? `${d.b}×${d.l}m` : '';
}
function dmgSums(list) {
  const m = new Map();
  for (const x of list) {
    const r = m.get(x.d.type) || { d: x.d, cnt: 0, ea: 0, sum: 0, miss: 0 };
    const q = dmgQty(x.d);
    r.cnt += 1; r.ea += x.d.n || 1; if (q == null) r.miss += 1; else r.sum += q;
    m.set(x.d.type, r);
  }
  return Object.keys(DMG).filter((k) => m.has(k)).map((k) => m.get(k));
}
function drawDamage(g, s) {
  const p = s.pts, T = dmgType(s.dmg);
  if (!p.length) return;
  g.save();
  g.lineCap = 'round'; g.lineJoin = 'round'; g.strokeStyle = T.color; g.lineWidth = 2.4;
  g.beginPath(); g.moveTo(p[0][0], p[0][1]);
  for (let i = 1; i < p.length; i++) g.lineTo(p[i][0], p[i][1]);
  if (!T.line) { g.closePath(); g.globalAlpha = 0.16; g.fillStyle = T.color; g.fill(); g.globalAlpha = 1; }
  g.stroke();
  if (s.dmg.key) { // 번호 동그라미 + 종류·크기
    const top = p.reduce((a, q) => (q[1] < a[1] ? q : a), p[0]);
    const txt = [T.name, dmgSize(s.dmg), s.dmg.n > 1 ? `${s.dmg.n}개소` : ''].filter(Boolean).join(' ');
    const no = String(D.num.get(s.dmg.key) || '');
    g.font = 'bold 13px "Noto Sans KR", sans-serif'; g.textBaseline = 'middle';
    const full = 26 + g.measureText(txt).width, W = g.canvas.width / (g.getTransform().a || 1);
    const x = Math.max(12, Math.min(top[0], W - full)), y = Math.max(14, top[1] - 15);
    g.fillStyle = T.color; g.beginPath(); g.arc(x, y, 10, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#fff'; g.textAlign = 'center'; g.font = `bold ${no.length > 2 ? 9 : 12}px sans-serif`; g.fillText(no, x, y + 0.5);
    g.textAlign = 'left'; g.font = 'bold 13px "Noto Sans KR", sans-serif';
    g.lineWidth = 3.5; g.strokeStyle = '#fff'; g.strokeText(txt, x + 14, y); g.fillStyle = T.color; g.fillText(txt, x + 14, y);
  }
  g.restore();
}
/** 그 자리에 있는 손상 (선 가까이, 또는 면 안쪽) */
function dmgAt(i, [x, y]) {
  const near = (s) => s.pts.some((q, k) => { const a = s.pts[k - 1] || q; return distSeg(x, y, a[0], a[1], q[0], q[1]) < 14; });
  const inside = (s) => {
    let c = false; const p = s.pts;
    for (let a = 0, b = p.length - 1; a < p.length; b = a++) if ((p[a][1] > y) !== (p[b][1] > y) && x < ((p[b][0] - p[a][0]) * (y - p[a][1])) / (p[b][1] - p[a][1]) + p[a][0]) c = !c;
    return c;
  };
  const list = E.note.pages[i].strokes.filter((s) => s.dmg && s.dmg.key).reverse();
  return list.find(near) || list.find((s) => !dmgType(s.dmg).line && inside(s)) || null;
}
/** 손상 도구로 펜을 뗐을 때: 끌었으면 새 손상, 톡 눌렀으면 그 자리의 손상 고치기 */
function dmgUp(i, s) {
  const xs = s.pts.map((q) => q[0]), ys = s.pts.map((q) => q[1]);
  if (Math.hypot(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) < 10) {
    const list = E.note.pages[i].strokes, k = list.indexOf(s);
    if (k >= 0) list.splice(k, 1);
    E.undo.pop(); updateUndo(); redrawInk(i);
    const hit = dmgAt(i, s.pts[0]);
    if (hit) dmgOpen(hit, false); else toast('손상이 있는 곳을 따라 그어 주세요 · 이미 표시한 손상을 누르면 고칠 수 있어요', 4000);
    return;
  }
  const now = Date.now();
  Object.assign(s.dmg, { key: uid(), at: now, rev: now, n: 1, part: D.part });
  redrawInk(i); scheduleSave();
  dmgOpen(s, true);
}
// ---- 크기 넣기 ----
function dmgOpen(s, isNew) {
  const d = s.dmg;
  D.key = d.key; D.isNew = isNew;
  $('dmgNo').textContent = `손상 ${D.num.get(d.key) || ''}번`;
  $('dmgTypes').innerHTML = Object.entries(DMG).map(([k, t]) => `<button type="button" data-dt="${k}" style="--c:${t.color}">${t.name}</button>`).join('');
  $('dmgParts').innerHTML = DMG_PARTS.map((t) => `<button type="button" data-part="${t}">${t}</button>`).join('');
  for (const [id, k] of [['dmgW', 'w'], ['dmgB', 'b'], ['dmgL', 'l'], ['dmgN', 'n'], ['dmgPart', 'part'], ['dmgMemo', 'memo']]) $(id).value = d[k] || '';
  $('dmgLater').textContent = isNew ? '크기는 나중에 넣기' : '닫기';
  dmgPick(d.type); dmgPhotos();
  $('toast').classList.remove('show'); // 안내 글이 입력 칸을 가리지 않게
  $('dmgSheet').hidden = false;
}
function dmgPick(type) {
  $('dmgSheet').dataset.type = type;
  for (const b of $('dmgTypes').children) b.classList.toggle('on', b.dataset.dt === type);
  const line = dmgType({ type }).line;
  $('dmgWBox').hidden = !line; $('dmgBBox').hidden = line;
  $('dmgLName').textContent = line ? '길이 (m)' : '세로 (m)';
}
function dmgFind(key) {
  if (E.note) for (let i = 0; i < E.note.pages.length; i++) { const k = E.note.pages[i].strokes.findIndex((s) => s.dmg && s.dmg.key === key); if (k >= 0) return { i, k }; }
  return null;
}
function dmgNum(id, name) {
  const t = $(id).value.trim().replace(',', '.');
  if (!t) return 0;
  const v = Number(t);
  if (!Number.isFinite(v) || v < 0 || v > 100000) { toast(`${name}에는 숫자만 넣어 주세요`); $(id).focus(); return null; }
  return v;
}
function dmgSave() {
  const type = $('dmgSheet').dataset.type, line = dmgType({ type }).line;
  const w = line ? dmgNum('dmgW', '폭') : 0, b = line ? 0 : dmgNum('dmgB', '가로'), l = dmgNum('dmgL', line ? '길이' : '세로'), n = dmgNum('dmgN', '개소');
  if ([w, b, l, n].includes(null)) return;
  if (n && !Number.isInteger(n)) { toast('개소에는 1, 2, 3 처럼 넣어 주세요'); return; }
  const at = dmgFind(D.key);
  $('dmgSheet').hidden = true;
  if (!at) { toast('다른 사람이 이 손상을 지웠어요'); return; }
  if (!D.isNew) checkpoint(at.i);
  const list = E.note.pages[at.i].strokes, old = list[at.k];
  D.part = $('dmgPart').value.trim();
  list[at.k] = { ...old, id: uid(), color: dmgType({ type }).color, dmg: { ...old.dmg, type, w, b, l, n: n || 1, part: D.part, memo: $('dmgMemo').value.trim(), rev: Date.now() } };
  redrawInk(at.i); scheduleSave();
}
onTap($('dmgSheet'), (e) => {
  const b = e.target.closest('button');
  if (e.target.tagName === 'IMG') { $('phView').firstElementChild.src = e.target.src; $('phView').hidden = false; return; }
  if (!b || b.disabled) return; // 바깥을 눌러도 닫지 않음 (장갑 낀 손으로 잘못 눌러 넣던 값이 사라지지 않게)
  if (b.dataset.ph) $(b.dataset.ph).click();
  else if (b.dataset.phdel) { dmgSetPhotos(D.key, (ph) => ph.filter((x) => x !== b.dataset.phdel)); dmgPhotos(); }
  else if (b.dataset.dt) dmgPick(b.dataset.dt);
  else if (b.dataset.part) $('dmgPart').value = b.dataset.part;
  else if (b.dataset.c === 'save') dmgSave();
  else if (b.dataset.c === 'later') $('dmgSheet').hidden = true;
  else if (b.dataset.c === 'del') {
    $('dmgSheet').hidden = true;
    const at = dmgFind(D.key);
    if (!at) return;
    if (!D.isNew) checkpoint(at.i);
    E.note.pages[at.i].strokes.splice(at.k, 1);
    redrawInk(at.i); scheduleSave();
    toast('손상을 지웠어요 · 되돌리기(↶)로 살릴 수 있어요');
  }
});
// ---- 손상 사진 (손상마다 3장까지). 줄인 사진을 blobs 에 두고 dmg.ph 에 id 만 적음. 다시 그려 저장하므로 찍은 위치 정보(EXIF)는 남지 않음 ----
const PH_MAX = 3, PH_PX = 1600;
const phIds = (pages) => pages.flatMap((p) => p.strokes.flatMap((s) => (s.dmg && s.dmg.ph) || []));
/** 보고서의 사진 번호를 매김: x.ph = '1~3' */
function dmgPhotoNos(list) {
  let k = 0;
  for (const x of list) { const c = (x.d.ph || []).length; x.ph = !c ? '' : c === 1 ? `${k + 1}` : `${k + 1}~${k + c}`; k += c; }
  return list;
}
let phUrls = [];
async function dmgPhotos() {
  const at = dmgFind(D.key), ph = at ? E.note.pages[at.i].strokes[at.k].dmg.ph || [] : [];
  const rows = await Promise.all(ph.map((id) => dbGet('blobs', id)));
  for (const u of phUrls) URL.revokeObjectURL(u);
  phUrls = rows.map((r) => (r ? URL.createObjectURL(r.blob) : ''));
  $('dmgPh').innerHTML = ph.map((id, k) => `<span class="ph">${phUrls[k] ? `<img src="${phUrls[k]}" alt="사진 ${k + 1}">` : '<i>받는 중…</i>'}<button type="button" data-phdel="${esc(id)}" aria-label="사진 ${k + 1} 지우기">✕</button></span>`).join('');
  $('dmgPhCnt').textContent = `사진 (${ph.length}/${PH_MAX})`;
  for (const b of $('dmgPhAdd').children) b.disabled = ph.length >= PH_MAX;
}
/** 사진은 고르자마자 손상에 붙임 (크기를 다 넣기 전에 창을 닫아도 남게) */
function dmgSetPhotos(key, fn) {
  const at = dmgFind(key);
  if (!at) return false;
  if (!D.isNew) checkpoint(at.i);
  const list = E.note.pages[at.i].strokes, old = list[at.k];
  list[at.k] = { ...old, id: uid(), dmg: { ...old.dmg, ph: fn(old.dmg.ph || []).slice(0, PH_MAX), rev: Date.now() } };
  redrawInk(at.i); scheduleSave();
  return true;
}
async function dmgAddPhoto(file) {
  const key = D.key;
  if (!file) return;
  busy(true, '사진 넣는 중…');
  try {
    const im = await createImageBitmap(file), z = Math.min(1, PH_PX / Math.max(im.width, im.height)), c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(im.width * z)); c.height = Math.max(1, Math.round(im.height * z));
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(im, 0, 0, c.width, c.height); im.close();
    const id = await putBlob(await canvasBlob(c, 'image/jpeg', 0.82));
    D.seen.add(id);
    if (!dmgSetPhotos(key, (ph) => [...ph, id])) toast('손상이 지워져서 사진을 붙이지 못했어요');
    if (E.note) await flushSave();
  } catch (e) { toast('이 사진은 읽지 못했어요. 다른 사진으로 해 주세요', 4000); console.warn('photo', e); } finally { busy(false); }
  dmgPhotos();
}
for (const id of ['dmgCam', 'dmgPick']) $(id).addEventListener('change', (e) => { const f = e.target.files[0]; e.target.value = ''; dmgAddPhoto(f); });
/** 노트를 닫을 때, 이번에 지운 손상·사진의 그림 파일을 정리 (되돌리기는 닫으면 끝나므로 이때 지움) */
async function dmgSweep(n) {
  const now = new Set(phIds(n.pages)), gone = [...D.seen].filter((id) => !now.has(id));
  D.seen = new Set();
  for (const id of gone) await dbDel('blobs', id);
}
/** 함께 쓰기: 없는 사진을 달라고 함. 보낸 사람에게도 없으면 모두에게 한 번 더 물어봄 */
async function dmgAskPhotos(ids, from) {
  const need = [];
  for (const id of new Set(ids)) { D.seen.add(id); if (!D.ask.has(id) && !(await dbGet('blobs', id))) need.push(id); }
  if (!need.length) return;
  for (const id of need) D.ask.set(id, from ? 'one' : 'all');
  collabSend({ t: 'need', ids: need }, from);
}
function dmgGotPhoto(id, none) {
  if (none) { if (D.ask.get(id) === 'one') { D.ask.set(id, 'all'); collabSend({ t: 'need', ids: [id] }); } return; }
  D.ask.delete(id);
  if (!$('dmgSheet').hidden) dmgPhotos();
}
// ---- 손상물량표 · 보고서 ----
const today = () => { const t = new Date(); return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`; };
function dmgOpenList(n) {
  D.listNote = n;
  if (C.on && n.id === C.noteId) dmgAskPhotos(phIds(n.pages), '');
  const f = n.dmgInfo || {}, list = dmgList(n);
  $('dmgBridge').value = f.bridge || n.title || ''; $('dmgWho').value = f.who || myName(); $('dmgDate').value = f.date || today();
  const miss = list.filter((x) => dmgQty(x.d) == null).length;
  $('dmgTable').innerHTML = !list.length ? '<p class="muted">아직 표시한 손상이 없어요</p>'
    : `<table><tr><th>종류</th><th>건수</th><th>물량 합계</th></tr>${dmgSums(list).map((r) => `<tr><td>${dmgType(r.d).name}</td><td>${r.cnt}</td><td>${esc(qtyText(r.sum))} ${dmgUnit(r.d)}</td></tr>`).join('')}</table>
      ${miss ? `<p class="dmgMiss">크기를 넣지 않은 손상이 ${miss}건 있어요 (합계에서 빠져 있어요)</p>` : ''}
      <table class="rows"><tr><th>번호</th><th>종류</th><th>부재·위치</th><th>크기</th><th>물량</th></tr>${list.map((x) => `<tr data-key="${esc(x.d.key)}"><td>${x.no}</td><td>${dmgType(x.d).name}${(x.d.ph || []).length ? ` 📷${x.d.ph.length}` : ''}</td><td>${esc(x.d.part || '')}</td><td>${esc(dmgSize(x.d))}${x.d.n > 1 ? ` ×${x.d.n}` : ''}</td><td>${dmgQty(x.d) == null ? '미입력' : `${esc(qtyText(dmgQty(x.d)))} ${dmgUnit(x.d)}`}</td></tr>`).join('')}</table>`;
  for (const b of $('dmgListSheet').querySelectorAll('.needs')) b.disabled = !list.length;
  $('toast').classList.remove('show');
  $('dmgListSheet').hidden = false;
}
function dmgInfo() {
  const n = D.listNote;
  n.dmgInfo = { bridge: $('dmgBridge').value.trim(), who: $('dmgWho').value.trim(), date: $('dmgDate').value.trim() };
  saveNote(n);
  return n.dmgInfo;
}
const dmgRow = (x, max = 4) => [x.no, `${x.i + 1}`, x.d.part || '', dmgType(x.d).name, x.d.w || '', x.d.b || '', x.d.l || '', x.d.n || 1, dmgQty(x.d) == null ? '미입력' : qtyText(dmgQty(x.d), max), dmgUnit(x.d), x.ph || '', whoOf(x.s), x.d.memo || ''];
const DMG_HEAD = ['번호', '쪽', '부재·위치', '손상 종류', '폭(mm)', '가로(m)', '길이·세로(m)', '개소', '물량', '단위', '사진', '작성자', '메모'];
/** 엑셀에서 바로 열리는 표 (CSV). 글자가 수식으로 바뀌지 않게 막음 */
function csvBytes(rows) {
  const q = (v) => { let t = String(v); if (typeof v === 'string' && /^[=+\-@\t\r]/.test(t)) t = `'${t}`; return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
  return new TextEncoder().encode(`\ufeff${rows.map((r) => r.map(q).join(',')).join('\r\n')}\r\n`);
}
function dmgCsv(n, f) {
  const list = dmgPhotoNos(dmgList(n)), rows = [['손상물량표'], ['시설물', f.bridge], ['점검자', f.who], ['점검일', f.date], [], DMG_HEAD, ...list.map((x) => dmgRow(x, 8)), [], ['종류별 합계'], ['손상 종류', '건수', '개소', '물량', '단위', '크기 미입력'],
    ...dmgSums(list).map((r) => [dmgType(r.d).name, r.cnt, r.ea, qtyText(r.sum, 8), dmgUnit(r.d), r.miss])];
  return csvBytes(rows);
}
/** 보고서: 요약 → 손상이 있는 도면 쪽 → 손상물량표 → 사진대지 */
async function dmgReport(n, f) {
  dmgNumber(n);
  const list = dmgPhotoNos(dmgList(n)), photos = list.flatMap((x) => (x.d.ph || []).map((id) => ({ x, id }))), W = 794, HH = 1123, K = 2, M = 48, out = [];
  const add = async (c, w, h) => out.push({ jpeg: new Uint8Array(await (await canvasBlob(c, 'image/jpeg', 0.9)).arrayBuffer()), pxW: c.width, pxH: c.height, ptW: w * 0.75, ptH: h * 0.75 });
  const sheet = () => { const c = document.createElement('canvas'); c.width = W * K; c.height = HH * K; const g = c.getContext('2d'); g.scale(K, K); g.fillStyle = '#fff'; g.fillRect(0, 0, W, HH); g.textBaseline = 'middle'; return { c, g }; };
  const text = (g, t, x, y, size = 13, bold = false, max = 0) => {
    g.font = `${bold ? 'bold ' : ''}${size}px "Noto Sans KR", sans-serif`; g.fillStyle = '#111827';
    let s = String(t); if (max && g.measureText(s).width > max) { while (s && g.measureText(`${s}…`).width > max) s = s.slice(0, -1); s += '…'; }
    g.fillText(s, x, y);
  };
  const row = (g, cells, widths, y, h, head) => {
    let x = M; g.lineWidth = 0.8; g.strokeStyle = '#6b7280';
    cells.forEach((t, k) => { if (head) { g.fillStyle = '#e5e7eb'; g.fillRect(x, y, widths[k], h); } g.strokeRect(x, y, widths[k], h); text(g, t, x + 5, y + h / 2, 11.5, head, widths[k] - 9); x += widths[k]; });
  };
  { // 요약
    const { c, g } = sheet();
    text(g, '손상 조사 보고서', M, 80, 28, true);
    let y = 125;
    for (const [a, b] of [['시설물', f.bridge], ['점검자', f.who], ['점검일', f.date], ['손상 건수', `${list.length}건${photos.length ? ` (사진 ${photos.length}장)` : ''}`]]) { row(g, [a, b], [120, 578], y, 30, false); y += 30; }
    y += 40; text(g, '종류별 손상 물량', M, y, 17, true); y += 20;
    const w = [170, 110, 110, 160, 148];
    row(g, ['손상 종류', '건수', '개소', '물량 합계', '크기 미입력'], w, y, 28, true); y += 28;
    for (const r of dmgSums(list)) { row(g, [dmgType(r.d).name, r.cnt, r.ea, `${qtyText(r.sum)} ${dmgUnit(r.d)}`, r.miss ? `${r.miss}건` : ''], w, y, 28, false); y += 28; }
    text(g, '물량 = 균열은 길이×개소(m), 그 밖은 가로×세로×개소(㎡). 크기를 넣지 않은 손상은 합계에서 빠져 있습니다.', M, y + 24, 11);
    await add(c, W, HH);
  }
  for (const i of [...new Set(list.map((x) => x.i))].sort((a, b) => a - b)) {
    busy(true, `보고서 만드는 중… 도면 ${i + 1}쪽`);
    const pg = n.pages[i], c = await renderPageTo(pg, BG_W / pg.w);
    await add(c, pg.w, pg.h);
  }
  const w = [34, 26, 100, 62, 54, 54, 80, 36, 58, 34, 44, 50, 66], per = 34;
  for (let k = 0; k < list.length; k += per) {
    const { c, g } = sheet();
    text(g, `손상물량표${list.length > per ? ` (${k / per + 1}/${Math.ceil(list.length / per)})` : ''}`, M, 60, 20, true);
    let y = 85; row(g, DMG_HEAD, w, y, 28, true); y += 28;
    for (const x of list.slice(k, k + per)) { row(g, dmgRow(x), w, y, 28, false); y += 28; }
    await add(c, W, HH);
  }
  // 사진대지: 한 쪽에 여섯 장
  const cw = 341, ph = 256, ch = 318;
  for (let k = 0; k < photos.length; k += 6) {
    busy(true, `보고서 만드는 중… 사진 ${k + 1} / ${photos.length}`);
    const { c, g } = sheet();
    text(g, `사진대지${photos.length > 6 ? ` (${k / 6 + 1}/${Math.ceil(photos.length / 6)})` : ''}`, M, 60, 20, true);
    for (const [q, { x, id }] of photos.slice(k, k + 6).entries()) {
      const X = M + (q % 2) * (cw + 16), Y = 85 + Math.floor(q / 2) * (ch + 14);
      g.fillStyle = '#f3f4f6'; g.fillRect(X, Y, cw, ph);
      const r = await dbGet('blobs', id), im = r && await createImageBitmap(r.blob).catch(() => null);
      if (im) { const z = Math.min(cw / im.width, ph / im.height); g.drawImage(im, X + (cw - im.width * z) / 2, Y + (ph - im.height * z) / 2, im.width * z, im.height * z); im.close(); }
      else text(g, '사진을 아직 받지 못했습니다', X + 90, Y + ph / 2, 12);
      g.lineWidth = 0.8; g.strokeStyle = '#6b7280'; g.strokeRect(X, Y, cw, ph); g.strokeRect(X, Y + ph, cw, ch - ph);
      text(g, `사진 ${k + q + 1} · 손상 ${x.no}번 ${dmgType(x.d).name}${x.d.part ? ` · ${x.d.part}` : ''}`, X + 8, Y + ph + 20, 12.5, true, cw - 16);
      const v = dmgQty(x.d);
      text(g, [dmgSize(x.d), `${x.d.n || 1}개소`, v == null ? '크기 미입력' : `${qtyText(v)} ${dmgUnit(x.d)}`, x.d.memo].filter(Boolean).join(' · '), X + 8, Y + ph + 43, 11.5, false, cw - 16);
    }
    await add(c, W, HH);
  }
  return out;
}
onTap($('phView'), () => { $('phView').hidden = true; });
onTap($('dmgListSheet'), async (e) => {
  const sheet = $('dmgListSheet'), b = e.target.closest('button'), tr = e.target.closest('tr[data-key]'), n = D.listNote;
  if (tr && E.note === n) {
    const at = dmgFind(tr.dataset.key);
    if (at) { dmgInfo(); sheet.hidden = true; const s = n.pages[at.i].strokes[at.k]; E.els[at.i].el.scrollIntoView({ block: 'start' }); $('pages').scrollTop += (s.pts[0][1] - 150) * E.scale; dmgOpen(s, false); }
    return;
  }
  if (e.target === sheet || (b && b.dataset.c === 'cancel')) { dmgInfo(); sheet.hidden = true; return; }
  if (!b || b.disabled || !b.dataset.c) return;
  const f = dmgInfo(), base = safeName(f.bridge || n.title || '노트');
  sheet.hidden = true;
  if (b.dataset.c === 'csv') { saveBytes(dmgCsv(n, f), `${base}_손상물량표.csv`, 'text/csv'); return; }
  busy(true, '보고서 만드는 중…');
  try {
    const pages = await dmgReport(n, f);
    if (b.dataset.c === 'print') { await printPages(pages, `${base}_손상조사보고서`); return; }
    const bytes = buildPdf(pages), name = `${base}_손상조사보고서.pdf`;
    if (b.dataset.c === 'send' && host && host.sharePdf) host.sharePdf(bytesToBase64(bytes), name); else saveBytes(bytes, name, 'application/pdf');
  } catch (err) { toast(`보고서를 만들지 못했어요: ${String(err.message || err)}`, 5000); } finally { busy(false); }
});

// ---------- 현장에서 함께 쓰기 (최대 4명) ----------
// 통로 두 가지, 주고받는 내용은 같음:
//  - 📡 근처 휴대폰끼리 직접 (Google Nearby: 블루투스·와이파이 직접 연결, 인터넷·서버 없음). 방을 연 휴대폰이 가운데서 전달
//  - 💻 PC 서버 (moanote-server. 같은 와이파이, 또는 접속 암호를 넣어 휴대폰 인터넷으로). 서버는 전달만 하고 저장하지 않음
// 노트를 가진 사람(먼저 들어온 사람)이 새로 들어온 사람에게 노트 전체를 보내고, 그 뒤로는 바뀐 것만 주고받음:
//  쪽마다 획(id)·글자 상자(id)의 더해짐·지워짐, 쪽 목록(추가·지우기), 제목. 쪽 그림(Blob)은 없는 사람에게만 보냄
const C = {
  on: false, mode: '', state: '', self: '', hub: '', peers: [], roster: null,
  noteId: null, shareId: null, has: false, holders: new Set(), pin: '', room: '', addr: '',
  synced: new Map(), meta: new Map(), pnum: new Map(), pagesSig: '', title: '', queue: [], wantBlobs: new Map(), lastJoin: 0, nth: 0, joinT: 0,
  found: [], timer: 0, from: 'editor', view: '', pick: '', roomIn: '', pendingFull: null, joinPin: '',
};
const myName = () => { try { return localStorage.getItem('moa.myName') || ''; } catch { return ''; } };
function collabNote() {
  if (!C.noteId) return null;
  if (E.note && E.note.id === C.noteId) return E.note;
  return H.notes.find((n) => n.id === C.noteId) || null;
}
function collabSend(obj, to = '') {
  if (!C.on || !host || !host.collabSend) return;
  host.collabSend(to, JSON.stringify(obj));
}
const pageSig = (p) => `${p.id}:${p.w}x${Math.round(p.h)}:${p.bg.t}:${p.bg.blob || ''}`;
/** 그리는 중인 획(아직 펜을 떼지 않은 것)은 보내지 않음 */
function liveStrokes() { const s = new Set(); for (const p of E.pointers.values()) if (p.stroke) s.add(p.stroke); return s; }
function markSynced(note) {
  C.synced.clear(); C.meta.clear();
  for (const p of note.pages) {
    for (const s of p.strokes) if (!s.id) s.id = uid();
    C.synced.set(p.id, { s: new Set(p.strokes.map((s) => s.id)), t: new Map(p.texts.map((t) => [t.id, JSON.stringify(t)])) });
    logSeen(p);
  }
  C.pnum = new Map(note.pages.map((p, i) => [p.id, i + 1]));
  C.pagesSig = note.pages.map(pageSig).join('|');
  C.title = note.title || '';
}
// ---- 누가 썼는지·작업 기록 ----
// 획·글자 상자: by 쓴 사람, at 쓴 시각(글자는 마지막으로 고친 시각), eb 남이 고쳤으면 고친 사람
// note.log = [{ id, at, to, by, k, p, pid, n, d, x, of }] 함께 쓰는 동안 한 일. 각자 자기가 한 일만 적어 보내고, 받은 것은 id 로 합침
//  k 한 일, p 쪽 번호(그때), n 획 수, d 내용, x 같은 글자·손상을 이어서 고칠 때 한 줄로 묶는 id, of 지워진 것을 쓴 사람
const LOG_MAX = 3000, WHO = { on: false };
const LOG_K = { open: '방을 열었어요', in: '들어왔어요', pen: '펜으로 썼어요', hl: '형광펜을 칠했어요', text: '글자를 썼어요', textEdit: '글자를 고쳤어요', textDel: '글자를 지웠어요',
  dmg: '손상을 표시했어요', dmgEdit: '손상을 고쳤어요', dmgDel: '손상을 지웠어요', penDel: '펜 글씨를 지웠어요', hlDel: '형광펜을 지웠어요', back: '지운 것을 되살렸어요', 'page+': '쪽을 더했어요', 'page-': '쪽을 지웠어요' };
const byMe = () => { const by = myName(); return by ? { by, at: Date.now() } : { at: Date.now() }; };
const whoOf = (x) => x.by || x.eb || '';
const strokeKind = (s) => (s.dmg ? 'dmg' : s.tool === 'hl' ? 'hl' : 'pen');
const dmgWord = (d) => [dmgType(d).name, dmgSize(d), d.part].filter(Boolean).join(' ');
const shortText = (t) => { t = String(t || '').replace(/\s+/g, ' ').trim(); return t.length > 24 ? `${t.slice(0, 24)}…` : t; };
/** 지워진 뒤에도 누구의 무엇이었는지 알 수 있게 적어 둠 */
function logSeen(p) { for (const s of p.strokes) if (s.id) C.meta.set(s.id, { by: s.by || '', k: strokeKind(s), key: s.dmg ? s.dmg.key : '', d: s.dmg ? dmgWord(s.dmg) : '' }); }
/** 한 쪽에서 내가 한 일을 logs 에 */
function logPage(logs, note, pi, add, del, dead) {
  const p = note.pages[pi], at = { p: pi + 1, pid: p.id }, group = new Map();
  const count = (e, t) => { const key = `${e.k}|${e.by || ''}|${e.of || ''}`, g = group.get(key); if (g) { g.n++; g.at = Math.min(g.at, t); g.to = Math.max(g.to, t); } else group.set(key, { ...at, ...e, n: 1, at: t, to: t }); };
  const keys = new Set(del.map((id) => (C.meta.get(id) || {}).key).filter(Boolean)), now = Date.now();
  for (const s of add) {
    if (s.dmg) {
      const k = keys.delete(s.dmg.key) ? 'dmgEdit' : dead.has(s.id) ? 'back' : 'dmg';
      logs.push({ ...at, k, d: dmgWord(s.dmg), x: s.dmg.key, ...(k === 'dmg' ? { by: s.by, at: s.at } : {}) });
    } else if (dead.has(s.id)) count({ k: 'back' }, now);
    else count({ k: strokeKind(s), by: s.by }, s.at || now);
  }
  const edited = new Set(add.filter((s) => s.dmg).map((s) => s.dmg.key));
  for (const id of del) {
    const m = C.meta.get(id) || { k: 'pen', by: '' };
    if (m.k !== 'dmg') count({ k: `${m.k}Del`, of: m.by }, now);
    else if (!edited.has(m.key)) logs.push({ ...at, k: 'dmgDel', d: m.d, of: m.by, x: `${m.key}-` });
  }
  logs.push(...group.values());
  logSeen({ strokes: add });
}
/** 글자 상자에 한 일 */
function logTexts(logs, pi, p, tset, tdel, was) {
  const at = { p: pi + 1, pid: p.id }, old = (id) => { try { return JSON.parse(was.get(id) || 'null'); } catch { return null; } };
  for (const t of tset) {
    const o = old(t.id), blank = !o || !String(o.text).trim();
    if (!t.text.trim() || (o && o.text === t.text)) continue;
    logs.push({ ...at, k: blank ? 'text' : 'textEdit', d: shortText(t.text), x: t.id, ...(blank ? {} : { of: o.by || '' }) });
  }
  for (const id of tdel) { const o = old(id); if (o && String(o.text).trim()) logs.push({ ...at, k: 'textDel', d: shortText(o.text), of: o.by || '', x: `${id}-` }); }
}
/** 내가 한 일을 기록에 넣고 보냄. 이어서 한 같은 일은 한 줄로 묶음 */
function logSend(note, list, send = true) {
  if (!list.length) return;
  const log = note.log || (note.log = []), out = new Set(), me = myName(), now = Date.now();
  for (const e of list) {
    const by = e.by || me, at = e.at || now, to = e.to || at, of = e.of && e.of !== by ? e.of : '';
    const same = log.slice(-30).reverse().find((o) => o.mine === C.noteId && o.by === by && o.pid === (e.pid || '') && (o.of || '') === of && at - o.to < (e.x ? 180000 : 60000) &&
      (e.x ? o.x === e.x && (o.k === e.k || (/^(text|dmg)$/.test(o.k) && e.k === `${o.k}Edit`)) : !o.x && o.k === e.k && e.n));
    if (same) { same.to = Math.max(same.to, to); if (e.x) same.d = e.d; else same.n += e.n; out.add(same); continue; }
    const r = { id: uid(), at, to, by, k: e.k, p: e.p || 0, pid: e.pid || '', n: e.n || 0, d: e.d || '', x: e.x || '', of, mine: C.noteId };
    log.push(r); out.add(r);
  }
  if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
  if (send) collabSend({ t: 'log', list: [...out].map(({ mine, ...r }) => r) });
  collabSave(note);
  if (!$('logSheet').hidden) logDraw();
}
function logMerge(note, list) {
  if (!Array.isArray(list) || !list.length) return;
  const all = new Map((note.log || []).map((x) => [x.id, x]));
  for (const r of list) {
    if (!r || !r.id) continue;
    const o = all.get(r.id), { mine, ...x } = r;
    if (!o) all.set(r.id, x); else if (!o.mine && (x.to > o.to || x.n > o.n)) Object.assign(o, x);
  }
  note.log = [...all.values()].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1)).slice(-LOG_MAX);
}
// 보기
const whenText = (ms) => { const d = new Date(ms); return ms ? `${d.getMonth() + 1}월 ${d.getDate()}일 ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` : '시각 기록 없음'; };
const WHO_COLORS = ['#dc2626', '#2563eb', '#16a34a', '#d97706', '#9333ea', '#0891b2', '#db2777', '#4d7c0f'];
function whoPeople() {
  const m = new Map();
  for (const p of E.note.pages) for (const x of [...p.strokes, ...p.texts]) { const w = whoOf(x); if (w) m.set(w, (m.get(w) || 0) + 1); }
  return m;
}
const whoColor = (name) => WHO.color.get(name) || '#9ca3af';
function whoStroke(g, s) {
  const c = whoColor(whoOf(s));
  if (s.dmg) { drawStroke(g, { tool: 'hl', color: c, width: 14, pts: s.pts }); drawStroke(g, s); } else drawStroke(g, { ...s, color: c });
}
function whoColors() { WHO.color = new Map([...whoPeople().keys()].sort().map((n, i) => [n, WHO_COLORS[i % WHO_COLORS.length]])); }
function whoBar() {
  whoColors();
  const m = whoPeople(), none = E.note.pages.some((p) => p.strokes.some((s) => !whoOf(s)));
  return `<button class="dl" data-who="off">✕ 끄기</button>${E.note.log && E.note.log.length ? '<button class="dl" data-who="log">🕘 작업 기록</button>' : ''}<span class="vsep"></span>${
    [...WHO.color].map(([n, c]) => `<span class="who" style="--c:${c}">${esc(n)} <small>${m.get(n)}</small></span>`).join('')}${none ? '<span class="who" style="--c:#9ca3af">기록 없음</span>' : ''}<span class="hint">필기를 누르면 쓴 사람과 시각이 나와요</span>`;
}
function whoShow(on) {
  if (!E.note || WHO.on === on) return;
  WHO.on = on;
  if (on) { whoColors(); setTool('scroll'); } else buildPenBar();
  E.note.pages.forEach((p, i) => refreshPage(i));
}
/** 함께 쓰는 중 새 사람이 쓰면 색과 이름을 다시 */
function whoFresh() { if (WHO.on && E.note && [...whoPeople().keys()].some((n) => !WHO.color.has(n))) { buildPenBar(); E.note.pages.forEach((p, i) => refreshPage(i)); } else if (WHO.on) buildPenBar(); }
$('pages').addEventListener('click', (e) => {
  const pe = WHO.on && e.target.closest('.page');
  if (!pe) return;
  const pg = E.note.pages[+pe.dataset.i], r = pe.getBoundingClientRect(), x = (e.clientX - r.left) / E.scale, y = (e.clientY - r.top) / E.scale;
  let hit = null, best = 16 / E.scale;
  for (const s of pg.strokes) s.pts.forEach((q, k) => { const o = s.pts[k - 1] || q, d = distSeg(x, y, o[0], o[1], q[0], q[1]) - (s.tool === 'hl' ? s.width / 2 : 0); if (d <= best) { best = d; hit = s; } });
  let what = hit && (hit.dmg ? `손상 ${dmgWord(hit.dmg)}` : hit.tool === 'hl' ? '형광펜' : '펜');
  if (!hit) for (const el of pe.querySelectorAll('.tbox')) {
    const b = el.getBoundingClientRect();
    if (e.clientX >= b.left && e.clientX <= b.right && e.clientY >= b.top && e.clientY <= b.bottom) { hit = pg.texts.find((t) => t.id === el.dataset.id); what = '글자'; }
  }
  if (!hit) return;
  const who = hit.by ? `${hit.by}${hit.eb ? ` · 고친 사람 ${hit.eb}` : ''}` : hit.eb ? `고친 사람 ${hit.eb}` : '쓴 사람 기록 없음';
  toast(`${who} · ${whenText(hit.at)} · ${what}`, 4000);
});
let logNote = null;
const logWhat = (r) => LOG_K[r.k] || r.k;
function openWorkLog(n) { logNote = n; WHO.pick = ''; logDraw(); $('logSheet').hidden = false; }
function logDraw() {
  const all = (logNote && logNote.log) || [], names = [...new Set(all.map((r) => r.by))].sort();
  const list = all.filter((r) => !WHO.pick || r.by === WHO.pick);
  $('logWho').innerHTML = ['', ...names].map((n) => `<button type="button" data-n="${esc(n)}" class="${n === WHO.pick ? 'on' : ''}">${n ? esc(n) : '모두'}</button>`).join('');
  $('logList').innerHTML = list.slice(-400).reverse().map((r) => `<div><small>${whenText(r.at)}</small><p><b>${esc(r.by || '이름 없음')}</b> ${r.p ? `${r.p}쪽 · ` : ''}${logWhat(r)}${r.n ? ` (${r.n}획)` : ''}${r.of ? ` · ${esc(r.of)} 님이 쓴 것` : ''}${r.d ? `<span>${esc(r.d)}</span>` : ''}</p></div>`).join('') || '<p class="muted small">아직 기록이 없어요</p>';
  $('logMore').hidden = list.length <= 400;
}
onTap($('logSheet'), (e) => {
  const b = e.target.closest('button');
  if (e.target === $('logSheet') || (b && b.dataset.c === 'cancel')) { $('logSheet').hidden = true; return; }
  if (!b) return;
  if (b.dataset.n != null) { WHO.pick = b.dataset.n; logDraw(); return; }
  if (b.dataset.c !== 'csv') return;
  const two = (v) => String(v).padStart(2, '0');
  const rows = [['날짜', '시각', '이름', '쪽', '한 일', '획 수', '내용', '원래 쓴 사람'], ...logNote.log.map((r) => { const d = new Date(r.at); return [`${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`, `${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`, r.by, r.p || '', logWhat(r), r.n || '', r.d, r.of]; })];
  saveBytes(csvBytes(rows), `${safeName(logNote.title || '노트')}_작업기록.csv`, 'text/csv');
});
// ---- 끊겼다 다시 들어올 때 합치기 ----
// note.collab = { shareId, had, del, own, old }
//  had: 마지막으로 이어져 있을 때 내 노트에 있던 것 (쪽·획 id, 글자 상자 내용). 지금 없으면 "떨어져 있는 동안 내가 지운 것"
//  del: 함께 쓰면서 지워진 것의 id. 떨어져 있던 사람이 들고 와도 다시 살아나지 않게
//  own: 그중 내가 지운 것. 연결이 끊긴 것을 앱이 알기까지 1분쯤 걸리는데, 그 사이 지운 것은 전해지지 않았어도 보낸 것으로 적힘
//  old: 내가 고친 글자 상자의 고치기 전 내용(짧은 값). 상대가 이 내용을 갖고 있으면 내가 고친 것을 못 받은 것
const CDEL_MAX = 20000;
function collabHad(note) {
  const t = {};
  for (const p of note.pages) for (const x of p.texts) t[x.id] = JSON.stringify(x);
  return { p: note.pages.map((p) => p.id), s: note.pages.flatMap((p) => p.strokes.map((x) => x.id).filter(Boolean)), t };
}
function collabRemember(note, gone = [], back = [], mine = false) {
  const c = note.collab || { shareId: C.shareId }, del = new Set(c.del || []), own = new Set(c.own || []);
  for (const id of gone) { del.delete(id); del.add(id); if (mine) { own.delete(id); own.add(id); } }
  for (const id of back) { del.delete(id); own.delete(id); }
  note.collab = { shareId: c.shareId, had: collabHad(note), del: [...del].slice(-CDEL_MAX), own: [...own].slice(-CDEL_MAX), old: c.old || {} };
}
const shortHash = (v) => { let h = 5381; for (let i = 0; i < v.length; i++) h = (h * 33 ^ v.charCodeAt(i)) | 0; return h; };
/** 글자 상자를 고치기 전 내용을 적어 둠 */
function collabOld(note, id, before) {
  const c = note.collab || (note.collab = { shareId: C.shareId }), old = c.old || (c.old = {});
  old[id] = [...(old[id] || []), shortHash(before)].slice(-200);
}
/** 떨어져 있는 동안 내가 지운 것들 */
function collabGone(note) {
  const had = note.collab && note.collab.had;
  if (!had) return [];
  const now = collabHad(note), p = new Set(now.p), st = new Set(now.s);
  return [...had.p.filter((id) => !p.has(id)), ...had.s.filter((id) => !st.has(id)), ...Object.keys(had.t).filter((id) => !(id in now.t))];
}
/** 받은 노트(m)에 내 노트에만 있는 것을 더한 쪽 목록. 양쪽에서 지운 것은 빼고, 같은 손상을 둘이 고쳤으면 나중 것만 남김 */
function collabMerge(mine, m) {
  const had = (mine.collab && mine.collab.had) || { t: {} };
  const old = (mine.collab && mine.collab.old) || {};
  const dead = new Set([...(m.del || []), ...collabGone(mine), ...((mine.collab && mine.collab.own) || [])]);
  const local = new Map(mine.pages.map((p) => [p.id, p]));
  const pages = m.pages.filter((p) => !dead.has(p.id)).map((q) => {
    const p = local.get(q.id);
    const strokes = q.strokes.filter((x) => !dead.has(x.id)), texts = q.texts.filter((x) => !dead.has(x.id));
    if (p) {
      const ids = new Set(strokes.map((x) => x.id));
      for (const x of p.strokes) {
        if (!x.id) x.id = uid();
        if (ids.has(x.id) || dead.has(x.id)) continue;
        if (x.dmg && x.dmg.key) {
          const k = strokes.findIndex((o) => o.dmg && o.dmg.key === x.dmg.key);
          if (k >= 0) {
            const o = strokes[k].dmg;
            if (x.dmg.rev > o.rev || (x.dmg.rev === o.rev && x.id > strokes[k].id)) strokes[k] = x;
            continue;
          }
        }
        strokes.push(x);
      }
      for (const x of p.texts) {
        if (dead.has(x.id)) continue;
        const k = texts.findIndex((o) => o.id === x.id), j = JSON.stringify(x);
        if (k < 0) { texts.push(x); continue; }
        const theirs = JSON.stringify(texts[k]);
        if (theirs === j) continue;
        if ((old[x.id] || []).includes(shortHash(theirs))) { texts[k] = x; continue; } // 내가 고친 것을 상대가 못 받음
        if (had.t[x.id] === j) continue; // 나는 고치지 않음
        if (had.t[x.id] === theirs) texts[k] = x; // 나만 고침
        else texts.push({ ...x, id: uid(), y: (x.y || 0) + 24 }); // 둘 다 고침: 둘 다 남김
      }
    }
    return { ...q, strokes, texts };
  });
  // 내가 떨어져 있는 동안 더한 쪽
  const have = new Set(m.pages.map((p) => p.id));
  for (const p of mine.pages) if (!have.has(p.id) && !dead.has(p.id)) pages.push(p);
  return pages;
}
/** 내 노트에서 바뀐 것을 찾아 보냄 (자동 저장 때마다, 조금 모아서) */
function collabLocalChanged() {
  if (!C.on || !C.has) return;
  clearTimeout(C.timer);
  C.timer = setTimeout(collabDiff, 150);
}
function collabDiff() {
  const note = collabNote();
  if (!note || !C.on || !C.has) return;
  if ((note.title || '') !== C.title) { C.title = note.title || ''; collabSend({ t: 'title', v: C.title }); }
  const gone = [], back = [];
  const sig = note.pages.map(pageSig).join('|');
  let moved = false;
  if (sig !== C.pagesSig) {
    C.pagesSig = sig; moved = true;
    collabSend({ t: 'pages', list: note.pages.map((p) => ({ id: p.id, w: p.w, h: p.h, bg: p.bg.loading ? { t: 'blank' } : p.bg, say: p.say })) });
  }
  const live = liveStrokes(), logs = [], dead = new Set((note.collab && note.collab.del) || []);
  for (const [pi, p] of note.pages.entries()) {
    let sy = C.synced.get(p.id);
    if (!sy) { logs.push({ k: 'page+', p: pi + 1, pid: p.id }); sy = { s: new Set(), t: new Map() }; C.synced.set(p.id, sy); }
    const was = new Map(), add = [], del = [], tset = [], tdel = [], now = new Set(), tnow = new Set();
    for (const s of p.strokes) {
      if (live.has(s)) continue;
      if (!s.id) s.id = uid();
      now.add(s.id);
      if (!sy.s.has(s.id)) add.push(s);
    }
    for (const id of sy.s) if (!now.has(id) && !p.strokes.some((s) => s.id === id && live.has(s))) del.push(id);
    for (const t of p.texts) { tnow.add(t.id); const j = JSON.stringify(t); const b = sy.t.get(t.id); if (b !== j) { if (b) collabOld(note, t.id, b); tset.push(t); was.set(t.id, b); sy.t.set(t.id, j); } }
    for (const id of [...sy.t.keys()]) if (!tnow.has(id)) { tdel.push(id); was.set(id, sy.t.get(id)); sy.t.delete(id); }
    logPage(logs, note, pi, add, del, dead); logTexts(logs, pi, p, tset, tdel, was);
    for (const s of add) sy.s.add(s.id);
    for (const id of del) sy.s.delete(id);
    if (add.length || del.length || tset.length || tdel.length) { collabSend({ t: 'pg', id: p.id, add, del, tset, tdel }); moved = true; }
    gone.push(...del, ...tdel); back.push(p.id, ...add.map((s) => s.id), ...tset.map((t) => t.id));
  }
  for (const id of [...C.synced.keys()]) if (!note.pages.some((p) => p.id === id)) { C.synced.delete(id); gone.push(id); logs.push({ k: 'page-', p: C.pnum.get(id) || 0, pid: id }); }
  C.pnum = new Map(note.pages.map((p, i) => [p.id, i + 1]));
  logSend(note, logs);
  if (moved) { collabRemember(note, gone, back, true); collabSave(note); }
}
// ---- 받은 것 적용 ----
let collabSaveT = 0;
function collabSave(note) { clearTimeout(collabSaveT); collabSaveT = setTimeout(() => saveNote(note), 600); }
/** 받은 획·글자를 쪽에 넣음. 되돌리기 기록 속 같은 쪽에도 넣어 둠 (되돌릴 때 남의 획이 지워지지 않게) */
function applyPg(m, from) {
  const note = collabNote();
  if (!note) return;
  const i = note.pages.findIndex((p) => p.id === m.id);
  if (i < 0) return;
  const focused = document.activeElement && document.activeElement.classList.contains('tbox') ? document.activeElement.dataset.id : null;
  const patch = (pg, live) => {
    if (!pg || pg.id !== m.id) return;
    if (m.del && m.del.length) { const d = new Set(m.del); pg.strokes = pg.strokes.filter((s) => !d.has(s.id)); }
    for (const s of m.add || []) {
      if (pg.strokes.some((x) => x.id === s.id)) continue;
      if (s.dmg && s.dmg.key) { // 같은 손상을 둘이 동시에 고쳤으면 나중에 고친 것 하나만 남김 (물량이 두 번 세어지지 않게)
        const o = pg.strokes.find((x) => x.dmg && x.dmg.key === s.dmg.key);
        if (o && (o.dmg.rev > s.dmg.rev || (o.dmg.rev === s.dmg.rev && o.id > s.id))) continue;
        if (o) pg.strokes = pg.strokes.filter((x) => x !== o);
      }
      pg.strokes.push(live ? s : clone(s));
    }
    for (const t of m.tset || []) {
      if (live && t.id === focused) continue; // 내가 고치고 있는 글자 상자는 내 것이 이김
      const old = pg.texts.find((x) => x.id === t.id);
      if (old) Object.assign(old, live ? t : clone(t)); else pg.texts.push(live ? t : clone(t));
    }
    if (m.tdel && m.tdel.length) { const d = new Set(m.tdel.filter((id) => !live || id !== focused)); pg.texts = pg.texts.filter((t) => !d.has(t.id)); }
  };
  patch(note.pages[i], true);
  if (E.note === note) for (const st of [E.undo, E.redo]) for (const e of st) { patch(e.page); (e.pages || []).forEach((p) => patch(p)); }
  const sy = C.synced.get(m.id) || { s: new Set(), t: new Map() };
  for (const id of m.del || []) sy.s.delete(id);
  for (const s of m.add || []) sy.s.add(s.id);
  logSeen({ strokes: m.add || [] });
  for (const id of m.tdel || []) sy.t.delete(id);
  for (const t of note.pages[i].texts) sy.t.set(t.id, JSON.stringify(t));
  C.synced.set(m.id, sy);
  if (E.note === note && E.els[i]) {
    redrawInk(i);
    if (m.tset?.length || m.tdel?.length) {
      for (const el of E.els[i].el.querySelectorAll('.tbox')) if (el.dataset.id !== focused) el.remove();
      for (const t of note.pages[i].texts) if (t.id !== focused) addTextEl(i, t);
    }
  }
  if (E.note === note) whoFresh();
  const ph = (m.add || []).flatMap((s) => (s.dmg && s.dmg.ph) || []);
  if (ph.length) dmgAskPhotos(ph, from);
  if (!$('dmgSheet').hidden) dmgPhotos();
  if (note.collab && note.collab.old) for (const t of [...(m.tset || []), ...(m.tdel || []).map((id) => ({ id }))]) if (t.id !== focused) delete note.collab.old[t.id]; // 서로 이어져 있음
  collabRemember(note, [...(m.del || []), ...(m.tdel || [])], [...(m.add || []), ...(m.tset || [])].map((x) => x.id));
  collabSave(note);
}
function applyPages(m, from) {
  const note = collabNote();
  if (!note) return;
  const old = new Map(note.pages.map((p) => [p.id, p]));
  note.pages = m.list.map((q) => {
    const p = old.get(q.id) || { id: q.id, strokes: [], texts: [] };
    p.w = q.w; p.h = q.h; p.bg = q.bg; if (q.say != null) p.say = q.say;
    return p;
  });
  C.pagesSig = note.pages.map(pageSig).join('|');
  for (const p of note.pages) if (!C.synced.has(p.id)) C.synced.set(p.id, { s: new Set(p.strokes.map((s) => s.id)), t: new Map(p.texts.map((t) => [t.id, JSON.stringify(t)])) });
  requestBlobs(note.pages.map((p) => p.bg.blob).filter(Boolean), from);
  if (E.note === note) { const y = $('pages').scrollTop / E.scale; buildPages(); $('pages').scrollTop = y * E.scale; }
  collabRemember(note, [...old.keys()].filter((id) => !m.list.some((q) => q.id === id)), m.list.map((q) => q.id));
  collabSave(note);
}
async function requestBlobs(ids, from) {
  const need = [];
  for (const id of new Set(ids)) if (!(await dbGet('blobs', id))) need.push(id);
  if (need.length) collabSend({ t: 'need', ids: need }, from);
  return need;
}
async function sendBlobs(ids, to) {
  for (const id of ids) {
    const r = await dbGet('blobs', id);
    if (!r) { collabSend({ t: 'blob', id, none: true }, to); continue; } // 나도 없는 그림: 없다고 알려야 받는 쪽이 계속 기다리지 않음
    const u8 = new Uint8Array(await r.blob.arrayBuffer());
    collabSend({ t: 'blob', id, type: r.blob.type || 'image/jpeg', b64: bytesToBase64(u8) }, to);
  }
}
async function gotBlob(m) {
  const photo = D.ask.has(m.id);
  if (photo && m.none) { dmgGotPhoto(m.id, true); return; }
  if (m.none) toast('보낸 사람 휴대폰에도 없는 쪽 그림이 있어요 · 그 쪽은 바탕이 비어 보여요', 5000);
  else {
    const bin = atob(m.b64), u8 = new Uint8Array(bin.length);
    for (let k = 0; k < bin.length; k++) u8[k] = bin.charCodeAt(k);
    await dbPut('blobs', { id: m.id, blob: new Blob([u8], { type: m.type }) });
  }
  if (photo) { dmgGotPhoto(m.id, false); return; }
  C.wantBlobs.delete(m.id);
  if (C.pendingFull && !C.wantBlobs.size) { const f = C.pendingFull; C.pendingFull = null; await finishFull(f); return; }
  const note = collabNote();
  if (note && E.note === note) note.pages.forEach((p, i) => { if (p.bg.blob === m.id && E.els[i]?.drawn) drawPageEl(i); });
}
// ---- 노트 전체 주고받기 ----
function fullOf(note) {
  for (const p of note.pages) for (const s of p.strokes) if (!s.id) s.id = uid();
  return { t: 'full', shareId: C.shareId, del: (note.collab && note.collab.del) || [], log: note.log || [], title: note.title, kind: note.kind, tpl: note.tpl,
    pages: note.pages.map((p) => ({ ...p, bg: p.bg.loading ? { t: 'blank' } : p.bg })) };
}
async function gotFull(m) {
  if (C.has || C.pendingFull) return;
  const ids = m.pages.map((p) => p.bg.blob).filter(Boolean);
  const need = await requestBlobs(ids, C.fullFrom);
  if (need.length) { C.pendingFull = m; C.wantBlobs = new Map(need.map((id) => [id, 1])); collabUI(); return; }
  await finishFull(m);
}
async function finishFull(m) {
  if (C.has) return;
  let note = m.shareId && H.notes.find((n) => (n.collab && n.collab.shareId) === m.shareId || n.id === m.shareId), merged = false;
  C.shareId = m.shareId; // 나중에 내가 다른 사람에게 이 노트를 보낼 때도 같은 노트로 알아보게
  if (note) {
    if (E.note === note) await closeNote();
    if (!note.collab) note.collab = { shareId: m.shareId };
    const gone = collabGone(note); // 떨어져 있는 동안 내가 지운 것
    const pages = collabMerge(note, m);
    merged = true; note.pages = pages; note.title = m.title;
    note.collab.del = [...new Set([...(note.collab.del || []).filter((id) => !m.pages.some((p) => p.id === id || p.strokes.some((s) => s.id === id) || p.texts.some((t) => t.id === id))), ...(m.del || []), ...gone])];
  } else {
    note = await createNote(m.tpl || 'blank', { title: m.title, kind: m.kind === 'hwp' ? 'note' : m.kind, pages: m.pages, collab: { shareId: m.shareId } });
  }
  const had = new Set((m.log || []).map((x) => x.id)), mineLog = (note.log || []).filter((x) => !had.has(x.id));
  logMerge(note, m.log);
  if (!merged) note.collab = { shareId: m.shareId, del: m.del || [] };
  collabRemember(note);
  await saveNote(note, true);
  C.noteId = note.id; C.has = true;
  markSynced(merged ? { pages: m.pages, title: m.title } : note); // 합쳤으면 받은 것 기준으로 표시해 두고, 아래에서 내 것만 보냄
  collabSend({ t: 'hi', name: myName(), has: true });
  if (mineLog.length) collabSend({ t: 'log', list: mineLog }); // 떨어져 있던 동안의 내 기록
  if (merged) collabDiff();
  logSend(note, [{ k: 'in' }]);
  for (const q of C.queue.splice(0)) await collabHandle(q.m, q.from);
  if (!E.note || E.note.id !== note.id) { $('collabSheet').hidden = true; if (E.note) await closeNote(); openNote(note.id); }
  dmgAskPhotos(phIds(note.pages), C.fullFrom);
  toast(`"${note.title}" 노트를 함께 쓰고 있어요`);
  collabUI();
}
/** 노트 전체를 보낼 사람: 노트를 가진 사람 중 가장 먼저 들어온 사람 */
function isProvider(nth = 0) {
  if (!C.has) return false;
  const order = C.peers.map((p) => p.id);
  const holders = order.filter((id) => id === C.self || C.holders.has(id));
  return holders[nth % (holders.length || 1)] === C.self || (!holders.length && C.has) || (C.mode === 'nearbyHost');
}
function askFull() {
  if (C.has || Date.now() - C.lastJoin < 2000) return;
  C.lastJoin = Date.now();
  collabSend({ t: 'join', name: myName(), pin: C.joinPin, nth: C.nth });
  // PC 서버에 끊긴 사람의 자리가 남아 있으면 그 사람이 보낼 차례가 되어 아무도 안 보냄 → 답이 없으면 다음 사람에게
  clearTimeout(C.joinT);
  if (C.mode === 'lan' && C.nth < 12) C.joinT = setTimeout(() => { if (C.on && !C.has && !C.pendingFull) { C.nth++; askFull(); } }, 4000);
}
async function collabHandle(m, from) {
  switch (m.t) {
    case 'hi':
      if (m.has) C.holders.add(from); else C.holders.delete(from);
      if (m.ask) collabSend({ t: 'hi', name: myName(), has: C.has }, from);
      if (!C.has && m.has) askFull();
      break;
    case 'join':
      if (!isProvider(Number(m.nth) || 0)) break;
      if (C.mode === 'nearbyHost') {
        if (String(m.pin || '') !== C.pin) { collabSend({ t: 'deny', why: '방 번호(4자리)가 맞지 않아요' }, from); host.collabKick && host.collabKick(from); break; }
        host.collabAdmit && host.collabAdmit(from);
        sendRoster();
      }
      { const note = collabNote(); if (note) { collabDiff(); collabSend(fullOf(note), from); } }
      break;
    case 'deny': toast(m.why || '들어가지 못했어요', 5000); collabStop(); break;
    case 'need': sendBlobs(m.ids || [], from); break;
    case 'blob': await gotBlob(m); break;
    case 'full': C.fullFrom = from; await gotFull(m); break;
    case 'roster': C.roster = m.list; collabUI(); break;
    default:
      if (!C.has) { C.queue.push({ m, from }); break; }
      if (m.t === 'pg') applyPg(m, from);
      else if (m.t === 'pages') applyPages(m, from);
      else if (m.t === 'log') { const n = collabNote(); if (n) { logMerge(n, m.list); collabSave(n); if (!$('logSheet').hidden) logDraw(); } }
      else if (m.t === 'title') { const n = collabNote(); if (n) { n.title = m.v; C.title = m.v; if (E.note === n) $('noteTitle').value = m.v; collabSave(n); } }
  }
}
function sendRoster() {
  if (C.mode !== 'nearbyHost') return;
  collabSend({ t: 'roster', list: C.peers.map((p) => p.name) });
}
// ---- 시작·끝 ----
async function ensureName() {
  let n = myName();
  if (n) return n;
  n = await ask({ title: '함께 쓸 때 다른 사람에게 보일 내 이름 (예: 김반장)', value: '' });
  if (!n || !n.trim()) return null;
  n = n.trim().slice(0, 20);
  try { localStorage.setItem('moa.myName', n); } catch { /* 무시 */ }
  return n;
}
function collabReset() {
  Object.assign(C, { on: false, mode: '', state: '', self: '', hub: '', peers: [], roster: null, noteId: null, shareId: null, has: false,
    pin: '', room: '', synced: new Map(), pagesSig: '', title: '', queue: [], wantBlobs: new Map(), pendingFull: null, joinPin: '' });
  clearTimeout(C.joinT); C.nth = 0; C.lastJoin = 0;
  C.holders = new Set(); D.ask.clear();
}
function collabStop() {
  if (host && host.collabStop) host.collabStop();
  const was = C.on;
  collabReset();
  document.body.classList.remove('collabOn');
  if (was) toast('함께 쓰기를 끝냈어요 · 노트는 내 기기에 그대로 남아요');
  collabUI();
}
const rnd = (n) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b % 10).join('');
async function collabOpen(mode) {
  const note = E.note;
  if (!note) return;
  const name = await ensureName(); if (!name) return;
  await flushSave();
  collabReset();
  C.noteId = note.id; C.shareId = (note.collab && note.collab.shareId) || note.id; C.has = true;
  collabRemember(note, collabGone(note)); saveNote(note);
  markSynced(note);
  C.on = true; C.mode = mode;
  logSend(note, [{ k: 'open' }], false); // 들어오는 사람에게는 노트와 함께 감
  if (mode === 'nearbyHost') {
    C.pin = rnd(4);
    host.collabNearbyHost(name, `${name} · ${note.title || '노트'}`.slice(0, 60));
  } else {
    const addr = $('collabAddr').value.trim();
    if (!addr) { toast('PC 서버 주소를 넣어 주세요 (서버 창에 나온 주소)'); C.on = false; return; }
    try { localStorage.setItem('moa.collabAddr', addr); } catch { /* 무시 */ }
    C.addr = addr; C.room = rnd(6);
    host.collabLan(addr, C.room, name);
  }
  document.body.classList.add('collabOn');
  collabUI();
}
async function copyText(v) {
  try { await navigator.clipboard.writeText(v); return; } catch { /* 아래 방법으로 */ }
  const t = document.createElement('textarea');
  t.value = v; t.style.cssText = 'position:fixed;opacity:0'; document.body.appendChild(t); t.select();
  const ok = document.execCommand('copy'); t.remove();
  if (!ok) throw new Error('copy');
}
/** 받은 초대 글을 통째로 붙여 넣으면 주소와 방 번호로 나눔 */
function collabPaste(el) {
  const m = /([\w.-]+:\d{2,5}(?:#[0-9A-Za-z-]+)?)[\s\S]*?방 번호\D*(\d{6})/.exec(el.value);
  if (m) { el.value = m[1]; C.roomIn = m[2]; if ($('collabRoom')) $('collabRoom').value = m[2]; }
}
document.addEventListener('input', (e) => { 
  if (e.target.id === 'collabRoom') C.roomIn = e.target.value;
  if (e.target.id !== 'collabAddr') return;
  collabPaste(e.target);
  try { localStorage.setItem('moa.collabAddr', e.target.value.trim()); } catch { /* 무시 */ }
});
async function collabJoinLan() {
  const name = await ensureName(); if (!name) return;
  const addr = $('collabAddr').value.trim(), room = $('collabRoom').value.trim();
  if (!addr || !/^\d{6}$/.test(room)) { toast('PC 서버 주소와 방 번호(6자리)를 넣어 주세요'); return; }
  try { localStorage.setItem('moa.collabAddr', addr); } catch { /* 무시 */ }
  collabReset();
  C.on = true; C.mode = 'lan'; C.addr = addr; C.room = room;
  host.collabLan(addr, room, name);
  document.body.classList.add('collabOn');
  collabUI();
}
async function collabFind() {
  const name = await ensureName(); if (!name) return;
  collabReset();
  C.mode = 'find'; C.found = [];
  host.collabNearbyFind(name);
  collabUI();
}
async function collabJoinNearby(ep) {
  const pin = await ask({ title: '방을 연 사람 화면에 보이는 방 번호 4자리를 넣어 주세요' });
  if (!pin) return;
  collabReset();
  C.on = true; C.mode = 'nearbyGuest'; C.joinPin = pin.trim();
  host.collabNearbyJoin(ep, myName());
  document.body.classList.add('collabOn');
  collabUI();
}
// ---- 앱(안드로이드)에서 오는 알림 ----
async function collabEvent(type, json) {
  const d = json ? JSON.parse(json) : {};
  if (type === 'state') {
    C.state = d.state;
    if (d.state === 'closed' || d.state === 'error') {
      if (d.msg) toast(d.msg, 6000);
      if (C.on || C.mode === 'find') { const keep = C.mode === 'find' && d.state !== 'error'; if (!keep) { collabReset(); document.body.classList.remove('collabOn'); } }
    }
    if (d.state === 'connected' && !C.has) { collabSend({ t: 'hi', name: myName(), has: false, ask: true }); askFull(); }
    collabUI();
  } else if (type === 'found') {
    C.found = d.list || []; collabUI();
  } else if (type === 'peers') {
    const before = new Set(C.peers.map((p) => p.id));
    C.self = d.self || C.self; C.hub = d.hub || ''; C.peers = d.list || [];
    for (const id of [...C.holders]) if (!C.peers.some((p) => p.id === id)) C.holders.delete(id);
    const fresh = C.peers.some((p) => !before.has(p.id) && p.id !== C.self);
    if (C.state !== 'connected' && C.peers.length) C.state = 'connected';
    if (fresh || !before.size) collabSend({ t: 'hi', name: myName(), has: C.has, ask: true });
    if (!C.has) askFull();
    sendRoster();
    collabUI();
  } else if (type === 'msg') {
    try {
      const res = await fetch(`/__collab__/${d.id}`, { cache: 'no-store' });
      const m = JSON.parse(await res.text());
      await collabHandle(m, d.from);
    } catch (e) { console.warn('collab msg', e); }
  }
}
// ---- 화면 ----
function collabUI() {
  const box = $('collabBox');
  if (!box) return;
  const btn = $('collabBtn');
  if (btn) { btn.hidden = !C.on; btn.textContent = `👥 ${Math.max(1, (C.roster || C.peers).length)}`; }
  if ($('collabSheet').hidden) return;
  const addr = (() => { try { return localStorage.getItem('moa.collabAddr') || ''; } catch { return ''; } })();
  const names = (C.roster || C.peers.map((p) => p.name + (p.id === C.self ? ' (나)' : ''))).filter(Boolean);
  let h = '<div class="title">👥 현장에서 함께 쓰기 <span class="muted small">(최대 4명)</span></div>';
  if (!host || !host.collabSend) h += '<p class="muted">함께 쓰기는 모아노트 앱에서만 돼요.</p>';
  else if (C.on) {
    const how = C.mode === 'lan' ? `💻 PC 서버 ${esc(C.addr)}` : '📡 근처 휴대폰끼리 직접';
    h += `<p>${how} · <b>${C.state === 'connected' || C.peers.length ? '연결됨' : C.mode === 'nearbyHost' ? '방 열림 · 들어오기를 기다리는 중' : '연결하는 중…'}</b></p>`;
    if (C.mode === 'nearbyHost') h += `<div class="pin">방 번호 <b>${C.pin}</b></div><p class="muted small">함께 쓸 사람: 모아노트 ＋ → 👥 함께 쓰기 → 방에 들어가기 → 근처 방 찾기 → 이 방을 누르고 위 번호를 넣어요</p>`;
    if (C.mode === 'lan') h += `<div class="pin">방 번호 <b>${C.room}</b></div><p class="muted small">함께 쓸 사람: ${C.addr.includes('#') ? '' : '같은 와이파이에서 '}모아노트 ＋ → 👥 함께 쓰기 → 방에 들어가기 → PC 서버 에 주소 <b style="word-break:break-all">${esc(C.addr)}</b> 와 위 방 번호를 넣어요</p><button data-c="invite" class="wide">📋 주소와 방 번호 복사 (문자·카톡으로 보내기)</button>`;
    const empty = !C.has && C.mode === 'lan' && C.state === 'connected' && C.peers.length <= 1;
    if (empty) h += '<p class="warn"><b>이 방에는 아직 아무도 없어요.</b><br>위 방 번호가 방을 연 사람 화면의 번호와 같은지 확인해 주세요. 방을 연 사람이 나갔다면 다시 열고 새 번호를 받아야 해요.</p>';
    else if (!C.has) h += `<p class="muted">${C.pendingFull ? `쪽 그림 받는 중… (남은 ${C.wantBlobs.size}장)` : '노트를 받는 중…'}</p>`;
    h += `<div class="title sub">지금 함께 쓰는 사람: 총 ${names.length}명 <span class="muted small">(최대 4명)</span></div><div class="peers">${names.map((n) => `<span>${esc(n)}</span>`).join('') || '<span class="muted">아직 없어요</span>'}</div>`;
    h += '<p class="muted small">펜을 떼면 다른 사람 화면에도 바로 나타나요. 글자 상자는 쓰는 대로 보여요.</p>';
    h += '<button data-c="stop" class="wide danger">함께 쓰기 끝내기</button>';
  } else if (C.mode === 'find') {
    h += '<div class="title sub">📡 근처에 열린 방</div>';
    h += C.found.length ? C.found.map((f) => `<button data-c="joinEp" data-ep="${esc(f.id)}" class="wide">${esc(f.name)}</button>`).join('') : '<p class="muted">찾는 중… 방을 연 휴대폰이 가까이(10m 안) 있어야 해요. 블루투스·와이파이·위치를 켜 주세요</p>';
    h += '<button data-c="stopFind" class="wide ghost">찾기 그만</button>';
  } else {
    const tab = (v, label, sub) => `<button data-c="view" data-v="${v}" class="${C.view === v ? 'on' : ''}" aria-pressed="${C.view === v}"><b>${label}</b><span>${sub}</span></button>`;
    h += `<div class="cv">${tab('new', '🚪 방 새로 열기', '내 노트를 함께 쓰기')}${tab('join', '🙋 방에 들어가기', '다른 사람이 연 방')}</div>`;
    const addrBox = `<input id="collabAddr" placeholder="PC 서버 주소 (서버 창에 나온 한 줄)" value="${esc(addr)}" inputmode="url" autocomplete="off">`;
    const addrHelp = '<p class="muted small">PC 에서 moanote-server 를 켜면 창에 주소가 나와요.<br>· 같은 와이파이: <b>192.168…:8765</b><br>· 휴대폰 인터넷(LTE·5G): <b># 뒤 접속 암호까지</b> 한 줄 전부. 내용은 암호화돼요<br>PC 는 전달만 하고 저장하지 않아요</p>';
    const pick = C.from === 'editor' && E.note ? E.note : H.notes.find((n) => n.id === C.pick);
    if (C.view === 'new' && !pick) {
      const list = [...H.notes].sort((a, b) => (b.modified || 0) - (a.modified || 0));
      h += '<div class="title sub">함께 쓸 노트를 고르세요</div><button data-c="pickNew" class="wide">＋ 빈 노트로 시작</button>';
      h += `<div class="pickList">${list.map((n) => `<button data-c="pick" data-id="${esc(n.id)}" class="wide">${esc((n.title || '제목 없음') + extOf(n))}</button>`).join('')}</div>`;
    } else if (C.view === 'new') {
      h += `<div class="picked">📄 <b>${esc((pick.title || '제목 없음') + extOf(pick))}</b>${C.from === 'editor' ? '' : ' <button data-c="unpick" class="link">다른 노트</button>'}</div>`;
      h += `<div class="title sub">💻 PC 서버로 (멀리 있어도 돼요)</div>${addrBox}<button data-c="openLan" class="wide main">방 열기 → 방 번호 받기</button>`;
      h += '<p class="muted small">방 번호는 방을 열면 이 화면에 나와요. 그 번호를 함께 쓸 사람에게 알려 주세요</p>' + addrHelp;
      if (host.collabNearbyHost) h += '<div class="title sub">📡 근처 휴대폰끼리 (PC·인터넷 없이)</div><button data-c="openNearby" class="wide">근처 방 열기</button>'
        + '<p class="muted small">블루투스·와이파이 직접 연결로 (10m 안팎). 내 휴대폰이 방이 돼요</p>';
    } else if (C.view === 'join') {
      h += `<div class="title sub">💻 PC 서버 방</div>${addrBox}<input id="collabRoom" placeholder="방 번호 6자리 (연 사람에게 받기)" value="${esc(C.roomIn)}" inputmode="numeric" maxlength="6" autocomplete="off"><button data-c="joinLan" class="wide main">방에 들어가기</button>`;
      h += '<p class="muted small">받은 글이 있으면 주소 칸에 통째로 붙여 넣으세요. 방 번호까지 채워져요</p>' + addrHelp;
      if (host.collabNearbyFind) h += '<div class="title sub">📡 근처 방</div><button data-c="find" class="wide">근처 방 찾기</button>';
    }
    h += `<p class="muted small">내 이름: ${esc(myName() || '(처음 들어갈 때 물어봐요)')} <button data-c="rename" class="link">바꾸기</button></p>`;
  }
  h += '<button data-c="close" class="wide ghost">닫기</button>';
  box.innerHTML = h;
}
function openCollab(from) { C.from = from; C.view = from === 'editor' ? 'new' : ''; C.pick = ''; $('collabSheet').hidden = false; collabUI(); }
onTap($('collabSheet'), async (e) => {
  const sheet = $('collabSheet'), b = e.target.closest('button');
  if (e.target === sheet || (b && b.dataset.c === 'close')) { sheet.hidden = true; return; }
  if (!b) return;
  switch (b.dataset.c) {
    case 'view': C.view = b.dataset.v; C.pick = ''; collabUI(); break;
    case 'pick': C.pick = b.dataset.id; collabUI(); sheet.scrollTop = 0; break;
    case 'unpick': C.pick = ''; collabUI(); break;
    case 'pickNew': { const n = await createNote('blank', {}); renderGrid(); C.pick = n.id; collabUI(); break; }
    case 'openNearby': case 'openLan': {
      const lan = b.dataset.c === 'openLan';
      if (lan && !$('collabAddr').value.trim()) { toast('PC 서버 주소를 넣어 주세요 (서버 창에 나온 주소)'); break; }
      if (C.from !== 'editor' || !E.note) { if (!C.pick) break; await openNote(C.pick); C.from = 'editor'; }
      collabOpen(lan ? 'lan' : 'nearbyHost');
      break;
    }
    case 'joinLan': collabJoinLan(); break;
    case 'find': collabFind(); break;
    case 'invite': {
      const v = `모아노트 함께 쓰기\n주소: ${C.addr}\n방 번호: ${C.room}`;
      try { await copyText(v); toast('복사했어요. 함께 쓸 사람에게만 보내 주세요'); } catch { await ask({ title: '길게 눌러 복사하세요', value: v.replace(/\n/g, ' ') }); }
      break;
    }
    case 'stopFind': if (host.collabStop) host.collabStop(); collabReset(); collabUI(); break;
    case 'joinEp': collabJoinNearby(b.dataset.ep); break;
    case 'stop': if (await ask({ title: '함께 쓰기를 끝낼까요? 노트는 내 기기에 남아요', confirm: true })) collabStop(); break;
    case 'rename': { const n = await ask({ title: '함께 쓸 때 보일 내 이름', value: myName() }); if (n && n.trim()) { try { localStorage.setItem('moa.myName', n.trim().slice(0, 20)); } catch { /* 무시 */ } collabUI(); } break; }
    default: break;
  }
});
onTap($('collabBtn'), () => openCollab('editor'));

window.moaApp = {
  /** 앱이 파일을 고르자마자 부름: 다 읽을 때까지 "읽는 중" (null 이면 끔) */
  hostReading(name) { if (name === null) busy(false); else busy(true, `${name || '파일'} 읽는 중…`); },
  /** 함께 쓰기: 앱(근처 연결·PC 서버)이 알려 주는 상태·사람·받은 내용 */
  collab: { ev: (type, json) => collabEvent(type, json) },
  /** PC 프로그램: 창에 끌어다 놓은 파일들 */
  async importFiles(files) { if (E.note) await closeNote(); await importAll(files); },
  /** 앱이 고른(또는 다른 앱에서 받은) 파일을 /__doc__/current 로 넣어 두고 부름 */
  async importFromHost(name, mime) {
    let note = null;
    try {
      const res = await fetch('/__doc__/current', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (HW.link) { // "원본 HWP 연결" 로 고른 파일: 새 노트를 만들지 않고 지금 노트에 붙임
        const n = HW.link; HW.link = null;
        await linkOrig(n, new Uint8Array(await res.arrayBuffer()), name, mime);
        return;
      }
      if (E.note) await closeNote();
      note = await importBytes(new Uint8Array(await res.arrayBuffer()), name, mime);
    } catch (e) {
      toast(`파일을 읽지 못했어요: ${String(e.message || e)}`, 4000);
    } finally {
      if (!IMPORT.note) busy(false);
      if (host && host.importFinished) host.importFinished();
    }
    if (note) { renderGrid(); openNote(note.id); }
  },
  onSaved(ok, nameOrMsg) {
    savingPdf = false;
    if (ok) toast(`저장했어요: ${nameOrMsg}`);
    else if (nameOrMsg) toast(`저장하지 못했어요: ${nameOrMsg}`, 4000);
  },
  /** 안드로이드 TTS 가 한 덩어리를 다 읽었을 때 / 못 읽었을 때 */
  onSpeakDone(token) { const r = RD.waits.get(token); if (r) { RD.waits.delete(token); r(true); } },
  onSpeakError(token, msg) {
    const r = RD.waits.get(token); if (r) { RD.waits.delete(token); r(false); }
    readerStop();
    toast(msg || '소리로 읽지 못했어요. 설정 → 일반 → 글자 읽어주기(TTS)에서 한국어 음성을 받아 주세요', 6000);
  },
  /** 뒤로가기: 열린 창 → 편집 화면 → 앱 닫기 */
  handleBack() {
    if (!$('phView').hidden) { $('phView').hidden = true; return; }
    if (HW.frame) { const app = HW.frame.contentWindow.hwpApp; if (app && app.ready) app.handleBack(); else closeHwpEditor(); return; }
    if (!$('readBar').hidden) { readerClose(); return; }
    for (const id of ['askSheet', 'dmgSheet', 'dmgListSheet', 'logSheet', 'saveAsSheet', 'collabSheet', 'noteMenu', 'newSheet', 'infoSheet']) if (!$(id).hidden) { if (id === 'askSheet') $(id).click(); else $(id).hidden = true; return; }
    if (E.note) { closeNote(); return; }
    if (H.query) { $('search').value = ''; H.query = ''; renderGrid(); return; }
    if (host) host.exit();
  },
};
window.addEventListener('beforeunload', () => { if (E.note && E.saveTimer) saveNote(E.note); });
document.addEventListener('visibilitychange', () => { if (document.hidden && E.note) flushSave(); });

// ---------- 시작 ----------
(async () => {
  try { await loadHome(); } catch (e) { toast(`노트를 불러오지 못했어요: ${String(e.message || e)}`, 6000); }
  window.moaApp.ready = true;
  if (host && host.onReady) host.onReady();
  // 첫 PDF 를 빨리 열도록, 앱이 한가할 때 PDF 엔진을 미리 띄워 둠
  setTimeout(() => loadPdfJs().catch(() => { /* 나중에 다시 */ }), 1200);
})();
