# 난독화 모듈 장착 안내

개인정보 문자열을 받아, 사람은 읽을 수 있지만 OCR은 읽기 어려운 **투명 PNG**로 바꾸는 렌더링 워커입니다. 이 문서는 기존 확장 프로그램에 두 가지를 붙이는 방법을 설명합니다.

- 난독화 모듈 `obfuscation/` (1~5장)
- 저장 보정 `engine/guards/tinymce-guard.js` (6장): 티스토리에서 발행하거나 수정 화면을 열 때 난독화 이미지가 문장 밖으로 빠져 줄이 갈라지지 않게 지킵니다.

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
