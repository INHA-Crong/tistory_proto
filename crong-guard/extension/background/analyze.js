// 분석 흐름 (설계서 3.1.3 '분석', 3.1.4 서비스 워커)
// collect -> checkBody -> getCached -> callServer -> validateResult -> applyResult
import { CONFIG } from '../config.js';
import { tabStore } from './tab-store.js';
import { pushState } from './push.js';
import { checkBody, validateResult, sha256 } from './validate.js';

const inflight = new Map();
export const isInflight = (tabId) => inflight.has(tabId);

// 같은 탭이 이미 분석 중이면 진행 중인 요청에 합류한다 (서버 요청은 1번만 간다)
export function onAnalyzeRequest(tabId) {
  if (inflight.has(tabId)) return inflight.get(tabId);
  const p = run(tabId).finally(() => inflight.delete(tabId));
  inflight.set(tabId, p);
  return p;
}

async function sendToTab(tabId, msg) {
  try {
    return await chrome.tabs.sendMessage(tabId, msg);
  } catch {
    return { error: 'no_page' };
  }
}

async function fail(tabId, reason) {
  const st = await tabStore.patch(tabId, { status: 'failed', error: reason });
  await pushState(tabId, 'state');
  return st;
}

async function run(tabId) {
  await tabStore.patch(tabId, { status: 'analyzing', error: null });
  await pushState(tabId, 'state');

  const col = await sendToTab(tabId, { type: 'COLLECT' });
  if (!col || col.error === 'no_page') return fail(tabId, 'unsupported_page');
  if (col.error) return fail(tabId, col.error);

  const chk = checkBody(col.text, CONFIG.MAX_BODY_CHARS);
  if (!chk.ok) return fail(tabId, chk.reason);

  // 원문은 저장하지 않고 해시만 보관해 직전 분석과 같은지 비교한다
  const bodyHash = await sha256(`${col.platform}\n${col.text}`);
  const prev = await tabStore.get(tabId);

  let result;
  let fresh;
  if (prev && prev.bodyHash === bodyHash && prev.analysisId && prev.items) {
    result = { items: prev.items, sentences: prev.sentences || [], warnings: prev.warnings || [], partial: !!prev.partial };
    fresh = false;
  } else {
    const r = await callServer(col.text, col.platform);
    if (r.error) return fail(tabId, r.error);
    result = validateResult(col.text, r.data);
    fresh = true;
  }
  return applyResult(tabId, col, bodyHash, result, fresh, prev);
}

// 모델 서버 호출. 원문이 브라우저 밖으로 나가는 유일한 함수.
async function callServer(text, platform) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), CONFIG.SERVER_TIMEOUT_MS);
  try {
    const r = await fetch(CONFIG.API_BASE + CONFIG.ANALYZE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, platform }),
      signal: ctrl.signal,
    });
    if (r.status === 413) return { error: 'too_long' };
    // 403(출처), 422, 429, 5xx는 모두 서버 응답 오류로 묶는다
    if (!r.ok) return { error: 'server_error' };
    return { data: await r.json() };
  } catch {
    return { error: 'server_error' }; // 타임아웃, 네트워크 오류, JSON 오류
  } finally {
    clearTimeout(timer);
  }
}

// 검증된 결과를 확정: 공통 코어에 결과를 보내고(코어가 단어 자리를 만들어 칠한다) 저장한 뒤 알린다
async function applyResult(tabId, col, bodyHash, result, fresh, prev) {
  const slim = result.items.map(({ itemId, type, text, start, end }) => ({ itemId, type, text, start, end }));
  const set = await sendToTab(tabId, { type: 'SET_RESULT', snapshotId: col.snapshotId, items: slim });
  if (!set || set.ok !== true) return fail(tabId, (set && set.reason) || 'body_changed');
  // 같은 본문을 다시 쓴 경우 이전에 고른 항목은 그대로 두므로, 그 단어를 진하게 다시 칠하게 한다
  if (!fresh && prev && (prev.selected || []).length) await sendToTab(tabId, { type: 'HIGHLIGHT', selected: prev.selected });
  const st = await tabStore.patch(tabId, {
    status: 'done',
    error: null,
    platform: col.platform,
    snapshotId: col.snapshotId,
    analysisId: fresh ? crypto.randomUUID() : prev.analysisId,
    bodyHash,
    items: result.items,
    sentences: result.sentences,
    warnings: result.warnings,
    partial: result.partial,
    bodyChanged: false,
    // 새 분석이 끝나면 선택과 넣기 결과를 비운다. 같은 본문 재사용이면 유지한다
    selected: fresh ? [] : prev.selected || [],
    inserted: fresh ? {} : prev.inserted || {},
  });
  await pushState(tabId, 'state');
  return st;
}
