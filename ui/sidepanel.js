// 사이드 패널 (UI): 화면만 맡는다. 기능은 엔진 입구(PGApi, engine/api.js)로만 부른다.
// FR-05 결과 표시, FR-06 선택(본문 하이라이트), FR-08 미리보기와 넣기 버튼, FR-09 결과 표시
const api = globalThis.PGApi;

const TYPE = { name: '이름', phone: '연락처', email: '이메일' };
const REASON = {
  reverted: '에디터가 변경을 되돌렸습니다',
  changed: '탐지한 뒤 이 단어가 바뀌었습니다. 다시 탐지해 주세요',
};
const $ = (id) => document.getElementById(id);

let items = [];
let ready = false;
let busy = false;
const selected = new Set();
const placed = new Set(); // 본문에 넣은 항목 (다시 넣지 않는다)
const views = new Map(); // itemId → 미리보기 정보 (엔진이 onResult로 준 것)
const notes = new Map(); // itemId → 넣기 결과 문구

// 고른 항목을 본문 하이라이트에 알린다 (고른 단어는 진하게)
const syncSelection = () => api.select([...selected]);

// ---- 엔진이 알려 주는 것
api.onStatus((s) => {
  ready = s.worker === 'ready';
  if (s.worker === 'ready') $('status').textContent = '렌더링 워커 준비됨';
  else if (s.worker === 'failed') $('status').textContent = `폰트를 불러오지 못해 변환할 수 없습니다 (${s.reason})`;
  else $('status').textContent = '렌더링 워커 준비 중…';
  $('status').className = s.worker === 'failed' ? 'note bad' : 'note';
  draw();
  convertAll(); // 워커보다 탐지가 먼저 끝났을 때
});

api.onState((s) => {
  $('analyze').disabled = s.status === 'analyzing';
  if (s.status === 'analyzing') {
    $('notice').textContent = '분석 중…';
    return;
  }
  if (s.status === 'reset') {
    items = [];
    selected.clear();
    placed.clear();
    views.clear();
    notes.clear();
    $('notice').textContent = '이 탭의 페이지가 새로 열렸습니다(새로고침, 수정 화면으로 이동 등). [탐지하기]를 다시 눌러 주세요.';
    draw();
    return;
  }
  if (s.status === 'unsupported') {
    if (s.reason === 'no_editor') {
      // 확장은 이 페이지에 들어갔지만 에디터를 찾지 못한 경우
      const d = s.diag || {};
      $('notice').textContent =
        `에디터를 찾지 못했습니다. 이 페이지에는 확장이 들어갔습니다 (사이트 설정 ${d.site}, 경로 ${d.path}, 편집 영역 ${d.editables}개, iframe ${d.frames}개 중 같은 출처 ${d.sameOriginFrames}개). ` +
        '에디터가 다 뜬 뒤, 기본 모드에서 다시 눌러 보세요. 그래도 같으면 이 문구를 그대로 알려 주세요.';
    } else {
      // 이 탭에 콘텐츠 스크립트가 없는 경우
      $('notice').textContent =
        '이 탭에는 확장이 들어가 있지 않습니다. 확장을 새로고침(↻)하고 이 탭도 새로고침한 뒤 다시 눌러 보세요. 그래도 같으면 이 탭의 주소를 알려 주세요. ' +
        '지원하는 곳은 티스토리 글쓰기·수정 화면입니다.';
    }
    return;
  }
  if (s.status === 'failed') {
    $('notice').textContent = s.reason === 'disconnected' ? '페이지와 연결이 끊겼습니다. 다시 탐지해 주세요.' : '분석 실패, 서버 응답 오류';
    return;
  }
  items = s.items;
  selected.clear();
  placed.clear();
  views.clear();
  notes.clear();
  syncSelection(); // 패널을 다시 열었을 때 남아 있던 진한 하이라이트를 지운다
  let notice = items.length
    ? `${s.site.label}에서 ${items.length}개를 찾아 본문에 칠해 두었습니다(고른 단어는 진하게).`
    : `${s.site.label}에서 탐지된 항목이 없습니다.`;
  if (s.hook) notice += ` ${hookText(s.hook)}`;
  if (s.warning) notice += ` ${s.warning}`;
  $('notice').textContent = notice;
  draw();
  convertAll();
});

api.onResult((r) => {
  views.set(r.itemId, r);
  draw();
});

// FR-09 넣기 결과
function noteInsert(m) {
  if (m.ok) placed.add(m.itemId);
  let text = m.ok
    ? `본문에 넣었습니다. 옆 글자와 위/아래 차이 ${m.dTop ?? '-'}px / ${m.dBottom ?? '-'}px`
    : `넣지 못했습니다: ${REASON[m.reason] || m.reason}`;
  if (m.ms !== undefined) text += ` · ${m.ms}ms`;
  let detail = m.structure ? `구조: ${m.structure}` : '';
  if (m.saveCheck !== undefined) detail += ` · 저장될 HTML에서 같은 줄: ${m.saveCheck}`;
  notes.set(m.itemId, { text, detail, bad: !m.ok });
}

// ---- 사용자 조작
$('analyze').onclick = () => api.analyze();

$('all').onclick = () => {
  items.forEach((i) => selected.add(i.itemId));
  syncSelection();
  draw();
};

$('none').onclick = () => {
  selected.clear();
  syncSelection();
  draw();
};

// 탐지하면 모든 항목을 먼저 변환해 미리보기를 띄운다. 사용자는 미리보기를 보고 넣을 항목을 고른다.
// 변환에 실패한 항목은 여기서 다시 하지 않는다 (고르고 버튼을 누르면 다시 변환한다)
async function convertAll() {
  const batch = items;
  const todo = items.filter((i) => !views.has(i.itemId)).map((i) => i.itemId);
  if (!ready || busy || !todo.length) return;
  busy = true;
  draw();
  const res = await api.convert(todo);
  busy = false;
  draw();
  if (!res.ok) $('notice').textContent = '페이지와 연결이 끊겼습니다. 다시 탐지해 주세요.';
  else if (items !== batch) convertAll(); // 변환하는 사이 다시 탐지했으면 새 목록을 변환한다
}

// 고른 항목 중 아직 본문에 넣지 않은 것
function pendingIds() {
  return items.filter((i) => selected.has(i.itemId) && !placed.has(i.itemId)).map((i) => i.itemId);
}

// 고른 항목을 본문의 단어 자리에 넣는다. 변환에 실패한 항목은 여기서 다시 변환한다.
// 실패한 항목은 선택이 남아 있어 다시 누르면 재시도된다
$('insert').onclick = async () => {
  const todo = pendingIds();
  if (!todo.length) return;
  busy = true;
  $('notice').textContent = '본문에 넣는 중…';
  draw();
  let res = await api.convert(todo);
  if (res.ok) res = await api.insert(todo);
  if (res.ok) {
    res.results.forEach(noteInsert);
    $('notice').textContent = `${todo.length}건 중 ${res.results.filter((r) => r.ok).length}건을 본문에 넣었습니다.`;
  } else {
    $('notice').textContent = '페이지와 연결이 끊겼습니다. 다시 탐지해 주세요.';
  }
  busy = false;
  draw();
  convertAll(); // 넣는 사이 다시 탐지했으면 새 목록을 변환한다
};

// 저장 보정 모듈의 연결 상태 (엔진이 { ok, editors, version } 또는 { ok: false, reason }으로 준다)
function hookText(h) {
  if (h && h.ok) {
    let t = `저장 보정: 연결됨 (TinyMCE ${h.version}, 에디터 ${h.editors}개)`;
    const [kept, total] = (h.load || '').split('/').map(Number);
    if (total > 0) t += ` · 불러온 글의 이미지를 문장 안에 지킴: ${kept}/${total}`;
    if (h.timing === 'late') t += ' · 에디터가 먼저 만들어져, 처음 불러온 내용은 지키지 못했을 수 있음';
    const s = h.lastSave && h.lastSave.send;
    if (s) {
      const when = new Date(s.t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
      t += ` · 마지막 저장 요청(${when}): 보내기 전 같은 줄 ${s.before} → 보낸 내용 ${s.after}${s.fixed ? ` (확장이 고침)` : ''}`;
    } else if (h.lastSave && h.lastSave.get) {
      t += ` · 마지막으로 만든 HTML에서 같은 줄: ${h.lastSave.get}`;
    }
    return t;
  }
  if (h && h.reason === 'no-editor') return '저장 보정: 연결 안 됨 (TinyMCE는 있지만 에디터를 찾지 못함)';
  if (h && h.reason === 'no-tinymce') return '저장 보정: 연결 안 됨 (TinyMCE 없음)';
  return '저장 보정: 연결 안 됨 (페이지 스크립트가 실행되지 않음. 확장과 페이지를 새로고침해 주세요)';
}

// ---- 화면 그리기
function el(name, cls, ...children) {
  const e = document.createElement(name);
  if (cls) e.className = cls;
  e.append(...children);
  return e;
}

function draw() {
  $('list').replaceChildren(
    ...items.map((item) => {
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(item.itemId);
      cb.disabled = busy;
      cb.onchange = () => {
        if (cb.checked) selected.add(item.itemId);
        else selected.delete(item.itemId);
        syncSelection();
        draw();
      };
      const box = el('div', 'item', el('label', '', cb, ` ${item.text} `, el('span', 'type', TYPE[item.type])));
      const r = views.get(item.itemId);
      if (r && r.ok) {
        const img = el('img');
        img.src = r.previewUrl;
        img.alt = '난독화 이미지 미리보기';
        img.style.width = `${r.displayWidth}px`;
        img.style.height = `${r.displayHeight}px`;
        const info = `폰트: ${r.fonts.join(', ')}${r.warnings.length ? ' · 줄보다 넓어 같은 줄 정렬이 안 될 수 있습니다' : ''}`;
        box.append(el('div', 'preview', img), el('div', 'note', info));
      } else if (r) {
        box.append(el('div', 'note bad', `변환에 실패했습니다. 다시 시도해주세요. (${r.error})`));
      }
      const n = notes.get(item.itemId);
      if (n) box.append(el('div', n.bad ? 'note bad' : 'note', n.text));
      if (n && n.detail) box.append(el('div', 'note', n.detail));
      return box;
    })
  );
  const n = pendingIds().length;
  $('insert').disabled = busy || !ready || n === 0;
  $('insert').textContent = busy ? '처리 중…' : `선택 항목 넣기${n ? ` (${n}건)` : ''}`;
}

draw();
api.getState(); // 패널을 다시 열었을 때 이 탭의 마지막 분석 결과를 되살린다 (FR-05)
