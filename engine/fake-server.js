// 가짜 모델 서버 (엔진): 모델 서버가 생기기 전까지 서비스 워커 안에서 대신 답한다.
// 응답 형식은 실제 서버 API(POST /v1/analyze)와 같다: { sentences, items, partial, warning }
//  sentences: [{ start, end, contains }]   문장 위치와 개인정보 포함 여부
//  items:     [{ type, text, start, end, method }]   위치는 브라우저 문자열 기준(UTF-16), end는 포함하지 않는다
// 탐지 규칙은 v0.5의 content.js에 있던 것과 같다.
self.PGFakeServer = (() => {
  const NAMES = ['홍길동', '김철수']; // 모델이 찾을 이름 대신 쓰는 데모용 목록
  const RULES = [
    { type: 'phone', method: 'regex', re: /01[016789]-?\d{3,4}-?\d{4}/g },
    { type: 'email', method: 'regex', re: /[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}/g },
    { type: 'name', method: 'model', re: new RegExp(NAMES.join('|'), 'g') }, // 실제 서버에서는 모델이 찾는 유형
  ];

  // 오류 처리 시험용. 서비스 워커 콘솔에서 바꾼다 (서비스 워커가 다시 시작되면 처음 값으로 돌아간다)
  //  delayMs: 응답을 늦춘다. 5000 이상이면 엔진이 "서버 응답 오류"로 처리한다
  //  partial: true면 모델이 실패한 것처럼 정규식 결과만 경고와 함께 보낸다
  const options = { delayMs: 0, partial: false };

  // 문장 나누기: . ? ! 뒤에 공백이나 끝이 오는 곳, 그리고 줄바꿈(문단 경계)
  function sentences(text) {
    const out = [];
    const push = (a, b) => {
      while (a < b && /\s/.test(text[a])) a++;
      while (b > a && /\s/.test(text[b - 1])) b--;
      if (a < b) out.push({ start: a, end: b });
    };
    let start = 0;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === '\n') {
        push(start, i);
        start = i + 1;
      } else if (/[.?!]/.test(c) && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
        push(start, i + 1);
        start = i + 1;
      }
    }
    push(start, text.length);
    return out;
  }

  async function analyze({ text }) {
    if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
    let found = [];
    for (const { type, method, re } of RULES) {
      for (const m of text.matchAll(re)) found.push({ type, text: m[0], start: m.index, end: m.index + m[0].length, method });
    }
    found.sort((a, b) => a.start - b.start);
    if (options.partial) found = found.filter((f) => f.method === 'regex');
    return {
      sentences: sentences(text).map((s) => ({ ...s, contains: found.some((f) => f.start < s.end && f.end > s.start) })),
      items: found,
      partial: options.partial,
      warning: options.partial ? '일부 유형을 탐지하지 못했습니다.' : null,
    };
  }

  return { analyze, options };
})();
