# 구성과 데이터 흐름

## 구성 요소

| 구성 요소 | 도는 곳 | 하는 일 | 파일 |
| --- | --- | --- | --- |
| 사이드 패널 | 확장 페이지 | 화면, 변환과 본문에 넣기의 순서 지휘 | `sidepanel/ui.js`, `engine.js` |
| 렌더링 관리자·워커 | 패널이 만든 Web Worker | 난독화 PNG 그리기 | `sidepanel/render-manager.js`, `obfuscation/render-worker.js` |
| 서비스 워커 | 확장 백그라운드 | 분석 흐름(수집 → 서버 → 검증), 탭별 상태 보관, 메시지 중계 | `background/*.js` |
| 공통 코어 | 글쓰기 페이지 (격리 환경) | 본문 수집, 단어 자리(Range) 관리, 칠하기, 넣기, 직접 추가 | `content/core.js`, `dom-tools.js`, `word-replace.js` |
| 사이트 어댑터 | 글쓰기 페이지 | 사이트별 값 (작성창 찾기, 넣은 뒤 기다리는 시간, 저장 보정 사용 여부) | `content/adapters/*.js` |
| 저장 보정 | 글쓰기 페이지 (페이지 문맥, MAIN world) | TinyMCE 저장·불러오기 때 이미지가 문단 밖으로 빠지지 않게 함 | `save-guard/tinymce-guard.js` |
| 탐지 서버 | EC2 (FastAPI) | 개인정보 10종 탐지 (정규식 + 토큰 분류 모델 + 후처리) | `mock-server/*.py` |

사이트를 가르는 분기는 공통 코어의 `pickAdapter()` 한 곳에만 있고, 어댑터는 사이트별 값만 담습니다.

## 흐름

```mermaid
sequenceDiagram
  participant P as 사이드 패널
  participant W as 서비스 워커
  participant C as 공통 코어
  participant S as 탐지 서버
  participant R as 렌더링 워커

  P->>W: ANALYZE_REQUEST
  W->>C: COLLECT
  C-->>W: 본문, 스냅샷 ID
  W->>S: POST /analyze (본문)
  S-->>W: 탐지 항목 (UTF-16 위치)
  W->>W: 위치 검증, 항목 ID
  W->>C: SET_RESULT
  C->>C: 항목마다 Range 만들고 칠하기
  W-->>P: TAB_STATE (목록)
  P->>W: SELECT_SET (고른 항목)
  W->>C: HIGHLIGHT (진하게)
  P->>C: STYLE (글자 크기·줄 높이 재기)
  P->>R: RENDER (문자열, 스타일)
  R-->>P: PNG, 표시 크기, 기준선 깊이
  P->>C: INSERT (PNG data URL)
  C->>C: Range 자리 글자 → 인라인 img
  C->>W: INSERT_RESULT (원문 없음)
```

- **같은 본문 다시 분석**: 본문 해시가 직전과 같으면 서버를 다시 부르지 않고 이전 결과와 선택을 그대로 씁니다. 같은 탭에서 분석이 겹치면 진행 중인 요청에 합류해 서버 요청은 한 번만 갑니다.
- **본문 변경 감지**: 분석 뒤 사용자가 본문을 고치면 공통 코어가 알리고(`BODY_CHANGED`), 패널은 다시 분석하라고 안내합니다. 확장이 넣은 이미지 때문에 바뀐 것은 세지 않습니다.
- **직접 추가**: 패널 → 서비스 워커(`ADD_SELECTION_REQUEST`) → 공통 코어(`ADD_SELECTION`)가 선택 영역과 같은 글자를 항목으로 만들어 칠하고, 서비스 워커가 목록 끝에 붙입니다. 서버는 거치지 않습니다.
- **저장 보정 연결 상태**: 저장 보정은 페이지 문맥에서 돌아 확장 API를 쓸 수 없습니다. 그래서 문서의 `data-pg-*` 속성에 상태를 적고, 공통 코어가 그것을 읽어 패널에 알립니다(`PING`). 넣은 뒤에는 `pg:check` 이벤트로 저장될 HTML에서 이미지가 문장 안에 남는지 미리 셉니다.

## 메시지

| 보내는 쪽 → 받는 쪽 | 메시지 |
| --- | --- |
| 패널 → 서비스 워커 | `ANALYZE_REQUEST`, `GET_STATE`, `SELECT_SET`, `ADD_SELECTION_REQUEST` |
| 서비스 워커 → 패널 | `TAB_STATE` (패널이 닫혀 있으면 무시, 다시 열 때 `GET_STATE`로 읽음) |
| 서비스 워커 → 공통 코어 | `COLLECT`, `SET_RESULT`, `HIGHLIGHT`, `ADD_SELECTION` |
| 공통 코어 → 서비스 워커 | `BODY_CHANGED`, `INSERT_RESULT` |
| 패널 → 공통 코어 | `PING`(지원 여부), `STYLE`(글꼴 측정), `CONTEXT`(문장 일부), `INSERT` |
| 패널 ↔ 렌더링 워커 | `INIT` / `READY`, `RENDER` / `RENDERED` |

## 상태와 원문 처리

개인정보를 다루는 도구라, 원문이 어디에 남는지를 구성 요소마다 정했습니다.

| 곳 | 남는 것 | 남기지 않는 것 |
| --- | --- | --- |
| 서비스 워커 상태 | 탭별 탐지 항목(탐지 문자열 포함), 선택, 넣기 결과. `chrome.storage.session`이라 메모리에만 있고 디스크에 쓰지 않으며, 페이지를 새로 열거나 탭을 닫으면 지움 | 본문 원문. 같은 본문인지는 SHA-256 해시로만 비교 |
| 패널 | 변환한 그림, 펼친 항목의 문장 일부 (패널을 닫으면 사라짐) | 문장 일부는 저장하지 않고 펼칠 때마다 작성창에서 가져옴 |
| 넣기 결과 | 성공 여부, 실패 사유, 높이 차이, 저장 확인값 | 원문 |
| 렌더링 | 브라우저 워커 안에서만 그림 | 그림을 만들려고 원문을 서버로 보내지 않음 |
| 탐지 서버 | 로그에 글자 수, 유형별 개수, partial, 처리 시간 | 본문, 탐지 문자열, 위치. 잘못된 요청(422) 응답에도 입력값을 넣지 않음 |
| nginx, API Gateway | 오류 기록만 | 접속 기록(access log)은 끔 |

## 탐지 서버

- `POST /analyze {text, platform}` → `{detections, sentences, partial, warnings}`. 위치는 브라우저 문자열과 같은 **UTF-16 코드 단위**입니다. 서비스 워커는 `text == 본문.slice(start, end)`가 아닌 항목을 버립니다.
- 처리 순서: 문장 분리 → 정규식(주민등록번호, 여권번호, 전화번호, 이메일) + 토큰 분류 모델 → 오탐 제외 규칙 → 합치기(겹치면 정규식 우선) → UTF-16 위치로 변환.
- 모델 로딩이나 추론에 실패하면 정규식 결과만 `partial: true`로 돌려줍니다.
- 본문 10,000자를 넘으면 413입니다. 확장도 보내기 전에 같은 한도를 검사합니다.
- `PG_ANALYZER`를 주지 않으면 모델 없이 도는 mock 탐지기를 씁니다.

## 배포

```
크롬 확장 ──HTTPS──▶ API Gateway (HTTP API) ──HTTP──▶ EC2: nginx ──▶ uvicorn + FastAPI (127.0.0.1:8000)
                      · 비밀 헤더 X-PG-Origin 추가        · 비밀 헤더가 없으면 403      · 워커 1개, 모델 CPU 추론
                      · 사용자 IP를 X-PG-Client-IP로      · IP별 분당 20회 제한         · 확장 출처(Origin)만 허용
                      · 스테이지 호출 제한                · 본문 64KB 한도, /analyze·/health만
```

- 확장 ID는 manifest의 `key`로 고정해, 서버가 그 확장의 Origin만 받게 했습니다. 모든 사용자의 Origin이 같으므로 요청 제한은 IP 기준입니다.
- 설치와 확인 절차는 [deploy/RUNBOOK.md](../deploy/RUNBOOK.md)에 있습니다.

## 한도와 제한 시간

| 항목 | 값 |
| --- | --- |
| 본문 길이 | 10,000자 (확장 검사, 서버 413, nginx 64KB) |
| 서버 응답 대기 | 5초 (넘으면 분석 실패) |
| 그림 한 장 | 10초 (넘으면 워커를 다시 만듦), 64자 이하 |
| nginx → 서버 | 25초 (API Gateway 30초보다 짧게) |

## 시험

| 시험 | 환경 | 확인하는 것 |
| --- | --- | --- |
| `sw.test.mjs` | Node, 가짜 chrome API | 분석 흐름, 캐시, 중복 요청 합류, 타임아웃, HTTP 오류 매핑, 직접 추가 반영 |
| `content.test.mjs` | jsdom | 수집, 스냅샷 검증, 칠하기, 넣기, 바뀐 단어 거절, 본문 변경 감지, 직접 추가 |
| `save.test.mjs` | jsdom, 가짜 TinyMCE | 저장·불러오기·반복 저장, 대조군, 요청 본문 보정, 위험한 속성 제거 |
| `worker.test.mjs` | Playwright (Chromium) | 렌더링 규약, 실패 사유, 그림 높이, 한글만 매번 다른 그림 |
| `insert.test.mjs` | Playwright (Chromium) | 실제 브라우저에서 칠하기와 넣기, 정렬 값 |
| `panel.test.mjs` | Playwright (Chromium) | 패널의 선택 → 변환 → 본문에 넣기 |
| `server_test.py` | FastAPI TestClient | UTF-16 위치, 413, 422 응답에 원문 없음 |
