// 데모 어댑터: 로컬 서버가 제공하는 /demo 페이지 (개발용 가짜 에디터. 배포용 manifest에는 들어 있지 않다)
(() => {
  'use strict';
  const PG = (self.PG = self.PG || {});
  PG.adapters.demo = PG.makeAdapter({
    name: 'demo',
    level: 'full',
    matches: (loc) => (loc.hostname === 'localhost' || loc.hostname === '127.0.0.1') && /^\/demo/.test(loc.pathname),
  });
})();
