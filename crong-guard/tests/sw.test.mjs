import assert from 'node:assert/strict';
const EXT = new URL('../extension', import.meta.url).pathname;

// ---- 가짜 chrome ----
const session = {};
const sent = [];        // tabs.sendMessage 기록
const broadcast = [];   // runtime.sendMessage 기록 (TAB_STATE)
let contentBehavior = {};
const msgListeners = [];
globalThis.chrome = {
  storage: { session: {
    get: async (k) => ({ [k]: session[k] }),
    set: async (o) => Object.assign(session, JSON.parse(JSON.stringify(o))),
    remove: async (k) => { delete session[k]; },
  } },
  tabs: {
    sendMessage: async (tabId, msg) => { sent.push(msg.type); return contentBehavior[msg.type](msg); },
    onUpdated: { addListener() {} }, onRemoved: { addListener() {} },
  },
  runtime: { sendMessage: async (m) => { broadcast.push(m); throw new Error('no receiver'); }, onMessage: { addListener: (f) => msgListeners.push(f) }, onInstalled: { addListener() {} } },
  sidePanel: { setPanelBehavior: async () => {} },
};

const text = '저는 홍길동이고 연락은 010-1234-5678 입니다.';
const good = { sentences: [{ start: 0, end: text.length, contains: true }],
  detections: [
    { type: '성명', text: '홍길동', start: 3, end: 6, source: 'model', confidence: 0.9 },
    { type: '전화번호', text: '010-1234-5678', start: 13, end: 26, source: 'regex' },
    { type: '주소', text: '없는문자', start: 0, end: 4, source: 'model' },     // 본문과 안 맞음 -> 제거
    { type: '성명', text: '홍', start: 99, end: 100, source: 'model' },         // 범위 밖 -> 제거
  ], partial: false, warnings: [] };

let fetchCalls = 0; let fetchImpl;
globalThis.fetch = async (url, init) => { fetchCalls++; return fetchImpl(url, init); };

const { onAnalyzeRequest } = await import(EXT + '/background/analyze.js');
const { tabStore } = await import(EXT + '/background/tab-store.js');
const { CONFIG } = await import(EXT + '/config.js');
CONFIG.SERVER_TIMEOUT_MS = 100; // 시험용

const ok = (b, s = 200) => ({ ok: s < 300, status: s, json: async () => b });
let snapN = 0;
contentBehavior = {
  COLLECT: async () => ({ text, snapshotId: `s${++snapN}`, platform: 'demo' }),
  SET_RESULT: async () => ({ ok: true }),
  HIGHLIGHT: async () => ({ ok: true }),
};

// 1) 정상 경로
fetchImpl = async () => ok(good);
let st = await onAnalyzeRequest(7);
assert.equal(st.status, 'done');
assert.equal(st.items.length, 2, '맞지 않는 항목 2개는 걸러져야 함');
assert.deepEqual(st.items.map(i => i.itemId), ['it-0', 'it-1']);
assert.deepEqual(sent.slice(-2), ['COLLECT', 'SET_RESULT'], '단어 칠하기는 콘텐츠 코어가 SET_RESULT 안에서 한다 (HIGHLIGHT는 고른 항목을 바꿀 때만)');
assert.equal(fetchCalls, 1);
const firstAnalysis = st.analysisId;
// 문장 번호(1부터)는 서버가 준 문장 목록에서 구한다. 문장 목록이 없으면 null
{
  const { validateResult } = await import(EXT + '/background/validate.js');
  const t = '가나다. 홍길동입니다. 끝';
  const r = validateResult(t, {
    detections: [{ type: '성명', text: '홍길동', start: 5, end: 8, source: 'model' }],
    sentences: [{ start: 0, end: 4, contains: false }, { start: 4, end: 12, contains: true }, { start: 12, end: 14, contains: false }],
  });
  assert.equal(r.items[0].sentence, 2);
  assert.equal(validateResult(t, { detections: [{ type: '성명', text: '홍길동', start: 5, end: 8 }] }).items[0].sentence, null);
  assert.ok(!('context' in r.items[0]), '문장 일부는 항목에 저장하지 않는다');
}
assert.ok(!JSON.stringify(session).includes('저는 홍길동이고 연락은'), '본문 원문이 저장소에 남으면 안 됨');
console.log('1 정상 경로 OK');

// 2) 같은 본문 -> 서버 재요청 없이 캐시, 선택 유지
await tabStore.patch(7, { selected: ['it-1'] });
st = await onAnalyzeRequest(7);
assert.equal(fetchCalls, 1, '캐시 사용 시 서버 호출 없음');
assert.equal(st.analysisId, firstAnalysis);
assert.deepEqual(st.selected, ['it-1']);
console.log('2 캐시 OK');

// 3) 동시에 두 번 -> 서버 요청 1번
await tabStore.clear(8); fetchCalls = 0;
fetchImpl = async () => { await new Promise(r => setTimeout(r, 30)); return ok(good); };
const [a, b] = await Promise.all([onAnalyzeRequest(8), onAnalyzeRequest(8)]);
assert.equal(fetchCalls, 1); assert.equal(a.analysisId, b.analysisId);
console.log('3 중복 요청 합류 OK');

// 4) 타임아웃 -> server_error
await tabStore.clear(9);
fetchImpl = (url, init) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new Error('abort'))));
st = await onAnalyzeRequest(9);
assert.equal(st.status, 'failed'); assert.equal(st.error, 'server_error');
console.log('4 타임아웃 OK');

// 5) 413 -> too_long, 500 -> server_error, 403 -> server_error
for (const [code, want] of [[413, 'too_long'], [500, 'server_error'], [403, 'server_error'], [429, 'server_error']]) {
  await tabStore.clear(10);
  fetchImpl = async () => ok({}, code);
  st = await onAnalyzeRequest(10);
  assert.equal(st.error, want, `HTTP ${code}`);
}
console.log('5 HTTP 오류 매핑 OK');

// 6) 빈 본문 / 10,000자 초과는 서버에 보내지 않음
for (const [t, want] of [['   ', 'empty_body'], ['가'.repeat(10001), 'too_long']]) {
  await tabStore.clear(11); fetchCalls = 0;
  contentBehavior.COLLECT = async () => ({ text: t, snapshotId: 'x', platform: 'demo' });
  st = await onAnalyzeRequest(11);
  assert.equal(st.error, want); assert.equal(fetchCalls, 0);
}
console.log('6 본문 검사 OK');

// 7) 작성창 없음 / 페이지 없음(콘텐츠 스크립트 미주입) / SET_RESULT 거절
await tabStore.clear(12);
contentBehavior.COLLECT = async () => ({ error: 'no_editor' });
assert.equal((await onAnalyzeRequest(12)).error, 'no_editor');
await tabStore.clear(12);
contentBehavior.COLLECT = async () => { throw new Error('Receiving end does not exist'); };
assert.equal((await onAnalyzeRequest(12)).error, 'unsupported_page');
await tabStore.clear(12);
contentBehavior.COLLECT = async () => ({ text, snapshotId: 'z', platform: 'demo' });
contentBehavior.SET_RESULT = async () => ({ ok: false, reason: 'body_changed' });
fetchImpl = async () => ok(good);
assert.equal((await onAnalyzeRequest(12)).error, 'body_changed');
console.log('7 작성창/페이지/본문 변경 OK');

// 8) partial + warnings 전달
await tabStore.clear(13);
contentBehavior.SET_RESULT = async () => ({ ok: true });
fetchImpl = async () => ok({ ...good, partial: true, warnings: ['일부 유형을 탐지하지 못했습니다.'] });
st = await onAnalyzeRequest(13);
assert.equal(st.partial, true); assert.deepEqual(st.warnings, ['일부 유형을 탐지하지 못했습니다.']);
console.log('8 partial OK');

// 9) 고른 항목: 저장하고 콘텐츠 코어에 알려 그 단어를 진하게 칠하게 한다. 같은 본문을 다시 분석하면 이전 선택을 다시 알린다
await import(EXT + '/background/service-worker.js');
const swMsg = msgListeners[msgListeners.length - 1];
const ask = (m) => new Promise((res) => swMsg(m, {}, res));
await tabStore.clear(14);
contentBehavior.SET_RESULT = async () => ({ ok: true });
fetchImpl = async () => ok(good);
await onAnalyzeRequest(14);
let seen = null;
contentBehavior.HIGHLIGHT = async (m) => { seen = m; return { ok: true }; };
assert.deepEqual(await ask({ type: 'SELECT_SET', tabId: 14, itemIds: ['it-1', 'nope'] }), { ok: true });
assert.deepEqual(seen.selected, ['it-1'], '없는 항목은 걸러서 알림');
assert.deepEqual((await tabStore.get(14)).selected, ['it-1']);
seen = null;
st = await onAnalyzeRequest(14); // 같은 본문 -> 캐시
assert.deepEqual(st.selected, ['it-1']); assert.deepEqual(seen && seen.selected, ['it-1'], '캐시된 분석 뒤 선택 다시 알림');
contentBehavior.HIGHLIGHT = async () => { throw new Error('no page'); };
assert.deepEqual(await ask({ type: 'SELECT_SET', tabId: 14, itemIds: ['it-0'] }), { ok: true }, '페이지가 없어도 선택은 저장');
assert.deepEqual((await tabStore.get(14)).selected, ['it-0']);
console.log('9 선택 전달 OK');

// 10) 직접 추가: 콘텐츠 코어가 만든 항목을 목록 끝에 붙이고 고른 상태로 둔다. 감싸서 바뀐 항목은 목록과 선택에서 뺀다
assert.deepEqual(await ask({ type: 'ADD_SELECTION_REQUEST', tabId: 99 }), { ok: false, reason: 'no_result' });
await tabStore.clear(15);
contentBehavior.HIGHLIGHT = async () => ({ ok: true });
await onAnalyzeRequest(15);
await tabStore.patch(15, { selected: ['it-0', 'it-1'] });
const snap15 = (await tabStore.get(15)).snapshotId;
const mk = { itemId: 'mk-1', type: '직접 추가', text: '홍길동이', start: 3, end: 7, source: 'manual' };
contentBehavior.ADD_SELECTION = async () => ({ ok: true, snapshotId: snap15, items: [mk], removed: ['it-0'] });
const nb = broadcast.length;
assert.deepEqual(await ask({ type: 'ADD_SELECTION_REQUEST', tabId: 15 }), { ok: true, added: 1, removed: 1 });
st = await tabStore.get(15);
assert.deepEqual(st.items.map((i) => i.itemId), ['it-1', 'mk-1']); assert.deepEqual(st.selected, ['it-1', 'mk-1']);
assert.ok(broadcast.length > nb, '패널에 바뀐 상태를 알림');
contentBehavior.ADD_SELECTION = async () => ({ ok: false, reason: 'no_selection' });
assert.deepEqual(await ask({ type: 'ADD_SELECTION_REQUEST', tabId: 15 }), { ok: false, reason: 'no_selection' });
contentBehavior.ADD_SELECTION = async () => ({ ok: true, snapshotId: 'old', items: [mk], removed: [] });
assert.equal((await ask({ type: 'ADD_SELECTION_REQUEST', tabId: 15 })).reason, 'body_changed', '다른 분석의 결과는 받지 않음');
contentBehavior.ADD_SELECTION = async () => { throw new Error('no page'); };
assert.equal((await ask({ type: 'ADD_SELECTION_REQUEST', tabId: 15 })).reason, 'page_lost');
console.log('10 직접 추가 OK');
console.log('ALL SW TESTS PASSED');
