// 사이트 어댑터 (엔진): 사이트마다 다른 설정. 설계서의 platforms.json에 해당한다.
// 공통 코어(core.js)가 지금 주소에 맞는 항목을 골라 쓴다. 지원 플랫폼은 티스토리로 한정했다 (2026-11-19).
//
//  hostSuffixes: 주소(hostname)가 이것으로 끝나는 사이트에 쓴다
//  label: 패널에 보여 줄 에디터 이름
//  verifyMs: 그림을 넣은 뒤 에디터가 되돌렸는지 보기 전에 기다리는 시간
//  saveGuard: 이 사이트에 넣는 저장 보정 모듈 (engine/guards/). 없으면 null
globalThis.PG_PLATFORMS = [
  {
    name: 'tistory',
    label: '티스토리 에디터',
    hostSuffixes: ['.tistory.com'],
    verifyMs: 1500,
    saveGuard: 'tinymce',
  },
];
