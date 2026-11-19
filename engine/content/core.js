// 공통 코어 (엔진): 페이지에 들어가는 콘텐츠 스크립트(격리 환경)에서 돈다. (v0.5까지 이름: content.js)
// 에디터 찾기와 본문 수집, 스타일 측정(FR-07 입력), 탐지한 단어 하이라이트와 단어 자리에 그림 넣기(FR-09).
// 하이라이트와 넣기의 DOM 작업은 하이라이트·자동 삽입 모듈(word-replace.js)이 한다.
// 탐지는 여기서 하지 않는다. 수집한 본문은 서비스 워커가 (가짜) 모델 서버에 보내고, 결과를 SET_RESULT로 돌려준다.
// 사이트마다 다른 값은 사이트 어댑터(platforms.js)에서 가져온다.
(() => {
  const BLOCK = 'p,div,li,h1,h2,h3,h4,figure,blockquote';
  const WR = PGWordReplace;

  // 사이트 어댑터: 주소에 맞는 항목
  const ADAPTER = PG_PLATFORMS.find((p) => p.hostSuffixes.some((s) => location.hostname.endsWith(s)));

  let editor = null; // 에디터 루트 (티스토리: iframe 안의 body)
  let doc = document; // 에디터가 속한 문서
  let items = []; // 분석 결과 항목 (itemId, type, text, start, end). 서비스 워커가 SET_RESULT로 준다
  let ranges = new Map(); // itemId → 그 단어 자리의 Range. 본문을 고치면 브라우저가 함께 옮겨 준다
  let chosen = new Set(); // 패널에서 고른 항목 (하이라이트를 진하게)
  let collected = null; // 수집했지만 아직 결과를 받지 못한 스냅샷 { id, segs } (segs: 텍스트 노드마다 본문 문자열에서의 시작 위치)

  // 화면에서 가장 큰 편집 영역을 에디터로 고른다. 같은 출처 iframe 안의 에디터(티스토리)도 찾는다
  function findEditor() {
    const cands = [];
    for (const el of document.querySelectorAll('[contenteditable="true"]')) {
      if (!el.parentElement || !el.parentElement.closest('[contenteditable="true"]')) cands.push({ el, box: el });
    }
    for (const f of document.querySelectorAll('iframe')) {
      const d = f.contentDocument; // 교차 출처면 null
      if (d && d.body && (d.body.isContentEditable || d.designMode === 'on')) cands.push({ el: d.body, box: f });
    }
    const area = (c) => {
      const r = c.box.getBoundingClientRect();
      return r.width * r.height;
    };
    cands.sort((a, b) => area(b) - area(a));
    return cands.length ? cands[0].el : null;
  }

  // 에디터 글자를 한 줄 문자열로 펴고, 위치를 텍스트 노드로 되돌릴 수 있게 기록한다 (위치 지도)
  function flatten() {
    const list = [];
    let text = '';
    let lastBlock = null;
    const walker = doc.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const block = n.parentElement.closest(BLOCK);
      if (lastBlock && block !== lastBlock) text += '\n';
      lastBlock = block;
      list.push({ node: n, start: text.length });
      text += n.data;
    }
    return { text, segs: list };
  }

  // 탐지한 단어를 칠한다. 고른 항목은 진하게
  function highlight() {
    const found = [];
    const picked = [];
    for (const [id, r] of ranges) (chosen.has(id) ? picked : found).push(r);
    WR.highlight(doc, found, picked);
  }

  // 저장 보정 모듈의 연결 상태 (모듈이 문서 맨 위 요소의 data-pg-hook에 남긴 값을 풀어서 준다)
  function hookStatus() {
    const ds = document.documentElement.dataset;
    const h = ds.pgHook || '';
    if (h.startsWith('ok:')) {
      const [, n, v] = h.split(':');
      // timing: early(에디터가 내용을 불러오기 전에 연결) | late, load: 마지막으로 불러온 글에서 지킨 이미지 수 '지킴/전체'
      // lastSave: 저장 보정 모듈이 이 사이트의 localStorage에 남긴 마지막 저장 기록 (개수와 요청 경로만)
      let lastSave = null;
      try {
        const list = JSON.parse(localStorage.getItem('pg-save-trace') || '[]').reverse();
        const send = list.find((x) => x.stage === 'send');
        const get = list.find((x) => x.stage === 'get');
        if (send || get) lastSave = { get: get ? get.inline : '', send: send ? { before: send.before, after: send.after, fixed: send.fixed, path: send.path, t: send.t } : null };
      } catch {
        /* 기록 없음 */
      }
      return { ok: true, editors: Number(n), version: v, timing: ds.pgHookTiming || '', load: ds.pgLoad || '', lastSave };
    }
    return { ok: false, reason: h || 'not_running' }; // no-editor | no-tinymce | not_running
  }

  // 에디터를 못 찾았을 때 이유를 가리기 위한 정보. 개수와 사이트 설정 이름, 경로(주소의 ? 앞)만 담고 본문은 없다
  function pageDiag() {
    const frames = [...document.querySelectorAll('iframe')];
    let sameOriginFrames = 0;
    for (const f of frames) {
      try {
        if (f.contentDocument) sameOriginFrames++;
      } catch {
        /* 교차 출처 iframe */
      }
    }
    return {
      site: ADAPTER.name,
      path: location.pathname,
      editables: document.querySelectorAll('[contenteditable]').length,
      frames: frames.length,
      sameOriginFrames,
    };
  }

  // 수집 (FR-01): 에디터를 찾고 본문을 한 문자열로 편다. 위치 지도는 스냅샷 ID와 함께 여기에 둔다
  function collect() {
    const ed = findEditor();
    if (!ed) return { error: 'no_editor', diag: pageDiag() };
    editor = ed;
    doc = ed.ownerDocument;
    const flat = flatten();
    const id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    collected = { id, segs: flat.segs };
    return {
      text: flat.text,
      snapshotId: id,
      site: { name: ADAPTER.name, label: ADAPTER.label },
      hook: ADAPTER.saveGuard ? hookStatus() : null,
    };
  }

  // 분석 결과를 받는다. 결과가 온 뒤에야 단어 자리를 바꾸므로, 분석이 실패해도 이전 결과로 계속 쓸 수 있다
  function setResult(id, list) {
    if (!collected || collected.id !== id) return false;
    items = list;
    ranges = new Map();
    for (const it of list) {
      const r = WR.toRange(doc, collected.segs, it);
      if (r) ranges.set(it.itemId, r); // 없으면 분석하는 동안 그 단어가 바뀐 것. 넣기에서 changed로 실패한다
    }
    collected = null;
    chosen = new Set();
    highlight();
    return true;
  }

  // 항목 위치의 글자 크기, 글자색, ascent, descent, 줄 높이, 줄 너비
  function measure(item) {
    const r = item && ranges.get(item.itemId);
    const node = r && r.startContainer;
    const el = node && node.isConnected ? (node.nodeType === 1 ? node : node.parentElement) : editor;
    const cs = doc.defaultView.getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    // 에디터 문서 안에 캔버스를 만들어야 그 문서가 불러온 웹 폰트로 잰다
    const ctx = doc.createElement('canvas').getContext('2d');
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const m = ctx.measureText('가Hg');
    const block = el.closest(BLOCK) || editor;
    const bs = doc.defaultView.getComputedStyle(block);
    const lineHeight = parseFloat(bs.lineHeight); // 'normal'이면 NaN. 렌더러는 이때 글자 상자 높이로 그린다
    return {
      fontSize: size,
      color: cs.color,
      ascent: m.fontBoundingBoxAscent || size * 0.9,
      descent: m.fontBoundingBoxDescent || size * 0.25,
      lineHeight: Number.isFinite(lineHeight) ? lineHeight : undefined,
      maxWidth: block.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight),
    };
  }

  // 저장 보정 모듈이 있는 사이트: 저장될 HTML에서 우리 이미지가 문단 안에 남는지 (tinymce-guard.js가 계산해 문서에 남긴다)
  function saveCheck() {
    if (!ADAPTER.saveGuard) return undefined;
    delete document.documentElement.dataset.pgSaveCheck;
    document.dispatchEvent(new CustomEvent('pg:check')); // 페이지 문맥의 리스너가 바로 실행된다
    return document.documentElement.dataset.pgSaveCheck || '연결 안 됨';
  }

  // 넣기: 패널에서 고른 단어 자리를 그림으로 바꾸고, 넣은 단어는 하이라이트에서 뺀다.
  // list: [{ itemId, dataUrl, displayWidth, displayHeight, baselineDepth }]
  async function insertAll(list) {
    const entries = list.map((p) => ({ ...p, range: ranges.get(p.itemId), text: (items.find((i) => i.itemId === p.itemId) || {}).text }));
    const res = await WR.insert(doc, editor, entries, { verifyMs: ADAPTER.verifyMs });
    const check = saveCheck();
    const out = list.map((p, i) => {
      if (res[i].reason === 'changed') return { itemId: p.itemId, ...res[i] };
      ranges.delete(p.itemId); // 넣은 단어의 Range는 더 쓰지 않는다
      return { itemId: p.itemId, ...res[i], saveCheck: check };
    });
    highlight();
    return out;
  }

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (m.type === 'COLLECT') reply(collect());
    else if (m.type === 'SET_RESULT') reply(setResult(m.snapshotId, m.items));
    else if (m.type === 'STYLE') reply(Object.fromEntries(m.itemIds.map((id) => [id, measure(items.find((i) => i.itemId === id))])));
    else if (m.type === 'HIGHLIGHT') {
      chosen = new Set(m.selected);
      highlight();
      reply(true);
    } else if (m.type === 'INSERT') {
      insertAll(m.items).then(reply);
      return true; // 결과를 비동기로 돌려준다
    }
  });
})();
