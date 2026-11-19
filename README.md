# 난독화 모듈 장착 안내

개인정보 문자열을 받아, 사람은 읽을 수 있지만 OCR은 읽기 어려운 **투명 PNG**로 바꾸는 렌더링 워커입니다. 이 문서는 기존 확장 프로그램에 세 가지를 붙이는 방법을 설명합니다.

- 난독화 모듈 `obfuscation/` (1~5장)
- 저장 보정 `engine/guards/tinymce-guard.js` (6장): 티스토리에서 발행하거나 수정 화면을 열 때 난독화 이미지가 문장 밖으로 빠져 줄이 갈라지지 않게 지킵니다.
- 하이라이트·자동 삽입 `engine/content/word-replace.js` (7장): 탐지한 단어만 본문에 칠하고, 사용자가 고른 단어를 그 자리에서 난독화 이미지로 바로 바꿉니다. 클립보드를 거치지 않습니다.

## 1. 들어 있는 것

```
obfuscation/
├─ render-worker.js            렌더링 워커 (Web Worker)
├─ lib/
│  ├─ opentype.min.js          opentype.js 1.3.4: 영문 글자 윤곽선 읽기
│  └─ LICENSE-opentype.txt     MIT
└─ fonts/
   ├─ EastSeaDokdo-Regular.ttf 한글
   ├─ PatrickHand-Regular.ttf  영문
   ├─ ShortStack-Regular.ttf   숫자·기호
   ├─ OFL-*.txt                폰트 라이선스 (SIL OFL 1.1)
   └─ coverage.json            폰트마다 들어 있는 글자 목록
```

## 2. 장착하기

### 2.1 폴더 넣기

`obfuscation/` 폴더를 **구조 그대로** 확장 패키지 안에 넣습니다. 워커가 `lib/`와 `fonts/`를 자기 파일 위치 기준의 상대 경로로 읽기 때문에, 안의 파일을 옮기거나 이름을 바꾸면 준비에 실패합니다.

- `manifest.json`에 따로 넣을 권한은 없습니다.
- opentype.js는 패키지 안에 들어 있습니다. MV3는 원격 코드를 쓸 수 없어서 CDN으로 불러오지 않습니다.

### 2.2 워커 만들기

워커는 **확장 페이지**(사이드 패널, 팝업, offscreen 문서 등)에서 만듭니다.

- 서비스 워커에서는 Web Worker를 만들 수 없습니다.
- 콘텐츠 스크립트에서 만들면 웹 페이지 주소로 만들어져 패키지 파일을 읽지 못합니다.
- **일반 워커**로 만듭니다. `{ type: 'module' }`을 주면 워커 안의 `importScripts`가 동작하지 않습니다.

```js
// 경로는 워커를 만드는 페이지 기준. 사이드 패널이 ui/sidepanel.html이면 '../obfuscation/render-worker.js'
const worker = new Worker('../obfuscation/render-worker.js');

worker.onmessage = ({ data: m }) => {
  if (m.type === 'READY') {
    // m.ok가 false면 m.reason에 사유. 이때는 변환 버튼을 끄고 사유를 보여 준다
  } else if (m.type === 'RENDERED') {
    // m.reqId로 요청과 짝짓는다 (아래 2.4)
  }
};
worker.postMessage({ type: 'INIT' }); // 폰트를 읽고 자체 점검을 한다. RENDER보다 먼저 보낸다
```

### 2.3 본문 글꼴 재기

그림이 본문 글자와 같은 줄, 같은 크기로 들어가려면, **그림을 넣을 작성창 안에서** 그 자리의 글꼴을 재서 넘겨야 합니다. 작성창 문서에 접근할 수 있는 콘텐츠 스크립트에서 잽니다.

```js
// el: 개인정보 글자가 들어 있는 요소, doc: 작성창 문서 (iframe 에디터면 iframe의 document)
function measureStyle(el, doc) {
  const cs = doc.defaultView.getComputedStyle(el);
  const size = parseFloat(cs.fontSize);
  // 작성창 문서 안에 캔버스를 만들어야 그 문서가 불러온 웹 폰트로 잰다
  const ctx = doc.createElement('canvas').getContext('2d');
  ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  const m = ctx.measureText('가Hg');
  const block = el.closest('p, div, li, h1, h2, h3, h4, h5, h6, blockquote') || el;
  const bs = doc.defaultView.getComputedStyle(block);
  const lineHeight = parseFloat(bs.lineHeight); // 'normal'이면 NaN
  return {
    fontSize: size,                                          // 본문 글자 크기 (px)
    color: cs.color,                                         // 본문 글자색
    ascent: m.fontBoundingBoxAscent || size * 0.9,           // 기준선 위 높이 (px)
    descent: m.fontBoundingBoxDescent || size * 0.25,        // 기준선 아래 깊이 (px)
    lineHeight: Number.isFinite(lineHeight) ? lineHeight : undefined, // 줄 높이 (px)
    maxWidth: block.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight), // 줄 너비 (px)
  };
}
```

**`lineHeight`는 꼭 넘겨 주세요.** 있으면 그림 높이를 글자 크기 × 1.5까지 쓰고(줄 높이 − 1px 이하), 없으면 본문 글자 상자 높이로 그립니다. 없을 때는 한글이 평균 55% 크기로 작아집니다. 티스토리 본문(16px, 줄 높이 28px)에서는 그림 높이가 24px입니다.

### 2.4 그림 요청하기

```js
let seq = 0;
const waiters = new Map();
// worker.onmessage의 RENDERED 처리: waiters.get(m.reqId)?.(m)

function render(text, style) {
  return new Promise((resolve) => {
    const reqId = ++seq;
    const timer = setTimeout(() => {   // 1건당 10초. 넘기면 워커를 새로 만들고 그 건만 실패로
      waiters.delete(reqId);
      worker.terminate();
      // 2.2처럼 워커를 다시 만들고 INIT을 보낸다
      resolve({ ok: false, error: 'timeout' });
    }, 10000);
    waiters.set(reqId, (m) => { clearTimeout(timer); waiters.delete(reqId); resolve(m); });
    worker.postMessage({ type: 'RENDER', reqId, text, style, scale: 2 }); // 배율은 2
  });
}
```

### 2.5 작성창에 넣기

성공하면 `png`(Blob)와 크기 값이 옵니다. 그림은 **인라인 이미지**로 넣고, 표시 크기와 기준선 깊이를 스타일로 줍니다.

```js
const toDataUrl = (blob) => new Promise((res) => { const f = new FileReader(); f.onload = () => res(f.result); f.readAsDataURL(blob); });

const r = await render('홍길동', measureStyle(el, doc));
if (r.ok) {
  const src = await toDataUrl(r.png); // 이미지를 업로드했다면 그 주소를 써도 된다
  const img =
    `<img src="${src}" width="${Math.round(r.displayWidth)}" height="${Math.round(r.displayHeight)}" alt="가려진 정보"` +
    ` style="display: inline !important; vertical-align: ${-r.baselineDepth}px !important;` +
    ` width: ${r.displayWidth}px; height: ${r.displayHeight}px; margin: 0; padding: 0; border: 0;">`;
} else {
  // r.error: 실패 사유 (3.3)
}
```

- `vertical-align`을 `-baselineDepth`px로 줘야 그림 속 기준선이 본문 기준선과 맞습니다.
- 크기는 `width`·`height` 속성만 쓰면 소수점이 잘리므로 스타일로도 줍니다.
- 티스토리에서는 7장의 하이라이트·자동 삽입 모듈이 이 태그를 만들어 탐지한 단어 자리에 바로 넣습니다. 태그를 직접 만들 필요가 없습니다.

## 3. 메시지 형식

### 3.1 보내는 메시지

| 메시지 | 필드 |
| --- | --- |
| `INIT` | `type` |
| `RENDER` | `type`, `reqId`(번호), `text`(문자열, 최대 64자), `style`(2.3), `scale`(2) |

### 3.2 받는 메시지

| 메시지 | 필드 |
| --- | --- |
| `READY` | `type`, `ok`, 실패하면 `reason` |
| `RENDERED` 성공 | `type`, `reqId`, `ok: true`, `png`(투명 PNG Blob), `width`·`height`(픽셀), `displayWidth`·`displayHeight`(CSS px, 픽셀 ÷ 2), `baselineDepth`(CSS px), `fonts`(쓴 폰트 이름), `warnings`, `scale`, `alphaPrint`(그림 투명도 값의 SHA-256. 붙여 넣은 그림이 우리 것인지 확인할 때 씀) |
| `RENDERED` 실패 | `type`, `reqId`, `ok: false`, **`error`**(사유) |

설계서는 실패 사유를 `reason`이라고 했지만, 이 워커는 `RENDERED` 실패에서 `error`를 씁니다. `READY`는 `reason`입니다.

### 3.3 실패 사유

| 사유 | 언제 | 처리 |
| --- | --- | --- |
| `font_load_failed` | 준비: 폰트나 `coverage.json`을 못 읽음 | 변환 버튼을 끄고 사유를 보여 준다 |
| `font_fallback(종류)` | 준비: 폰트가 적용되지 않음 | 위와 같음 |
| `invalid_text` | 빈 문자열, 64자 초과, 줄바꿈 같은 제어 문자 | 그 항목만 실패 |
| `unsupported_char` | 폰트에 없는 글자가 있음 (예: `꽑`). 시스템 글꼴로 대신 그리지 않음 | 그 항목만 실패 |
| `self_check_failed` | 칠해진 픽셀이 없음 (공백만 있는 문자열 등) | 그 항목만 실패 |
| `timeout` | 1건당 10초 안에 답이 없음 (관리자 쪽에서 판단) | 워커를 새로 만들고 그 항목만 실패 |
| `too_wide` (경고, `warnings`) | 그림 너비가 `maxWidth`보다 넓음 | 성공으로 처리. 같은 줄에 안 맞을 수 있음 |

## 4. 설정 (바꾸지 않는 것을 권장)

`render-worker.js` 맨 위 `CLASSES`에 종류별 설정이 있습니다. 실험(Tesseract와 전처리 4종)으로 정한 값이라, 바꾸면 OCR 차단 성능을 다시 재야 합니다.

| 종류 | 폰트 | 회전 | 기울임 | wave 방식 | wave 강도 | 크기 비율 |
| --- | --- | --- | --- | --- | --- | --- |
| 한글 | EastSeaDokdo | ±12° | ±0.20 | 후처리 | 2 | 1.844 |
| 영문 | PatrickHand | 0 | 0 | 그리는 단계 | 3 | 1.1535 |
| 숫자 | ShortStack | 0 | 0 | 후처리 | 3 | 1.1268 |
| 기호 | ShortStack | 0 | 0 | 후처리 | 3 | 1.1268 |

- 같은 입력(문자열, 글자 크기, 배율)은 항상 같은 그림이 됩니다.
- 그림 높이의 상한은 `LINE_FILL = 1.5`(글자 크기의 배수)입니다.
- 원문은 워커 밖으로 나가지 않습니다. 응답과 PNG에 원문 문자열이 들어 있지 않습니다.

폰트를 바꾸면 `coverage.json`도 다시 만들어야 합니다 (fontTools 필요: `pip install fonttools`). `obfuscation` 폴더 안에서 실행합니다.

```bash
python - <<'PY'
import json
from fontTools.ttLib import TTFont
files = ['fonts/EastSeaDokdo-Regular.ttf', 'fonts/PatrickHand-Regular.ttf', 'fonts/ShortStack-Regular.ttf']
cov = {}
for f in files:
    ranges = []
    for cp in sorted(TTFont(f).getBestCmap()):
        if ranges and cp == ranges[-1][1] + 1:
            ranges[-1][1] = cp
        else:
            ranges.append([cp, cp])
    cov[f] = ranges
json.dump(cov, open('fonts/coverage.json', 'w'), separators=(',', ':'))
PY
```

## 5. 장착 후 확인

1. 워커를 만든 뒤 `READY {ok: true}`가 오는지 봅니다.
2. `render('홍길동', style)`, `render('010-1234-5678', style)`, `render('abc123@example.com', style)`가 모두 `ok: true`인지 봅니다.
3. 작성창에 넣었을 때 그림이 문장 안 같은 줄에 있고, 그 줄의 줄 간격이 다른 줄과 같은지 봅니다.
4. `render('꽑', style)`이 `unsupported_char`로 실패하는지 봅니다.

## 6. 저장 보정 장착 (발행·수정 화면 줄바꿈 방지)

티스토리 에디터(TinyMCE)는 글을 저장하거나 불러올 때, 문단 안의 이미지를 문단 밖으로 빼서 따로 감쌉니다. 에디터 화면에서는 같은 줄이어도, 발행하거나 수정 화면을 열면 난독화 이미지 앞뒤로 줄이 갈라집니다. `engine/guards/tinymce-guard.js`가 이것을 막습니다.

### 6.1 파일 넣기

`engine/guards/tinymce-guard.js` 하나만 가져가면 됩니다. 다른 파일에 기대지 않고 혼자 동작합니다. 확장 안의 위치는 바꿔도 되고, 그때는 아래 manifest의 경로를 맞춥니다.

### 6.2 manifest.json에 넣기

`content_scripts`에 다음 항목을 넣습니다. **`run_at`과 `world`를 꼭 이대로** 둡니다.

```json
{
  "matches": ["https://*.tistory.com/manage/*"],
  "js": ["engine/guards/tinymce-guard.js"],
  "run_at": "document_start",
  "world": "MAIN"
}
```

- `"world": "MAIN"`: 페이지의 `window.tinymce`에 접근하려면 페이지 문맥에서 돌아야 합니다. Chrome 111 이상이 필요합니다.
- `"run_at": "document_start"`: 수정 화면은 에디터가 만들어지자마자 저장된 글을 불러옵니다. 페이지가 열리는 순간부터 돌아야 그 전에 연결됩니다.

### 6.3 지켜야 할 조건

- **작성창에 넣는 난독화 이미지는 `alt="가려진 정보"`여야 합니다.** 이 파일은 alt로 우리 이미지를 찾습니다(2.5의 태그와 같음).
- 이미지 `src`는 `data:image/png…` 또는 `https` 주소여야 합니다. 그 밖의 주소는 지키지 않습니다.
- **설계서대로 만든 기존 저장 보정 코드는 빼 주세요.** 둘이 같이 돌면 같은 이미지를 두 번 처리합니다.

### 6.4 설계서와 다른 점

설계서 3.1.3, 3.1.4의 저장 보정은 수정 화면에서 줄이 갈라지던 예전 방식입니다. 이 파일은 다음 세 가지가 다릅니다.

| 항목 | 설계서 | 이 파일 | 이유 |
| --- | --- | --- | --- |
| 연결 시점 | `findEditors()`가 1초마다 최대 60초 동안 에디터를 찾음 | `window.tinymce`가 만들어지는 순간을 잡아(`Object.defineProperty`) `tinymce.on('AddEditor')`로 에디터가 만들어질 때 바로 연결. 늦게 만들어지는 에디터를 위해 처음 20초는 50ms마다, 그 뒤 40초는 1초마다 다시 확인 | 수정 화면은 에디터가 만들어지자마자 글을 불러와서, 1초마다 찾으면 불러오기(BeforeSetContent)를 놓침 |
| 저장할 때 이미지로 되돌리는 단계 | PostProcess (맨 뒤) | `getContent`의 마지막 단계인 GetContent (맨 뒤). `getContent` 밖에서 직렬화할 때만 PostProcess | PostProcess 뒤에도 티스토리 처리가 이미지를 문단 밖으로 뺄 수 있음 |
| 처리 순서를 다시 거는 시점 | "저장·불러오기 직전마다" (신호는 정하지 않음) | BeforeGetContent, BeforeSetContent, 그리고 페이지의 `pointerdown`·`keydown` 때마다 우리 처리를 앞 단계는 맨 앞, 뒷 단계는 맨 뒤로 다시 걺 | 티스토리 처리가 우리 처리 뒤에 돌면 이미지를 다시 빼냄 |

그 밖에 저장 요청(fetch, XMLHttpRequest)을 보내기 직전에, 그림만 든 문단으로 갈라진 우리 이미지가 있으면 에디터 화면에서의 위치대로 합쳐 보냅니다(설계서 `guardSaveRequest`와 같음).

### 6.5 확인하기

1. 티스토리 글쓰기 화면을 열고 개발자 도구 콘솔에 `document.documentElement.dataset`을 입력합니다.
   - `pgHook`이 `ok:에디터 수:버전`이면 연결된 것입니다. `no-tinymce`나 `no-editor`면 연결되지 않은 것입니다.
   - `pgHookTiming`이 `early`여야 합니다. `late`면 늦게 연결된 것이니 6.2의 `run_at`을 확인합니다.
2. 난독화 이미지를 넣은 뒤 콘솔에서 `document.dispatchEvent(new CustomEvent('pg:check'))`를 실행하고 `document.documentElement.dataset.pgSaveCheck`를 봅니다. `2/2`처럼 앞뒤 숫자가 같으면, 지금 저장해도 모든 이미지가 문장 안에 남습니다.
3. 발행한 뒤 글 보기에서 이미지가 같은 줄에 있는지 봅니다.
4. 그 글을 **수정 화면**으로 엽니다. `pgLoad`가 `2/2`처럼 앞뒤 숫자가 같고, 이미지가 문장 안에 그대로 있어야 합니다.
5. 수정 화면에서 아무 글자나 고치고 다시 발행한 뒤, 줄이 갈라지지 않았는지 봅니다.

저장할 때마다 단계별로 문장 안에 남은 이미지 수(개수만, 원문 없음)가 이 블로그의 `localStorage['pg-save-trace']`에 최근 8개까지 남습니다. 줄이 갈라졌을 때 어느 단계에서 갈라졌는지 볼 수 있습니다.

## 7. 하이라이트·자동 삽입 장착 (티스토리)

탐지한 개인정보 **단어만** 본문에 칠하고(하이라이트), 사용자가 고른 단어를 **그 자리에서 바로** 난독화 이미지로 바꿉니다(자동 삽입). 설계서의 "클립보드에 복사 → 사용자가 붙여넣기 → 확장이 보정" 흐름(FR-08, FR-09)을 대신합니다.

```
탐지 결과(위치) → Range(본문의 정확한 글자 자리) ─┬→ highlight(): 그 자리를 칠함 (DOM은 그대로)
                                              └→ insert(): 그 자리 글자를 지우고 인라인 <img>를 넣음
```

두 기능 모두 **Range**를 기준으로 합니다. Range는 브라우저가 관리하는 "이 글자부터 저 글자까지" 객체입니다. 본문이 바뀌면 브라우저가 위치를 함께 옮겨 주므로, 탐지한 뒤 사용자가 다른 곳을 고쳐도 단어 자리를 놓치지 않습니다.

### 7.1 파일 넣기

`engine/content/word-replace.js` 하나만 가져가면 됩니다. 다른 파일에 기대지 않고, DOM만 쓰며 `chrome.*` API를 쓰지 않습니다. 불러오면 전역 객체 `PGWordReplace`가 생깁니다.

| 함수 | 하는 일 |
| --- | --- |
| `toRange(doc, segs, item)` | 탐지 결과의 위치(`start`, `end`)를 Range로 바꿉니다 (7.3) |
| `highlight(doc, found, chosen)` | Range들을 칠합니다. `found`는 옅게, `chosen`은 진하게 (7.4) |
| `insert(doc, editor, entries, opts)` | Range 자리를 난독화 이미지로 바꿉니다 (7.5) |
| `ALT` | 넣는 이미지의 alt 값 `'가려진 정보'` |

함께 필요한 것은 두 가지입니다.

- **난독화 모듈**(1~5장): 넣을 이미지를 만듭니다.
- **저장 보정**(6장): 없으면 발행할 때 이미지가 문장 밖으로 빠져 줄이 갈라집니다.

### 7.2 manifest.json에 넣기

이 파일을 쓰는 콘텐츠 스크립트보다 **앞에** 둡니다. 같은 `js` 목록 안에서는 적은 순서대로 실행됩니다.

```json
{
  "matches": ["https://*.tistory.com/manage/*"],
  "js": [
    "engine/content/word-replace.js",
    "(이 모듈을 쓰는 기존 콘텐츠 스크립트).js"
  ]
}
```

- 일반 콘텐츠 스크립트(격리 환경)에서 돕니다. `"world": "MAIN"`이 아닙니다.
- 하이라이트는 Chrome 105 이상이 필요합니다(CSS Custom Highlight API). 더 낮으면 `highlight()`가 `false`를 돌려주고 칠하지 않습니다. 넣기는 그대로 동작합니다.

### 7.3 단어 자리(Range) 만들기

**탐지 결과를 받은 직후에 Range를 만들어 두고, 그 뒤로는 위치(숫자)가 아니라 Range를 씁니다.** 위치는 사용자가 글을 고치면 바로 틀리지만, Range는 따라 움직입니다.

본문을 한 문자열로 펼 때 텍스트 노드마다 시작 위치를 기록해 두었다면(설계서의 위치 지도), `toRange`로 바꿉니다.

```js
// segs: [{ node: 텍스트 노드, start: 본문 문자열에서 이 노드가 시작하는 위치 }, …] (문서 순서)
// item: { start, end, text }  — end는 포함하지 않는 위치. text는 탐지한 원문
const range = PGWordReplace.toRange(doc, segs, item);
// 그 자리 글자가 text와 다르면(본문을 수집한 뒤 사용자가 그 단어를 고침) null
```

`segs`를 만드는 예입니다(프로토타입 `engine/content/core.js`의 `flatten`). **탐지에 보낸 본문 문자열을 만든 바로 그 `segs`**를 써야 위치가 맞습니다.

```js
const BLOCK = 'p,div,li,h1,h2,h3,h4,figure,blockquote';
function flatten(doc, editor) {
  const segs = [];
  let text = '';
  let lastBlock = null;
  const walker = doc.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const block = n.parentElement.closest(BLOCK);
    if (lastBlock && block !== lastBlock) text += '\n'; // 문단이 바뀌면 줄바꿈 한 글자
    lastBlock = block;
    segs.push({ node: n, start: text.length });
    text += n.data;
  }
  return { text, segs }; // text를 탐지 서버에 보내고, segs는 결과가 올 때까지 보관한다
}
```

이미 다른 방법으로 Range를 만들고 있다면 `toRange`를 쓰지 않고 그 Range를 그대로 7.4, 7.5에 넘기면 됩니다.

- `doc`: 에디터가 든 문서입니다. 티스토리 에디터는 iframe 안에 있으므로 `iframe.contentDocument`(또는 `editor.ownerDocument`)입니다.
- `editor`: 편집 영역의 루트입니다. 티스토리는 그 iframe의 `body`입니다.

### 7.4 하이라이트

```js
PGWordReplace.highlight(doc, found, chosen);
// found:  옅게(노랑) 칠할 Range 배열 — 탐지만 된 단어
// chosen: 진하게(주황) 칠할 Range 배열 — 사용자가 고른 단어
```

- 부를 때마다 전체가 바뀝니다. 사용자가 체크를 바꿀 때마다 두 배열을 다시 나눠 부르면 됩니다.
- 지우려면 `highlight(doc, [], [])`를 부릅니다.
- 이미지로 바꾼 단어의 Range는 배열에서 빼고 다시 부릅니다.
- DOM을 바꾸지 않고 브라우저에 칠할 범위만 등록합니다. 마우스로 드래그한 선택 영역과 같은 원리라서 **저장되는 글에 흔적이 남지 않습니다**. 에디터 문서의 `<head>`에 `<style id="pg-highlight-style">` 하나만 넣습니다(TinyMCE는 `body`만 저장합니다).
- Range가 따라 움직이므로, 탐지한 뒤 본문을 고쳐도 칠한 자리가 단어를 따라갑니다.

### 7.5 자동 삽입

```js
const results = await PGWordReplace.insert(doc, editor, [
  {
    range,                            // 7.3의 Range
    text: '홍길동',                    // 탐지한 원문 (그 자리 글자가 아직 같은지 확인용)
    dataUrl,                          // 난독화 PNG의 data URL (2.5의 toDataUrl(r.png))
    displayWidth: r.displayWidth,     // 난독화 결과(3.2) 그대로
    displayHeight: r.displayHeight,
    baselineDepth: r.baselineDepth,
  },
  // … 고른 단어 수만큼
], { verifyMs: 1500 });
```

하는 일은 다음과 같습니다.

1. 항목마다 Range 자리 글자가 `text`와 같은지 확인합니다. 다르면 넣지 않습니다(`changed`). 엉뚱한 곳에 넣지 않기 위해서입니다.
2. 그 자리 글자를 지우고 인라인 `<img>`를 넣습니다. 크기, `vertical-align: -baselineDepth px`, `alt="가려진 정보"`를 `!important`로 붙입니다(2.5의 태그와 같은 스타일). **원문 글자는 문서에서 사라집니다.**
3. 에디터에 `input` 이벤트를 보내 내용이 바뀐 것을 알립니다.
4. `verifyMs`만큼 기다린 뒤, 이미지가 여전히 글자 있는 문단 안에 인라인으로 있는지 확인합니다.

`results`는 넘긴 항목과 **같은 순서**의 배열입니다.

| 필드 | 뜻 |
| --- | --- |
| `ok` | 문단 안에 인라인으로 들어갔으면 `true` |
| `reason` | `''` 성공 · `'changed'` 그 자리 글자가 바뀌어 넣지 않음(다시 탐지 필요) · `'reverted'` 넣었지만 에디터가 문단 밖으로 빼거나 되돌림 |
| `dTop`, `dBottom` | 이미지와 바로 옆 글자의 위·아래 끝 차이(px). 0에 가까우면 같은 줄에 맞음 (`changed`일 때는 없음) |
| `structure` | 에디터 루트에서 이미지까지의 태그 경로 (예: `p > img`) |
| `ms` | 걸린 시간 |

- 난독화는 확장 페이지(사이드 패널, offscreen 등)에서 하고, `insert`는 콘텐츠 스크립트에서 부릅니다. 둘 사이에는 `chrome.tabs.sendMessage`로 **data URL 문자열과 크기 값**을 보냅니다. 원문은 보낼 필요가 없습니다. 콘텐츠 스크립트가 탐지 결과의 `text`를 이미 갖고 있습니다.
- 넣은 뒤 저장해도 같은 줄에 남는지는 6.5의 `pg:check`로 확인할 수 있습니다.

### 7.6 지켜야 할 조건

- **저장 보정(6장)을 함께 넣어야 합니다.** 이 모듈은 에디터 화면에 넣기만 합니다. 발행할 때 문장 안에 지키는 것은 저장 보정입니다.
- 이미지의 `alt`는 모듈이 `'가려진 정보'`로 붙입니다. 바꾸지 마세요. 저장 보정이 이 값으로 우리 이미지를 찾습니다(6.3).
- `dataUrl`은 `data:image/png;base64,…` 형식이어야 합니다. 저장 보정은 `data:image/png`와 `https` 주소만 지킵니다.
- 다시 탐지했다면 새로 만든 Range를 씁니다. 이전 탐지의 Range는 버립니다.
- 확장이 DOM을 직접 바꾸므로, TinyMCE의 되돌리기(Ctrl+Z) 기록에 따로 남지 않을 수 있습니다. 확인하지 않았습니다.
- 단어와 같은 텍스트 노드에서 **단어 바로 앞**에 글자를 입력하면, DOM 표준 규칙상 그 글자가 Range에 포함됩니다. 그러면 그 항목은 `changed`로 넣지 않습니다. 단어 바로 뒤에 입력하는 것은 영향이 없습니다.

### 7.7 설계서와 다른 점

| 항목 | 설계서 | 이 모듈 | 이유 |
| --- | --- | --- | --- |
| 하이라이트 단위 | 문장 (`highlight(snapshotId, sentences)`) | 탐지한 단어만 | 피드백 (2026-11-19, "해당 단어만 하이라이트") |
| 하이라이트 방법 | CSS Custom Highlight API, 안 되면 오버레이(`drawOverlay`) | CSS Custom Highlight API만 | 오버레이 대체 방식은 넣지 않았습니다 |
| 넣는 방법 | 클립보드 복사(FR-08) → 사용자가 Ctrl+V → 붙여넣기 감지와 보정(`onPaste`, `handleEmbed`, `handleUpload`, `align`, `verify`) | 단어 자리 Range에 인라인 `<img>`를 바로 넣음 | 피드백("클립보드가 아니라 체크한 단어의 이미지가 자동으로 삽입"). 지원 플랫폼을 티스토리로 한정해 확장이 직접 넣을 수 있음 |
| 단어 위치 | 위치 지도와 숫자 위치 | 결과를 받을 때 Range로 바꿔 계속 씀 | 탐지 뒤 편집에도 자리를 유지 |
| 넣는 방식 선택 | 이미지 내장(embed) / 업로드 후 교체(upload) | data URL로 바로 넣기만 | 업로드 후 교체는 사이트의 붙여넣기 업로드가 필요해 함께 뺐습니다 |

프로토타입의 흐름은 **탐지 → 전체 자동 변환(미리보기) → 사용자가 체크 → [선택 항목 넣기]**입니다. 사용자가 미리보기를 보고 넣을 단어를 고릅니다. 참고 구현은 다음과 같습니다.

- `engine/content/core.js`: `setResult`(Range 만들기), `highlight`, `insertAll`
- `engine/api.js`: `insert`(콘텐츠 스크립트로 보내기)
- `ui/sidepanel.js`: `convertAll`, `$('insert').onclick`(흐름)

### 7.8 확인하기

1. 탐지한 뒤 **단어만** 노랗게 칠해지는지 봅니다(문장 전체가 아님). 개발자 도구 Elements에서 본문 HTML에 태그가 더해지지 않았는지도 봅니다.
2. 고른 단어를 `chosen`으로 넘겼을 때 주황으로 바뀌는지 봅니다.
3. 탐지한 뒤 **앞 문단에 글자를 더 쓰고** 넣어 봅니다. 이미지가 정확히 그 단어 자리에 들어가야 합니다.
4. `results`가 `ok: true`이고 `dTop`, `dBottom`이 0에 가까운지 봅니다. 6.5의 `pg:check` 결과는 앞뒤 숫자가 같아야 합니다.
5. 발행한 뒤 글 보기에서 같은 줄인지, 수정 화면에서 이미지가 문장 안에 그대로 있는지 봅니다.
6. 탐지한 뒤 **단어 자체를 고치고** 넣어 봅니다. 그 항목은 `changed`로 실패하고 본문은 바뀌지 않아야 합니다.
