import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
const EXT = new URL('../extension', import.meta.url).pathname;
const read = (p) => fs.readFileSync(`${EXT}/${p}`, 'utf8');
const CONTENT = ['content/dom-tools.js', 'content/word-replace.js', 'content/adapters/base.js', 'content/adapters/tistory.js', 'content/adapters/demo.js', 'content/core.js'];

function boot(html, url) {
  const dom = new JSDOM(html, { url, runScripts: 'dangerously', pretendToBeVisual: true });
  const w = dom.window;
  const handlers = []; const sent = [];
  w.chrome = { runtime: { onMessage: { addListener: (f) => handlers.push(f) }, sendMessage: (m) => { sent.push(m); return Promise.resolve(); } } };
  // jsdom에는 CSS Custom Highlight API가 없으므로 칠한 범위를 기록하는 가짜를 둔다
  w.CSS = { highlights: new Map() };
  w.Highlight = class { constructor(...ranges) { this.ranges = ranges; } };
  for (const f of CONTENT) w.eval(read(f));
  const send = (m) => { let out; handlers.forEach((h) => h(m, {}, (r) => (out = r))); return out === undefined ? out : JSON.parse(JSON.stringify(out)); };
  // 답이 늦게 오는 메시지(INSERT)용
  const sendAsync = (m) => new Promise((res) => handlers.forEach((h) => h(m, {}, (r) => res(JSON.parse(JSON.stringify(r))))));
  const painted = (name) => { const h = w.CSS.highlights.get(name); return h ? h.ranges.map((r) => r.toString()) : []; };
  return { w, send, sendAsync, sent, doc: w.document, painted };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IMG = (itemId, extra = {}) => ({ itemId, dataUrl: 'data:image/png;base64,AAAA', displayWidth: 46, displayHeight: 19, baselineDepth: 4, ...extra });

// ================= 1. 데모 페이지 =================
const demoHtml = fs.readFileSync(new URL('../mock-server/demo.html', import.meta.url).pathname, 'utf8');
{
  const { w, send, sendAsync, sent, doc, painted } = boot(demoHtml, 'http://localhost:8000/demo');
  const ping = send({ type: 'PING' });
  assert.equal(ping.ok, true); assert.equal(ping.platform, 'demo'); assert.equal(ping.hasEditor, true); assert.equal(ping.level, 'full');
  console.log('1-1 PING OK', JSON.stringify(ping));

  const col = send({ type: 'COLLECT' });
  assert.ok(col.text.includes('홍길동') && col.text.includes('\n'), '문단 경계에 줄바꿈');
  assert.equal(col.platform, 'demo');
  const name = col.text.indexOf('홍길동'), tel = col.text.indexOf('010-1234-5678'), mail = col.text.indexOf('abc123@example.com');
  const items = [
    { itemId: 'it-0', type: '성명', text: '홍길동', start: name, end: name + 3 },
    { itemId: 'it-1', type: '전화번호', text: '010-1234-5678', start: tel, end: tel + 13 },
    { itemId: 'it-2', type: '이메일', text: 'abc123@example.com', start: mail, end: mail + 18 },
  ];
  assert.deepEqual(send({ type: 'SET_RESULT', snapshotId: col.snapshotId, items }), { ok: true });
  assert.equal(send({ type: 'SET_RESULT', snapshotId: 'stale', items }).reason, 'body_changed');
  // 단어만 칠한다 (문장 전체가 아니다). 아직 고른 것이 없으므로 모두 옅게
  assert.deepEqual(painted('pg-found'), ['홍길동', '010-1234-5678', 'abc123@example.com']);
  assert.deepEqual(painted('pg-chosen'), []);
  assert.equal(doc.getElementById('editor').querySelectorAll('mark,span').length, 0, '칠해도 본문 DOM은 그대로');
  console.log('1-2 수집, 스냅샷 검증, 단어 하이라이트 OK');

  // 고른 항목은 진하게 (HIGHLIGHT selected)
  const hl = send({ type: 'HIGHLIGHT', selected: ['it-1', 'nope'] });
  assert.equal(hl.ok, true); assert.equal(hl.count, 3);
  assert.deepEqual(painted('pg-chosen'), ['010-1234-5678']);
  assert.deepEqual(painted('pg-found'), ['홍길동', 'abc123@example.com']);
  console.log('1-3 고른 항목 진하게 OK');

  // 문장 일부(CONTEXT): 그 단어가 든 문단 안에서 앞뒤 20자까지. 스냅샷이 다르면 비움
  const cx = send({ type: 'CONTEXT', snapshotId: col.snapshotId, itemIds: ['it-0', 'it-2', 'nope'] });
  assert.equal(cx['it-0'].before, '저는 '); assert.equal(cx['it-0'].after, '이고, 연락은 010-1234-567…');
  assert.equal(cx['it-2'].before, '이메일은 '); assert.equal(cx['it-2'].after, ' 입니다.');
  assert.ok(!('nope' in cx));
  assert.deepEqual(send({ type: 'CONTEXT', snapshotId: 'stale', itemIds: ['it-0'] }), {});
  console.log('1-4 CONTEXT OK');

  const st = send({ type: 'STYLE', itemIds: ['it-0'] });
  assert.ok(st['it-0'].fontSize > 0 && st['it-0'].ascent > 0, '측정 실패 시 기본값');
  console.log('1-5 STYLE OK', JSON.stringify(st['it-0']));

  // 자동 삽입: 같은 문단의 두 단어(it-0, it-1)를 한 번에 그림으로 바꾼다. 문단 수와 나머지 글자는 그대로
  const before = [...doc.querySelectorAll('#editor p')].map((p) => p.textContent);
  const out = await sendAsync({ type: 'INSERT', items: [IMG('it-0'), IMG('it-1')] });
  assert.equal(out.length, 2); assert.ok(out.every((r) => r.ok === true && r.reason === ''), JSON.stringify(out));
  const ps = [...doc.querySelectorAll('#editor p')];
  assert.equal(ps.length, 4, '문단이 갈라지지 않음'); assert.equal(doc.querySelectorAll('#editor figure').length, 0);
  assert.equal(ps[1].textContent, '저는 이고, 연락은 로 하시면 됩니다.');
  assert.deepEqual([ps[0], ps[2], ps[3]].map((p) => p.textContent), [before[0], before[2], before[3]], '다른 문단은 그대로');
  const imgs = ps[1].querySelectorAll('img');
  assert.equal(imgs.length, 2);
  for (const im of imgs) {
    assert.equal(im.alt, '가려진 정보'); assert.equal(im.style.verticalAlign, '-4px'); assert.equal(im.style.display, 'inline');
    assert.ok(im.src.startsWith('data:image/png'));
  }
  assert.equal(imgs[0].previousSibling.data, '저는 ');
  // 결과를 서비스 워커에 남긴다 (원문 없음)
  const results = sent.filter((m) => m.type === 'INSERT_RESULT').map((m) => m.result);
  assert.deepEqual(results.map((f) => f.itemId), ['it-0', 'it-1']); assert.ok(results.every((f) => f.ok));
  assert.ok(!JSON.stringify(results).includes('홍길동') && !JSON.stringify(results).includes('010-'), '결과에 원문 없음');
  // 넣은 단어는 칠하기에서 빠지고, 넣은 것을 본문 변경으로 알리지 않는다
  assert.deepEqual(painted('pg-chosen'), []); assert.deepEqual(painted('pg-found'), ['abc123@example.com']);
  await sleep(700);
  assert.equal(sent.filter((m) => m.type === 'BODY_CHANGED').length, 0, '우리가 넣은 것은 본문 변경이 아님');
  console.log('1-6 자동 삽입(같은 문단 두 단어) OK ->', ps[1].innerHTML.replace(/ style="[^"]*"/g, '').replace(/ src="[^"]*"/g, ''));

  // 아직 남은 단어도 위치가 맞다 (Range가 따라 움직였다)
  const out2 = await sendAsync({ type: 'INSERT', items: [IMG('it-2')] });
  assert.equal(out2[0].ok, true);
  assert.equal(ps[2].textContent, '이메일은  입니다.'); assert.equal(ps[2].querySelectorAll('img').length, 1);
  console.log('1-7 앞 단어를 바꾼 뒤에도 뒤 단어 자리가 맞음 OK');

  // 사용자가 본문을 고치면 BODY_CHANGED 알림
  ps[3].firstChild.data = '숙박은 ' + ps[3].firstChild.data.slice(4); // 사용자가 직접 고침
  await sleep(600);
  const bc = sent.find((m) => m.type === 'BODY_CHANGED');
  assert.ok(bc && bc.snapshotId === col.snapshotId, 'BODY_CHANGED 전송');
  console.log('1-8 본문 변경 감지 OK');
}

// 1b. 분석한 뒤 그 단어가 바뀌었으면 넣지 않는다 (changed). 다른 단어는 넣는다
{
  const { send, sendAsync, sent, doc } = boot(demoHtml, 'http://localhost:8000/demo');
  const col = send({ type: 'COLLECT' });
  const name = col.text.indexOf('홍길동'), tel = col.text.indexOf('010-1234-5678');
  send({ type: 'SET_RESULT', snapshotId: col.snapshotId, items: [
    { itemId: 'it-0', type: '성명', text: '홍길동', start: name, end: name + 3 },
    { itemId: 'it-1', type: '전화번호', text: '010-1234-5678', start: tel, end: tel + 13 },
  ] });
  const p = doc.querySelectorAll('#editor p')[1];
  const tn = [...p.childNodes].find((n) => n.data && n.data.includes('홍길동'));
  tn.replaceData(tn.data.indexOf('홍길동'), 3, '홍길순'); // 사용자가 타이핑으로 고치는 것과 같은 방식 (같은 글자 노드의 다른 단어 Range는 따라 움직인다)
  const out = await sendAsync({ type: 'INSERT', items: [IMG('it-0'), IMG('it-1'), IMG('none')] });
  assert.equal(out[0].ok, false); assert.equal(out[0].reason, 'changed');
  assert.equal(out[1].ok, true);
  assert.equal(out[2].ok, false); assert.equal(out[2].reason, 'changed', '모르는 항목은 넣지 않음');
  assert.ok(p.textContent.includes('홍길순'), '바뀐 단어는 건드리지 않음');
  assert.equal(p.querySelectorAll('img').length, 1);
  assert.equal(sent.filter((m) => m.type === 'INSERT_RESULT').length, 3, '실패도 결과로 남김');
  console.log('1b 바뀐 단어는 넣지 않음(changed) OK');
}

// 1c. 직접 추가: 드래그한 글자와 본문의 같은 글자를 항목으로 더하고 고른 상태로 칠한다
{
  const { send, sendAsync, doc, painted } = boot(demoHtml, 'http://localhost:8000/demo');
  assert.equal(send({ type: 'ADD_SELECTION' }).reason, 'no_result', '분석 전에는 받지 않음');
  const col = send({ type: 'COLLECT' });
  const name = col.text.indexOf('홍길동'), tel = col.text.indexOf('010-1234-5678');
  send({ type: 'SET_RESULT', snapshotId: col.snapshotId, items: [
    { itemId: 'it-0', type: '성명', text: '홍길', start: name, end: name + 2 }, // 모델이 이름 일부만 잡은 경우
    { itemId: 'it-1', type: '전화번호', text: '010-1234-5678', start: tel, end: tel + 13 },
  ] });
  const ps = doc.querySelectorAll('#editor p');
  const drag = (p, word, extra = 0) => {
    const t = p.firstChild; const i = t.data.indexOf(word);
    const r = doc.createRange(); r.setStart(t, i); r.setEnd(t, i + word.length + extra);
    const s = doc.getSelection(); s.removeAllRanges(); s.addRange(r);
  };
  assert.equal(send({ type: 'ADD_SELECTION' }).reason, 'no_selection');

  // 뒤 공백까지 잡혀도 뺀다. 같은 글자(첫 문단의 '바다')도 함께 더한다
  drag(ps[3], '바다', 1);
  let r = send({ type: 'ADD_SELECTION' });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.deepEqual(r.items.map((i) => [i.itemId, i.text, i.source]), [['mk-1', '바다', 'manual'], ['mk-2', '바다', 'manual']]);
  assert.deepEqual(r.removed, []); assert.equal(r.snapshotId, col.snapshotId);
  assert.deepEqual(painted('pg-chosen'), ['바다', '바다']);
  console.log('1c-1 드래그한 글자와 같은 글자 추가 OK');

  // 일부만 잡힌 항목을 감싸면 그 항목을 대신한다. 기존 항목 안이면 overlap, 그대로 같은 자리뿐이면 already
  drag(ps[1], '홍길동');
  r = send({ type: 'ADD_SELECTION' });
  assert.deepEqual(r.removed, ['it-0']); assert.deepEqual(r.items.map((i) => i.text), ['홍길동']);
  drag(ps[1], '길동'); assert.equal(send({ type: 'ADD_SELECTION' }).reason, 'overlap');
  drag(ps[1], '010-1234-5678'); assert.equal(send({ type: 'ADD_SELECTION' }).reason, 'already');
  console.log('1c-2 겹친 항목 처리 OK');

  // 문단을 넘으면 받지 않는다. 직접 추가한 항목도 같은 방법으로 넣는다. 사용자가 본문을 고친 뒤에는 받지 않는다
  { const s = doc.getSelection(); const rg = doc.createRange(); rg.setStart(ps[2].firstChild, 5); rg.setEnd(ps[3].firstChild, 3); s.removeAllRanges(); s.addRange(rg); }
  assert.equal(send({ type: 'ADD_SELECTION' }).reason, 'bad_selection');
  const out = await sendAsync({ type: 'INSERT', items: [IMG('mk-1')] });
  assert.equal(out[0].ok, true); assert.ok(!ps[0].textContent.includes('바다'));
  ps[3].firstChild.data = ps[3].firstChild.data.replace('숙소는', '숙박은'); // 사용자가 직접 고침
  drag(ps[3], '호텔');
  assert.equal(send({ type: 'ADD_SELECTION' }).reason, 'body_edited');
  console.log('1c-3 문단 넘김·넣기·본문 변경 OK');
}

// ================= 2. 티스토리 어댑터 =================
{
  const html = '<body><div id="editor" contenteditable="true"><p>저는 홍길동이고, 연락은 010-1234-5678로 하시면 됩니다.</p></div></body>';
  const { w, send, sendAsync, sent, doc } = boot(html, 'https://blog.tistory.com/manage/newpost/');
  const ping = send({ type: 'PING' });
  assert.equal(ping.platform, 'tistory'); assert.equal(ping.level, 'full'); assert.equal(ping.saveGuard.used, true);
  assert.equal(ping.saveGuard.connected, false);
  doc.documentElement.dataset.pgHook = 'ok:1:6.8'; doc.documentElement.dataset.pgHookTiming = 'early';
  assert.equal(send({ type: 'PING' }).saveGuard.connected, true);
  assert.equal(send({ type: 'PING' }).saveGuard.timing, 'early');
  doc.documentElement.dataset.pgHook = 'no-editor'; assert.equal(send({ type: 'PING' }).saveGuard.connected, false); doc.documentElement.dataset.pgHook = 'ok:1:6.8';
  const col = send({ type: 'COLLECT' });
  assert.equal('modes' in col, false);
  send({ type: 'SET_RESULT', snapshotId: col.snapshotId, items: [{ itemId: 'it-0', type: '성명', text: '홍길동', start: 3, end: 6 }] });
  // 저장 보정 모듈이 있으면 저장될 HTML에서 같은 줄인지 값을 남긴다 (여기서는 보정 모듈 대신 값을 흉내 낸다)
  doc.addEventListener('pg:check', () => { doc.documentElement.dataset.pgSaveCheck = '1/1'; });
  const t0 = Date.now();
  const out = await sendAsync({ type: 'INSERT', items: [IMG('it-0')] });
  assert.ok(Date.now() - t0 >= 1400, '티스토리는 되돌리는지 보려고 1.5초 기다린다');
  assert.equal(out[0].ok, true); assert.equal(out[0].saveCheck, '1/1');
  const p = doc.querySelector('#editor p');
  const img = p.querySelector('img');
  assert.ok(img && img.src.startsWith('data:image/png') && img.parentElement === p);
  assert.equal(p.textContent, '저는 이고, 연락은 010-1234-5678로 하시면 됩니다.');
  console.log('2-1 티스토리 자동 삽입 OK', JSON.stringify(out[0]));
}
console.log('ALL CONTENT TESTS PASSED');
