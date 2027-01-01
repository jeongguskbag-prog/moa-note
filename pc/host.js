/* PC 프로그램(pc/main.go)이 모든 화면에 넣는 다리. 안드로이드 앱의 MoaHost 와 같은 이름의 함수를 둠 */
(() => {
  if (window.top !== window) return; // HWP 편집 창은 바깥 화면이 맡음
  const main = /\/index\.html$/.test(location.pathname) && !/\/manual\//.test(location.pathname);
  const post = (path, body) => fetch('/__pc__/' + path, { method: 'POST', headers: { 'X-Moa': '1' }, body });
  const say = (t, ms) => { const el = document.getElementById('toast'); if (!el) return; el.textContent = t; el.hidden = false; clearTimeout(say.t); say.t = setTimeout(() => { el.hidden = true; }, ms || 4000); };
  const ready = new Promise((res) => { window.__pcReady = res; });
  let es = null;
  const listen = () => {
    es = new EventSource('/__pc__/events' + (main ? '?main=1' : ''));
    es.onmessage = async (e) => {
      const { t, d } = JSON.parse(e.data);
      if (!main) return;
      await ready;
      const app = window.moaApp;
      if (t === 'collab') app.collab.ev(d.type, JSON.stringify(d.json));
      else if (t === 'reading') app.hostReading(d);
      else if (t === 'file') app.importFromHost(d, '');
      else if (t === 'failed') { app.hostReading(null); say(`파일을 읽지 못했어요: ${d}`); }
    };
  };
  // 창을 두 개 열면 같은 노트를 서로 덮어쓸 수 있어 한 창만 씀
  navigator.locks.request('moanote-window', { ifAvailable: true }, (lock) => {
    if (lock) { listen(); return new Promise(() => {}); }
    // 다시 읽기(F5) 때는 앞 화면이 막 닫히는 중일 수 있어 잠깐 기다림
    return null;
  }).then(() => {
    const t = setTimeout(twice, 1500);
    navigator.locks.request('moanote-window', () => { clearTimeout(t); const c = document.getElementById('pcTwice'); if (c) { location.reload(); } else listen(); return new Promise(() => {}); });
  });
  function twice() {
    const d = document.createElement('div');
    d.id = 'pcTwice';
    d.style.cssText = 'position:fixed;inset:0;z-index:9999;background:#eef2ff;color:#1e1b4b;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:14px;font:700 19px sans-serif;text-align:center;padding:24px';
    d.innerHTML = '<div>모아노트가 이미 열려 있어요</div><div style="font-weight:400;font-size:15px">먼저 연 창에서 이어서 써 주세요. 그 창을 닫으면 여기서 열려요.</div><button style="font:inherit;font-size:16px;padding:12px 26px;border-radius:12px;border:0;background:#4338ca;color:#fff">이 창 닫기</button>';
    d.querySelector('button').onclick = () => window.close();
    document.body.appendChild(d);
  }
  if (!main) return;
  try { navigator.storage.persist(); } catch { /* 없으면 그대로 */ }

  const css = document.createElement('style'); // PC 에는 "다른 앱으로 보내기"가 없어 저장으로 씀
  css.textContent = '#noteMenu [data-c=share],#dmgListSheet [data-c=send]{display:none}';
  document.documentElement.appendChild(css);

  const unb64 = (s) => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
  async function pick(blob, name) {
    const ext = (/\.[A-Za-z0-9]+$/.exec(name) || [''])[0];
    const opt = { suggestedName: name };
    if (ext) opt.types = [{ description: ext.slice(1).toUpperCase() + ' 파일', accept: { [blob.type || 'application/octet-stream']: [ext] } }];
    const h = await window.showSaveFilePicker(opt);
    const w = await h.createWritable();
    await w.write(blob); await w.close();
    window.moaApp.onSaved(true, h.name);
  }
  async function save(blob, name) {
    if (!window.showSaveFilePicker) {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = name; a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      window.moaApp.onSaved(true, `${name} (다운로드 폴더)`);
      return;
    }
    try { await pick(blob, name); } catch (e) {
      if (e.name === 'AbortError') { window.moaApp.onSaved(false, ''); return; }
      if (e.name === 'SecurityError' || e.name === 'NotAllowedError') { again(blob, name); return; } // 만드는 데 오래 걸려 누른 지 지남
      window.moaApp.onSaved(false, String(e.message || e));
    }
  }
  function again(blob, name) {
    const d = document.createElement('div');
    d.id = 'pcSave';
    d.style.cssText = 'position:fixed;inset:0;z-index:999;background:rgba(0,0,0,.4);display:flex;align-items:center;justify-content:center';
    d.innerHTML = '<div style="background:#fff;color:#111;border-radius:16px;padding:22px;max-width:420px;text-align:center"><div style="font-weight:700;overflow-wrap:anywhere" class="n"></div><div style="display:flex;gap:10px;margin-top:16px;justify-content:center"><button class="x" style="padding:12px 18px;border:0;border-radius:10px;font-size:15px;background:#eee;color:#111">취소</button><button class="o" style="padding:12px 18px;border:0;border-radius:10px;font-size:15px;background:#4338ca;color:#fff;font-weight:700">저장할 곳 고르기</button></div></div>';
    d.querySelector('.n').textContent = `다 만들었어요: ${name}`;
    d.querySelector('.x').onclick = () => { d.remove(); window.moaApp.onSaved(false, ''); };
    d.querySelector('.o').onclick = () => { d.remove(); save(blob, name); };
    document.body.appendChild(d);
  }

  let line = Promise.resolve(); // 보내는 순서를 지킴
  window.MoaHost = {
    pc: true,
    onReady() { window.__pcReady(); },
    importFile() { document.getElementById('fileInput').click(); },
    importFinished() { post('next'); },
    saveFile(b64, name, mime) { save(new Blob([unb64(b64)], { type: mime }), name); },
    sharePdf(b64, name) { this.saveFile(b64, name, 'application/pdf'); },
    exit() { /* 창의 X 로 닫음 */ },
    collabLan(addr, room, name) { line = line.then(() => post('lan', JSON.stringify({ addr, room, name }))).catch(() => {}); },
    collabSend(to, json) { line = line.then(() => post('send?to=' + encodeURIComponent(to || ''), json)).catch(() => {}); },
    collabStop() { line = line.then(() => post('stop')).catch(() => {}); },
  };

  // 파일을 창에 끌어다 놓아 가져오기
  const files = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  window.addEventListener('dragover', (e) => { if (files(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
  window.addEventListener('drop', async (e) => {
    if (!files(e)) return;
    e.preventDefault();
    if (document.querySelector('.sheet:not([hidden])') || document.querySelector('iframe')) { say('열린 창을 닫은 뒤 놓아 주세요'); return; }
    await ready;
    await window.moaApp.importFiles([...e.dataTransfer.files]);
  });
})();
