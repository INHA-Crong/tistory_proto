// 실제 크롬에서 하이라이트와 자동 삽입을 확인한다 (jsdom에는 CSS Custom Highlight와 레이아웃 측정이 없다)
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
const read = (p) => fs.readFileSync(`${EXT}/${p}`, 'utf8');
const demo = fs.readFileSync(new URL('../mock-server/demo.html', import.meta.url).pathname, 'utf8');
const srv = http.createServer((q, r) => { r.setHeader('content-type', 'text/html;charset=utf-8'); r.end(demo); }).listen(0);
const port = srv.address().port;
const browser = await chromium.launch();
try {
  const pg = await browser.newPage({ deviceScaleFactor: 1 });
  await pg.addInitScript(() => {
    window.__h = []; window.__sent = [];
    window.chrome = { runtime: { onMessage: { addListener: (f) => window.__h.push(f) }, sendMessage: (m) => { window.__sent.push(m); return Promise.resolve(); } } };
  });
  await pg.goto(`http://localhost:${port}/demo`);
  for (const f of ['content/dom-tools.js', 'content/word-replace.js', 'content/adapters/base.js', 'content/adapters/tistory.js', 'content/adapters/demo.js', 'content/core.js']) await pg.addScriptTag({ content: read(f) });
  const send = (m) => pg.evaluate((m) => new Promise((res) => { window.__h.forEach((h) => h(m, {}, res)); }), m);
  const painted = () => pg.evaluate(() => ({ found: [...CSS.highlights.get('pg-found')].map((r) => r.toString()), chosen: [...CSS.highlights.get('pg-chosen')].map((r) => r.toString()) }));

  const col = await send({ type: 'COLLECT' });
  const items = [['성명', '홍길동'], ['전화번호', '010-1234-5678'], ['이메일', 'abc123@example.com']].map(([type, text], i) => ({
    itemId: `it-${i}`, type, text, start: col.text.indexOf(text), end: col.text.indexOf(text) + text.length }));
  assert.deepEqual(await send({ type: 'SET_RESULT', snapshotId: col.snapshotId, items }), { ok: true });
  assert.deepEqual(await painted(), { found: ['홍길동', '010-1234-5678', 'abc123@example.com'], chosen: [] });
  await send({ type: 'HIGHLIGHT', selected: ['it-1'] });
  assert.deepEqual(await painted(), { found: ['홍길동', 'abc123@example.com'], chosen: ['010-1234-5678'] });
  await pg.screenshot({ path: `${OUT}/hl.png` });
  console.log('1 실제 크롬: 단어만 칠하고 고른 것은 진하게 OK');

  const style = await send({ type: 'STYLE', itemIds: ['it-0'] });
  assert.ok(style['it-0'].fontSize === 16 && style['it-0'].lineHeight > 0, JSON.stringify(style));
  // 글자와 같은 높이의 그림 (워커가 만드는 모양을 흉내): 글자 상자 높이에 맞춘다
  const png = await pg.evaluate(() => { const c = document.createElement('canvas'); c.width = 92; c.height = 46; const x = c.getContext('2d'); x.fillStyle = '#222'; x.font = '32px sans-serif'; x.fillText('가나다', 4, 34); return c.toDataURL('image/png'); });
  const e = (id) => ({ itemId: id, dataUrl: png, displayWidth: 46, displayHeight: 23, baselineDepth: 5 });
  const out = await send({ type: 'INSERT', items: [e('it-0'), e('it-1')] });
  assert.ok(out.every((r) => r.ok), JSON.stringify(out));
  assert.ok(out.every((r) => typeof r.heightDiff === 'number'), '실제 크롬에서는 정렬 값이 나온다');
  console.log('   정렬 값', JSON.stringify(out.map((r) => r.heightDiff)));
  assert.equal(await pg.evaluate(() => document.querySelectorAll('#editor p').length), 4);
  assert.equal(await pg.evaluate(() => document.querySelectorAll('#editor p')[1].textContent), '저는 이고, 연락은 로 하시면 됩니다.');
  assert.deepEqual(await painted(), { found: ['abc123@example.com'], chosen: [] });
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(await pg.evaluate(() => window.__sent.filter((m) => m.type === 'BODY_CHANGED').length), 0);
  await pg.screenshot({ path: `${OUT}/inserted.png` });
  console.log('2 실제 크롬: 같은 문단 두 단어를 그 자리에서 이미지로 바꿈, 문단 그대로 OK');

  // 남은 단어도 제 자리, 사용자가 타이핑으로 앞 글자를 고친 뒤에도 자리를 찾는다
  await pg.evaluate(() => { const p = document.querySelectorAll('#editor p')[2]; p.firstChild.replaceData(0, 0, '※ '); });
  assert.deepEqual(await painted(), { found: ['abc123@example.com'], chosen: [] }, '앞에 글자를 더해도 칠한 자리가 따라옴');
  const out2 = await send({ type: 'INSERT', items: [e('it-2')] });
  assert.equal(out2[0].ok, true);
  assert.equal(await pg.evaluate(() => document.querySelectorAll('#editor p')[2].textContent), '※ 이메일은  입니다.');
  console.log('3 실제 크롬: 앞에 글자를 더한 뒤에도 단어 자리를 찾아 넣음 OK');
} finally {
  await browser.close(); srv.close();
}
console.log('ALL INSERT TESTS PASSED');
