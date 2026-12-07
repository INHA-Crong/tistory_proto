// 사이드 패널을 실제 크롬에서 돌려 본다: 선택 -> 변환 -> 본문에 넣기 (가짜 chrome API, 진짜 렌더링 워커)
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
const types = { '.js': 'text/javascript', '.json': 'application/json', '.ttf': 'font/ttf', '.html': 'text/html', '.css': 'text/css' };
const srv = http.createServer((q, s) => {
  const f = path.join(EXT, decodeURIComponent(q.url.split('?')[0]));
  if (!f.startsWith(EXT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { s.statusCode = 404; return s.end(); }
  s.setHeader('content-type', types[path.extname(f)] || 'application/octet-stream'); s.end(fs.readFileSync(f));
}).listen(0);
const port = srv.address().port;
const browser = await chromium.launch();
try {
  const pg = await browser.newPage({ viewport: { width: 420, height: 900 } });
  const errors = [];
  pg.on('pageerror', (e) => errors.push(String(e)));
  await pg.addInitScript(() => {
    const items = [
      { itemId: 'it-0', type: '성명', text: '홍길동' },
      { itemId: 'it-1', type: '전화번호', text: '010-1234-5678' },
    ];
    window.__state = { status: 'done', analysisId: 'a1', snapshotId: 's1', platform: 'tistory', items, selected: [], inserted: {}, warnings: [], partial: false, bodyChanged: false };
    window.__tabMsgs = [];
    window.chrome = {
      storage: { session: { get: async () => ({}), set: async () => {} } },
      runtime: {
        onMessage: { addListener() {} },
        sendMessage: async (m) => {
          if (m.type === 'GET_STATE') return structuredClone(window.__state);
          if (m.type === 'SELECT_SET') { window.__state.selected = m.itemIds; return { ok: true }; }
          return null;
        },
      },
      tabs: {
        onActivated: { addListener() {} }, onUpdated: { addListener() {} },
        query: async () => [{ id: 5 }],
        sendMessage: async (id, m) => {
          window.__tabMsgs.push(m.type);
          if (m.type === 'PING') return { ok: true, platform: 'tistory', level: 'full', hasEditor: true, saveGuard: { used: true, connected: true } };
          if (m.type === 'STYLE') return Object.fromEntries(m.itemIds.map((i) => [i, { fontSize: 16, color: 'rgb(0, 0, 0)', ascent: 14, descent: 4, lineHeight: 28.8, maxWidth: 600 }]));
          if (m.type === 'INSERT') {
            window.__insert = m.items;
            // 콘텐츠 스크립트가 서비스 워커에 남기는 결과와 같은 모양
            for (const p of m.items) window.__state.inserted[p.itemId] = { itemId: p.itemId, ok: true, reason: '', heightDiff: 1, saveCheck: '1/1' };
            return m.items.map((p) => ({ itemId: p.itemId, ok: true, reason: '' }));
          }
          return null;
        },
      },
    };
  });
  await pg.goto(`http://localhost:${port}/sidepanel/sidepanel.html`);
  await pg.waitForFunction(() => document.getElementById('render-status').textContent.includes('준비됨'), null, { timeout: 15000 });
  assert.equal(await pg.locator('#list .item').count(), 2);
  assert.ok((await pg.locator('#howto').textContent()).includes('넣기'));

  // 선택 -> 변환 버튼 활성화
  await pg.locator('#list .item input[type=checkbox]').first().check();
  assert.equal(await pg.locator('#convert').isEnabled(), true);
  assert.ok((await pg.locator('#convert').textContent()).includes('1건'));
  await pg.locator('#select-all').click();
  await pg.locator('#convert').click();
  await pg.waitForFunction(() => document.querySelectorAll('#convert-list .preview img').length === 2, null, { timeout: 15000 });
  // 변환 뒤: 복사 버튼은 없고 본문에 넣기 버튼이 있다
  const labels = await pg.locator('#convert-list button').allTextContents();
  assert.ok(!labels.some((t) => t.includes('복사')), labels.join('|'));
  assert.equal(labels.filter((t) => t === '본문에 넣기').length, 2);
  assert.equal(await pg.locator('#insert-all').isVisible(), true);
  assert.ok((await pg.locator('#insert-all').textContent()).includes('2건'));
  await pg.screenshot({ path: `${OUT}/panel_before.png` });

  // 하나 넣기 -> 그 항목만 '본문에 넣음', 나머지는 남는다
  await pg.locator('#convert-list .card').first().locator('button.primary').click();
  await pg.waitForFunction(() => [...document.querySelectorAll('#convert-list button')].some((b) => b.textContent === '본문에 넣음'), null, { timeout: 5000 });
  const sent1 = await pg.evaluate(() => window.__insert);
  assert.deepEqual(sent1.map((p) => p.itemId), ['it-0']);
  assert.ok(sent1[0].dataUrl.startsWith('data:image/png') && sent1[0].displayWidth > 0 && sent1[0].baselineDepth >= 0);
  assert.ok(!JSON.stringify(sent1).includes('홍길동'), '넣기 요청에 원문 없음');
  assert.ok((await pg.locator('#convert-list .card').first().textContent()).includes('본문에 넣었습니다'));
  assert.ok((await pg.locator('#insert-all').textContent()).includes('1건'));

  // 모두 넣기 -> 남은 것만 보낸다
  await pg.locator('#insert-all').click();
  await pg.waitForFunction(() => document.getElementById('insert-all').hidden, null, { timeout: 5000 });
  assert.deepEqual((await pg.evaluate(() => window.__insert)).map((p) => p.itemId), ['it-1']);
  assert.equal(await pg.locator('#convert-list button:text("본문에 넣음")').count(), 2);
  await pg.screenshot({ path: `${OUT}/panel_after.png` });
  assert.deepEqual(errors, []);
  console.log('PANEL: 선택 -> 변환 -> 본문에 넣기 -> 모두 넣기 OK');
} finally {
  await browser.close(); srv.close();
}
console.log('ALL PANEL TESTS PASSED');
