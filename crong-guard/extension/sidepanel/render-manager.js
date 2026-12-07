// 렌더링 관리자 (설계서 3.1.4, 엔진 입구 안쪽). 렌더링 워커를 만들고 요청을 주고받는다.
// 워커와는 메시지 규약(INIT/READY/RENDER/RENDERED)으로만 통신하므로 워커 구현은 통째로 바꿔 끼울 수 있다.
import { CONFIG } from '../config.js';

const WORKER_URL = new URL('../obfuscation/render-worker.js', import.meta.url);

export function createRenderManager({ onStatus }) {
  let worker = null;
  let seq = 0;
  let status = { state: 'preparing' };
  let readyP = Promise.resolve();
  const waiters = new Map(); // reqId -> resolve

  const setStatus = (s) => {
    status = s;
    onStatus(s);
  };

  // 워커를 만들고 INIT을 보낸 뒤 READY로 준비 결과를 받는다
  function init() {
    setStatus({ state: 'preparing' });
    worker = new Worker(WORKER_URL);
    let resolveReady;
    readyP = new Promise((r) => (resolveReady = r));
    worker.onmessage = ({ data: m }) => {
      if (m.type === 'READY') {
        setStatus(m.ok ? { state: 'ready' } : { state: 'failed', reason: m.reason || m.error || 'font_load_failed' });
        resolveReady();
      } else if (m.type === 'RENDERED' && waiters.has(m.reqId)) {
        waiters.get(m.reqId)(m);
      }
    };
    worker.onerror = () => {
      setStatus({ state: 'failed', reason: 'font_load_failed' });
      resolveReady();
    };
    worker.postMessage({ type: 'INIT' });
  }

  // 한 항목의 그림을 워커에 요청한다. 결과는 { ok:true, png, ... } 또는 { ok:false, reason }.
  // 10초를 넘기면 워커를 끝내고 새로 만들며 그 항목만 timeout으로 돌려준다
  async function render(text, style) {
    await readyP;
    if (status.state !== 'ready') return { ok: false, reason: status.reason || 'font_load_failed' };
    return new Promise((resolve) => {
      const reqId = ++seq;
      const timer = setTimeout(() => {
        for (const [id, fn] of waiters) {
          if (id !== reqId) fn({ ok: false, reason: 'worker_restarted' });
        }
        waiters.clear();
        worker.terminate();
        init();
        resolve({ ok: false, reason: 'timeout' });
      }, CONFIG.RENDER_TIMEOUT_MS);
      waiters.set(reqId, (m) => {
        clearTimeout(timer);
        waiters.delete(reqId);
        // 실패 필드 이름은 규약상 reason. 다른 구현이 error로 보내도 받아 준다
        resolve(m.ok ? m : { ok: false, reason: m.reason || m.error || 'render_failed' });
      });
      // 배율은 여기 한 곳에서 정해 모든 항목을 같은 배율로 그린다. 화면 배율을 따르면 기기마다 그림이 달라진다
      worker.postMessage({ type: 'RENDER', reqId, text, style, scale: CONFIG.RENDER_SCALE });
    });
  }

  init();
  return { render, status: () => status };
}
