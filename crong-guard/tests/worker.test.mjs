// 난독화 워커를 실제 Chromium에서 돌린다 (jsdom에는 캔버스가 없음). 확장 폴더를 http로 내주고 규약대로 INIT/RENDER를 보낸다.
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch { ({ chromium } = require('/usr/lib/node_modules/playwright')); }
const EXT = new URL('../extension', import.meta.url).pathname;
const OUT = process.env.PG_SHOT_DIR || path.join(os.tmpdir(), 'crong-guard-shot');
fs.mkdirSync(OUT, { recursive: true });
const types = { '.js': 'text/javascript', '.json': 'application/json', '.ttf': 'font/ttf', '.html': 'text/html' };
const srv = http.createServer((q, s) => {
  const p = q.url === '/' ? '/t.html' : q.url;
  if (p === '/t.html') { s.setHeader('content-type', 'text/html'); return s.end('<meta charset=utf-8><body>'); }
  const f = path.join(EXT, decodeURIComponent(p));
  if (!f.startsWith(EXT) || !fs.existsSync(f)) { s.statusCode = 404; return s.end(); }
  s.setHeader('content-type', types[path.extname(f)] || 'application/octet-stream'); s.end(fs.readFileSync(f));
}).listen(0);
const port = srv.address().port;
const br = await chromium.launch(); const pg = await br.newPage();
await pg.goto(`http://localhost:${port}/`);
const style = { fontSize: 16, color: 'rgb(20,20,20)', ascent: 14.4, descent: 3.6, lineHeight: 28, maxWidth: 600 };
const res = await pg.evaluate(async ({ style }) => {
  const w = new Worker('/obfuscation/render-worker.js');
  const wait = (f) => new Promise((r) => { const h = ({ data }) => { if (f(data)) { w.removeEventListener('message', h); r(data); } }; w.addEventListener('message', h); });
  const toUrl = (b) => new Promise((r) => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(b); });
  const ready = wait((m) => m.type === 'READY'); w.postMessage({ type: 'INIT' });
  const out = { ready: await ready, r: {} };
  let id = 0;
  for (const t of ['홍길동', '010-1234-5678', 'abc123@example.com', '꽑', '', 'x'.repeat(65)]) {
    const reqId = ++id; const p = wait((m) => m.type === 'RENDERED' && m.reqId === reqId);
    w.postMessage({ type: 'RENDER', reqId, text: t, style, scale: 2 });
    const m = await p; if (m.png) { m.url = await toUrl(m.png); delete m.png; } out.r[t.slice(0, 6) || '(빈)'] = m;
  }
  // 같은 입력을 다시 그린다: 한글은 매번 다른 그림, 숫자·영문·기호는 같은 그림
  const redraw = async (reqId, text) => { const p = wait((m) => m.type === 'RENDERED' && m.reqId === reqId); w.postMessage({ type: 'RENDER', reqId, text, style, scale: 2 }); return toUrl((await p).png); };
  out.again = { hangul: await redraw(99, '홍길동'), digit: await redraw(100, '010-1234-5678') };
  return out;
}, { style });
assert.deepEqual(res.ready, { type: 'READY', ok: true }, JSON.stringify(res.ready)); console.log('1 INIT/READY OK');
for (const t of ['홍길동', '010-1234-5678', 'abc123']) {
  const m = res.r[t.slice(0, 6)]; assert.ok(m && m.ok, `${t} ${JSON.stringify(m)}`);
  assert.ok(m.displayWidth > 0 && m.displayHeight > 0 && m.displayHeight <= style.lineHeight && m.baselineDepth >= 0);
  assert.ok(!JSON.stringify({ ...m, url: 0 }).includes(t), '응답에 원문이 없어야 함');
  fs.writeFileSync(`${OUT}/obf_${t.slice(0, 3).replace(/\W/g, '_')}.png`, Buffer.from(m.url.split(',')[1], 'base64'));
}
console.log('2 렌더 성공(한글/숫자/영문), 높이 ≤ 줄 높이 OK', res.r['홍길동'].displayWidth, 'x', res.r['홍길동'].displayHeight);
assert.equal(res.r['꽑'].ok, false); assert.equal(res.r['꽑'].error, 'unsupported_char');
assert.equal(res.r['(빈)'].error, 'invalid_text'); assert.equal(res.r['xxxxxx'].error, 'invalid_text'); console.log('3 실패 사유 코드 OK');
assert.notEqual(res.again.hangul, res.r['홍길동'].url); assert.equal(res.again.digit, res.r['010-12'].url); console.log('4 같은 입력: 한글은 다른 그림, 숫자는 같은 그림 OK');
await br.close(); srv.close(); console.log('ALL WORKER TESTS PASSED');
