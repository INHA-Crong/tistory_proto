// 순수 함수 모음 (chrome API를 쓰지 않아 node에서도 시험할 수 있다)

// 서버에 보내도 되는 본문인지 확인 (설계서 checkBody)
export function checkBody(text, maxChars) {
  if (typeof text !== 'string' || text.trim() === '') return { ok: false, reason: 'empty_body' };
  if (text.length > maxChars) return { ok: false, reason: 'too_long' };
  return { ok: true };
}

// 서버 결과가 본문과 맞는지 검증하고 항목 ID를 붙인다 (설계서 validateResult).
// 위치가 어긋난 항목은 이후 하이라이트와 변환이 틀어지므로 뺀다. ID는 본문 순서대로 붙인다.
export function validateResult(text, res) {
  const warnings = Array.isArray(res && res.warnings) ? res.warnings.filter((w) => typeof w === 'string') : [];
  const partial = !!res && res.partial === true;
  const dets = Array.isArray(res && res.detections) ? res.detections : [];
  const kept = [];
  for (const d of dets) {
    if (!d || !Number.isInteger(d.start) || !Number.isInteger(d.end)) continue;
    if (d.start < 0 || d.end <= d.start || d.end > text.length) continue;
    if (text.slice(d.start, d.end) !== d.text) continue;
    kept.push({
      type: String(d.type),
      text: d.text,
      start: d.start,
      end: d.end,
      source: d.source === 'regex' ? 'regex' : 'model',
      confidence: typeof d.confidence === 'number' ? d.confidence : null,
    });
  }
  kept.sort((a, b) => a.start - b.start || a.end - b.end);
  const sentences = (Array.isArray(res && res.sentences) ? res.sentences : [])
    .filter((s) => s && Number.isInteger(s.start) && Number.isInteger(s.end) && s.end > s.start && s.end <= text.length)
    .map((s) => ({ start: s.start, end: s.end, contains: !!s.contains }));
  // 항목마다 몇 번째 문장인지(1부터)를 붙인다 (FR-05). 어느 문장에도 속하지 않으면 null.
  // 문장 일부(앞뒤 글자)는 원문이라 저장하지 않는다. 패널이 항목을 펼칠 때 작성창에서 그때그때 가져온다 (CONTEXT)
  const items = kept.map((d, i) => {
    const si = sentences.findIndex((s) => d.start >= s.start && d.start < s.end);
    return { ...d, itemId: `it-${i}`, sentence: si >= 0 ? si + 1 : null };
  });
  return { items, sentences, warnings, partial };
}

// 같은 본문인지 비교하는 데 쓰는 해시. 원문 대신 이 값만 저장한다.
export async function sha256(text) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}
