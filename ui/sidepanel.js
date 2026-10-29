// 사이드 패널 (UI): 화면만 맡는다. 기능은 엔진 입구(PGApi, engine/api.js)로만 부른다.
// FR-05 결과 표시, FR-06 선택, FR-08 미리보기와 복사 버튼, FR-09 결과 표시
const api = globalThis.PGApi;

const TYPE = { name: '이름', phone: '연락처', email: '이메일' };
const REASON = {
  not_found: '붙여넣은 이미지를 찾지 못했습니다',
  layout_refused: '이 위치는 같은 줄 배치를 할 수 없습니다',
  reverted: '에디터가 변경을 되돌렸습니다',
};
const COPY_NOTE = {
  ok: { text: '이미지가 복사되었습니다. 개인 정보를 지우고 Ctrl+V하세요.' },
  clipboard_failed: { text: '클립보드에 저장을 실패했습니다', bad: true },
  pending_failed: { text: '복사는 했지만 이 탭에서는 정렬할 수 없습니다. 다시 탐지해 주세요.', bad: true },
};
const $ = (id) => document.getElementById(id);

let insertMode = 'embed'; // 에디터에 넣는 방식: embed(이미지 내장) | upload(업로드 후 교체)
let items = [];
let ready = false;
let busy = false;
const selected = new Set();
const views = new Map(); // itemId → 미리보기 정보 (엔진이 onResult로 준 것)
const notes = new Map(); // itemId → 복사·정렬 상태 문구

// ---- 엔진이 알려 주는 것
api.onStatus((s) => {
  ready = s.worker === 'ready';
  if (s.worker === 'ready') $('status').textContent = '렌더링 워커 준비됨';
  else if (s.worker === 'failed') $('status').textContent = `폰트를 불러오지 못해 변환할 수 없습니다 (${s.reason})`;
  else $('status').textContent = '렌더링 워커 준비 중…';
  $('status').className = s.worker === 'failed' ? 'note bad' : 'note';
  draw();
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
        '이 탭에는 확장이 들어가 있지 않습니다. 확장을 새로고침(↻)하고 이 탭도 새로고침한 뒤 다시 눌러 보세요. 그래도 같으면 이 탭의 주소(갤러리 이름과 글 번호는 가려도 됩니다)를 알려 주세요. ' +
        '지원하는 곳은 데모 페이지, 티스토리 글쓰기, 디시인사이드 글쓰기·수정 화면입니다. 파일로 연 데모 페이지라면 확장 세부정보에서 "파일 URL에 대한 액세스 허용"을 켜야 합니다.';
    }
    return;
  }
  if (s.status === 'failed') {
    $('notice').textContent = s.reason === 'disconnected' ? '페이지와 연결이 끊겼습니다. 다시 탐지해 주세요.' : '분석 실패, 서버 응답 오류';
    return;
  }
  items = s.items;
  selected.clear();
  views.clear();
  notes.clear();
  $('mode').hidden = s.capabilities.insertModes.length < 2;
  if (s.capabilities.defaultMode) {
    insertMode = s.capabilities.defaultMode; // 사이트마다 처음 골라 두는 방식 (티스토리: 이미지 내장, 디시: 업로드 후 교체)
    document.querySelectorAll('input[name="mode"]').forEach((i) => {
      i.checked = i.value === insertMode;
    });
  }
  let notice = items.length ? `${s.site.label}에서 ${items.length}개를 찾았습니다.` : `${s.site.label}에서 탐지된 항목이 없습니다.`;
  if (s.capabilities.saveGuard) notice += ` ${hookText(s.hook)}`;
  if (s.warning) notice += ` ${s.warning}`;
  $('notice').textContent = notice;
  draw();
});

api.onResult((r) => {
  views.set(r.itemId, r);
  draw();
});

// FR-09 보정 결과
api.onFixResult((m) => {
  const v = views.get(m.itemId);
  if (v && m.uploadedUrl) v.uploadedUrl = m.uploadedUrl;
  let text = m.ok
    ? `같은 줄로 정렬했습니다. 옆 글자와 위/아래 차이 ${m.dTop ?? '-'}px / ${m.dBottom ?? '-'}px`
    : `정렬하지 못했습니다: ${REASON[m.reason] || m.reason}`;
  if (m.printMatch !== undefined) text += m.printMatch ? ' · 알파 지문 일치' : ' · 알파 지문 불일치(크기로 판정)';
  if (m.ms !== undefined) text += ` · ${m.ms}ms`;
  if (m.residual) text += ' · 이미지 앞뒤에 원래 글자가 남아 있습니다. 지워 주세요.';
  let detail = m.structure ? `구조: ${m.structure} · 이미지 주소: ${m.src}` : '';
  if (m.attrs) detail += ` · 이미지 속성: ${m.attrs}`;
  if (m.saveCheck !== undefined) detail += ` · 저장될 HTML에서 같은 줄: ${m.saveCheck}`;
  notes.set(m.itemId, { text, detail, bad: !m.ok || m.residual });
  draw();
});

// ---- 사용자 조작
$('analyze').onclick = () => api.analyze();

document.querySelectorAll('input[name="mode"]').forEach((i) => {
  i.onchange = () => {
    insertMode = i.value;
  };
});

$('all').onclick = () => {
  items.forEach((i) => selected.add(i.itemId));
  draw();
};

$('none').onclick = () => {
  selected.clear();
  draw();
};

// 선택했지만 아직 변환되지 않은 항목만 그린다. 실패한 항목은 선택이 남아 있어 다시 누르면 재시도된다
$('convert').onclick = async () => {
  const todo = items.filter((i) => selected.has(i.itemId) && !(views.get(i.itemId) || {}).ok).map((i) => i.itemId);
  if (!todo.length) return;
  busy = true;
  $('notice').textContent = '본문 수정 시 하이라이트 위치가 깨질 수 있습니다.';
  draw();
  const res = await api.convert(todo);
  if (!res.ok) $('notice').textContent = '데모 페이지와 연결이 끊겼습니다. 다시 탐지해 주세요.';
  busy = false;
  draw();
};

async function copy(item) {
  const res = await api.copy(item.itemId, { mode: insertMode });
  notes.set(item.itemId, COPY_NOTE[res.ok ? 'ok' : res.reason] || { text: `복사하지 못했습니다 (${res.reason})`, bad: true });
  draw();
}

// HTML 모드 시험용
async function copyHtml(item, uploaded) {
  const res = await api.dev.copyHtml(item.itemId, uploaded);
  notes.set(
    item.itemId,
    res.ok
      ? {
          text: `HTML을 복사했습니다(${uploaded ? '업로드 주소' : '이미지 내장'}). 에디터의 HTML 모드에서 원문을 지우고 그 자리에 붙여넣은 뒤, HTML 모드에서 바로 발행해 보세요.`,
        }
      : { text: '클립보드에 저장을 실패했습니다', bad: true }
  );
  draw();
}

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
        const btn = el('button', '', '이미지 복사');
        btn.onclick = () => copy(item);
        const html = el('button', '', 'HTML 복사');
        html.onclick = () => copyHtml(item, false);
        const buttons = el('div', '', btn, ' ', html);
        if (r.uploadedUrl) {
          const up = el('button', '', 'HTML 복사 (업로드 주소)');
          up.onclick = () => copyHtml(item, true);
          buttons.append(' ', up);
        }
        const info = `폰트: ${r.fonts.join(', ')}${r.warnings.length ? ' · 줄보다 넓어 같은 줄 정렬이 안 될 수 있습니다' : ''}`;
        box.append(el('div', 'preview', img), el('div', 'note', info), buttons);
      } else if (r) {
        box.append(el('div', 'note bad', `변환에 실패했습니다. 다시 시도해주세요. (${r.error})`));
      }
      const n = notes.get(item.itemId);
      if (n) box.append(el('div', n.bad ? 'note bad' : 'note', n.text));
      if (n && n.detail) box.append(el('div', 'note', n.detail));
      return box;
    })
  );
  const n = selected.size;
  $('convert').disabled = busy || !ready || n === 0;
  $('convert').textContent = busy ? '변환 중…' : `선택 항목 변환하기${n ? ` (${n}건)` : ''}`;
}

draw();
api.getState(); // 패널을 다시 열었을 때 이 탭의 마지막 분석 결과를 되살린다 (FR-05)
