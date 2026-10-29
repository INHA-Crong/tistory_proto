// 엔진 입구 (엔진): UI(사이드 패널)가 부르는 유일한 입구. 패널 페이지에서 돈다. (v0.5에서는 sidepanel.js 안에 섞여 있었다)
//  분석: 서비스 워커에 요청하고 결과를 UI에 알린다
//  변환: 공통 코어에서 글꼴 측정값을 받아 난독화(렌더링 워커)를 부른다 (FR-07)
//  복사: 클립보드에 쓰고 공통 코어에 붙여넣기 대기를 등록한다 (FR-08)
//  보정 결과: 공통 코어가 보낸 FIX_RESULT를 UI에 알린다 (FR-09)
// 패널 페이지에 두는 이유: PNG 클립보드 쓰기는 사용자 클릭 직후 포커스가 있는 문서에서 해야 하고,
// 렌더링 워커(Web Worker)도 여기서 바로 만들 수 있다.
(() => {
  const MARK_TEXT = '[가려진 정보]'; // core.js의 MARK_TEXT와 같아야 한다. 글자만 받는 곳에 붙이면 이것이 들어간다
  const WORKER_URL = '../obfuscation/render-worker.js';
  const RENDER_TIMEOUT_MS = 10000;

  let tabId = null; // 분석한 탭
  let items = []; // 분석 결과 항목 (itemId, type, text)
  const results = new Map(); // itemId → 렌더링 결과 (PNG Blob, dataUrl 등. UI에는 view()만 준다)
  let worker = null;
  let workerState = { worker: 'starting' };
  let seq = 0;
  const waiters = new Map();
  const listeners = { state: new Set(), result: new Set(), fixResult: new Set(), status: new Set() };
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
      uploadedUrl: r.uploadedUrl || '',
    };
  }

  // 확장이 에디터에 만드는 것과 같은 인라인 img 태그 (원문은 들어가지 않는다)
  function imgTag(r, src, nonce) {
    return (
      `<img src="${src}" width="${Math.round(r.displayWidth)}" height="${Math.round(r.displayHeight)}" alt="가려진 정보"` +
      (nonce ? ` data-pg="${nonce}"` : '') +
      ` style="display: inline !important; vertical-align: ${-r.baselineDepth}px !important; width: ${r.displayWidth}px; height: ${r.displayHeight}px; margin: 0; padding: 0; border: 0;">`
    );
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

    // 변환 (FR-07): 이미 성공한 항목은 다시 그리지 않는다. 항목마다 끝나는 대로 onResult
    async convert(itemIds) {
      const todo = items.filter((i) => itemIds.includes(i.itemId) && !(results.get(i.itemId) || {}).ok);
      if (!todo.length) return { ok: true };
      try {
        const styles = await chrome.tabs.sendMessage(tabId, { type: 'STYLE', itemIds: todo.map((i) => i.itemId) });
        for (const item of todo) {
          const r = await renderOne(item, styles[item.itemId]);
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

    // 복사 (FR-08). 사용자 클릭에서 바로 불러야 한다 (클립보드 쓰기 전에 기다리는 일을 하지 않는다)
    async copy(itemId, { mode } = {}) {
      const r = results.get(itemId);
      if (!r || !r.ok) return { ok: false, reason: 'not_converted' };
      const nonce = Math.random().toString(36).slice(2, 10); // 이번 복사를 알아보는 일회용 표시
      try {
        await navigator.clipboard.write([
          new ClipboardItem({
            'image/png': r.png,
            'text/html': new Blob([imgTag(r, r.dataUrl, nonce)], { type: 'text/html' }),
            'text/plain': new Blob([MARK_TEXT], { type: 'text/plain' }),
          }),
        ]);
      } catch {
        return { ok: false, reason: 'clipboard_failed' };
      }
      try {
        await chrome.tabs.sendMessage(tabId, {
          type: 'PENDING_SET',
          pending: {
            itemId,
            width: r.width,
            height: r.height,
            alphaPrint: r.alphaPrint,
            displayWidth: r.displayWidth,
            displayHeight: r.displayHeight,
            baselineDepth: r.baselineDepth,
            dataUrl: r.dataUrl,
            nonce,
            mode,
          },
        });
      } catch {
        return { ok: false, reason: 'pending_failed' };
      }
      return { ok: true };
    },

    onState: (cb) => listeners.state.add(cb),
    onResult: (cb) => listeners.result.add(cb),
    onFixResult: (cb) => listeners.fixResult.add(cb),
    // 렌더링 워커 상태. 등록하자마자 지금 상태로 한 번 부른다
    onStatus: (cb) => {
      listeners.status.add(cb);
      cb(workerState);
    },

    dev: {
      // HTML 모드 시험용: 확장이 만드는 인라인 <img> 태그를 글자로 복사한다.
      // uploaded가 참이면 플랫폼이 올린 이미지 주소를, 아니면 PNG를 태그 안에 넣은(data URI) 주소를 쓴다
      async copyHtml(itemId, uploaded) {
        const r = results.get(itemId);
        if (!r || !r.ok) return { ok: false, reason: 'not_converted' };
        try {
          await navigator.clipboard.writeText(imgTag(r, uploaded ? r.uploadedUrl : r.dataUrl));
        } catch {
          return { ok: false, reason: 'clipboard_failed' };
        }
        return { ok: true };
      },
    },
  };

  // 분석한 탭이 새로 열렸다 (새로고침, 수정 화면으로 이동 등). 그 페이지의 공통 코어는 처음 상태라 다시 분석해야 한다
  chrome.runtime.onMessage.addListener((m) => {
    if (m.type !== 'TAB_RESET' || m.tabId !== tabId) return;
    items = [];
    results.clear();
    emit('state', { tabId, status: 'reset' });
  });

  // 보정 결과 (FR-09): 분석한 탭의 공통 코어가 보낸 것만 받는다
  chrome.runtime.onMessage.addListener((m, sender) => {
    if (m.type !== 'FIX_RESULT' || !sender.tab || sender.tab.id !== tabId) return;
    const r = results.get(m.itemId);
    if (m.url && r) r.uploadedUrl = m.url; // 플랫폼이 올린 이미지 주소 (HTML 모드 시험용)
    emit('fixResult', { ...m, uploadedUrl: r ? r.uploadedUrl || '' : '' });
  });

  globalThis.PGApi = api;
  startWorker();
})();
