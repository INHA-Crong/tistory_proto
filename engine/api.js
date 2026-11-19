// 엔진 입구 (엔진): UI(사이드 패널)가 부르는 유일한 입구. 패널 페이지에서 돈다. (v0.5에서는 sidepanel.js 안에 섞여 있었다)
//  분석: 서비스 워커에 요청하고 결과를 UI에 알린다
//  선택 표시: 고른 항목을 공통 코어에 알려 본문 하이라이트를 진하게 한다
//  변환: 공통 코어에서 글꼴 측정값을 받아 난독화(렌더링 워커)를 부른다 (FR-07)
//  넣기: 변환한 그림을 공통 코어에 보내 본문의 그 단어 자리에 바로 넣고, 결과를 돌려준다 (FR-09)
// 패널 페이지에 두는 이유: 렌더링 워커(Web Worker)는 확장 페이지에서만 만들 수 있다 (서비스 워커, 콘텐츠 스크립트는 안 됨).
(() => {
  const WORKER_URL = '../obfuscation/render-worker.js';
  const RENDER_TIMEOUT_MS = 10000;

  let tabId = null; // 분석한 탭
  let items = []; // 분석 결과 항목 (itemId, type, text)
  const results = new Map(); // itemId → 렌더링 결과 (PNG Blob, dataUrl 등. UI에는 view()만 준다)
  let worker = null;
  let workerState = { worker: 'starting' };
  let seq = 0;
  const waiters = new Map();
  const listeners = { state: new Set(), result: new Set(), status: new Set() };
  const emit = (name, value) => listeners[name].forEach((cb) => cb(value));

  // ---- 난독화 (렌더링 워커)
  function startWorker() {
    workerState = { worker: 'starting' };
    emit('status', workerState);
    worker = new Worker(WORKER_URL);
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'READY') {
        workerState = m.ok ? { worker: 'ready' } : { worker: 'failed', reason: m.reason };
        emit('status', workerState);
      } else if (m.type === 'RENDERED' && waiters.has(m.reqId)) {
        waiters.get(m.reqId)(m);
      }
    };
    worker.postMessage({ type: 'INIT' });
  }

  // 항목 하나를 워커에 보낸다. 10초를 넘기면 워커를 끝내고 이 항목만 실패로 둔다
  function renderOne(item, style) {
    return new Promise((resolve) => {
      const reqId = ++seq;
      const timer = setTimeout(() => {
        waiters.delete(reqId);
        worker.terminate();
        startWorker();
        resolve({ ok: false, error: 'timeout' });
      }, RENDER_TIMEOUT_MS);
      waiters.set(reqId, (m) => {
        clearTimeout(timer);
        waiters.delete(reqId);
        resolve(m);
      });
      worker.postMessage({ type: 'RENDER', reqId, text: item.text, style, scale: 2 });
    });
  }

  function toDataUrl(blob) {
    return new Promise((res) => {
      const fr = new FileReader();
      fr.onload = () => res(fr.result);
      fr.readAsDataURL(blob);
    });
  }

  // UI에 주는 변환 결과 (미리보기에 필요한 것만)
  function view(r) {
    if (!r.ok) return { ok: false, error: r.error };
    return {
      ok: true,
      previewUrl: r.url,
      displayWidth: r.displayWidth,
      displayHeight: r.displayHeight,
      fonts: r.fonts,
      warnings: r.warnings,
    };
  }

  // ---- 서비스 워커와 탭
  async function activeTabId() {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    return tab ? tab.id : null;
  }

  async function ask(msg) {
    try {
      return await chrome.runtime.sendMessage(msg);
    } catch {
      return null;
    }
  }

  function adopt(s) {
    tabId = s.tabId;
    items = s.items || [];
    results.clear();
  }

  // ---- UI가 부르는 함수 (api 계약)
  const api = {
    // 분석 (FR-02). opts.tabId는 시험용이고, 없으면 지금 보고 있는 탭
    async analyze(opts = {}) {
      const id = opts.tabId ?? (await activeTabId());
      emit('state', { tabId: id, status: 'analyzing' });
      const s = (await ask({ type: 'ANALYZE_REQUEST', tabId: id })) || { tabId: id, status: 'failed', reason: 'engine_error' };
      if (s.status === 'done') adopt(s);
      emit('state', s);
      return s;
    },

    // 패널을 다시 열었을 때 그 탭의 마지막 분석 결과 (FR-05). 있으면 onState로도 알린다
    async getState(opts = {}) {
      const id = opts.tabId ?? (await activeTabId());
      const s = await ask({ type: 'GET_STATE', tabId: id });
      if (s && s.status === 'done') {
        adopt(s);
        emit('state', s);
      }
      return s;
    },

    // 선택 표시: 고른 항목은 진하게, 나머지 탐지 항목은 옅게 본문에 칠한다
    async select(itemIds) {
      if (tabId == null) return { ok: false, reason: 'no_tab' };
      try {
        await chrome.tabs.sendMessage(tabId, { type: 'HIGHLIGHT', selected: itemIds });
      } catch {
        return { ok: false, reason: 'disconnected' };
      }
      return { ok: true };
    },

    // 변환 (FR-07): 이미 성공한 항목은 다시 그리지 않는다. 항목마다 끝나는 대로 onResult
    async convert(itemIds) {
      const batch = items;
      const todo = items.filter((i) => itemIds.includes(i.itemId) && !(results.get(i.itemId) || {}).ok);
      if (!todo.length) return { ok: true };
      try {
        const styles = await chrome.tabs.sendMessage(tabId, { type: 'STYLE', itemIds: todo.map((i) => i.itemId) });
        for (const item of todo) {
          const r = await renderOne(item, styles[item.itemId]);
          if (items !== batch) break; // 그 사이 다시 탐지했다. 항목 ID가 겹치므로 이전 목록의 결과는 버린다
          if (r.ok) {
            r.url = URL.createObjectURL(r.png);
            r.dataUrl = await toDataUrl(r.png);
          }
          results.set(item.itemId, r);
          emit('result', { itemId: item.itemId, ...view(r) });
        }
      } catch {
        return { ok: false, reason: 'disconnected' };
      }
      return { ok: true };
    },

    // 넣기 (FR-09): 변환에 성공한 항목의 그림을 본문의 그 단어 자리에 바로 넣는다. results에 항목마다 결과
    async insert(itemIds) {
      const list = itemIds
        .filter((id) => (results.get(id) || {}).ok)
        .map((itemId) => {
          const r = results.get(itemId);
          return { itemId, dataUrl: r.dataUrl, displayWidth: r.displayWidth, displayHeight: r.displayHeight, baselineDepth: r.baselineDepth };
        });
      if (!list.length) return { ok: true, results: [] };
      let out;
      try {
        out = await chrome.tabs.sendMessage(tabId, { type: 'INSERT', items: list });
      } catch {
        return { ok: false, reason: 'disconnected' };
      }
      if (!Array.isArray(out)) return { ok: false, reason: 'disconnected' }; // 콘텐츠 스크립트가 답하지 못함
      return { ok: true, results: out };
    },

    onState: (cb) => listeners.state.add(cb),
    onResult: (cb) => listeners.result.add(cb),
    // 렌더링 워커 상태. 등록하자마자 지금 상태로 한 번 부른다
    onStatus: (cb) => {
      listeners.status.add(cb);
      cb(workerState);
    },
  };

  // 분석한 탭이 새로 열렸다 (새로고침, 수정 화면으로 이동 등). 그 페이지의 공통 코어는 처음 상태라 다시 분석해야 한다
  chrome.runtime.onMessage.addListener((m) => {
    if (m.type !== 'TAB_RESET' || m.tabId !== tabId) return;
    items = [];
    results.clear();
    emit('state', { tabId, status: 'reset' });
  });

  globalThis.PGApi = api;
  startWorker();
})();
