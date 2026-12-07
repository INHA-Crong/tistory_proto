// 엔진 입구 (설계서 3.1.4). UI가 부르는 유일한 입구이고, 변환과 본문에 넣기의 순서를 지휘한다.
// 분석은 서비스 워커가 끝까지 맡으므로 여기서는 요청만 보낸다 (패널이 닫혀도 분석은 이어진다).
import { createRenderManager } from './render-manager.js';

const listeners = { state: [], result: [], status: [], tabchange: [] };
const on = (kind, fn) => listeners[kind].push(fn);
function emit(kind, ...args) {
  for (const fn of listeners[kind]) {
    try {
      fn(...args);
    } catch (e) {
      console.error(e);
    }
  }
}

const renderer = createRenderManager({ onStatus: (s) => emit('status', s) });
const results = new Map(); // `${analysisId}:${itemId}` -> 변환 결과 (패널 메모리. 패널을 닫으면 사라진다)
const rkey = (analysisId, itemId) => `${analysisId}:${itemId}`;

async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t || null;
}

// 이 탭이 지원하는 페이지인지. 콘텐츠 스크립트가 응답하면 지원 (FR-10)
async function support(tabId) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'PING' });
    // 지원 수준을 판정할 수 없으면 미지원으로 처리한다 (FR-10)
    return r && r.ok && (r.level === 'full' || r.level === 'partial') ? { supported: true, ...r } : { supported: false };
  } catch {
    return { supported: false };
  }
}

async function analyze(tabId) {
  const state = await chrome.runtime.sendMessage({ type: 'ANALYZE_REQUEST', tabId });
  emit('state', tabId, state, 'state');
  return state;
}

const getState = (tabId) => chrome.runtime.sendMessage({ type: 'GET_STATE', tabId });
const select = (tabId, itemIds) => chrome.runtime.sendMessage({ type: 'SELECT_SET', tabId, itemIds });
// 작성창에서 드래그한 글자(와 같은 글자)를 항목으로 더한다. 결과: { ok, added, removed } 또는 { ok: false, reason }
const addSelection = (tabId) => chrome.runtime.sendMessage({ type: 'ADD_SELECTION_REQUEST', tabId });

const blobToDataUrl = (blob) =>
  new Promise((res) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.readAsDataURL(blob);
  });

// 선택한 항목을 변환한다. 이미 성공한 항목은 건너뛰고, 실패한 항목만 다시 그린다.
// 글꼴 측정은 작성창 안에서만, 그림은 워커가 그리므로 둘을 잇는 순서를 여기서 쥔다
async function convert(tabId, state, itemIds) {
  const todo = (state.items || []).filter((i) => itemIds.includes(i.itemId) && !(results.get(rkey(state.analysisId, i.itemId)) || {}).ok);
  if (!todo.length) return;
  for (const it of todo) results.delete(rkey(state.analysisId, it.itemId)); // 다시 시도하는 항목의 이전 실패 표시를 지운다
  let styles = null;
  try {
    styles = await chrome.tabs.sendMessage(tabId, { type: 'STYLE', itemIds: todo.map((i) => i.itemId) });
  } catch {
    for (const it of todo) {
      results.set(rkey(state.analysisId, it.itemId), { ok: false, reason: 'page_lost' });
      emit('result', tabId, it.itemId);
    }
    return;
  }
  for (const it of todo) {
    const r = await renderer.render(it.text, styles && styles[it.itemId]);
    if (r.ok) {
      r.dataUrl = await blobToDataUrl(r.png);
    }
    results.set(rkey(state.analysisId, it.itemId), r);
    emit('result', tabId, it.itemId);
  }
}

// 항목 하나의 문장 일부를 작성창에서 가져온다. 저장하지 않고 패널 메모리에만 둔다 (원문 비저장)
async function getContext(tabId, state, item) {
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'CONTEXT', snapshotId: state.snapshotId, itemIds: [item.itemId] });
    return (r && r[item.itemId]) || null;
  } catch {
    return null;
  }
}

const getResult = (analysisId, itemId) => results.get(rkey(analysisId, itemId));

// 변환된 항목을 본문의 그 단어 자리에 넣는다. 결과는 항목마다 { itemId, ok, reason, ... } 로 돌려주고,
// 같은 결과를 콘텐츠 스크립트가 서비스 워커에도 남긴다 (패널을 닫았다 열어도 어떤 항목을 넣었는지 알 수 있다)
async function insert(tabId, state, itemIds) {
  const list = [];
  for (const id of itemIds) {
    const r = getResult(state.analysisId, id);
    if (r && r.ok) list.push({ itemId: id, dataUrl: r.dataUrl, displayWidth: r.displayWidth, displayHeight: r.displayHeight, baselineDepth: r.baselineDepth });
  }
  if (!list.length) return [];
  try {
    const out = await chrome.tabs.sendMessage(tabId, { type: 'INSERT', items: list });
    if (Array.isArray(out)) return out;
  } catch {
    /* 아래에서 처리 */
  }
  return list.map((p) => ({ itemId: p.itemId, ok: false, reason: 'page_lost' })); // 콘텐츠 스크립트가 답하지 못함
}

// 서비스 워커가 먼저 보낸 TAB_STATE를 UI 이벤트로 바꾸고, 탭 전환과 페이지 로드를 알린다 (상태는 탭별로 보관된다)
function watch() {
  chrome.runtime.onMessage.addListener((m) => {
    if (m && m.type === 'TAB_STATE') emit('state', m.tabId, m.state || { status: 'idle' }, m.kind);
  });
  chrome.tabs.onActivated.addListener(() => emit('tabchange'));
  chrome.tabs.onUpdated.addListener((tabId, info) => {
    if (info.status === 'complete') emit('tabchange', tabId);
  });
}
watch();

export const engine = {
  on,
  activeTab,
  support,
  analyze,
  getState,
  select,
  addSelection,
  convert,
  insert,
  getResult,
  getContext,
  renderStatus: () => renderer.status(),
};
