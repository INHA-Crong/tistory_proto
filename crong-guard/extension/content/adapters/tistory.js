// 티스토리 어댑터. 글쓰기 화면의 에디터는 TinyMCE이고, 페이지 안의 iframe 문서에 들어 있다.
(() => {
  'use strict';
  const PG = (self.PG = self.PG || {});
  PG.adapters.tistory = PG.makeAdapter({
    name: 'tistory',
    level: 'full',
    matches: (loc) => loc.hostname.endsWith('.tistory.com'),
    verifyMs: 1500, // 티스토리가 넣은 그림을 되돌리는지 보기 전에 기다리는 시간
    saveGuard: 'tinymce',
  });
})();
