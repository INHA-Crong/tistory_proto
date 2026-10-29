// 사이트 어댑터 (엔진): 사이트마다 다른 설정. 설계서의 platforms.json에 해당한다.
// 공통 코어(core.js)가 지금 주소에 맞는 항목을 골라 쓴다. 새 사이트는 여기에 항목을 하나 더하고,
// manifest.json의 content_scripts에 그 사이트 주소를 넣는다.
//
//  hostSuffixes: 주소(hostname)가 이것으로 끝나는 사이트에 쓴다. 맞는 항목이 없으면 fallback: true인 항목을 쓴다
//  label: 패널에 보여 줄 에디터 이름
//  waitUpload: 에디터가 이미지를 서버에 올려 주소가 http(s)가 된 뒤에 보정한다
//  findMs: 붙여넣은 이미지를 기다리는 시간, verifyMs: 보정 뒤 되돌려졌는지 보기 전에 기다리는 시간
//  canEmbed: 붙여넣기를 가로채 확장이 직접 인라인 이미지를 넣을 수 있다 ('이미지 내장' 방식)
//  saveGuard: 이 사이트에 넣는 저장 보정 모듈 (engine/guards/). 없으면 null
//  replaceOnUpload: 업로드 후 교체 방식에서, 플랫폼이 넣은 img를 같은 주소의 새 img로 바꿔 플랫폼 속성을 떼어 낸다
//  defaultMode: 패널에서 처음 골라 두는 넣는 방식 (embed | upload)
//  imageWrapper: 사이트가 붙여넣은 이미지를 버튼 등과 함께 감싸 넣는 요소 (CSS 선택자). 보정할 때 이 요소째 옮기고 img만 남긴다
globalThis.PG_PLATFORMS = [
  {
    name: 'tistory',
    label: '티스토리 에디터',
    hostSuffixes: ['.tistory.com'],
    waitUpload: true,
    findMs: 20000,
    verifyMs: 1500,
    canEmbed: true,
    saveGuard: 'tinymce',
    replaceOnUpload: true,
    defaultMode: 'embed',
  },
  {
    // 디시인사이드 글쓰기·수정 화면 (에디터: Summernote, 페이지 본문 안의 contenteditable). 진단용 설정.
    // v0.6.2까지는 기본이 이미지 내장(data: 주소)이었고, 발행하면 그림이 없어졌다 (디시가 자기 서버에 올리지 않은 그림을 지우는 것으로 보임).
    //  defaultMode: 'upload'      디시가 붙여넣은 그림을 직접 올리게 둔다
    //  waitUpload: true           디시 서버 주소(http(s))가 된 뒤에 보정한다. 임시 그림을 잡지 않게
    //  replaceOnUpload: false     디시가 넣은 img를 그대로 둔다. 디시가 붙인 속성으로 올린 그림을 관리할 수 있어서
    //  saveGuard: null            Summernote용 저장 보정 모듈은 없다
    name: 'dcinside',
    label: '디시인사이드 에디터',
    hostSuffixes: ['gall.dcinside.com'],
    waitUpload: true,
    findMs: 20000,
    verifyMs: 1500,
    canEmbed: true,
    saveGuard: null,
    replaceOnUpload: false,
    defaultMode: 'upload',
    imageWrapper: 'div.imgwrap', // v0.6.3 시험: 디시가 올린 이미지를 버튼과 함께 div.imgwrap으로 감싸 블록으로 넣음
  },
  {
    name: 'demo',
    label: '데모 에디터',
    fallback: true,
    waitUpload: false,
    findMs: 10000,
    verifyMs: 300,
    canEmbed: false,
    saveGuard: null,
    replaceOnUpload: false,
    defaultMode: 'upload',
  },
];
