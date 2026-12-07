# 개인정보 보호 글쓰기 도우미: 개발 안내

티스토리 글쓰기 화면에서 본문의 개인정보를 찾아, 고른 단어를 그 자리에서 난독화 이미지로 바꾸는 크롬 확장 프로그램과 탐지 서버입니다.

```
crong-guard/
├─ extension/        크롬에 올리는 폴더 (manifest.json이 여기 있음)
│  ├─ config.js      서버 주소 등 설정 (한 곳)
│  ├─ background/    서비스 워커, 탭 저장소(chrome.storage.session), 분석 흐름
│  ├─ sidepanel/     UI, 엔진 입구(engine), 렌더링 관리자
│  ├─ content/       공통 코어, 공용 도구(dom-tools), 하이라이트·자동 삽입(word-replace), 어댑터(base/tistory/demo)
│  ├─ save-guard/    저장 보정 (MAIN world): tinymce-guard.js
│  └─ obfuscation/   난독화 렌더링 워커: render-worker.js, lib/(opentype.js), fonts/
├─ mock-server/      FastAPI 탐지 서버 (mock 또는 정규식 + 모델). POST /analyze, GET /health, GET /demo
├─ deploy/           EC2 설치 스크립트, nginx·systemd 설정, 확인 스크립트, 실행 안내서(RUNBOOK.md)
├─ manifest.dev.json 로컬 개발용 manifest (데모 페이지 권한·어댑터 포함)
├─ tests/            node(jsdom) 시험, 실제 크롬(Playwright) 시험, 서버 시험
├─ docs/             포트폴리오 문서
└─ README.md
```

## 실행

```bash
# 1) 서버 (기본은 mock 탐지기. 모델 없이 돈다)
cd mock-server
pip install -r requirements.txt
uvicorn server:app --port 8000          # http://localhost:8000/health 로 확인

# 2) 확장 프로그램
chrome://extensions → 개발자 모드 → "압축해제된 확장 프로그램을 로드" → extension 폴더 선택
```

- **티스토리**: 글쓰기 화면(기본모드)에서 툴바 아이콘을 눌러 사이드 패널을 엽니다.
  분석(탐지한 단어가 본문에 칠해짐) → 항목 선택(고른 단어는 진하게) → 변환 → **본문에 넣기**(그 단어가 그 자리에서 이미지로 바뀜). 실제 개인정보 대신 시험 문장을 쓰세요.
- **서버 주소**: `extension/config.js`의 `API_BASE`와 `extension/manifest.json`의 `host_permissions`는 배포 서버(API Gateway)를 가리킵니다. 로컬 서버로 시험하려면 `API_BASE`를 `http://localhost:8000`으로 바꾸고 `host_permissions`에 `http://localhost/*`를 더합니다.
- **데모 페이지**(개발용): `extension/manifest.json`을 `manifest.dev.json`으로 바꾸고, 위처럼 `API_BASE`를 로컬 서버로 바꾼 뒤 `http://localhost:8000/demo`에서 같은 방법으로 시험합니다. 배포용 manifest에는 데모 항목이 없습니다.
- 코드를 고친 뒤에는 `chrome://extensions`에서 확장을 새로고침하고, 이미 열린 탭도 새로고침해야 합니다.
- 시험: `cd tests && npm i && npm test` (jsdom 시험 + 실제 크롬 시험이라 Playwright의 Chromium이 필요), 서버 시험은 `python3 tests/server_test.py` (fastapi, httpx 필요).

## 탐지 서버
- **mock**(기본): `analyzer_mock.py`. 정규식과 이름·가족 호칭 목록으로 찾습니다. 모델 파일 없이 확장 전체 흐름을 시험하는 용도입니다.
- **pipeline**: `PG_ANALYZER=pipeline uvicorn server:app --port 8000`. 문장 분리(`sentence.py`) → 정규식(`regex_detector.py`) + 모델(`model_infer.py`) → 후처리(`post_rules.py`) 순서입니다(`pipeline.py`).
  `/health`가 `model_loaded: true`이면 모델을 쓰는 중입니다. 모델 폴더는 기본 `mock-server/model/models/v4_s0`(약 440MB, 저장소에 넣지 않음)이고 `PG_MODEL_DIR`로 바꿉니다. 모델 로딩에 실패하면 정규식 결과만 `partial=true`로 응답합니다.
- 설치: `torch==2.8.0`, `transformers>=4.30`. 모델 설정이 transformers 5.x로 저장되어 있어 최신 버전으로 시험했습니다 (Python 3.13에서 4.30.2는 tokenizers 빌드가 실패합니다).
- 시작 시 모델 로딩 약 3초, 메모리 약 1.5GB. 2코어 CPU에서 2,000자 약 0.9초, 10,000자 약 3.8초 (목표 1초 / 4초).
- 본문 10,000자 초과는 413. 로그에는 글자 수, 유형별 개수, partial, 처리 시간만 남기고 본문과 탐지 문자열은 남기지 않습니다(`server.py`).

응답 스키마 (확장은 이 항목을 검증하고, 어긋나면 그 항목을 목록에서 뺍니다):
- `detections[].start/end`는 **UTF-16 코드 단위** 위치이고 `text == 본문.slice(start, end)`여야 합니다 (이모지가 섞인 글에서 어긋나기 쉬움)
- `type`은 한글 10종, `source`는 `regex` | `model`, `partial`·`warnings` 필드 포함
- `sentences[]`(문장 구간)는 목록의 "N번째 문장" 번호에 씁니다

## 하이라이트·본문에 넣기
탐지한 **단어만** 본문에 칠하고, 고른 단어를 **그 자리에서** 이미지로 바꿉니다. 클립보드와 붙여넣기를 거치지 않습니다.
- 분석 결과를 받으면 공통 코어(`content/core.js`)가 항목마다 단어 자리(Range)를 만들어 두고 옅게 칠합니다 (CSS Custom Highlight, 본문 DOM은 그대로). Range는 사용자가 다른 곳을 고쳐도 브라우저가 따라 옮겨 줍니다.
- 패널에서 항목을 고르면 서비스 워커가 `HIGHLIGHT {selected}`로 알려 그 단어를 진하게 칠합니다.
- "본문에 넣기"는 패널이 변환 결과(PNG data URL과 크기)를 `INSERT`로 보내고, 코어가 Range 자리의 글자를 지운 뒤 인라인 `<img>`(alt `가려진 정보`)를 넣습니다(`content/word-replace.js`). 자리 글자가 분석 때와 달라졌으면 넣지 않고 `changed`, 에디터가 되돌렸으면 `reverted`로 알립니다.
- 넣기 결과(성공 여부, 옆 글자와의 높이 차이, 저장 보정 확인값)는 `INSERT_RESULT`로 서비스 워커의 `inserted`에 항목별로 남깁니다. 원문은 담기지 않습니다. 패널은 항목마다 이 값을 함께 보여 줍니다 (시연 때 같은 줄에 들어갔는지 보여 주는 용도).
- 넣는 동안과 넣은 직후의 본문 변화는 "본문이 변경되었습니다" 알림으로 세지 않습니다. 사용자가 직접 고친 경우만 알립니다.
- 목록에서 항목을 펼치면 그 단어가 든 문단에서 앞뒤 20자까지 보여 줍니다. 문장 일부는 저장하지 않고 펼칠 때 작성창에서 가져옵니다(`CONTEXT`).

## 직접 추가 (미탐 보완)
탐지가 놓친 글자를 사용자가 직접 더합니다. 분석한 뒤 작성창에서 글자를 드래그하고 패널의 "고른 글자 추가"를 누릅니다.
- 공통 코어(`addSelection`)가 선택 영역을 본문 위치로 바꾸고(`dom-tools`의 `fromRange`) 앞뒤 공백을 뺀 뒤, 본문에서 같은 글자를 모두 찾아 항목(유형 "직접 추가", `source: 'manual'`)으로 더하고 고른 상태로 칠합니다. 서버에는 보내지 않습니다.
- 새 범위가 기존 항목을 감싸면 그 항목을 대신합니다("김민" → "김민수"). 기존 항목 안이거나 걸치면 더하지 않고(`overlap`), 그 자리 그대로 이미 탐지되어 있으면 건너뜁니다(모두 그렇다면 `already`).
- 한 문단 안, 64자 이하(렌더링 워커 한도), 이미지가 섞이지 않은 글자만 받습니다(`bad_selection`). 분석한 뒤 사용자가 본문을 고쳤으면 받지 않습니다(`body_edited`. 본문에 넣기로 바뀐 것은 괜찮습니다).
- 직접 추가한 항목은 목록 맨 아래에 붙고, 변환·본문에 넣기는 다른 항목과 같습니다. 본문이 바뀌어 새로 분석하면 사라집니다.

## 난독화 렌더링
- 사이드 패널이 `../obfuscation/render-worker.js`로 일반 워커를 만듭니다(`sidepanel/render-manager.js`). 규약은 INIT/READY/RENDER/RENDERED이고, 실패 필드가 `error`여도 관리자가 받아 줍니다. 10초를 넘기면 워커를 다시 만듭니다.
- 글자 종류마다 번들 손글씨 폰트로 그리고 물결 왜곡을 줍니다. 회전·기울임은 한글에만 있고, 그릴 때마다 새 씨앗을 써서 같은 이름도 매번 다른 그림이 됩니다(같은 정보가 파일 해시로 묶이지 않게). 숫자·영문·기호는 회전 없이 늘 같은 그림입니다.
- 본문 글자 크기와 줄 높이(`lineHeight`)를 작성창에서 재서 넘깁니다(`content/core.js`의 `STYLE`). 줄 높이가 없으면 글자가 작게 그려집니다.
- 폰트나 종류별 설정(`CLASSES`)을 바꾸면 OCR 차단 성능을 다시 재야 합니다.

## 저장 보정 (티스토리 발행·수정 화면 줄바꿈 방지)
티스토리 에디터(TinyMCE)는 저장할 때 문단 안의 이미지를 문단 밖으로 빼서 줄을 가릅니다. `save-guard/tinymce-guard.js`가 페이지 문맥에서 이를 막습니다.
- 에디터가 만들어지는 순간(`AddEditor`) 연결하고, 저장 앞 단계(`PreProcess`)에서 우리 이미지를 글자 표시로 바꿨다가 저장 마지막 단계(`GetContent`)에서 되돌립니다. 불러오기도 같은 방법을 거꾸로 씁니다. 처리 순서는 저장·불러오기 직전과 클릭·키 입력마다 다시 겁니다.
- 마지막 방어로, 저장 요청(fetch, XMLHttpRequest)의 JSON·form·FormData 본문에서 갈라진 이미지를 에디터 화면의 위치대로 합칩니다.
- 연결 상태는 문서의 `data-pg-hook`(`ok:에디터 수:버전` | `no-tinymce` | `no-editor`)과 `data-pg-hook-timing`(`early` | `late`)으로 확인합니다. `late`면 manifest의 `run_at: document_start`를 확인하세요.
- 확인: ① 이미지를 넣고 콘솔에서 `document.dispatchEvent(new CustomEvent('pg:check'))` 후 `document.documentElement.dataset.pgSaveCheck`가 `2/2`처럼 앞뒤가 같은지 ② 발행 후 같은 줄인지 ③ 그 글을 수정 화면으로 열어 `dataset.pgLoad`가 `2/2`처럼 같은지 ④ 수정 후 다시 발행해도 줄이 갈라지지 않는지.

## 화면 (요구사항 명세서 2.2 기준)
사이드 패널은 명세서의 그림을 따릅니다: 헤더, "검사 결과 / 변환 결과" 두 탭, 현재 페이지 정보와 이용 방법(분석 전),
성공 배너, "탐지 결과 (N건)" 목록(유형 색 태그, "N번째 문장", 펼치면 문장 일부), 놓친 정보 직접 추가, 검사 체크리스트, 하단 "선택 항목 변환하기 (N건)",
변환 결과 화면(원본 텍스트, 이미지 미리보기, 미리보기/본문에 넣기, 선택한 항목 모두 넣기, 실패 항목 다시 시도, "← 목록으로 돌아가기", "다시 검사하기").
- 유형 이름은 화면에서만 바꿔 보여 줍니다 (성명→이름, 전화번호→연락처). 서버 유형 이름은 그대로입니다.
- 지원 수준은 `level: full | partial`(어댑터 → PING → `engine.support`)이고, 판정하지 못하면 미지원입니다. 부분 지원 안내는 세션에서 한 번만 띄웁니다.
- 명세서 문구가 서로 어긋난 곳은 FR 본문을 따랐습니다: 버튼 "분석", 하이라이트 노란색. 설정·닫기 아이콘은 뺐습니다(설계서에 설정 기능 없음).
- 명세서 그림의 "원본 텍스트 복사 아이콘"은 넣지 않았습니다 (원문을 클립보드에 넣을 이유가 없어서).

## 배포 (AWS)
`deploy/RUNBOOK.md`를 따릅니다. 학교 공유 계정 정책상 Route 53·ACM·도메인을 쓰지 않고, API Gateway(HTTP API) 기본 주소를 EC2 앞에 둡니다.
- manifest의 `key`로 확장 ID가 `mjndglfhelglijopcgajdodmjekagenp`로 고정됩니다 (개인키는 보관하지 않음. ID만 필요하다).
- 서버 `/etc/pii-guard.env`의 `PG_ALLOWED_ORIGIN=chrome-extension://mjndglfhelglijopcgajdodmjekagenp`로 출처를 제한합니다. 모든 사용자의 Origin이 같아서 요청 제한은 IP 기준으로 nginx가 겁니다(API Gateway가 `X-PG-Client-IP` 헤더로 넘긴 값).

## 설계서와 다르게 한 부분
- 복사 → 붙여넣기 → 보정 흐름 대신 본문에 바로 넣기, 문장 하이라이트 대신 단어 하이라이트 (교수님 확인 후 변경)
- 저장 보정을 설계서의 공용부·연결부 두 파일 대신 `tinymce-guard.js` 하나로 바꿈. 저장 요청 본문을 설정 없이 자동으로 고치므로 `saveRequest` 설정과 요청 형식 확인 절차가 없음
- 난독화 그림의 "같은 입력은 같은 그림" 성질을 없앰 (한글만 매번 다르게 그림). 실험 재현용 고정 씨앗은 서비스에 필요 없고, 같은 정보가 같은 파일이 되는 것이 오히려 약점이라서
- 항목에 `sentence`(몇 번째 문장) 추가(`background/validate.js`), 패널에 "전체 선택/전체 해제"와 "놓친 정보 직접 추가" 추가
- 데모 페이지(`/demo`)는 개발용입니다. 배포용 manifest에는 `localhost` 항목과 `demo.js`가 없고, 배포 서버의 nginx도 `/demo`를 막습니다

## 검증한 것과 아직 안 한 것
**한 것** (tests/): 서비스 워커 분석 흐름(정상, 캐시, 중복 요청 합류, 5초 타임아웃, 413/403/429/5xx, 빈 본문, 10,000자 초과, partial, 본문 변경 거절, 직접 추가 반영),
서버 계약(UTF-16 위치, 413, 422에 원문 비포함), 콘텐츠 스크립트(수집, 스냅샷 검증, 본문 변경 감지, 단어 하이라이트, 자동 삽입, 바뀐 단어는 넣지 않음, 직접 추가와 겹침 처리),
선택 항목을 본문 하이라이트에 알리는 흐름, 저장 보정(가짜 TinyMCE로 저장·불러오기·반복 저장·요청 본문 보정), 렌더링 워커(실제 Chromium, 한글만 매번 다른 그림),
실제 크롬에서 칠하기와 넣기(`insert.test.mjs`), 사이드 패널의 선택 → 변환 → 본문에 넣기(`panel.test.mjs`).

**못 한 것** — 실제 Chrome에서 확인해야 합니다:
- 사이드 패널 화면을 실제 크롬 사이드 패널에서 보는 것 (가짜 크롬 API를 넣은 브라우저에서 그려지는 것까지만 확인)
- **티스토리(TinyMCE)에서 자동 삽입**: 에디터가 넣은 이미지를 되돌리지 않는지, 저장·발행 뒤 줄이 갈라지지 않는지, 실행 취소(Ctrl+Z)가 어떻게 되는지
- 부분 지원 안내와 실패·미지원 화면 (현재 어댑터는 둘 다 전체 지원이라 실제 사이트로는 못 봄)
- 저장 보정의 실제 티스토리 확인: 수정 화면 열기, 수정 후 재발행 (위 ③④)
- CSS Custom Highlight가 TinyMCE iframe 안에서 보이는지
- **직접 추가**: 사이드 패널의 버튼을 누를 때 티스토리 작성창(iframe)의 드래그 선택이 남아 있는지 (jsdom 시험은 같은 문서 안의 선택만 확인)
