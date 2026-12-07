// 공용 도구 (설계서 3.1.4 '공용 도구'). 글쓰기 페이지의 격리 환경에서만 쓴다.
// 공통 코어와 기본 어댑터가 같이 쓰는 DOM 함수 모음이다. 전역 PG.dom에 붙인다. (이미지를 넣고 칠하는 일은 word-replace.js가 한다)
(() => {
  'use strict';
  const PG = (self.PG = self.PG || {});

  const BLOCK = 'p,div,li,h1,h2,h3,h4,h5,h6,figure,blockquote,td,th';

  // 최상위 contenteditable 요소와, 같은 출처 iframe 중 본문이 편집 가능한 것을 모은다
  function editableAreas(doc) {
    const out = [];
    for (const el of doc.querySelectorAll('[contenteditable="true"]')) {
      if (!el.parentElement || !el.parentElement.closest('[contenteditable="true"]')) out.push({ el, box: el });
    }
    for (const f of doc.querySelectorAll('iframe')) {
      let d = null;
      try {
        d = f.contentDocument; // 교차 출처면 null이거나 예외
      } catch {
        d = null;
      }
      if (d && d.body && (d.body.isContentEditable || d.designMode === 'on')) out.push({ el: d.body, box: f });
    }
    return out;
  }

  // 작성창의 글자 노드를 차례로 돈다
  function* walkText(editor) {
    const w = editor.ownerDocument.createTreeWalker(editor, 4 /* SHOW_TEXT */);
    for (let n = w.nextNode(); n; n = w.nextNode()) yield n;
  }

  function closestBlock(node) {
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return el ? el.closest(BLOCK) : null;
  }

  // 위치 지도(map.segs: [{node, start}])로 본문 위치의 글자 노드를 찾는다.
  // 끝 위치는 앞 글자 노드의 끝에 걸치도록 따로 계산한다
  function locate(map, off, isEnd) {
    const segs = map.segs;
    for (let i = segs.length - 1; i >= 0; i--) {
      const s = segs[i];
      const len = s.node.data.length;
      if (isEnd ? s.start < off && off <= s.start + len : s.start <= off && off < s.start + len) {
        return { node: s.node, offset: off - s.start };
      }
    }
    return null;
  }

  // 본문 위치 구간을 작성창의 Range로 바꾼다. 문단 사이 줄바꿈 자리는 건너뛴다
  function toRange(map, start, end) {
    let s = start;
    let a = null;
    while (s < end && !(a = locate(map, s, false))) s++;
    let e = end;
    let b = null;
    while (e > s && !(b = locate(map, e, true))) e--;
    if (!a || !b) return null;
    const r = a.node.ownerDocument.createRange();
    try {
      r.setStart(a.node, a.offset);
      r.setEnd(b.node, b.offset);
    } catch {
      return null;
    }
    return r.collapsed ? null : r;
  }

  // Range를 본문 위치 구간 [start, end]로 바꾼다 (toRange의 반대). 걸친 글자 노드가 없으면 null
  function fromRange(map, r) {
    let start = -1;
    let end = -1;
    for (const s of map.segs) {
      if (!r.intersectsNode(s.node)) continue;
      if (start < 0) start = s.start + (s.node === r.startContainer ? r.startOffset : 0);
      end = s.start + (s.node === r.endContainer ? r.endOffset : s.node.data.length);
    }
    return start < 0 ? null : [start, end];
  }

  PG.dom = { BLOCK, editableAreas, walkText, closestBlock, toRange, fromRange };
})();
