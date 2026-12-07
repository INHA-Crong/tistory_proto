// 기본 어댑터 (설계서 3.1.4 '사이트 어댑터'). 다른 어댑터는 이것을 바탕으로 다른 값만 바꾼다.
// 사이트를 가르는 if는 core.js의 pickAdapter() 한 곳에만 있고, 어댑터는 사이트별 값과 함수만 담는다.
(() => {
  'use strict';
  const PG = (self.PG = self.PG || {});
  const D = PG.dom;
  PG.adapters = PG.adapters || {};

  const base = {
    name: 'base',
    matches: () => false,
    verifyMs: 300, // 이미지를 넣은 뒤 에디터가 되돌렸는지 보기 전에 기다리는 시간
    saveGuard: null, // 쓸 저장 보정 묶음의 이름 (없으면 저장 보정을 쓰지 않음)

    // 작성창을 찾는다: 화면에서 가장 넓은 편집 영역
    findEditor(doc) {
      const cands = D.editableAreas(doc);
      const area = (c) => {
        const r = c.box.getBoundingClientRect();
        return r.width * r.height;
      };
      cands.sort((a, b) => area(b) - area(a));
      return cands.length ? cands[0].el : null;
    },

    // 본문 문자열과 글자 노드 위치 지도를 만든다. 문단이 바뀌는 곳에 줄바꿈을 넣고 이미지는 모으지 않는다
    extract(editor) {
      const segs = [];
      let text = '';
      let lastBlock = null;
      for (const n of D.walkText(editor)) {
        const block = D.closestBlock(n);
        if (lastBlock && block !== lastBlock) text += '\n';
        lastBlock = block;
        segs.push({ node: n, start: text.length });
        text += n.data;
      }
      return { text, map: { segs } };
    },
  };

  PG.adapters.base = base;
  PG.makeAdapter = (over) => ({ ...base, ...over });
})();
