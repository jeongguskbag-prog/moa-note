// 진짜 프로그램을 켜서 진짜 브라우저 창으로 해 보는 시험. 쓰기: node pc/e2e.cjs <프로그램> <moanote-server> [브라우저 추가 인자]
// playwright(-core) 가 필요. 저장 창은 사람이 눌러야 하므로 그 부분만 흉내 냄
const { chromium } = require(process.env.PW || 'playwright-core');
const { spawn } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path'), http = require('http');
const [, , EXE, SRV, EXTRA = ''] = process.argv;
const SAMPLE = path.join(__dirname, '..', 'docs', 'samples');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'moa-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let bad = 0;
const ok = (c, name, more = '') => { console.log(c ? '통과' : '실패', name, c ? '' : more); if (!c) bad++; };
const kids = [], browsers = [];
function run(who, port, dbg, args = []) {
  const dir = path.join(tmp, who); fs.mkdirSync(path.join(dir, 'MoaNote'), { recursive: true });
  if (process.env.BROWSER_EXE) fs.writeFileSync(path.join(dir, 'MoaNote', 'browser.txt'), process.env.BROWSER_EXE);
  const c = spawn(path.resolve(EXE), args, { stdio: 'inherit', env: { ...process.env, MOANOTE_DIR: dir, MOANOTE_PORT: String(port), MOANOTE_BROWSER_ARGS: `--remote-debugging-port=${dbg} ${EXTRA}` } });
  c.done = new Promise((r) => c.on('exit', () => { c.over = true; r(); })); kids.push(c); return c;
}
async function attach(dbg, port) {
  for (let i = 0; i < 80; i++) {
    try {
      const b = await chromium.connectOverCDP(`http://127.0.0.1:${dbg}`); browsers.push(b);
      for (let k = 0; k < 60; k++) {
        const p = b.contexts()[0].pages().find((x) => x.url().startsWith(`http://127.0.0.1:${port}/`));
        if (p) { p.setDefaultTimeout(12000); await p.waitForFunction(() => window.moaApp && window.moaApp.ready); p.on('pageerror', (e) => { console.log('ERR', e.message); bad++; }); return { b, p }; }
        await sleep(250);
      }
      throw new Error('no page');
    } catch (e) { if (i === 79) throw e; await sleep(500); }
  }
}
const editor = async (p) => { // 입체 안내가 나오면 확인을 누름
  for (let i = 0; i < 75; i++) {
    const st = await p.evaluate(() => document.body.dataset.screen === 'editor' ? 'ok' : document.querySelector('#askSheet').hidden ? '' : 'ask');
    if (st === 'ok') return;
    if (st === 'ask') await p.click('#askSheet [data-c=ok]');
    await sleep(200);
  }
  await shot(p, 'pc-fail'); throw new Error('노트가 열리지 않음');
};
const home = async (p) => { await p.click('#back'); await p.waitForFunction(() => document.body.dataset.screen === 'home'); await sleep(300); };
const shot = (p, n) => p.screenshot({ path: path.join(process.env.SHOTS || tmp, n + '.png') });
const dark = (p) => p.evaluate(() => { const c = document.querySelector('.page .ink'), d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) n += d[i]; return Math.round(n / 255); }); // 칠해진 넓이 (가장자리를 흐리게 하는 방식이 달라도 같음)
const get = (port, p, headers = {}, method = 'GET') => new Promise((r) => { const q = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (s) => { s.resume(); r(s.statusCode); }); q.on('error', () => r(0)); q.end(); });
const quit = async (x) => { try { await (await x.newBrowserCDPSession()).send('Browser.close'); } catch { /* 이미 닫힘 */ } };
const gone = (c, ms) => Promise.race([c.done.then(() => true), sleep(ms).then(() => false)]);

(async () => {
  const P1 = 47865, P2 = 47866;
  const dxf = path.join(SAMPLE, 'sample-plan-2018.dxf');
  let A = run('a', P1, 9431, [dxf]);
  const B = run('b', P2, 9432);
  let { b: ba, p: a } = await attach(9431, P1);
  const { b: bb, p: b } = await attach(9432, P2);

  await editor(a); ok(true, '파일과 함께 켜면 그 파일이 열림'); await sleep(700);
  await shot(a, 'pc-editor');

  const names = () => a.evaluate(() => [...document.querySelectorAll('#grid .nm')].map((x) => x.textContent).sort().join('|'));
  if (process.env.ONLY !== 'window') {
  // 마우스로 쓰기, 되돌리기, 확대
  const r = await a.evaluate(() => { const x = document.querySelector('#pages').getBoundingClientRect(); return { x: x.left + x.width / 2, y: x.top + 200 }; });
  await a.click('#tools [data-tool=pen]');
  const n0 = await dark(a);
  await a.mouse.move(r.x - 80, r.y); await a.mouse.down(); for (let i = 0; i < 12; i++) await a.mouse.move(r.x - 80 + i * 14, r.y + (i % 3) * 12); await a.mouse.up();
  const calm = async () => { let v = -1, same = 0; for (let i = 0; i < 25 && same < 4; i++) { await sleep(150); const x = await dark(a); same = x === v ? same + 1 : 0; v = x; } return v; }; // 더 바뀌지 않을 때까지
  const n1 = await calm(); ok(n1 > n0, '마우스로 쓰기', `${n0}→${n1}`);
  const mac = process.platform === 'darwin'; // Mac 은 ⌘Z, ⌘⇧Z
  await a.keyboard.press(mac ? 'Meta+z' : 'Control+z'); await sleep(200); ok(await dark(a) === n0, '되돌리기 단축키');
  await a.keyboard.press(mac ? 'Meta+Shift+z' : 'Control+y'); const n2 = await calm(); console.log('선의 넓이', n0, n1, n2); ok(n2 > n0 && Math.abs(n2 - n1) < (n1 - n0) * 0.05, '다시 하기 단축키', `${n1}→${n2}`); // 다시 그리면 가장자리 점이 조금 달라질 수 있음
  const wid = () => a.evaluate(() => document.querySelector('.page').getBoundingClientRect().width);
  const w0 = await wid(); await a.mouse.move(r.x, r.y); await a.keyboard.down('Control'); await a.mouse.wheel(0, -240); await a.keyboard.up('Control'); await sleep(300);
  const w1 = await wid(); ok(w1 > w0 * 1.1, 'Ctrl+휠 확대', `${w0}→${w1}`);
  await a.keyboard.press('Control+0'); await sleep(300); ok(Math.abs(await wid() - w0) < 2, 'Ctrl+0 화면 맞춤');

  // 저장: 저장 창만 흉내 내고 받은 내용을 봄
  await a.evaluate(() => { window.saved = []; window.deny = 1; window.showSaveFilePicker = async (o) => { if (window.deny) { window.deny = 0; throw new DOMException('x', 'SecurityError'); } const s = { name: o.suggestedName, size: 0 }; window.saved.push(s); return { name: s.name, createWritable: async () => ({ write: async (x) => { s.size = x.size; s.b64 = await new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result.split(',')[1]); f.readAsDataURL(x); }); s.head = atob(s.b64.slice(0, 8)).slice(0, 5); }, close: async () => {} }) }; }; });
  await a.click('#noteMenuBtn').catch(() => a.click('#more')); await a.click('#noteMenu [data-c=savePdf]');
  await a.click('#pcSave .o'); await a.waitForFunction(() => window.saved[0] && window.saved[0].head);
  const s = await a.evaluate(() => window.saved[0]); ok(s.head === '%PDF-' && /\.pdf$/.test(s.name) && s.size > 2000, 'PDF 저장', s.name + ' ' + s.size);
  const pdf = path.join(tmp, '저장한 것.pdf'); fs.writeFileSync(pdf, Buffer.from(s.b64, 'base64'));
  const hwp = path.join(tmp, '빈 문서.hwp');
  fs.writeFileSync(hwp, Buffer.from(await a.evaluate(async () => { const m = await import('/engine/rhwp.js'); await m.default('/engine/rhwp_bg.wasm'); const d = m.HwpDocument.createEmpty(); d.createBlankDocument(); return [...d.exportHwp()]; })));
  ok(await a.evaluate(() => getComputedStyle(document.querySelector('#noteMenu [data-c=share]')).display) === 'none', '"보내기" 는 PC 에서 숨김');

  // 프린트: 인쇄 창은 사람이 눌러야 하므로 불렸는지와 내용만 봄
  await a.evaluate(() => { const o = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow'); Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', { ...o, get() { const w = o.get.call(this); if (this.id === 'printFrame') w.print = () => { window.printed = { title: document.title, n: w.document.images.length, px: w.document.images[0].naturalWidth * w.document.images[0].naturalHeight }; w.dispatchEvent(new Event('afterprint')); }; return w; } }); });
  await a.keyboard.press(mac ? 'Meta+p' : 'Control+p'); await a.waitForFunction(() => window.printed);
  const pr = await a.evaluate(() => window.printed); ok(pr.n === 1 && pr.px > 2e6 && pr.title === 'sample-plan-2018', '프린트', JSON.stringify(pr));
  await sleep(1300); ok(await a.evaluate(() => !document.querySelector('#printFrame') && document.title === '모아노트'), '프린트 뒤 정리');

  // 두 번째로 켜면서 파일 넘기기 (DWG 변환기, HWP 엔진까지)
  await home(a);
  for (const x of [path.join(SAMPLE, 'sample-2018.dwg'), pdf, hwp, ...(process.env.MORE || '').split(path.delimiter).filter(Boolean)]) {
    const f = path.basename(x);
    const c = run('a', P1, 9431, [x]); ok(await gone(c, 15000), `두 번째 실행은 파일만 넘기고 끝남: ${f}`);
    await editor(a); ok(true, `열림: ${f}`); await sleep(500); await home(a);
  }
  // 파일 고르기
  await a.evaluate(() => document.querySelector('#fab').click());
  const [fc] = await Promise.all([a.waitForEvent('filechooser'), a.click('#newSheet [data-c=import]')]);
  await fc.setFiles({ name: '메모.txt', mimeType: 'text/plain', buffer: Buffer.from('안녕하세요\n') }); await editor(a); ok(true, '가져오기 단추로 파일 고르기'); await home(a);
  // 끌어다 놓기
  await a.evaluate(() => { const d = new DataTransfer(); d.items.add(new File(['끌어온 글'], '끌기.txt', { type: 'text/plain' })); window.dispatchEvent(new DragEvent('drop', { dataTransfer: d, cancelable: true })); });
  await editor(a); ok(true, '끌어다 놓기'); await home(a);
  const before = await names(); await shot(a, 'pc-home');

  // 새로 고침, 설명서
  await a.reload(); await a.waitForFunction(() => window.moaApp && window.moaApp.ready); await sleep(2200);
  ok(!(await a.$('#pcTwice')), '새로 고침해도 "이미 열림" 이 안 뜸'); ok(await names() === before, '새로 고침 뒤 노트 그대로');

  // 다른 웹사이트·프로그램이 몰래 부르는 것 막기
  ok(await get(P1, '/index.html', { Host: 'evil.example:47865' }) === 403, '다른 이름의 주소는 거절');
  ok(await get(P1, '/__pc__/stop', { Host: `127.0.0.1:${P1}` }, 'POST') === 403, '표시 없는 요청은 거절');
  ok(await get(P1, '/__pc__/events', { Host: `127.0.0.1:${P1}`, 'Sec-Fetch-Site': 'cross-site' }) === 403, '다른 사이트의 사건 듣기 거절');
  ok(await get(P1, '/__pc__/open', { Host: `127.0.0.1:${P1}`, 'X-Token': 'x' }, 'POST') === 403, '토큰 없이 파일 열기 거절');

  // 함께 쓰기: 진짜 moanote-server 를 거쳐 두 PC 가
  if (SRV) {
    for (const [mode, port] of [['1', 18765], ['2', 18766]]) {
      let out = '';
      const sv = spawn(path.resolve(SRV), process.env.SRV_ARGS ? process.env.SRV_ARGS.replace('PORT', port).split(' ') : ['-port', String(port)], { env: { ...process.env, XDG_CONFIG_HOME: path.join(tmp, 'sv'), APPDATA: path.join(tmp, 'sv') } });
      kids.push(sv); sv.stdout.on('data', (d) => { out += d; }); sv.stderr.on('data', (d) => { out += d; }); sv.stdin.write(mode + '\n');
      for (let i = 0; i < 60 && !(await get(port, '/ping')); i++) await sleep(250);
      await sleep(mode === '2' ? 4000 : 300);
      const code = (/[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}-[0-9A-Z]{4}/.exec(out) || [''])[0];
      if (mode === '2' && !code) { ok(false, '외부용 서버의 접속 암호', out); continue; }
      const where = `127.0.0.1:${port}` + (mode === '2' ? '#' + code : ''), tag = mode === '2' ? '암호화' : '같은 와이파이';
      const open = async (p, v) => { await p.click('#fab'); await p.click('#newSheet [data-c=collabJoin]'); await p.click(`#collabBox [data-v=${v}]`); };
      const name = async (p, n) => { const i = await p.waitForSelector('#askSheet:not([hidden]) input', { timeout: 2500 }).catch(() => null); if (i) { await i.fill(n); await p.click('#askSheet [data-c=ok]'); } };
      await open(a, 'new'); ok(!(await a.$('#collabBox [data-c=openNearby]')), `${tag}: 근처 연결은 PC 에 안 보임`);
      await a.locator('#collabBox [data-c=pick]', { hasText: 'sample-plan-2018' }).first().click(); await a.fill('#collabAddr', where); await a.click('#collabBox [data-c=openLan]'); await name(a, '사무실');
      await a.waitForSelector('#collabBox .pin b'); const room = await a.textContent('#collabBox .pin b');
      await a.waitForFunction(() => /연결됨/.test(document.querySelector('#collabBox').textContent)); if (mode === '2') await shot(a, 'pc-collab');
      if (mode === '1') { // 번호를 틀리면 빈 방
        await open(b, 'join'); await b.fill('#collabAddr', where); await b.fill('#collabRoom', room === '111111' ? '222222' : '111111'); await b.click('#collabBox [data-c=joinLan]'); await name(b, '현장');
        ok(await b.waitForSelector('#collabBox .warn').catch(() => null), '빈 방이면 "아무도 없어요" 안내'); await shot(b, 'pc-empty');
        await b.click('#collabBox [data-c=stop]'); await b.click('#askSheet [data-c=ok]'); await sleep(400); if (await b.evaluate(() => !document.querySelector('#collabSheet').hidden)) await b.click('#collabBox [data-c=close]');
      }
      await open(b, 'join'); await b.fill('#collabAddr', where); await b.fill('#collabRoom', room); await b.click('#collabBox [data-c=joinLan]'); await name(b, '현장');
      await editor(b); await sleep(1500); await a.click('#collabBox [data-c=close]').catch(() => {}); await b.click('#collabBox [data-c=close]').catch(() => {});
      if (mode === '2') { await b.click('#collabBtn'); ok(/총 2명/.test(await b.textContent('#collabBox')), '총 인원 표시'); await shot(b, 'pc-two'); await b.click('#collabBox [data-c=close]'); }
      const d0 = await dark(b); await a.click('#tools [data-tool=pen]');
      await a.mouse.move(r.x, r.y + 60); await a.mouse.down(); for (let i = 0; i < 10; i++) await a.mouse.move(r.x + i * 12, r.y + 60 + (i % 2) * 20 + (mode === '2' ? 40 : 0)); await a.mouse.up();
      let d1 = d0; for (let i = 0; i < 20 && d1 <= d0; i++) { await sleep(300); d1 = await dark(b); }
      ok(d1 > d0, `${tag}: 한쪽에서 쓴 것이 다른 쪽에 보임`, `${d0}→${d1}`);
      for (const p of [a, b]) { await p.click('#collabBtn'); await p.click('#collabBox [data-c=stop]'); await p.click('#askSheet [data-c=ok]'); await sleep(300); if (await p.evaluate(() => !document.querySelector('#collabSheet').hidden)) await p.click('#collabBox [data-c=close]'); await home(p); }
      sv.kill(); if (process.env.SRVLOG) fs.writeFileSync(process.env.SRVLOG + mode, out);
    }
  }

  } else await home(a);

  // 창을 두 개 열면
  const c2 = run('a', P1, 9431); await sleep(4500);
  const two = ba.contexts()[0].pages().filter((x) => x.url().includes(`:${P1}/`) && x !== a)[0];
  ok(two && await two.$('#pcTwice'), '두 번째 창은 "이미 열려 있어요"'); if (two) { await shot(two, 'pc-twice'); await two.close().catch(() => {}); } await gone(c2, 5000);

  // 닫으면 프로그램도 끝나고, 다시 켜면 노트가 그대로
  const last = await names();
  await quit(ba); ok(await gone(A, 20000), '창을 닫으면 프로그램도 끝남');
  A = run('a', P1, 9431); ({ b: ba, p: a } = await attach(9431, P1)); await sleep(500);
  ok(last && await names() === last, '다시 켜도 노트 그대로', last); await quit(ba); await quit(bb); await gone(A, 15000); await gone(B, 15000);
})().catch(async (e) => { console.log('실패', e.stack); bad++; for (const [i, b] of browsers.entries()) for (const p of b.contexts()[0].pages()) await shot(p, 'pc-fail' + i).catch(() => {}); }).finally(async () => { await Promise.race([Promise.all(browsers.map(quit)), sleep(4000)]); for (const k of kids) if (!k.over) k.kill(); console.log(bad ? `문제 ${bad}건` : '모두 통과'); process.exit(bad ? 1 : 0); });
