// 캐드 도면(DXF) → 쪽 그림. 외부 라이브러리 없이 직접 읽고 그림.
// - 모형 공간(Model)의 선·폴리선·원·호·타원·스플라인·글자·여러 줄 글자·블록(INSERT)·치수·해치·솔리드를 그림
// - 색: 도면층(LAYER) 색과 AutoCAD 색 번호(ACI)·트루컬러. 흰 종이에 안 보이는 아주 밝은 색(노랑 등)은 조금 진하게
// - 글자: UTF-8(2007 이후) 또는 한글 CP949(예전 파일), \U+XXXX·\M+ 코드
// - DWG 는 형식이 공개되지 않아 여기서는 못 읽음 → 앱이 "DXF 로 저장해서 가져오세요" 라고 알려 줌

// ---------- 글자 인코딩 ----------
function decodeDxf(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { /* 예전 한글 파일 */ }
  try { return new TextDecoder('euc-kr').decode(bytes); } catch { return new TextDecoder('latin1').decode(bytes); }
}
const MIF = { 1: 'shift_jis', 2: 'big5', 3: 'euc-kr', 4: 'euc-kr', 5: 'gbk' };
function unescapeText(s) {
  return s
    .replace(/\\U\+([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\M\+([1-5])([0-9a-fA-F]{4})/g, (_, n, h) => {
      try { return new TextDecoder(MIF[n]).decode(new Uint8Array([parseInt(h.slice(0, 2), 16), parseInt(h.slice(2), 16)])); } catch { return '?'; }
    })
    .replace(/%%[cC]/g, 'Ø').replace(/%%[dD]/g, '°').replace(/%%[pP]/g, '±').replace(/%%[uUoOkK]/g, '')
    .replace(/%%(\d{3})/g, (_, d) => String.fromCharCode(+d));
}
/** MTEXT 서식 코드를 걷어내고 줄 목록으로 */
function mtextLines(s) {
  s = unescapeText(s)
    .replace(/\\[Pp]/g, '\n').replace(/\\~/g, ' ')
    .replace(/\\S([^;]*?)[#^/]([^;]*?);/g, '$1/$2')            // 쌓기(분수)
    .replace(/\\[ACcFfHhQqTtWwp][^;\\]*;/g, '')                  // \H2.5; \fArial|b0; \C1; 등
    .replace(/\\[LlOoKkNX]/g, '')
    .replace(/\\\\/g, '\u0001').replace(/\\\{/g, '\u0002').replace(/\\\}/g, '\u0003')
    .replace(/[{}]/g, '')
    .replace(/\u0001/g, '\\').replace(/\u0002/g, '{').replace(/\u0003/g, '}');
  return s.split('\n');
}

// ---------- 그룹 코드 읽기 ----------
function pairs(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const out = [];
  for (let i = 0; i + 1 < lines.length; i += 2) {
    const c = parseInt(lines[i].trim(), 10);
    if (Number.isNaN(c)) { i -= 1; continue; } // 줄이 어긋난 파일: 한 줄 밀어서 다시 맞춤
    out.push([c, lines[i + 1]]);
  }
  return out;
}

/** 엔티티 하나 = { type, codes: [[c, v]…] } 로 나눔 */
function parse(text) {
  const P = pairs(text);
  const doc = { header: {}, layers: {}, ltypes: {}, blocks: {}, entities: [] };
  let i = 0;
  const readEnt = () => { // P[i] 는 [0, TYPE]
    const type = P[i][1].trim();
    const codes = [];
    i++;
    while (i < P.length && P[i][0] !== 0) { codes.push(P[i]); i++; }
    return { type, codes };
  };
  while (i < P.length) {
    if (P[i][0] === 0 && P[i][1].trim() === 'SECTION') {
      i++;
      const name = P[i] && P[i][0] === 2 ? P[i][1].trim() : '';
      i++;
      if (name === 'HEADER') {
        let key = null;
        while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
          const [c, v] = P[i];
          if (c === 9) key = v.trim(); else if (key) (doc.header[key] ||= {})[c] = v.trim();
          i++;
        }
      } else if (name === 'TABLES') {
        while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
          if (P[i][0] === 0 && (P[i][1].trim() === 'LAYER' || P[i][1].trim() === 'LTYPE')) {
            const e = readEnt(), g = group(e.codes);
            const nm = (g[2] || [''])[0];
            if (e.type === 'LAYER') doc.layers[nm.toUpperCase()] = { color: +(g[62] || [7])[0], flags: +(g[70] || [0])[0], ltype: (g[6] || [''])[0], lw: +(g[370] || [-3])[0], rgb: g[420] ? +g[420][0] : null, plot: (g[290] || ['1'])[0].trim() !== '0' };
            else doc.ltypes[nm.toUpperCase()] = { dash: (g[49] || []).map(Number) };
          } else i++;
        }
      } else if (name === 'BLOCKS') {
        let cur = null;
        while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
          if (P[i][0] !== 0) { i++; continue; }
          const e = readEnt();
          if (e.type === 'BLOCK') { const g = group(e.codes); cur = { name: (g[2] || [''])[0], bx: +(g[10] || [0])[0], by: +(g[20] || [0])[0], ents: [] }; doc.blocks[cur.name.toUpperCase()] = cur; }
          else if (e.type === 'ENDBLK') cur = null;
          else if (cur) cur.ents.push(e);
        }
      } else if (name === 'ENTITIES') {
        while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) {
          if (P[i][0] !== 0) { i++; continue; }
          doc.entities.push(readEnt());
        }
      } else {
        while (i < P.length && !(P[i][0] === 0 && P[i][1].trim() === 'ENDSEC')) i++;
      }
    }
    i++;
  }
  return doc;
}
function group(codes) { const g = {}; for (const [c, v] of codes) (g[c] ||= []).push(v); return g; }
const num = (g, c, d = 0) => (g[c] ? parseFloat(g[c][0]) : d);

// ---------- 색 ----------
const ACI = (() => {
  const t = new Array(256).fill('#000000');
  const base = ['#000000', '#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff', '#ffffff', '#808080', '#c0c0c0'];
  base.forEach((c, k) => { t[k] = c; });
  const vals = [1, 0.8, 0.6, 0.5, 0.3];
  for (let k = 10; k < 250; k++) {
    const h = Math.floor((k - 10) / 10) * 15, j = (k - 10) % 10, v = vals[j >> 1], s = j % 2 ? 0.5 : 1;
    const f = (n) => { const kk = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(kk, 4 - kk, 1)); };
    const to = (x) => Math.round(x * 255).toString(16).padStart(2, '0');
    t[k] = `#${to(f(5))}${to(f(3))}${to(f(1))}`;
  }
  [0.2, 0.31, 0.43, 0.54, 0.66, 0.8].forEach((v, k) => { const x = Math.round(v * 255).toString(16).padStart(2, '0'); t[250 + k] = `#${x}${x}${x}`; });
  return t;
})();
/** 흰 종이에서 보이게: 흰색(7)은 검정, 아주 밝은 색은 어둡게 */
function paperColor(hex, aci) {
  if (aci === 7 || aci === 255) return '#111111';
  const r = parseInt(hex.slice(1, 3), 16), g = parseInt(hex.slice(3, 5), 16), b = parseInt(hex.slice(5, 7), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  if (lum <= 0.5) return hex; // 흰 종이에서 흐린 밝은 색(노랑·하늘색 등)은 진하게
  const k = 0.5 / lum, h2 = (x) => Math.round(x * k).toString(16).padStart(2, '0');
  return `#${h2(r)}${h2(g)}${h2(b)}`;
}
const rgbHex = (n) => `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;

// ---------- 변환 행렬 [a b c d e f]: x' = a x + c y + e, y' = b x + d y + f ----------
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const ap = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];
const ID = [1, 0, 0, 1, 0, 0];

// ---------- 도형 만들기 (세계 좌표의 선·채움·글자 목록) ----------
function arcPts(cx, cy, r, a0, a1, ccw = true) { // 라디안
  if (!ccw) [a0, a1] = [a1, a0];
  while (a1 <= a0) a1 += Math.PI * 2;
  const n = Math.max(8, Math.min(180, Math.ceil((a1 - a0) / (Math.PI / 36)) + 1));
  const out = [];
  for (let k = 0; k <= n; k++) { const a = a0 + (a1 - a0) * k / n; out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return ccw ? out : out.reverse();
}
function ellPts(cx, cy, mx, my, ratio, t0, t1, ccw = true) {
  if (!ccw) [t0, t1] = [t1, t0];
  while (t1 <= t0) t1 += Math.PI * 2;
  const nx = -my * ratio, ny = mx * ratio;
  const n = Math.max(12, Math.min(180, Math.ceil((t1 - t0) / (Math.PI / 36)) + 1));
  const out = [];
  for (let k = 0; k <= n; k++) { const t = t0 + (t1 - t0) * k / n, c = Math.cos(t), s = Math.sin(t); out.push([cx + mx * c + nx * s, cy + my * c + ny * s]); }
  return out;
}
function bulgePts(p0, p1, b) {
  if (!b) return [p1];
  const th = 4 * Math.atan(b), dx = p1[0] - p0[0], dy = p1[1] - p0[1], L = Math.hypot(dx, dy);
  if (L < 1e-12) return [p1];
  const r = L / (2 * Math.sin(th / 2)), mx = (p0[0] + p1[0]) / 2, my = (p0[1] + p1[1]) / 2;
  const h = r * Math.cos(th / 2), cx = mx - h * dy / L, cy = my + h * dx / L;
  const a0 = Math.atan2(p0[1] - cy, p0[0] - cx);
  const n = Math.max(4, Math.min(90, Math.ceil(Math.abs(th) / (Math.PI / 36))));
  const out = [];
  for (let k = 1; k <= n; k++) { const a = a0 + th * k / n; out.push([cx + Math.abs(r) * Math.cos(a), cy + Math.abs(r) * Math.sin(a)]); }
  out[out.length - 1] = p1;
  return out;
}
function splinePts(deg, knots, ctrl, w) {
  const n = ctrl.length;
  if (n < 2) return ctrl;
  if (!knots || knots.length !== n + deg + 1) return ctrl; // 매듭이 이상하면 조정점을 이어 그림
  const lo = knots[deg], hi = knots[n], out = [], S = Math.min(400, n * 12);
  for (let s = 0; s <= S; s++) {
    let t = lo + (hi - lo) * s / S;
    if (t >= hi) t = hi - 1e-10;
    let k = deg; while (k < n - 1 && knots[k + 1] <= t) k++;
    const d = []; // de Boor (유리식: 무게를 곱해 계산)
    for (let j = 0; j <= deg; j++) { const p = ctrl[k - deg + j], ww = w ? w[k - deg + j] || 1 : 1; d.push([p[0] * ww, p[1] * ww, ww]); }
    for (let r = 1; r <= deg; r++) for (let j = deg; j >= r; j--) {
      const i = k - deg + j, den = knots[i + deg - r + 1] - knots[i], a = den ? (t - knots[i]) / den : 0;
      d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1], (1 - a) * d[j - 1][2] + a * d[j][2]];
    }
    out.push([d[deg][0] / d[deg][2], d[deg][1] / d[deg][2]]);
  }
  return out;
}

/** 맞춤점만 있는 스플라인: 점들을 지나는 부드러운 곡선(캣멀-롬) */
function smooth(p) {
  if (p.length < 3) return p;
  const out = [p[0]];
  for (let i = 0; i < p.length - 1; i++) {
    const a = p[i - 1] || p[i], b = p[i], c = p[i + 1], d = p[i + 2] || c;
    for (let k = 1; k <= 12; k++) {
      const t = k / 12, t2 = t * t, t3 = t2 * t;
      out.push([0, 1].map((j) => 0.5 * (2 * b[j] + (-a[j] + c[j]) * t + (2 * a[j] - 5 * b[j] + 4 * c[j] - d[j]) * t2 + (-a[j] + 3 * b[j] - 3 * c[j] + d[j]) * t3)));
    }
  }
  return out;
}
// 입체라서 그리지 못하는 것 (덩어리·곡면·그물). 내용이 비공개 형식이거나 평면 그림으로 옮길 수 없음
const SOLID3D = /^(3DSOLID|BODY|MESH|SURFACE|(EXTRUDED|LOFTED|REVOLVED|SWEPT|PLANE|NURB)SURFACE)$/;
/** solid.hidden: 빠진 입체 수, solid.flat: 위에서 본 모양으로 납작하게 그린 입체 수 */
function build(doc, solid = { hidden: 0, flat: 0 }) {
  const prims = [];
  // 기울어진 선·면인지 (높이 차이가 길이의 1% 를 넘음). 평면 도면에 섞인 아주 작은 높이 값은 세지 않음
  const tilted = (ps) => ps.some((q) => { const [a] = ps, dz = Math.abs(q[2] - a[2]); return dz > 1e-9 && dz > 0.01 * Math.hypot(q[0] - a[0], q[1] - a[1], dz); });
  const pts3 = (g, n) => Array.from({ length: n }, (_, k) => [num(g, 10 + k), num(g, 20 + k), num(g, 30 + k)]);
  const ltscale = parseFloat((doc.header.$LTSCALE || {})[40] || '1') || 1;
  const layerOf = (name) => doc.layers[(name || '0').toUpperCase()];
  // 색 정하기: 엔티티 → BYLAYER(256) → BYBLOCK(0)
  function style(g, ctx) {
    let layer = (g[8] || ['0'])[0];
    if (layer === '0' && ctx.layer) layer = ctx.layer;
    const L = layerOf(layer);
    if (L && (L.color < 0 || (L.flags & 1) || !L.plot)) return null; // 꺼진·얼린 도면층은 그리지 않음
    let aci = g[62] ? +g[62][0] : 256, rgb = g[420] ? rgbHex(+g[420][0]) : null;
    if (!rgb && aci === 0) { aci = ctx.aci; rgb = ctx.rgb; }
    if (!rgb && aci === 256) { aci = L ? Math.abs(L.color) : 7; rgb = L && L.rgb != null ? rgbHex(L.rgb) : null; }
    const color = rgb ? paperColor(rgb, -1) : paperColor(ACI[Math.max(0, Math.min(255, aci))] || '#000000', aci);
    let lw = g[370] ? +g[370][0] : -1;
    if (lw === -2) lw = ctx.lw; if (lw < 0) lw = L && L.lw >= 0 ? L.lw : 25;
    let lt = (g[6] || [''])[0].toUpperCase();
    if (!lt || lt === 'BYLAYER') lt = (L && L.ltype || '').toUpperCase(); else if (lt === 'BYBLOCK') lt = ctx.lt || '';
    const pat = doc.ltypes[lt];
    const dash = pat && pat.dash.length > 1 && pat.dash.some((v) => v < 0) ? pat.dash.map((v) => Math.abs(v) * ltscale * num(g, 48, 1)) : null;
    return { color, lw, layer, aci, rgb, lt, dash };
  }
  function ocs(g) { return num(g, 230, 1) < 0 ? [-1, 0, 0, 1, 0, 0] : ID; } // 뒤집힌 돌출 방향(Z=-1): x 를 뒤집음
  const line = (pts, st, m, closed = false) => { if (pts.length > 1) prims.push({ k: 'l', pts: pts.map((p) => ap(m, p[0], p[1])), closed, c: st.color, lw: st.lw, dash: st.dash, ds: Math.hypot(m[0], m[1]) }); };
  const fill = (rings, st, m, alpha = 1) => { const r = rings.filter((x) => x.length > 2).map((x) => x.map((p) => ap(m, p[0], p[1]))); if (r.length) prims.push({ k: 'f', rings: r, c: st.color, a: alpha }); };
  const text = (x, y, h, rot, lines, st, m, ax = 0, ay = 0, wf = 1) => {
    const [X, Y] = ap(m, x, y), [ux, uy] = [m[0] * Math.cos(rot) + m[2] * Math.sin(rot), m[1] * Math.cos(rot) + m[3] * Math.sin(rot)];
    const sc = Math.hypot(m[2], m[3]);
    if (!(h * sc > 0)) return;
    prims.push({ k: 't', x: X, y: Y, h: h * sc, rot: Math.atan2(uy, ux), lines, c: st.color, ax, ay, wf, mir: m[0] * m[3] - m[1] * m[2] < 0 });
  };

  function ents(list, m, ctx, depth) {
    for (let i = 0; i < list.length; i++) {
      const e = list[i], g = group(e.codes);
      if (num(g, 67) === 1 && depth === 0) continue; // 배치(종이) 공간은 빼고 모형 공간만
      if (num(g, 60) === 1) continue;                // 보이지 않게 된 엔티티
      if (e.type === 'POLYLINE') { // 다음 VERTEX…SEQEND 를 모음
        const verts = [];
        while (i + 1 < list.length && list[i + 1].type === 'VERTEX') { i++; verts.push(group(list[i].codes)); }
        if (i + 1 < list.length && list[i + 1].type === 'SEQEND') i++;
        const st = style(g, ctx); if (!st) continue;
        const fl = num(g, 70);
        if (fl & 16 || fl & 64) { solid.hidden++; continue; } // 3D 메시·다면 메시는 건너뜀
        if (fl & 8 && tilted(verts.map((v) => pts3(v, 1)[0]))) solid.flat++;
        const vs = verts.filter((v) => !(num(v, 70) & 16)).map((v) => [num(v, 10), num(v, 20), num(v, 42)]);
        drawPoly(vs, !!(fl & 1), st, fl & 8 ? m : mul(m, ocs(g)));
        continue;
      }
      if (e.type === 'INSERT') {
        const attribs = [];
        if (num(g, 66) === 1) {
          while (i + 1 < list.length && list[i + 1].type === 'ATTRIB') { i++; attribs.push(list[i]); }
          if (i + 1 < list.length && list[i + 1].type === 'SEQEND') i++;
        }
        const st = style(g, ctx); if (!st) continue;
        const b = doc.blocks[(g[2] || [''])[0].toUpperCase()];
        if (b && depth < 12) {
          const sx = num(g, 41, 1), sy = num(g, 42, 1), rot = num(g, 50) * Math.PI / 180;
          const cols = Math.max(1, num(g, 70, 1)), rows = Math.max(1, num(g, 71, 1)), dc = num(g, 44), dr = num(g, 45);
          const c = Math.cos(rot), s = Math.sin(rot), base = mul(m, ocs(g));
          for (let r = 0; r < Math.min(rows, 100); r++) for (let k = 0; k < Math.min(cols, 100); k++) {
            const px = num(g, 10) + c * k * dc - s * r * dr, py = num(g, 20) + s * k * dc + c * r * dr;
            const M = mul(base, mul([c, s, -s, c, px, py], [sx, 0, 0, sy, -b.bx * sx, -b.by * sy]));
            ents(b.ents, M, { layer: st.layer, aci: st.aci, rgb: st.rgb, lw: st.lw, lt: st.lt }, depth + 1);
          }
        }
        for (const a of attribs) ents([a], m, ctx, depth); // 속성 글자는 세계 좌표 그대로
        continue;
      }
      if (e.type === 'DIMENSION') {
        const st = style(g, ctx); if (!st) continue;
        const b = doc.blocks[(g[2] || [''])[0].toUpperCase()];
        if (b && depth < 12) ents(b.ents, m, { layer: st.layer, aci: st.aci, rgb: st.rgb, lw: st.lw, lt: st.lt }, depth + 1);
        continue;
      }
      const st = style(g, ctx);
      if (!st) continue;
      const M = mul(m, ocs(g));
      if (SOLID3D.test(e.type)) { solid.hidden++; continue; }
      if ((e.type === 'LINE' && tilted(pts3(g, 2))) || (e.type === '3DFACE' && tilted(pts3(g, 4)))) solid.flat++;
      switch (e.type) {
        case 'LINE': line([[num(g, 10), num(g, 20)], [num(g, 11), num(g, 21)]], st, m); break;
        case 'LWPOLYLINE': {
          const vs = []; let cur = null;
          for (const [c, v] of e.codes) {
            if (c === 10) { cur = [parseFloat(v), 0, 0]; vs.push(cur); } else if (cur && c === 20) cur[1] = parseFloat(v); else if (cur && c === 42) cur[2] = parseFloat(v);
          }
          drawPoly(vs, !!(num(g, 70) & 1), st, M);
          break;
        }
        case 'CIRCLE': line(arcPts(num(g, 10), num(g, 20), num(g, 40), 0, Math.PI * 2), st, M, true); break;
        case 'ARC': line(arcPts(num(g, 10), num(g, 20), num(g, 40), num(g, 50) * Math.PI / 180, num(g, 51) * Math.PI / 180), st, M); break;
        case 'ELLIPSE': {
          const t0 = num(g, 41), t1 = num(g, 42, Math.PI * 2);
          line(ellPts(num(g, 10), num(g, 20), num(g, 11), num(g, 21), num(g, 40, 1), t0, t1), st, m, Math.abs(t1 - t0 - Math.PI * 2) < 1e-6);
          break;
        }
        case 'SPLINE': {
          const ctrl = [], fit = []; let cc = null, cf = null;
          for (const [c, v] of e.codes) {
            if (c === 10) { cc = [parseFloat(v), 0]; ctrl.push(cc); } else if (c === 20 && cc) cc[1] = parseFloat(v);
            else if (c === 11) { cf = [parseFloat(v), 0]; fit.push(cf); } else if (c === 21 && cf) cf[1] = parseFloat(v);
          }
          const knots = (g[40] || []).map(Number), w = g[41] ? g[41].map(Number) : null;
          const pts = ctrl.length >= 2 ? splinePts(num(g, 71, 3), knots, ctrl, w && w.length === ctrl.length ? w : null) : smooth(fit);
          line(pts, st, m, !!(num(g, 70) & 1));
          break;
        }
        case 'POINT': { const [x, y] = [num(g, 10), num(g, 20)]; prims.push({ k: 'p', x: ap(m, x, y)[0], y: ap(m, x, y)[1], c: st.color }); break; }
        case 'SOLID': case 'TRACE': {
          const q = [[num(g, 10), num(g, 20)], [num(g, 11), num(g, 21)], [num(g, 13, num(g, 12)), num(g, 23, num(g, 22))], [num(g, 12), num(g, 22)]];
          fill([q], st, M); break;
        }
        case '3DFACE': line([[num(g, 10), num(g, 20)], [num(g, 11), num(g, 21)], [num(g, 12), num(g, 22)], [num(g, 13), num(g, 23)]], st, m, true); break;
        case 'LEADER': { const pts = []; let c0 = null; for (const [c, v] of e.codes) { if (c === 10) { c0 = [parseFloat(v), 0]; pts.push(c0); } else if (c === 20 && c0) c0[1] = parseFloat(v); } line(pts, st, m); break; }
        case 'TEXT': case 'ATTRIB': {
          if (e.type === 'ATTRIB' && (num(g, 70) & 1)) break; // 숨긴 속성
          const s = unescapeText((g[1] || [''])[0]);
          if (!s.trim()) break;
          const h72 = num(g, 72), v73 = num(g, e.type === 'TEXT' ? 73 : 74), useAlign = h72 || v73;
          let x = num(g, 10), y = num(g, 20);
          if (useAlign && g[11]) { x = num(g, 11); y = num(g, 21); }
          const ax = h72 === 1 || h72 === 4 ? 0.5 : h72 === 2 ? 1 : 0, ay = h72 === 4 || v73 === 2 ? 0.5 : v73 === 3 ? 1 : v73 === 1 ? -0.1 : 0;
          text(x, y, num(g, 40, 2.5), num(g, 50) * Math.PI / 180, [s], st, M, ax, ay, num(g, 41, 1));
          break;
        }
        case 'MTEXT': {
          let s = (g[3] || []).join('') + (g[1] || [''])[0];
          const lines = mtextLines(s).filter((x, k, a) => x.trim() || k < a.length - 1);
          if (!lines.some((x) => x.trim())) break;
          let rot = num(g, 50) * Math.PI / 180;
          if (g[11]) rot = Math.atan2(num(g, 21), num(g, 11));
          const at = num(g, 71, 1), ax = [0, 0, 0.5, 1][((at - 1) % 3) + 1], ay = [1, 0.5, 0][Math.floor((at - 1) / 3)] ?? 1;
          text(num(g, 10), num(g, 20), num(g, 40, 2.5), rot, lines, st, m, ax, ay, 1);
          prims[prims.length - 1] && (prims[prims.length - 1].mt = true);
          break;
        }
        case 'HATCH': drawHatch(e, g, st, M); break;
        default: break; // 그 밖의 것(3D 솔리드·이미지·뷰포트 등)은 건너뜀
      }
    }
  }
  function drawPoly(vs, closed, st, m) {
    if (vs.length < 2) return;
    const pts = [[vs[0][0], vs[0][1]]];
    const n = closed ? vs.length : vs.length - 1;
    for (let k = 0; k < n; k++) {
      const a = vs[k], b = vs[(k + 1) % vs.length];
      for (const p of bulgePts([a[0], a[1]], [b[0], b[1]], a[2])) pts.push(p);
    }
    line(pts, st, m, closed);
  }
  function drawHatch(e, g, st, m) {
    const C = e.codes; let k = 0;
    const solid = num(g, 70) === 1;
    while (k < C.length && C[k][0] !== 91) k++;
    if (k >= C.length) return;
    const nPaths = parseInt(C[k][1], 10); k++;
    const rings = [];
    const next = (code) => { while (k < C.length && C[k][0] !== code) k++; return k < C.length ? parseFloat(C[k++][1]) : 0; };
    for (let p = 0; p < nPaths && k < C.length; p++) {
      const flags = next(92), ring = [];
      if (flags & 2) { // 폴리선 경계
        const hasB = next(72), closed = next(73), nv = next(93), vs = [];
        for (let v = 0; v < nv; v++) { const x = next(10), y = next(20); let b = 0; if (hasB && C[k] && C[k][0] === 42) b = parseFloat(C[k++][1]); vs.push([x, y, b]); }
        if (vs.length) { ring.push([vs[0][0], vs[0][1]]); for (let v = 0; v < vs.length - (closed ? 0 : 1); v++) for (const q of bulgePts([vs[v][0], vs[v][1]], [vs[(v + 1) % vs.length][0], vs[(v + 1) % vs.length][1]], vs[v][2])) ring.push(q); }
      } else {
        const ne = next(93);
        for (let q = 0; q < ne && k < C.length; q++) {
          const et = next(72);
          if (et === 1) { const x0 = next(10), y0 = next(20), x1 = next(11), y1 = next(21); ring.push([x0, y0], [x1, y1]); }
          else if (et === 2) { const cx = next(10), cy = next(20), r = next(40), a0 = next(50), a1 = next(51), ccw = next(73); ring.push(...arcPts(cx, cy, r, a0 * Math.PI / 180 * (ccw ? 1 : -1), a1 * Math.PI / 180 * (ccw ? 1 : -1), !!ccw)); }
          else if (et === 3) { const cx = next(10), cy = next(20), mx = next(11), my = next(21), ra = next(40), a0 = next(50), a1 = next(51), ccw = next(73); const sg = (ccw ? 1 : -1) * Math.PI / 180, el = ellPts(cx, cy, mx, my, ra, a0 * sg, a1 * sg, !!ccw); ring.push(...(ccw ? el : el.reverse())); }
          else if (et === 4) {
            const deg = next(94); next(73); next(74); const nk = next(95), nc = next(96); const knots = [], ctrl = [];
            for (let j = 0; j < nk; j++) knots.push(next(40));
            for (let j = 0; j < nc; j++) ctrl.push([next(10), next(20)]);
            ring.push(...splinePts(deg, knots, ctrl, null));
          }
        }
        const nb = next(97); for (let j = 0; j < nb; j++) next(330);
      }
      if (ring.length > 2) rings.push(ring);
    }
    if (rings.length) fill(rings, st, m, solid ? 1 : 0.16); // 무늬 해치는 연한 색으로 칠해 영역만 보여 줌
  }
  ents(doc.entities, ID, { layer: null, aci: 7, rgb: null, lw: 25, lt: '' }, 0);
  return prims;
}

// ---------- 범위 (멀리 떨어진 점 몇 개 때문에 도면이 점처럼 작아지지 않게) ----------
function extents(prims) {
  const xs = [], ys = [];
  const add = (x, y) => { if (Number.isFinite(x) && Number.isFinite(y)) { xs.push(x); ys.push(y); } };
  for (const p of prims) {
    if (p.k === 'l') for (const q of p.pts) add(q[0], q[1]);
    else if (p.k === 'f') for (const r of p.rings) for (const q of r) add(q[0], q[1]);
    else if (p.k === 't') { add(p.x, p.y); add(p.x + p.h * Math.max(...p.lines.map((s) => s.length)) * 0.9 * Math.cos(p.rot), p.y + p.h * Math.max(...p.lines.map((s) => s.length)) * 0.9 * Math.sin(p.rot)); }
    else add(p.x, p.y);
  }
  if (!xs.length) return null;
  const box = (a, b) => ({ x0: Math.min(...a), x1: Math.max(...a), y0: Math.min(...b), y1: Math.max(...b) });
  const sx = [...xs].sort((a, b) => a - b), sy = [...ys].sort((a, b) => a - b);
  const q = (s, f) => s[Math.min(s.length - 1, Math.max(0, Math.floor(f * (s.length - 1))))];
  const full = { x0: sx[0], x1: sx[sx.length - 1], y0: sy[0], y1: sy[sy.length - 1] };
  const trim = { x0: q(sx, 0.003), x1: q(sx, 0.997), y0: q(sy, 0.003), y1: q(sy, 0.997) };
  const area = (b) => Math.max(1e-9, (b.x1 - b.x0) * (b.y1 - b.y0));
  void box;
  if (!(area(full) > 25 * area(trim) && xs.length > 50)) return full;
  // 멀리 떨어진 점(잘못 찍힌 점·원점 표시 등)만 빼고, 도면 가장자리는 자르지 않게 넉넉히 둠
  const mw = (trim.x1 - trim.x0) * 0.6, mh = (trim.y1 - trim.y0) * 0.6;
  const lim = { x0: trim.x0 - mw, x1: trim.x1 + mw, y0: trim.y0 - mh, y1: trim.y1 + mh };
  const r = { x0: Infinity, x1: -Infinity, y0: Infinity, y1: -Infinity };
  for (let i = 0; i < xs.length; i++) {
    const x = xs[i], y = ys[i];
    if (x < lim.x0 || x > lim.x1 || y < lim.y0 || y > lim.y1) continue;
    if (x < r.x0) r.x0 = x; if (x > r.x1) r.x1 = x; if (y < r.y0) r.y0 = y; if (y > r.y1) r.y1 = y;
  }
  return Number.isFinite(r.x0) ? r : trim;
}

// ---------- 그리기 ----------
function render(prims, ext, maxPx) {
  const pad = 0.03;
  let w = ext.x1 - ext.x0, h = ext.y1 - ext.y0;
  if (w <= 0) w = h || 1; if (h <= 0) h = w || 1;
  const W0 = w * (1 + 2 * pad), H0 = h * (1 + 2 * pad);
  const s = maxPx / Math.max(W0, H0);
  const c = document.createElement('canvas');
  c.width = Math.max(200, Math.round(W0 * s)); c.height = Math.max(200, Math.round(H0 * s));
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  const X = (x) => (x - ext.x0 + w * pad) * s, Y = (y) => (ext.y1 - y + h * pad) * s;
  const base = Math.max(1, maxPx / 2600); // 가는 선도 보이게
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const p of prims) {
    if (p.k === 'f') {
      g.globalAlpha = p.a; g.fillStyle = p.c; g.beginPath();
      for (const r of p.rings) { g.moveTo(X(r[0][0]), Y(r[0][1])); for (const q of r) g.lineTo(X(q[0]), Y(q[1])); g.closePath(); }
      g.fill('evenodd'); g.globalAlpha = 1;
    }
  }
  for (const p of prims) {
    if (p.k === 'l') {
      g.strokeStyle = p.c; g.lineWidth = Math.max(base * 0.8, base * p.lw / 25);
      const dash = p.dash ? p.dash.map((v) => v * s * (p.ds || 1)) : null;
      g.setLineDash(dash && dash.every((v) => v >= 0) && dash.reduce((a, b) => a + b, 0) > 6 * base ? dash.map((v) => Math.max(v, base)) : []);
      g.beginPath(); g.moveTo(X(p.pts[0][0]), Y(p.pts[0][1]));
      for (let k = 1; k < p.pts.length; k++) g.lineTo(X(p.pts[k][0]), Y(p.pts[k][1]));
      if (p.closed) g.closePath();
      g.stroke();
    } else if (p.k === 'p') { g.fillStyle = p.c; g.fillRect(X(p.x) - base, Y(p.y) - base, base * 2, base * 2); }
  }
  g.setLineDash([]);
  for (const p of prims) {
    if (p.k !== 't') continue;
    const px = p.h * s * 1.2;            // CAD 글자 높이는 대문자 높이 → 글꼴 크기는 조금 크게
    if (px < 1.5) continue;              // 너무 작은 글자는 그려도 안 보임
    g.save();
    g.translate(X(p.x), Y(p.y)); g.rotate(-p.rot);
    if (p.wf && p.wf !== 1) g.scale(p.wf, 1);
    g.fillStyle = p.c; g.font = `${px}px "Noto Sans KR", sans-serif`; g.textBaseline = 'alphabetic';
    const lh = p.mt ? p.h * s * 1.667 : px * 1.2;
    const total = (p.lines.length - 1) * lh;
    const widths = p.lines.map((l) => g.measureText(l).width);
    // ay: 0 = 기준선(아래), 0.5 = 가운데, 1 = 위
    const top = p.ay === 1 ? p.h * s : p.ay === 0.5 ? p.h * s / 2 - total / 2 : p.ay < 0 ? -p.h * s * 0.25 - total : -total;
    p.lines.forEach((l, k) => g.fillText(l, -widths[k] * p.ax, top + k * lh));
    g.restore();
  }
  return c;
}

/** DXF 바이트 → [{canvas, units}] (모형 공간 한 장) */
export function dxfToCanvas(bytes, maxPx = 3600) {
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 22));
  if (head.startsWith('AutoCAD Binary DXF')) throw new Error('이진(Binary) DXF 는 아직 못 읽어요. 캐드에서 "DXF(ASCII)"로 저장해 주세요');
  const doc = parse(decodeDxf(bytes));
  const solid = { hidden: 0, flat: 0 }, prims = build(doc, solid);
  const ext = extents(prims);
  if (!ext) {
    if (solid.hidden) throw new Error('입체(3D)로만 그린 도면이라 보여 줄 수 없어요. 캐드에서 필요한 면을 평면 도면이나 PDF 로 저장해 가져와 주세요');
    const kinds = [...new Set(doc.entities.map((e) => e.type))].slice(0, 5).join(', ');
    throw new Error(kinds ? `도면에 모아노트가 그릴 수 있는 것이 없어요 (들어 있는 것: ${kinds})` : '도면에 그릴 것이 없어요 (모형 공간이 비어 있어요)');
  }
  const texts = prims.filter((p) => p.k === 't').map((p) => p.lines.join(' ')).join('\n');
  return { canvas: render(prims, ext, maxPx), text: texts, count: prims.length, solid };
}
export const _test = { parse, build, extents, mtextLines, unescapeText, splinePts, bulgePts };
