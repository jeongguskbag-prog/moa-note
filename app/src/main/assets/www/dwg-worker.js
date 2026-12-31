// DWG → DXF 변환 워커.
// GNU LibreDWG 의 dwg2dxf (GPL-3.0-or-later, www/libredwg/SOURCE.txt) 를 별도 프로그램으로 실행:
// DWG 파일을 넣고 → 프로그램을 돌리고 → DXF 파일을 돌려줌. 모아노트 코드와는 파일만 주고받음
/* global createDwg2Dxf, importScripts */
self.onmessage = async (e) => {
  const log = [];
  try {
    importScripts('libredwg/dwg2dxf.js');
    const M = await createDwg2Dxf({
      locateFile: (f) => `libredwg/${f}`,
      print: (t) => { log.push(t); },
      printErr: (t) => { log.push(t); },
    });
    M.FS.writeFile('/in.dwg', new Uint8Array(e.data.bytes));
    let rc = 0;
    try { rc = M.callMain(['-y', '-o', '/out.dxf', '/in.dwg']); } catch (x) { if (x && x.name === 'ExitStatus') rc = x.status; else throw x; }
    let out = null;
    try { out = M.FS.readFile('/out.dxf'); } catch { /* 못 만듦 */ }
    if (!out || out.length < 20) throw new Error(`dwg2dxf ${rc}: ${log.slice(-3).join(' / ')}`);
    self.postMessage({ ok: true, rc, dxf: out.buffer, log: log.slice(-5) }, [out.buffer]);
  } catch (err) {
    self.postMessage({ ok: false, err: String((err && err.message) || err), log: log.slice(-8) });
  }
};
