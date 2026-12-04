// pdf.js 5.4 고치기: fetch-engines.sh 가 assets/www/pdfjs 에 넣은 뒤 부름 (여러 번 불러도 한 번만 고침)
//
// 문제: 크롬·엣지 등으로 만든 PDF(Skia)는 줄무늬 같은 반복 그라데이션을 "함수 기반 음영"(ShadingType 1)으로 넣는데,
// pdf.js 는 이 종류를 그리지 못해 대신 형광 분홍(hotpink)으로 칠함 → 남색 표지가 자주·분홍색으로 가져와짐.
// 고침: (1) ShadingType 1 은 함수 값을 고르게 뽑은 평균 색 한 가지로 칠함 (아주 옅은 줄무늬만 빠지고 색은 맞음)
//       (2) 그 밖에 그리지 못하는 음영은 분홍 대신 투명하게
const fs = require("fs");
const path = require("path");
const MARK = "/*moanote-patch:function-shading*/";

function replaceOnce(src, from, to, what) {
  const n = src.split(from).length - 1;
  if (n !== 1) throw new Error(`patch-pdfjs: ${what} — 찾은 곳이 ${n}개 (pdf.js 버전이 바뀌었으면 이 스크립트를 고쳐야 함)`);
  return src.replace(from, to);
}

const dir = process.argv[2] || path.join(__dirname, "..", "app/src/main/assets/www/pdfjs");
const wf = path.join(dir, "pdf.worker.min.js"), df = path.join(dir, "pdf.min.js");
let w = fs.readFileSync(wf, "utf8"), d = fs.readFileSync(df, "utf8");
if (w.includes(MARK) && d.includes(MARK)) { console.log("patch-pdfjs: already patched"); process.exit(0); }
if (!w.includes(MARK)) {
  w = replaceOnce(w,
    'default:throw new FormatError("Unsupported ShadingType: "+o)',
    'case 1:return new FunctionAverageShading(s,t,a,r,i,n);default:throw new FormatError("Unsupported ShadingType: "+o)',
    "parseShading");
  w = replaceOnce(w,
    'class DummyShading extends BaseShading{getIR(){return["Dummy"]}}',
    'class DummyShading extends BaseShading{getIR(){return["Dummy"]}}' + MARK +
    'class FunctionAverageShading extends BaseShading{constructor(e,t,a,r,i,n){super();const o=ColorSpaceUtils.parse({cs:e.getRaw("CS")||e.getRaw("ColorSpace"),xref:t,resources:a,pdfFunctionFactory:r,globalColorSpaceCache:i,localColorSpaceCache:n});this.bbox=lookupNormalRect(e.getArray("BBox"),null);let d=[0,1,0,1];const h=e.getArray("Domain");Array.isArray(h)&&4===h.length&&h.every(e=>"number"==typeof e)&&(d=h);const p=r.create(e.getRaw("Function"),!0),w=new Float32Array(2),y=new Float32Array(Math.max(o.numComps,4)),S=new Uint8ClampedArray(3),N=16;let R=0,G=0,B=0;for(let a=0;a<N;a++)for(let c=0;c<N;c++){w[0]=d[0]+(d[1]-d[0])*(a+.5)/N;w[1]=d[2]+(d[3]-d[2])*(c+.5)/N;p(w,0,y,0);o.getRgb(y,0,S);R+=S[0];G+=S[1];B+=S[2]}const x=Util.makeHexColor(Math.round(R/N/N),Math.round(G/N/N),Math.round(B/N/N));this.colorStops=[[0,x],[1,x]]}getIR(){return["RadialAxial","axial",this.bbox,this.colorStops,[0,0],[1,0],null,null]}}',
    "FunctionAverageShading");
  fs.writeFileSync(wf, w);
}
if (!d.includes(MARK)) {
  d = replaceOnce(d, 'getPattern(){return"hotpink"}}', 'getPattern(){return"rgba(0,0,0,0)"}}' + MARK, "DummyShadingPattern");
  fs.writeFileSync(df, d);
}
console.log("patch-pdfjs: patched " + dir);
