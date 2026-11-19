// 하이라이트·자동 삽입 모듈 (엔진): 탐지한 단어 자리(Range)를 본문에 칠하고, 그 자리를 난독화 그림으로 바로 바꾼다.
// DOM만 쓰고 chrome.* API는 쓰지 않는다. 다른 확장의 콘텐츠 스크립트에도 그대로 붙일 수 있다 (README 7장).
// 공통 코어(core.js)가 이 모듈을 쓴다.
globalThis.PGWordReplace = (() => {
  const ALT = '가려진 정보'; // 우리 그림 표시. 저장 보정 모듈(tinymce-guard.js)이 이 alt로 찾는다
  const TEXT_BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,td';
  const STYLE_ID = 'pg-highlight-style';
  const HL_STYLE =
    '::highlight(pg-found) { background-color: rgba(255, 214, 0, 0.35); }' +
    '::highlight(pg-chosen) { background-color: rgba(255, 140, 0, 0.55); }';

  // 본문 문자열의 [start, end)를 에디터의 Range로 바꾼다. 그 자리 글자가 text와 다르면(그 사이 본문이 바뀜) null
  // segs: 본문을 한 문자열로 펼 때 텍스트 노드마다 기록한 시작 위치 [{ node, start }] (문서 순서)
  function toRange(doc, segs, it) {
    const a = segs.findLast((s) => s.start <= it.start);
    const b = segs.findLast((s) => s.start < it.end);
    if (!a || !b || !a.node.isConnected || !b.node.isConnected) return null;
    const r = doc.createRange();
    try {
      r.setStart(a.node, it.start - a.start);
      r.setEnd(b.node, it.end - b.start);
    } catch {
      return null; // 글자가 줄어 위치가 노드 밖
    }
    return r.toString() === it.text ? r : null;
  }

  // 하이라이트: found는 옅게, chosen은 진하게 칠한다 (CSS Custom Highlight API). 부를 때마다 통째로 바뀐다.
  // DOM을 바꾸지 않아 저장되는 글에는 남지 않는다. 칠했으면 true, 이 브라우저에서 안 되면 false
  function highlight(doc, found, chosen) {
    const win = doc.defaultView;
    if (!win || !win.CSS || !win.CSS.highlights || !win.Highlight) return false; // Chrome 105 미만
    try {
      if (!doc.getElementById(STYLE_ID)) {
        const s = doc.createElement('style'); // 에디터 문서의 head에 둔다 (TinyMCE는 body만 저장한다)
        s.id = STYLE_ID;
        s.textContent = HL_STYLE;
        (doc.head || doc.documentElement).append(s);
      }
      win.CSS.highlights.set('pg-found', new win.Highlight(...found));
      win.CSS.highlights.set('pg-chosen', new win.Highlight(...chosen));
      return true;
    } catch {
      return false; // 하이라이트는 보조 기능이라, 안 돼도 넣기는 그대로 한다
    }
  }

  // 글자 상자 높이로 맞추고 기준선 아래 깊이만큼 내린다
  function applyStyle(img, p) {
    const css = {
      display: 'inline',
      'vertical-align': `${-p.baselineDepth}px`,
      width: `${p.displayWidth}px`,
      height: `${p.displayHeight}px`,
      margin: '0',
      padding: '0',
      border: '0',
      float: 'none',
      'max-width': 'none',
    };
    for (const k in css) img.style.setProperty(k, css[k], 'important');
    img.width = Math.round(p.displayWidth);
    img.height = Math.round(p.displayHeight);
    img.alt = ALT;
    img.removeAttribute('title');
  }

  // 정렬 확인용: 이미지와 바로 옆 글자의 위·아래 끝 차이 (0에 가까울수록 같은 줄에 맞음)
  function offset(img) {
    if (!img.isConnected) return {};
    const t = [img.previousSibling, img.nextSibling].find((n) => n && n.nodeType === 3 && n.data.length);
    if (!t) return {};
    const i = t === img.previousSibling ? t.data.length - 1 : 0;
    const r = img.ownerDocument.createRange();
    r.setStart(t, i);
    r.setEnd(t, i + 1);
    const a = img.getBoundingClientRect();
    const b = r.getBoundingClientRect();
    return { dTop: +(a.top - b.top).toFixed(1), dBottom: +(a.bottom - b.bottom).toFixed(1) };
  }

  // 진단용: 에디터 루트에서 이미지까지의 태그 경로 (원문은 담기지 않는다)
  function describe(img, editor) {
    if (!img.isConnected) return '(삭제됨)';
    const parts = [];
    for (let n = img; n && n !== editor; n = n.parentElement) {
      let s = n.tagName.toLowerCase();
      if (n.classList.length) s += `.${n.classList[0]}`;
      if (n.getAttribute('contenteditable') === 'false') s += '[ce=false]';
      parts.unshift(s);
    }
    return parts.join(' > ');
  }

  const settle = (ms) => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, ms))));

  // 넣기: 항목마다 Range 자리의 글자를 지우고 그 자리에 그림(인라인 img)을 넣는다. 클립보드와 붙여넣기를 거치지 않는다.
  // entries: [{ range, text, dataUrl, displayWidth, displayHeight, baselineDepth }]
  //   text는 탐지한 원문. Range 자리 글자가 이것과 다르면 넣지 않는다 (changed)
  // opts.verifyMs: 넣은 뒤 에디터가 되돌렸는지 보기 전에 기다리는 시간 (기본 1500ms)
  // 돌려주는 것: entries와 같은 순서로 { ok, reason, dTop, dBottom, structure, ms }
  //   reason: '' | 'changed'(그 자리 글자가 바뀌어 넣지 않음) | 'reverted'(넣었지만 에디터가 문단 밖으로 빼거나 되돌림)
  async function insert(doc, editor, entries, opts = {}) {
    const t0 = performance.now();
    const out = [];
    const placed = [];
    for (let i = 0; i < entries.length; i++) {
      const p = entries[i];
      const r = p.range;
      if (!r || !editor.contains(r.commonAncestorContainer) || r.toString() !== p.text) {
        out[i] = { ok: false, reason: 'changed' };
        continue;
      }
      const img = doc.createElement('img');
      img.src = p.dataUrl;
      applyStyle(img, p);
      r.deleteContents();
      r.insertNode(img);
      placed.push({ i, img });
    }
    if (!placed.length) return out;
    const ev = doc.createEvent('Event'); // 에디터가 내용이 바뀐 것을 알도록
    ev.initEvent('input', true, false);
    editor.dispatchEvent(ev);
    await settle(opts.verifyMs ?? 1500);
    for (const { i, img } of placed) {
      const block = img.isConnected && img.parentElement && img.parentElement.closest(TEXT_BLOCK);
      const ok = !!block && block !== editor && img.ownerDocument.defaultView.getComputedStyle(img).display === 'inline';
      out[i] = {
        ok,
        reason: ok ? '' : 'reverted',
        ...offset(img),
        structure: describe(img, editor),
        ms: Math.round(performance.now() - t0),
      };
    }
    return out;
  }

  return { ALT, toRange, highlight, insert };
})();
