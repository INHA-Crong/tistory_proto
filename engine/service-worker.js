// 서비스 워커 (엔진): 분석 요청 처리, 중복 요청 막기, 캐시, 탭별 상태(세션 저장소), 모델 서버 호출.
// (v0.5까지 이름: background.js) 모델 서버는 아직 없어서 가짜 서버(fake-server.js)를 부른다.
// 실제 서버가 생기면 detect()만 fetch로 바꾸면 된다.
importScripts('fake-server.js');

const SERVER_TIMEOUT_MS = 5000; // FR-02: 5초 안에 응답이 없으면 "서버 응답 오류"
const inflight = new Map(); // tabId → 진행 중인 분석. 같은 탭의 요청이 겹치면 하나만 보낸다

// 툴바 아이콘을 누르면 사이드 패널을 연다
chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
});

// ---- 모델 서버 호출 (지금은 가짜 서버)
// 실제 서버로 바꿀 때의 모양:
//   const res = await fetch(`${SERVER_URL}/v1/analyze`, {
//     method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text, platform }),
//   });
//   if (!res.ok) throw new Error(`http_${res.status}`);
//   return res.json();
async function detect(text, platform) {
  return PGFakeServer.analyze({ text, platform });
}

function withTimeout(promise, ms) {
  let timer;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), ms);
  });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function sha256(s) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---- 탭별 상태: chrome.storage.session (메모리에만 저장되고 브라우저를 끄면 사라진다)
// 서비스 워커는 쉬면 꺼질 수 있으므로 전역 변수가 아니라 여기에 둔다
const keyOf = (tabId) => `tab:${tabId}`;
async function loadState(tabId) {
  const k = keyOf(tabId);
  return (await chrome.storage.session.get(k))[k] || null;
}
const saveState = (tabId, s) => chrome.storage.session.set({ [keyOf(tabId)]: s });
const clearState = (tabId) => chrome.storage.session.remove(keyOf(tabId));

// 엔진 입구(UI 쪽)에 보내는 모양: 위치·해시·문장 같은 엔진 안의 값은 빼고 항목은 ID·유형·문자열만
function publicState(s) {
  const { hash, sentences, ...rest } = s;
  return { ...rest, items: (s.items || []).map(({ itemId, type, text }) => ({ itemId, type, text })) };
}

async function sendTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    return null; // 콘텐츠 스크립트가 없는 탭
  }
}

async function analyzeTab(tabId) {
  // 1. 수집 (공통 코어)
  const page = tabId == null ? null : await sendTab(tabId, { type: 'COLLECT' });
  if (!page || page.error) return { tabId, status: 'unsupported', reason: (page && page.error) || 'no_page', diag: page && page.diag };
  const base = { tabId, site: page.site, inFrame: page.inFrame, hook: page.hook, capabilities: page.capabilities };

  // 2. 탐지: 직전과 같은 본문이면 서버에 다시 묻지 않는다
  const hash = await sha256(`${page.site.name}\n${page.text}`);
  const prev = await loadState(tabId);
  let result;
  if (prev && prev.status === 'done' && prev.hash === hash) {
    result = { items: prev.items, sentences: prev.sentences, partial: prev.partial, warning: prev.warning };
  } else {
    try {
      result = await withTimeout(detect(page.text, page.site.name), SERVER_TIMEOUT_MS);
    } catch {
      return { ...base, status: 'failed', reason: 'server_error' };
    }
  }

  // 3. 위치는 브라우저 문자열 기준이어야 한다. 위치와 문자열이 어긋난 항목은 버린다
  const items = (result.items || [])
    .filter((it) => page.text.slice(it.start, it.end) === it.text)
    .map((it, i) => ({ itemId: `it-${i}`, type: it.type, text: it.text, start: it.start, end: it.end, method: it.method }));

  // 4. 결과를 공통 코어에 알려 준다 (측정·보정에 항목 위치가 필요하다)
  const accepted = await sendTab(tabId, { type: 'SET_RESULT', snapshotId: page.snapshotId, items });
  if (!accepted) return { ...base, status: 'failed', reason: 'disconnected' };

  // 5. 탭별 결과 저장
  const state = {
    ...base,
    status: 'done',
    hash,
    items,
    sentences: result.sentences || [],
    partial: !!result.partial,
    warning: result.warning || null,
  };
  await saveState(tabId, state);
  return state;
}

function requestAnalyze(tabId) {
  if (inflight.has(tabId)) return inflight.get(tabId);
  const p = analyzeTab(tabId)
    .catch(() => ({ tabId, status: 'failed', reason: 'engine_error' }))
    .finally(() => inflight.delete(tabId));
  inflight.set(tabId, p);
  return p;
}

chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (m.type === 'ANALYZE_REQUEST') {
    requestAnalyze(m.tabId).then((s) => reply(publicState(s)));
    return true;
  }
  if (m.type === 'GET_STATE') {
    loadState(m.tabId).then((s) => reply(s ? publicState(s) : null));
    return true;
  }
  return undefined; // FIX_RESULT 같은 다른 메시지는 엔진 입구가 받는다
});

// 탭을 닫거나 새로고침·이동하면 그 탭의 결과를 지운다 (공통 코어의 위치 지도도 함께 사라지기 때문)
chrome.tabs.onRemoved.addListener((tabId) => {
  clearState(tabId);
});
// 패널에도 알려, 이전 페이지의 목록으로 복사·붙여넣기를 하지 않게 한다 (예: 글 보기에서 수정 화면으로 이동)
chrome.tabs.onUpdated.addListener((tabId, info) => {
  if (info.status !== 'loading') return;
  clearState(tabId);
  chrome.runtime.sendMessage({ type: 'TAB_RESET', tabId }).catch(() => {}); // 패널이 닫혀 있으면 받을 곳이 없다
});
