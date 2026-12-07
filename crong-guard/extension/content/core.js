// 공통 코어 (설계서 3.1.4 '공통 코어'). 글쓰기 페이지의 격리 환경에서 도는 흐름 담당 모듈.
// 순서, 상태, 메시지를 맡고 사이트별 방법은 어댑터와 공용 도구(PG.dom)에 맡긴다.
// 사이트를 판단하는 if는 pickAdapter() 한 곳에만 있다.
// 탐지한 단어를 Range로 붙잡아 단어만 칠하고(하이라이트), 사용자가 고른 단어 자리를 그 자리에서 난독화 이미지로 바꾼다(자동 삽입).
// 칠하기와 이미지 넣기는 word-replace.js가, 본문 위치와 Range 사이 변환은 공용 도구가 한다.
(() => {
  'use strict';
  const PG = self.PG;
  const D = PG.dom;
  const WR = self.PGWordReplace;

  const S = {
    adapter: null,
    editor: null,
    doc: document,
    snap: null, // 마지막으로 모은 본문: { id, text, map, changedSent }
    result: null, // 확정된 분석 결과: { snapshotId, items }
    ranges: new Map(), // itemId -> 그 단어 자리의 Range. 본문을 고치면 브라우저가 함께 옮겨 준다
    chosen: new Set(), // 패널에서 고른 항목 (하이라이트를 진하게)
    inserting: false, // 이미지를 넣는 중 (넣는 일 자체를 '본문 변경'으로 알리지 않기 위해)
    seq: 0,
    manual: 0, // 직접 추가한 항목 번호
  };
  let observer = null;
  let bodyTimer = null;

  // 입력이 같으면 같은 값이 나오는 짧은 해시 (스냅샷 ID용)
  function fnv(s) {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return (h >>> 0).toString(36);
  }

  // ---------- 시작 ----------
  function pickAdapter() {
    return Object.values(PG.adapters).find((a) => a.name !== 'base' && a.matches(location)) || null;
  }

  // data-pg-hook (저장 보정 모듈이 적는다): "ok:<에디터 수>:<버전>" 또는 "no-tinymce" | "no-editor".
  // data-pg-hook-timing: "early"(에디터가 내용을 불러오기 전에 연결) | "late"
  function guardState() {
    if (!S.adapter.saveGuard) return { used: false };
    const ds = document.documentElement.dataset;
    const hook = ds.pgHook || '';
    return { used: true, connected: hook.split(':')[0] === 'ok', hook, timing: ds.pgHookTiming || '' };
  }

  function start() {
    S.adapter = pickAdapter();
    if (!S.adapter) return;
    chrome.runtime.onMessage.addListener(onMessage);
  }

  // ---------- 작성창 붙잡기 ----------
  function attach(ed) {
    if (S.editor !== ed) {
      S.editor = ed;
      S.doc = ed.ownerDocument;
      watchBody();
    }
  }

  // ---------- 분석: 수집, 결과 확정, 하이라이트 ----------
  function collect() {
    const ed = S.adapter.findEditor(document);
    if (!ed) return { error: 'no_editor' };
    attach(ed);
    const { text, map } = S.adapter.extract(ed);
    S.snap = { id: `${++S.seq}-${fnv(text)}-${text.length}`, text, map, changedSent: false };
    return { text, snapshotId: S.snap.id, platform: S.adapter.name };
  }

  // 스냅샷이 같고 본문이 그대로일 때만 결과를 확정한다. 확정하면 항목마다 단어 자리(Range)를 만들어 두고 칠한다.
  // 그 뒤로는 위치(숫자)가 아니라 Range를 쓴다. 사용자가 다른 곳을 고쳐도 Range는 따라 움직인다
  function setResult(snapshotId, items) {
    if (!S.snap || snapshotId !== S.snap.id || !S.editor || !S.editor.isConnected) return { ok: false, reason: 'body_changed' };
    const cur = S.adapter.extract(S.editor);
    if (cur.text !== S.snap.text) return { ok: false, reason: 'body_changed' };
    S.snap.map = cur.map;
    S.result = { snapshotId, items: Array.isArray(items) ? items : [] };
    S.ranges = new Map();
    for (const it of S.result.items) {
      const r = D.toRange(S.snap.map, it.start, it.end);
      if (r && r.toString() === it.text) S.ranges.set(it.itemId, r); // 없으면 그 단어를 못 찾은 것. 넣기에서 changed로 실패한다
    }
    S.chosen = new Set();
    paint();
    return { ok: true };
  }

  // 탐지한 단어를 칠한다. 고른 항목은 진하게. 저장되는 글에는 남지 않는다
  function paint() {
    const found = [];
    const picked = [];
    for (const [id, r] of S.ranges) (S.chosen.has(id) ? picked : found).push(r);
    return WR.highlight(S.doc, found, picked);
  }

  // 패널에서 고른 항목을 알려 주면 그 단어를 진하게 칠한다
  function highlight(selected) {
    if (!S.editor) return { ok: false };
    S.chosen = new Set(Array.isArray(selected) ? selected : []);
    paint();
    return { ok: true, count: S.ranges.size };
  }

  // 목록에서 항목을 펼칠 때 보여 줄 문장 일부 (FR-05): 그 단어가 든 문단 안에서 앞뒤 20자까지.
  // 원문은 이 페이지 메모리에만 있고 저장소에는 남기지 않는다
  const CONTEXT_CHARS = 20;
  function context(snapshotId, itemIds) {
    if (!S.snap || snapshotId !== S.snap.id) return {};
    const out = {};
    for (const id of itemIds || []) {
      const r = S.ranges.get(id);
      if (!r || !r.startContainer.isConnected || !r.endContainer.isConnected) continue;
      const el = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      const block = (el && el.closest(D.BLOCK)) || S.editor;
      const a = S.doc.createRange();
      const b = S.doc.createRange();
      a.setStart(block, 0);
      a.setEnd(r.startContainer, r.startOffset);
      b.setStart(r.endContainer, r.endOffset);
      b.setEnd(block, block.childNodes.length);
      const pre = a.toString().replace(/\s+/g, ' ');
      const post = b.toString().replace(/\s+/g, ' ');
      out[id] = {
        before: (pre.length > CONTEXT_CHARS ? '…' : '') + pre.slice(-CONTEXT_CHARS),
        after: post.slice(0, CONTEXT_CHARS) + (post.length > CONTEXT_CHARS ? '…' : ''),
      };
    }
    return out;
  }

  // 분석 뒤 본문이 바뀌면 서비스 워커에 알린다. 하이라이트는 그대로 둔다
  function watchBody() {
    if (observer) observer.disconnect();
    observer = new MutationObserver(() => {
      clearTimeout(bodyTimer);
      bodyTimer = setTimeout(checkBody, 400);
    });
    observer.observe(S.editor, { subtree: true, childList: true, characterData: true });
  }
  function checkBody() {
    if (S.inserting || !S.result || !S.snap || S.snap.changedSent || !S.editor || !S.editor.isConnected) return;
    if (S.adapter.extract(S.editor).text === S.snap.text) return;
    S.snap.changedSent = true;
    chrome.runtime.sendMessage({ type: 'BODY_CHANGED', snapshotId: S.snap.id }).catch(() => {});
  }

  // ---------- 직접 추가 (미탐 보완) ----------
  // 사용자가 작성창에서 드래그한 글자를 항목으로 더하고, 본문의 같은 글자도 모두 더한다. 더한 항목은 고른 상태로 칠한다.
  // 새 범위가 기존 항목을 감싸면 그 항목을 대신하고('김민' -> '김민수'), 기존 항목 안에 있거나 걸치면 더하지 않는다.
  // 위치는 지금 본문 기준이라, 분석한 뒤 사용자가 본문을 고쳤으면 받지 않는다 (본문에 넣기로 바뀐 것은 기준에 반영되어 있다)
  const MANUAL_MAX = 64; // 렌더링 워커가 받는 최대 길이

  // 새 자리 a와 기존 항목 자리 b의 관계: 안 겹침 null | 같은 자리 'same' | a가 b를 감쌈 'wraps' | b 안에 있거나 걸침 'clash'
  function relation(a, b) {
    if (a.compareBoundaryPoints(Range.END_TO_START, b) >= 0 || a.compareBoundaryPoints(Range.START_TO_END, b) <= 0) return null;
    const s = a.compareBoundaryPoints(Range.START_TO_START, b);
    const t = a.compareBoundaryPoints(Range.END_TO_END, b);
    if (s === 0 && t === 0) return 'same';
    return s <= 0 && t >= 0 ? 'wraps' : 'clash';
  }

  function addSelection() {
    if (!S.result || !S.editor || !S.editor.isConnected) return { ok: false, reason: 'no_result' };
    const cur = S.adapter.extract(S.editor);
    if (cur.text !== S.snap.text) return { ok: false, reason: 'body_edited' };
    const sel = S.doc.getSelection();
    const r = sel && sel.rangeCount ? sel.getRangeAt(0) : null;
    if (!r || r.collapsed || !S.editor.contains(r.commonAncestorContainer)) return { ok: false, reason: 'no_selection' };
    const span = D.fromRange(cur.map, r);
    if (!span) return { ok: false, reason: 'no_selection' };
    // 앞뒤 공백을 뺀다 (Windows에서 두 번 클릭하면 뒤 공백까지 잡힌다)
    let [start, end] = span;
    while (start < end && /\s/.test(cur.text[start])) start++;
    while (end > start && /\s/.test(cur.text[end - 1])) end--;
    const text = cur.text.slice(start, end);
    if (!text) return { ok: false, reason: 'no_selection' };
    if (text.length > MANUAL_MAX || text.includes('\n')) return { ok: false, reason: 'bad_selection' };

    // 드래그한 자리를 먼저 보고, 그다음 겹치지 않는 같은 글자 자리를 본다
    const spots = [start];
    for (let i = cur.text.indexOf(text); i >= 0; i = cur.text.indexOf(text, i + text.length)) {
      if (i + text.length <= start || i >= end) spots.push(i);
    }
    const added = [];
    const removed = new Set();
    for (const at of spots) {
      const dragged = at === start;
      const rg = D.toRange(cur.map, at, at + text.length);
      // 사이에 이미지가 끼어 있으면 넣을 때 그 이미지까지 지워지므로 받지 않는다
      if (!rg || rg.toString() !== text || rg.cloneContents().querySelector('img')) {
        if (dragged) return { ok: false, reason: 'bad_selection' };
        continue;
      }
      const hit = [...S.ranges].map(([id, e]) => [id, relation(rg, e)]).filter(([, k]) => k);
      if (hit.some(([, k]) => k === 'same')) continue; // 그 자리 그대로 이미 탐지되어 있다
      if (hit.some(([, k]) => k === 'clash')) {
        if (dragged) return { ok: false, reason: 'overlap' };
        continue;
      }
      for (const [id] of hit) removed.add(id);
      added.push({ at, rg });
    }
    if (!added.length) return { ok: false, reason: 'already' };
    added.sort((a, b) => a.at - b.at);
    const items = added.map(({ at }) => ({ itemId: `mk-${++S.manual}`, type: '직접 추가', text, start: at, end: at + text.length, source: 'manual' }));
    S.result.items = S.result.items.filter((i) => !removed.has(i.itemId)).concat(items);
    for (const id of removed) {
      S.ranges.delete(id);
      S.chosen.delete(id);
    }
    items.forEach((it, k) => {
      S.ranges.set(it.itemId, added[k].rg);
      S.chosen.add(it.itemId);
    });
    paint();
    return { ok: true, snapshotId: S.result.snapshotId, items, removed: [...removed] };
  }

  // ---------- 글꼴 측정 (변환 입력) ----------
  const DEFAULT_STYLE = { fontSize: 16, color: 'rgb(0, 0, 0)', ascent: 14.4, descent: 4, maxWidth: 600 };

  function measureOne(item) {
    try {
      const r = item && S.ranges.get(item.itemId);
      const node = r && r.startContainer;
      const el = node && node.isConnected ? (node.nodeType === 1 ? node : node.parentElement) : S.editor;
      const win = S.doc.defaultView;
      const cs = win.getComputedStyle(el);
      const size = parseFloat(cs.fontSize);
      if (!size) return { ...DEFAULT_STYLE };
      // 에디터 문서 안에 캔버스를 만들어야 그 문서가 불러온 웹 폰트로 잰다
      const ctx = S.doc.createElement('canvas').getContext('2d');
      ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const m = ctx.measureText('가Hg');
      const block = el.closest(D.BLOCK) || S.editor;
      const bs = win.getComputedStyle(block);
      const lh = parseFloat(bs.lineHeight); // 'normal'이면 NaN -> 생략 (워커가 글자 상자 높이로 그림)
      return {
        fontSize: size,
        color: cs.color,
        lineHeight: Number.isFinite(lh) ? lh : undefined,
        ascent: m.fontBoundingBoxAscent || size * 0.9,
        descent: m.fontBoundingBoxDescent || size * 0.25,
        maxWidth: block.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight),
      };
    } catch {
      return { ...DEFAULT_STYLE }; // 잴 수 없으면 기본값으로 채운다
    }
  }

  function measure(itemIds) {
    const out = {};
    for (const id of itemIds || []) {
      const item = S.result && S.result.items.find((i) => i.itemId === id);
      out[id] = measureOne(item);
    }
    return out;
  }

  // ---------- 자동 삽입 ----------
  // 저장해도 같은 줄로 남는지 저장 보정 모듈에 묻는다 (페이지 컨텍스트만 저장될 모양을 안다)
  function askSavePreview() {
    if (!S.adapter.saveGuard) return null;
    try {
      delete document.documentElement.dataset.pgSaveCheck;
      document.dispatchEvent(new CustomEvent('pg:check')); // 페이지 컨텍스트의 리스너가 바로 실행된다
      return document.documentElement.dataset.pgSaveCheck || '연결 안 됨';
    } catch {
      return '연결 안 됨';
    }
  }

  // 고른 단어 자리를 그림으로 바꾼다. list: [{ itemId, dataUrl, displayWidth, displayHeight, baselineDepth }]
  // 결과는 서비스 워커에 항목별로 남기고(원문 없음) 패널에도 돌려준다
  async function insertAll(list) {
    const items = S.result ? S.result.items : [];
    const entries = list.map((p) => ({ ...p, range: S.ranges.get(p.itemId), text: (items.find((i) => i.itemId === p.itemId) || {}).text }));
    S.inserting = true;
    let res;
    try {
      res = await WR.insert(S.doc, S.editor, entries, { verifyMs: S.adapter.verifyMs });
    } finally {
      S.inserting = false;
    }
    const check = askSavePreview();
    const out = list.map((p, i) => {
      const r = res[i] || { ok: false, reason: 'changed' };
      if (r.reason !== 'changed') S.ranges.delete(p.itemId); // 넣은 단어의 Range는 더 쓰지 않는다
      const diff = r.dTop != null && r.dBottom != null ? Math.max(Math.abs(r.dTop), Math.abs(r.dBottom)) : null;
      return { itemId: p.itemId, ok: !!r.ok, reason: r.reason || '', heightDiff: diff, saveCheck: r.ok ? check : null };
    });
    // 넣은 뒤의 본문을 새 기준으로 삼는다 (우리가 바꾼 것을 사용자가 고친 것으로 알리지 않기 위해)
    if (S.snap && !S.snap.changedSent && S.editor && S.editor.isConnected) {
      const cur = S.adapter.extract(S.editor);
      S.snap.text = cur.text;
      S.snap.map = cur.map;
    }
    paint();
    for (const result of out) chrome.runtime.sendMessage({ type: 'INSERT_RESULT', result }).catch(() => {});
    return out;
  }

  // ---------- 메시지 ----------
  function onMessage(m, _sender, reply) {
    switch (m && m.type) {
      case 'PING': {
        const ed = S.adapter.findEditor(document);
        // level: 'full'(분석부터 본문에 넣기까지) | 'partial'(분석·변환만). 그 밖의 값은 미지원으로 본다 (FR-10)
        reply({ ok: true, platform: S.adapter.name, level: S.adapter.level, hasEditor: !!ed, saveGuard: guardState() });
        break;
      }
      case 'COLLECT':
        reply(collect());
        break;
      case 'SET_RESULT':
        reply(setResult(m.snapshotId, m.items));
        break;
      case 'HIGHLIGHT':
        reply(highlight(m.selected));
        break;
      case 'STYLE':
        reply(measure(m.itemIds));
        break;
      case 'CONTEXT':
        reply(context(m.snapshotId, m.itemIds));
        break;
      case 'ADD_SELECTION':
        reply(addSelection());
        break;
      case 'INSERT':
        insertAll(Array.isArray(m.items) ? m.items : []).then(reply, () => reply([]));
        return true; // 결과를 비동기로 돌려준다
      default:
        return false;
    }
    return false;
  }

  start();
})();
