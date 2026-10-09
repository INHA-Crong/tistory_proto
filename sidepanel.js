// 사이드 패널: FR-06 선택, FR-07 변환 요청(렌더링 워커), FR-08 복사, FR-09 결과 표시
const TYPE = { name: '이름', phone: '연락처', email: '이메일' };
const REASON = {
  not_found: '붙여넣은 이미지를 찾지 못했습니다',
  layout_refused: '이 위치는 같은 줄 배치를 할 수 없습니다',
  reverted: '에디터가 변경을 되돌렸습니다',
};
const $ = (id) => document.getElementById(id);

const MARK_TEXT = '[가려진 정보]'; // 클립보드에 PNG와 함께 넣는 글자. 글자만 받는 곳에 붙이면 이것이 들어간다
let tabId = null;
let insertMode = 'embed'; // 티스토리에 넣는 방식: embed(이미지 내장) | upload(업로드 후 교체)
let items = [];
let ready = false;
let busy = false;
let worker = null;
let seq = 0;
const selected = new Set();
const results = new Map(); // itemId → 변환 결과
const notes = new Map();   // itemId → 복사·정렬 상태 문구
const waiters = new Map();

function startWorker() {
  ready = false;
  worker = new Worker('render-worker.js');
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'READY') {
      ready = m.ok;
      $('status').textContent = m.ok ? '렌더링 워커 준비됨' : `폰트를 불러오지 못해 변환할 수 없습니다 (${m.reason})`;
      $('status').className = m.ok ? 'note' : 'note bad';
      draw();
    } else if (m.type === 'RENDERED' && waiters.has(m.reqId)) {
      waiters.get(m.reqId)(m);
    }
  };
  worker.postMessage({ type: 'INIT' });
}

// 항목 하나를 워커에 보낸다. 10초를 넘기면 워커를 끝내고 이 항목만 실패로 둔다
function renderOne(item, style) {
  return new Promise((resolve) => {
    const reqId = ++seq;
    const timer = setTimeout(() => {
      waiters.delete(reqId);
      worker.terminate();
      startWorker();
      resolve({ ok: false, error: 'timeout' });
    }, 10000);
    waiters.set(reqId, (m) => {
      clearTimeout(timer);
      waiters.delete(reqId);
      resolve(m);
    });
    worker.postMessage({ type: 'RENDER', reqId, text: item.text, style, scale: 2 });
  });
}

$('analyze').onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  let res;
  try {
    res = await chrome.tabs.sendMessage(tab.id, { type: 'ANALYZE' });
  } catch {
    res = { error: 'no_page' };
  }
  if (!res || res.error) {
    $('notice').textContent =
      '에디터를 찾지 못했습니다. 데모 페이지나 티스토리 글쓰기 화면(기본모드)에서 눌러 주세요. 파일로 연 데모 페이지라면 확장 세부정보에서 "파일 URL에 대한 액세스 허용"을 켜야 합니다.';
    return;
  }
  tabId = tab.id;
  items = res.items;
  selected.clear();
  results.clear();
  notes.clear();
  $('mode').hidden = res.adapter !== 'tistory';
  const where = res.adapter === 'tistory' ? '티스토리 에디터' : '데모 에디터';
  let notice = items.length ? `${where}에서 ${items.length}개를 찾았습니다.` : `${where}에서 탐지된 항목이 없습니다.`;
  if (res.adapter === 'tistory') notice += ` ${hookText(res.hook)}`;
  $('notice').textContent = notice;
  draw();
};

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
  const todo = items.filter((i) => selected.has(i.itemId) && !(results.get(i.itemId) || {}).ok);
  if (!todo.length) return;
  busy = true;
  $('notice').textContent = '본문 수정 시 하이라이트 위치가 깨질 수 있습니다.';
  draw();
  try {
    const styles = await chrome.tabs.sendMessage(tabId, { type: 'STYLE', itemIds: todo.map((i) => i.itemId) });
    for (const item of todo) {
      const r = await renderOne(item, styles[item.itemId]);
      if (r.ok) {
        r.url = URL.createObjectURL(r.png);
        r.dataUrl = await toDataUrl(r.png);
      }
      results.set(item.itemId, r);
      draw();
    }
  } catch {
    $('notice').textContent = '데모 페이지와 연결이 끊겼습니다. 다시 탐지해 주세요.';
  }
  busy = false;
  draw();
};

function toDataUrl(blob) {
  return new Promise((res) => {
    const fr = new FileReader();
    fr.onload = () => res(fr.result);
    fr.readAsDataURL(blob);
  });
}

// 확장이 에디터에 만드는 것과 같은 인라인 img 태그 (원문은 들어가지 않는다)
function imgTag(r, src, nonce) {
  return (
    `<img src="${src}" width="${Math.round(r.displayWidth)}" height="${Math.round(r.displayHeight)}" alt="가려진 정보"` +
    (nonce ? ` data-pg="${nonce}"` : '') +
    ` style="display: inline !important; vertical-align: ${-r.baselineDepth}px !important; width: ${r.displayWidth}px; height: ${r.displayHeight}px; margin: 0; padding: 0; border: 0;">`
  );
}

async function copy(item) {
  const r = results.get(item.itemId);
  const nonce = Math.random().toString(36).slice(2, 10); // 이번 복사를 알아보는 일회용 표시
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        'image/png': r.png,
        'text/html': new Blob([imgTag(r, r.dataUrl, nonce)], { type: 'text/html' }),
        'text/plain': new Blob([MARK_TEXT], { type: 'text/plain' }),
      }),
    ]);
  } catch {
    notes.set(item.itemId, { text: '클립보드에 저장을 실패했습니다', bad: true });
    return draw();
  }
  try {
    await chrome.tabs.sendMessage(tabId, {
      type: 'PENDING_SET',
      pending: {
        itemId: item.itemId,
        width: r.width,
        height: r.height,
        alphaPrint: r.alphaPrint,
        displayWidth: r.displayWidth,
        displayHeight: r.displayHeight,
        baselineDepth: r.baselineDepth,
        dataUrl: r.dataUrl,
        nonce,
        mode: insertMode,
      },
    });
    notes.set(item.itemId, { text: '이미지가 복사되었습니다. 개인 정보를 지우고 Ctrl+V하세요.' });
  } catch {
    notes.set(item.itemId, { text: '복사는 했지만 이 탭에서는 정렬할 수 없습니다. 다시 탐지해 주세요.', bad: true });
  }
  draw();
}

// HTML 모드 시험용: 확장이 만드는 인라인 <img> 태그를 글자로 복사한다.
// uploaded가 참이면 플랫폼이 올린 이미지 주소를, 아니면 PNG를 태그 안에 넣은(data URI) 주소를 쓴다
async function copyHtml(item, uploaded) {
  const r = results.get(item.itemId);
  const html = imgTag(r, uploaded ? r.uploadedUrl : r.dataUrl);
  try {
    await navigator.clipboard.writeText(html);
  } catch {
    notes.set(item.itemId, { text: '클립보드에 저장을 실패했습니다', bad: true });
    return draw();
  }
  notes.set(item.itemId, {
    text: `HTML을 복사했습니다(${uploaded ? '업로드 주소' : '이미지 내장'}). 티스토리 HTML 모드에서 원문을 지우고 그 자리에 붙여넣은 뒤, HTML 모드에서 바로 발행해 보세요.`,
  });
  draw();
}

// FR-09 보정 결과 (콘텐츠 스크립트가 보낸다)
chrome.runtime.onMessage.addListener((m, sender) => {
  if (m.type !== 'FIX_RESULT' || !sender.tab || sender.tab.id !== tabId) return;
  if (m.url && results.get(m.itemId)) results.get(m.itemId).uploadedUrl = m.url;
  let text = m.ok
    ? `같은 줄로 정렬했습니다. 옆 글자와 위/아래 차이 ${m.dTop ?? '-'}px / ${m.dBottom ?? '-'}px`
    : `정렬하지 못했습니다: ${REASON[m.reason] || m.reason}`;
  if (m.printMatch !== undefined) text += m.printMatch ? ' · 알파 지문 일치' : ' · 알파 지문 불일치(크기로 판정)';
  if (m.ms !== undefined) text += ` · ${m.ms}ms`;
  if (m.residual) text += ' · 이미지 앞뒤에 원래 글자가 남아 있습니다. 지워 주세요.';
  let detail = m.structure ? `구조: ${m.structure} · 이미지 주소: ${m.src}` : '';
  if (m.saveCheck !== undefined) detail += ` · 저장될 HTML에서 같은 줄: ${m.saveCheck}`;
  notes.set(m.itemId, { text, detail, bad: !m.ok || m.residual });
  draw();
});

// 티스토리 저장 보정(tistory-main.js)의 연결 상태
function hookText(h) {
  if (h && h.startsWith('ok:')) {
    const [, n, v] = h.split(':');
    return `저장 보정: 연결됨 (TinyMCE ${v}, 에디터 ${n}개)`;
  }
  if (h === 'no-editor') return '저장 보정: 연결 안 됨 (TinyMCE는 있지만 에디터를 찾지 못함)';
  if (h === 'no-tinymce') return '저장 보정: 연결 안 됨 (TinyMCE 없음)';
  return '저장 보정: 연결 안 됨 (페이지 스크립트가 실행되지 않음. 확장과 페이지를 새로고침해 주세요)';
}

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
      const r = results.get(item.itemId);
      if (r && r.ok) {
        const img = el('img');
        img.src = r.url;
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

startWorker();
draw();
