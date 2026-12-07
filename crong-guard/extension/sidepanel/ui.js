// 사이드 패널 UI (설계서 3.1.4 'UI', 요구사항 명세서 2.2 화면). 화면만 맡고 원본 상태는 갖지 않는다.
// 엔진 입구의 함수와 이벤트만 안다. 서버가 준 문자열(탐지 항목, 문장, 경고)은 textContent로만 넣는다.
import { engine } from './engine.js';
import { reasonToText } from './reasons.js';

const $ = (id) => document.getElementById(id);

const view = {
  tabId: null,
  support: { supported: false },
  state: { status: 'idle' },
  render: engine.renderStatus(),
  busy: false, // 변환·삽입 중
  tab: 'scan', // 'scan' | 'convert'
  notes: new Map(), // itemId -> 넣기에 실패했을 때의 문구 (서비스 워커에 결과가 남지 않는 경우: 페이지 연결 끊김)
  open: new Set(), // 펼친 항목
  ctx: new Map(), // `${analysisId}:${itemId}` -> 문장 일부 (메모리에만 둔다)
  zoom: new Set(), // 미리보기를 크게 본 항목
  partialShown: false, // 부분 지원 안내를 이 패널에서 이미 띄웠는가
  partialClosed: false,
  manualNote: null, // 직접 추가 결과 문구 { text, bad }
};

function el(name, cls, ...children) {
  const e = document.createElement(name);
  if (cls) e.className = cls;
  e.append(...children);
  return e;
}

// 화면에서만 쓰는 유형 이름과 색 (서버 유형 이름은 그대로 둔다)
const TAGS = {
  성명: { label: '이름', cls: 't-name' },
  전화번호: { label: '연락처', cls: 't-contact' },
  이메일: { label: '이메일', cls: 't-mail' },
  주민등록번호: { label: '주민등록번호', cls: 't-id' },
  여권번호: { label: '여권번호', cls: 't-id' },
  주소: { label: '주소', cls: 't-addr' },
  생년월일: { label: '생년월일', cls: 't-person' },
  출생지: { label: '출생지', cls: 't-person' },
  성별: { label: '성별', cls: 't-person' },
  가족정보: { label: '가족정보', cls: 't-family' },
};
// 탐지 출처. 직접 추가한 항목은 태그가 '직접 추가'라서 따로 적지 않는다
const SOURCE = { regex: '정규식', model: '모델' };
const tag = (type) => {
  const t = TAGS[type] || { label: type, cls: '' };
  return el('span', `tag ${t.cls}`, t.label);
};

// 패널이 열릴 때와 탭이 바뀔 때: 현재 탭의 지원 여부와 마지막 결과를 되살린다 (restore)
async function refresh() {
  const tab = await engine.activeTab();
  if (!tab) {
    view.tabId = null;
    view.support = { supported: false };
    view.state = { status: 'idle' };
    return draw();
  }
  const changed = view.tabId !== tab.id;
  view.tabId = tab.id;
  view.support = await engine.support(tab.id);
  view.state = (await engine.getState(tab.id)) || { status: 'idle' };
  if (changed) {
    view.notes.clear();
    view.open.clear();
    view.zoom.clear();
    view.manualNote = null;
    view.tab = 'scan';
  }
  await maybeShowPartial();
  draw();
}

// 부분 지원 안내는 한 세션에서 한 번만 띄운다 (FR-10)
async function maybeShowPartial() {
  if (view.support.level !== 'partial' || view.partialShown) return;
  try {
    const got = await chrome.storage.session.get('pgPartialShown');
    if (got.pgPartialShown) {
      view.partialShown = true;
      view.partialClosed = true;
      return;
    }
    await chrome.storage.session.set({ pgPartialShown: true });
  } catch {
    /* 저장소를 못 써도 이 패널에서는 한 번만 띄운다 */
  }
  view.partialShown = true;
}

// 상태 6종 (FR-05): 대기, 분석 중, 완료, 실패, 지원하지 않는 페이지, 본문 변경됨
function statusKind() {
  const sup = view.support;
  const st = view.state;
  if (!sup.supported) return 'unsupported';
  if (!sup.hasEditor) return 'noeditor';
  if (st.status === 'analyzing') return 'analyzing';
  if (st.status === 'failed') return 'failed';
  if (st.status === 'done') return st.bodyChanged ? 'changed' : 'done';
  return 'idle';
}

function insertNote(f) {
  if (!f) return null;
  let text;
  if (f.ok) {
    text = '본문에 넣었습니다.';
    if (f.heightDiff != null) text += ` 옆 글자와 높이 차이 ${f.heightDiff}px.`;
  } else {
    text = reasonToText(f.reason);
  }
  if (f.saveCheck) text += ` (저장될 HTML에서 같은 줄: ${f.saveCheck})`;
  return { text, bad: !f.ok };
}

const PLATFORM = { tistory: '티스토리', demo: '데모 페이지' };
const LEVEL = { full: '전체 지원', partial: '부분 지원 (분석·변환만)' };

function drawPageInfo() {
  const sup = view.support;
  const rows = sup.supported
    ? [
        ['플랫폼', PLATFORM[sup.platform] || sup.platform],
        ['페이지 유형', sup.hasEditor ? '글쓰기 화면' : '글쓰기 화면이 아님'],
        ['변환 기능 사용 가능 여부', sup.hasEditor ? LEVEL[sup.level] : '사용할 수 없음'],
      ]
    : [
        ['플랫폼', '지원하지 않음'],
        ['페이지 유형', '-'],
        ['변환 기능 사용 가능 여부', '미지원'],
      ];
  $('page-info-body').replaceChildren(...rows.flatMap(([k, v]) => [el('dt', '', k), el('dd', '', v)]));
}

// 검사 체크리스트: 서비스 워커가 알려 주는 상태(대기, 분석 중, 완료, 실패)로 단계를 나눠 보여 준다
function drawChecklist(kind) {
  const st = view.state;
  const items = st.items || [];
  const n = (st.selected || []).length;
  const converted = items.some((i) => ((st.inserted || {})[i.itemId] || {}).ok || (engine.getResult(st.analysisId, i.itemId) || {}).ok);
  const bodyFail = st.status === 'failed' && ['empty_body', 'too_long', 'unsupported_page', 'no_editor', 'body_changed'].includes(st.error);
  const s = ['', '', '', '', ''];
  if (kind === 'analyzing') {
    s[0] = 'active';
    s[1] = 'active';
  } else if (kind === 'failed') {
    s[0] = bodyFail ? 'fail' : 'done';
    s[1] = bodyFail ? '' : 'fail';
  } else if (kind === 'done' || kind === 'changed') {
    s[0] = s[1] = s[2] = 'done';
    s[3] = n ? 'done' : items.length ? 'active' : 'done';
    s[4] = converted ? 'done' : view.busy ? 'active' : '';
  }
  const names = ['본문 수집', '서버 분석', '하이라이트 표시', '변환할 항목 선택', '이미지 변환·삽입'];
  $('checklist').replaceChildren(...names.map((t, i) => el('li', s[i], t)));
}

function drawBanner(kind) {
  const st = view.state;
  const b = $('banner');
  b.className = 'banner';
  b.replaceChildren();
  b.hidden = false;
  if (kind === 'analyzing') {
    b.classList.add('info');
    b.append('분석 중…');
  } else if (kind === 'failed') {
    b.classList.add('bad');
    const retry = el('button', '', '다시 시도');
    retry.onclick = onAnalyzeClick;
    b.append(reasonToText(st.error), el('div', '', retry));
  } else if (kind === 'done' || kind === 'changed') {
    const n = (st.items || []).length;
    b.classList.add(n ? 'ok' : 'info');
    b.append(n ? `개인정보 ${n}건이 탐지되었습니다.` : '개인정보가 발견되지 않았습니다');
    if (n) b.append(el('div', 'sub', '본문에 칠해 둔 단어 중 이미지로 바꿀 항목을 선택하세요. (고른 단어는 진하게 칠해집니다)'));
    if (kind === 'changed') {
      b.classList.replace(n ? 'ok' : 'info', 'warn');
      b.append(el('div', 'sub', '분석한 뒤 본문이 바뀌었습니다. 새로 쓴 개인정보는 칠해지지 않았을 수 있으니 다시 분석해 주세요.'));
    }
  } else if (kind === 'noeditor') {
    b.classList.add('warn');
    b.append(reasonToText('no_editor'));
  } else {
    b.hidden = true;
  }
}

function drawScan() {
  const kind = statusKind();
  const st = view.state;
  const sup = view.support;
  const items = st.items || [];
  const selected = new Set(st.selected || []);
  const hasResult = kind === 'done' || kind === 'changed';
  const canUse = sup.supported && sup.hasEditor;

  $('support').hidden = sup.supported;
  $('support').textContent = sup.supported ? '' : '지원하지 않는 페이지입니다. 티스토리 글쓰기 화면에서 사용해 주세요.';

  const showPartial = sup.supported && sup.level === 'partial' && view.partialShown && !view.partialClosed;
  $('partial-notice').hidden = !showPartial;
  if (showPartial) {
    const close = el('button', '', '확인');
    close.onclick = () => {
      view.partialClosed = true;
      draw();
    };
    $('partial-notice').replaceChildren('이 페이지는 부분 지원입니다. 분석과 이미지 변환은 되지만 본문에 직접 넣지는 못합니다.', el('div', '', close));
  }

  $('start-title').textContent = hasResult ? '다시 검사하시겠어요?' : '작성된 글을 검사해보세요';
  $('start-desc').textContent = hasResult
    ? '글을 고친 뒤에는 다시 분석하면 하이라이트와 목록이 새로 바뀝니다.'
    : '글쓰기 화면에서 분석 버튼을 누르면 본문에서 개인정보를 찾습니다.';
  $('analyze').textContent = kind === 'analyzing' ? '분석 중…' : hasResult ? '다시 분석' : '분석';
  $('analyze').disabled = !canUse || kind === 'analyzing' || view.busy;

  drawBanner(kind);

  const w = $('warnings');
  w.replaceChildren();
  if (st.partial || (st.warnings || []).length) {
    const ul = el('ul', 'warn-list');
    for (const m of st.warnings || []) ul.append(el('li', '', m)); // 서버 warnings는 그대로 보여 준다
    if (ul.children.length) w.append(ul);
  }

  $('page-info').hidden = hasResult || kind === 'analyzing';
  $('howto').hidden = hasResult || kind === 'analyzing';
  drawPageInfo();
  drawChecklist(kind);

  $('results').hidden = !hasResult || !items.length;
  $('results-title').textContent = `탐지 결과 (${items.length}건)`;
  $('select-all').disabled = !items.length || view.busy;
  $('select-none').disabled = !items.length || view.busy;

  $('list').replaceChildren(
    ...items.map((item) => {
      const cb = el('input');
      cb.type = 'checkbox';
      cb.checked = selected.has(item.itemId);
      cb.disabled = view.busy;
      cb.onchange = () => onSelectChange(item.itemId, cb.checked);
      const open = view.open.has(item.itemId);
      const arrow = el('button', 'expand', open ? '▲' : '▼');
      arrow.title = open ? '접기' : '문장 일부 보기';
      arrow.onclick = async () => {
        if (open) view.open.delete(item.itemId);
        else {
          view.open.add(item.itemId);
          const key = `${st.analysisId}:${item.itemId}`;
          if (!view.ctx.has(key)) {
            // 문장 일부는 저장하지 않고 펼칠 때마다 작성창에서 가져온다. 못 가져오면 null
            view.ctx.set(key, await engine.getContext(view.tabId, st, item));
          }
        }
        draw();
      };
      const sub = [item.sentence ? `${item.sentence}번째 문장` : null, SOURCE[item.source]].filter(Boolean).join(' · ');
      const main = el('label', 'item-main', el('div', 'item-text', tag(item.type), item.text), el('div', 'item-sub', sub));
      const box = el('div', 'item', el('div', 'item-row', cb, main, arrow));
      if (open) {
        const c = view.ctx.get(`${st.analysisId}:${item.itemId}`);
        box.append(
          c
            ? el('div', 'detail', c.before, el('mark', '', item.text), c.after)
            : el('div', 'detail', '문장 일부를 불러오지 못했습니다. 본문이 바뀌었으면 다시 분석해 주세요.')
        );
      }
      return box;
    })
  );

  // 직접 추가: 분석 결과가 있을 때만. 탐지가 0건이어도 놓친 것을 더할 수 있게 목록과 따로 보여 준다
  $('manual').hidden = !hasResult;
  $('add-selection').disabled = view.busy || kind === 'changed';
  $('manual-note').hidden = !view.manualNote;
  $('manual-note').className = view.manualNote && view.manualNote.bad ? 'note bad' : 'note';
  $('manual-note').textContent = view.manualNote ? view.manualNote.text : '';

  // 선택이 하나도 없거나 탐지 항목이 0개이거나 변환 도구가 준비되지 않았으면 변환 버튼을 끈다
  const n = selected.size;
  $('convert-bar').hidden = !hasResult || !items.length;
  $('convert').disabled = view.busy || view.render.state !== 'ready' || n === 0;
  $('convert').textContent = view.busy ? '변환 중…' : `선택 항목 변환하기${n ? ` (${n}건)` : ''}`;
}

function drawConvert() {
  const st = view.state;
  const items = (st.items || []).filter((i) => (st.selected || []).includes(i.itemId));
  const results = items.map((i) => engine.getResult(st.analysisId, i.itemId));
  const okN = results.filter((r) => r && r.ok).length;
  const failN = results.filter((r) => r && !r.ok).length;

  const b = $('convert-banner');
  b.className = 'banner';
  b.hidden = !(view.busy || okN || failN);
  b.replaceChildren();
  if (view.busy) {
    b.classList.add('info');
    b.append('변환 중…');
  } else if (okN || failN) {
    b.classList.add(failN ? 'warn' : 'ok');
    b.append(failN ? `${okN}건 변환 완료, ${failN}건 실패` : `${okN}건 변환이 완료되었습니다.`);
    if (failN) b.append(el('div', 'sub', '실패한 항목은 선택이 유지됩니다. 항목의 다시 시도 버튼을 눌러 주세요.'));
  }

  $('convert-empty').hidden = items.length > 0;
  $('convert-guide').hidden = !okN;

  $('convert-list').replaceChildren(
    ...items.map((item) => {
      const box = el('div', 'card', el('div', 'orig', tag(item.type), '원본 텍스트: ', item.text));
      const r = engine.getResult(st.analysisId, item.itemId);
      if (r && r.ok) {
        const img = el('img');
        img.src = r.dataUrl;
        img.alt = '난독화 이미지 미리보기';
        img.style.width = `${r.displayWidth}px`;
        img.style.height = `${r.displayHeight}px`;
        const zoomed = view.zoom.has(item.itemId);
        box.append(el('div', `preview${zoomed ? ' zoom' : ''}`, img));
        if ((r.warnings || []).includes('too_wide')) box.append(el('div', 'note', '줄보다 넓어 같은 줄 정렬이 안 될 수 있습니다'));
        const pv = el('button', '', zoomed ? '작게 보기' : '미리보기');
        pv.onclick = () => {
          if (zoomed) view.zoom.delete(item.itemId);
          else view.zoom.add(item.itemId);
          draw();
        };
        const done = !!((st.inserted || {})[item.itemId] || {}).ok;
        const ins = el('button', 'primary', done ? '본문에 넣음' : '본문에 넣기');
        ins.disabled = done || view.busy;
        ins.onclick = () => onInsertClick([item.itemId]);
        box.append(el('div', 'actions', pv, ins));
      } else if (r) {
        box.append(el('div', 'note bad', reasonToText(r.reason)));
        const retry = el('button', '', '다시 시도');
        retry.disabled = view.busy || view.render.state !== 'ready';
        retry.onclick = () => onConvertClick([item.itemId]);
        box.append(el('div', 'actions', retry));
      } else if (view.busy) {
        box.append(el('div', 'note', '변환 대기 중…'));
      }
      const cn = view.notes.get(item.itemId);
      if (cn) box.append(el('div', cn.bad ? 'note bad' : 'note', cn.text));
      const fx = insertNote((st.inserted || {})[item.itemId]);
      if (fx) box.append(el('div', fx.bad ? 'note bad' : 'note', fx.text));
      return box;
    })
  );
  $('rescan').disabled = !(view.support.supported && view.support.hasEditor) || view.busy;
  const todo = pendingInsert();
  $('insert-all').hidden = !todo.length;
  $('insert-all').disabled = view.busy;
  $('insert-all').textContent = `선택한 항목 모두 본문에 넣기 (${todo.length}건)`;
}

// 변환에 성공했고 아직 본문에 넣지 않은 선택 항목
function pendingInsert() {
  const st = view.state;
  return (st.items || [])
    .filter((i) => (st.selected || []).includes(i.itemId))
    .filter((i) => (engine.getResult(st.analysisId, i.itemId) || {}).ok && !((st.inserted || {})[i.itemId] || {}).ok)
    .map((i) => i.itemId);
}

function draw() {
  const scan = view.tab === 'scan';
  $('tab-scan').hidden = !scan;
  $('tab-convert').hidden = scan;
  $('tab-scan-btn').classList.toggle('on', scan);
  $('tab-convert-btn').classList.toggle('on', !scan);

  const rs = view.render;
  $('render-status').textContent =
    rs.state === 'preparing' ? '변환 도구 준비 중…' : rs.state === 'ready' ? '변환 도구 준비됨' : reasonToText(rs.reason);
  $('render-status').className = rs.state === 'failed' ? 'note bad' : 'note faint';

  $('notice').hidden = !view.busy;
  $('notice').textContent = view.busy ? '변환하고 넣는 동안에는 본문을 고치지 마세요.' : '';

  const g = view.support.saveGuard;
  $('guard').textContent = g && g.used ? `저장 보정: ${g.connected ? '연결됨' : '연결 안 됨'}` : '';

  drawScan();
  drawConvert();
}

async function onAnalyzeClick() {
  if (view.tabId == null) return;
  view.tab = 'scan';
  view.manualNote = null;
  view.state = { ...view.state, status: 'analyzing' };
  draw();
  await engine.analyze(view.tabId);
  await refresh();
}

// 체크할 때마다 서비스 워커에 보내 패널을 닫았다 열어도 선택이 풀리지 않게 한다
async function onSelectChange(itemId, on) {
  const cur = new Set(view.state.selected || []);
  if (on) cur.add(itemId);
  else cur.delete(itemId);
  setSelected([...cur]);
}
function setSelected(ids) {
  view.state = { ...view.state, selected: ids };
  draw();
  engine.select(view.tabId, ids);
}

// 작성창에서 드래그한 글자를 항목으로 더한다. 바뀐 목록은 서비스 워커가 TAB_STATE로도 보내 준다
async function onAddSelectionClick() {
  if (view.tabId == null) return;
  const r = (await engine.addSelection(view.tabId)) || {};
  if (r.ok) {
    let text = `${r.added}곳을 추가하고 선택했습니다.`;
    if (r.added > 1) text += ` (같은 글자 ${r.added - 1}곳 포함)`;
    if (r.removed) text += ` 겹친 항목 ${r.removed}개는 넓힌 범위로 바꿨습니다.`;
    view.manualNote = { text };
  } else {
    view.manualNote = { text: reasonToText(r.reason || 'page_lost'), bad: true };
  }
  view.state = (await engine.getState(view.tabId)) || view.state;
  draw();
}

// ids가 없으면 선택된 항목 전부. 실패한 항목은 선택 상태를 그대로 두므로 다시 누를 수 있다
async function onConvertClick(ids) {
  const st = view.state;
  const target = Array.isArray(ids) ? ids : st.selected || [];
  if (!target.length) return;
  view.busy = true;
  view.tab = 'convert';
  draw();
  await engine.convert(view.tabId, st, target);
  view.busy = false;
  draw();
}

// 선택한 항목을 본문에 넣는다. 결과는 콘텐츠 스크립트가 서비스 워커에 남기고 패널로 상태가 온다
async function onInsertClick(ids) {
  const st = view.state;
  const target = ids.filter((id) => !((st.inserted || {})[id] || {}).ok);
  if (!target.length) return;
  view.busy = true;
  draw();
  const res = await engine.insert(view.tabId, st, target);
  for (const r of res) {
    if (r.ok) view.notes.delete(r.itemId);
    else if (r.reason === 'page_lost') view.notes.set(r.itemId, { text: reasonToText(r.reason), bad: true }); // 서비스 워커에 결과가 없는 경우만 여기서 보여 준다
  }
  view.state = (await engine.getState(view.tabId)) || view.state;
  view.busy = false;
  draw();
}

$('analyze').onclick = onAnalyzeClick;
$('convert').onclick = () => onConvertClick();
$('select-all').onclick = () => setSelected((view.state.items || []).map((i) => i.itemId));
$('select-none').onclick = () => setSelected([]);
$('add-selection').onclick = onAddSelectionClick;
$('insert-all').onclick = () => onInsertClick(pendingInsert());
$('tab-scan-btn').onclick = () => {
  view.tab = 'scan';
  draw();
};
$('tab-convert-btn').onclick = () => {
  view.tab = 'convert';
  draw();
};
$('back').onclick = $('tab-scan-btn').onclick;
$('rescan').onclick = onAnalyzeClick;

engine.on('status', (s) => {
  view.render = s;
  draw();
});
engine.on('result', (tabId) => {
  if (tabId === view.tabId) draw();
});
engine.on('state', (tabId, state, kind) => {
  if (tabId !== view.tabId) return;
  view.state = state || { status: 'idle' };
  if (kind === 'reset') {
    view.notes.clear();
    view.open.clear();
    view.zoom.clear();
    view.manualNote = null;
  }
  draw();
});
engine.on('tabchange', () => refresh());

// 작성창이 늦게 만들어지는 페이지: 작성창을 찾을 때까지 가끔 다시 확인한다
setInterval(() => {
  if (view.support.supported && !view.support.hasEditor) refresh();
}, 2000);

refresh();
