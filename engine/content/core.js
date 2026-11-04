// 공통 코어 (엔진): 페이지에 들어가는 콘텐츠 스크립트(격리 환경)에서 돈다. (v0.5까지 이름: content.js)
// 에디터 찾기와 본문 수집, 스타일 측정(FR-07 입력), 붙여넣기 감지와 인라인 보정(FR-09).
// 탐지는 여기서 하지 않는다. 수집한 본문은 서비스 워커가 (가짜) 모델 서버에 보내고, 결과를 SET_RESULT로 돌려준다.
// 사이트마다 다른 값은 사이트 어댑터(platforms.js)에서 가져온다.
(() => {
  const BLOCK = 'p,div,li,h1,h2,h3,h4,figure,blockquote';

  // 사이트 어댑터: 주소에 맞는 항목, 없으면 fallback 항목
  const ADAPTER =
    PG_PLATFORMS.find((p) => (p.hostSuffixes || []).some((s) => location.hostname.endsWith(s))) ||
    PG_PLATFORMS.find((p) => p.fallback);
  const MARK_TEXT = '[가려진 정보]'; // 엔진 입구(api.js)가 클립보드에 함께 넣는 글자 (우리 복사인지 알아보는 표시)

  let editor = null; // 에디터 루트 (데모: contenteditable div, 티스토리: iframe 안의 body)
  let doc = document; // 에디터가 속한 문서
  let items = []; // 분석 결과 항목 (itemId, type, text, start, end). 서비스 워커가 SET_RESULT로 준다
  let segs = []; // 위치 지도: 텍스트 노드마다 본문 문자열에서의 시작 위치
  let collected = null; // 수집했지만 아직 결과를 받지 못한 스냅샷 { id, segs }
  let pending = null; // 마지막으로 복사한 항목 (크기, 알파 지문, 기준선만)
  const watched = new WeakSet(); // paste 리스너를 단 창

  // 화면에서 가장 큰 편집 영역을 에디터로 고른다. 같은 출처 iframe 안의 에디터(티스토리)도 찾는다
  function findEditor() {
    const cands = [];
    for (const el of document.querySelectorAll('[contenteditable="true"]')) {
      if (!el.parentElement || !el.parentElement.closest('[contenteditable="true"]')) cands.push({ el, box: el });
    }
    for (const f of document.querySelectorAll('iframe')) {
      const d = f.contentDocument; // 교차 출처면 null
      if (d && d.body && (d.body.isContentEditable || d.designMode === 'on')) cands.push({ el: d.body, box: f });
    }
    const area = (c) => {
      const r = c.box.getBoundingClientRect();
      return r.width * r.height;
    };
    cands.sort((a, b) => area(b) - area(a));
    return cands.length ? cands[0].el : null;
  }

  // 에디터 글자를 한 줄 문자열로 펴고, 위치를 텍스트 노드로 되돌릴 수 있게 기록한다 (위치 지도)
  function flatten() {
    const list = [];
    let text = '';
    let lastBlock = null;
    const walker = doc.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const block = n.parentElement.closest(BLOCK);
      if (lastBlock && block !== lastBlock) text += '\n';
      lastBlock = block;
      list.push({ node: n, start: text.length });
      text += n.data;
    }
    return { text, segs: list };
  }

  function nodeAt(off) {
    for (let i = segs.length - 1; i >= 0; i--) if (segs[i].start <= off) return segs[i].node;
    return null;
  }

  // 저장 보정 모듈의 연결 상태 (모듈이 문서 맨 위 요소의 data-pg-hook에 남긴 값을 풀어서 준다)
  function hookStatus() {
    const ds = document.documentElement.dataset;
    const h = ds.pgHook || '';
    if (h.startsWith('ok:')) {
      const [, n, v] = h.split(':');
      // timing: early(에디터가 내용을 불러오기 전에 연결) | late, load: 마지막으로 불러온 글에서 지킨 이미지 수 '지킴/전체'
      // lastSave: 저장 보정 모듈이 이 사이트의 localStorage에 남긴 마지막 저장 기록 (개수와 요청 경로만)
      let lastSave = null;
      try {
        const list = JSON.parse(localStorage.getItem('pg-save-trace') || '[]').reverse();
        const send = list.find((x) => x.stage === 'send');
        const get = list.find((x) => x.stage === 'get');
        if (send || get) lastSave = { get: get ? get.inline : '', send: send ? { before: send.before, after: send.after, fixed: send.fixed, path: send.path, t: send.t } : null };
      } catch {
        /* 기록 없음 */
      }
      return { ok: true, editors: Number(n), version: v, timing: ds.pgHookTiming || '', load: ds.pgLoad || '', lastSave };
    }
    return { ok: false, reason: h || 'not_running' }; // no-editor | no-tinymce | not_running
  }

  // 에디터를 못 찾았을 때 이유를 가리기 위한 정보. 개수와 사이트 설정 이름, 경로(주소의 ? 앞)만 담고 본문은 없다
  function pageDiag() {
    const frames = [...document.querySelectorAll('iframe')];
    let sameOriginFrames = 0;
    for (const f of frames) {
      try {
        if (f.contentDocument) sameOriginFrames++;
      } catch {
        /* 교차 출처 iframe */
      }
    }
    return {
      site: ADAPTER.name,
      path: location.pathname,
      editables: document.querySelectorAll('[contenteditable]').length,
      frames: frames.length,
      sameOriginFrames,
    };
  }

  // 에디터를 찾아 붙여넣기 감지를 단다. force가 아니면 이미 잡은 에디터가 살아 있을 때 그대로 쓴다
  function attach(force) {
    if (!force && editor && editor.isConnected) return editor;
    const ed = findEditor();
    if (!ed) return null;
    editor = ed;
    doc = ed.ownerDocument;
    const win = doc.defaultView;
    if (!watched.has(win)) {
      win.addEventListener('paste', onPaste, true); // 에디터의 처리보다 먼저 본다
      watched.add(win);
    }
    return ed;
  }

  // 수집 (FR-01): 에디터를 찾고 본문을 한 문자열로 편다. 위치 지도는 스냅샷 ID와 함께 여기에 둔다
  function collect() {
    if (!attach(true)) return { error: 'no_editor', diag: pageDiag() };
    const flat = flatten();
    const id = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    collected = { id, segs: flat.segs };
    return {
      text: flat.text,
      snapshotId: id,
      site: { name: ADAPTER.name, label: ADAPTER.label },
      inFrame: doc !== document,
      hook: ADAPTER.saveGuard ? hookStatus() : null,
      capabilities: {
        insertModes: ADAPTER.canEmbed ? ['embed', 'upload'] : [],
        defaultMode: ADAPTER.defaultMode || (ADAPTER.canEmbed ? 'embed' : 'upload'),
        saveGuard: ADAPTER.saveGuard,
      },
    };
  }

  // 분석 결과를 받는다. 결과가 온 뒤에야 위치 지도를 바꾸므로, 분석이 실패해도 이전 결과로 계속 쓸 수 있다
  function setResult(id, list) {
    if (!collected || collected.id !== id) return false;
    segs = collected.segs;
    items = list;
    collected = null;
    return true;
  }

  // 항목 위치의 글자 크기, 글자색, ascent, descent, 줄 높이, 줄 너비
  function measure(item) {
    const node = item && nodeAt(item.start);
    const el = node && node.isConnected ? node.parentElement : editor;
    const cs = doc.defaultView.getComputedStyle(el);
    const size = parseFloat(cs.fontSize);
    // 에디터 문서 안에 캔버스를 만들어야 그 문서가 불러온 웹 폰트로 잰다
    const ctx = doc.createElement('canvas').getContext('2d');
    ctx.font = `${cs.fontStyle} ${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
    const m = ctx.measureText('가Hg');
    const block = el.closest(BLOCK) || editor;
    const bs = doc.defaultView.getComputedStyle(block);
    const lineHeight = parseFloat(bs.lineHeight); // 'normal'이면 NaN. 렌더러는 이때 글자 상자 높이로 그린다
    return {
      fontSize: size,
      color: cs.color,
      ascent: m.fontBoundingBoxAscent || size * 0.9,
      descent: m.fontBoundingBoxDescent || size * 0.25,
      lineHeight: Number.isFinite(lineHeight) ? lineHeight : undefined,
      maxWidth: block.clientWidth - parseFloat(bs.paddingLeft) - parseFloat(bs.paddingRight),
    };
  }

  async function alphaPrint(rgba) {
    const a = new Uint8Array(rgba.length / 4);
    for (let i = 0; i < a.length; i++) a[i] = rgba[i * 4 + 3];
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', a));
    return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  async function inspect(file) {
    const bmp = await createImageBitmap(file, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    const c = new OffscreenCanvas(bmp.width, bmp.height).getContext('2d');
    c.drawImage(bmp, 0, 0);
    return { width: bmp.width, height: bmp.height, print: await alphaPrint(c.getImageData(0, 0, bmp.width, bmp.height).data) };
  }

  // 크기가 같거나, 에디터가 올리면서 크기를 바꿨어도 가로세로 비율이 같으면 같은 그림으로 본다
  function sameShape(w, h, p) {
    if (w === p.width && h === p.height) return true;
    const r = p.width / p.height;
    return Math.abs(w / h - r) <= r * 0.03;
  }

  const FIXED_ALT = '가려진 정보'; // 보정을 마친 이미지 표시 (에디터가 문단을 다시 만들며 복제해도 남는다)

  // 붙여넣기 뒤 에디터가 새로 넣은 img를 찾는다.
  // 이미 보정한 이미지의 복제본은 건너뛰고, 블록으로 들어온 이미지를 먼저 본다
  function findImg(ctx, p, ms) {
    const usable = (img) =>
      img.complete &&
      img.naturalWidth > 0 &&
      (!ADAPTER.waitUpload || /^https?:/.test(img.currentSrc || img.src)) &&
      sameShape(img.naturalWidth, img.naturalHeight, p);
    return new Promise((resolve) => {
      let finished = false;
      const done = (img) => {
        if (finished) return;
        finished = true;
        obs.disconnect();
        clearTimeout(timer);
        resolve(img);
      };
      const check = () => {
        const cands = [...editor.querySelectorAll('img')].filter((i) => !ctx.known.has(i) && i.alt !== FIXED_ALT);
        const blocks = cands.filter((i) => !inTextBlock(i));
        for (const img of blocks.length ? blocks : cands) {
          if (usable(img)) return done(img);
          if (!img.complete) img.addEventListener('load', check, { once: true });
        }
      };
      const obs = new MutationObserver(check);
      const timer = setTimeout(() => done(null), ms);
      obs.observe(editor, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
      check();
    });
  }

  const TEXT_BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,td';
  const norm = (s) => s.replace(/[\u200b\ufeff]/g, '').replace(/\u00a0/g, ' ');
  const same = (a, b) => norm(a).trim() === norm(b).trim();
  const blank = (s) => norm(s).trim() === '';

  // parent의 글자에서 child의 글자를 뺀 것 (감싼 요소에 버튼 글자가 들어 있어도 "그림만 든 블록"으로 보기 위해)
  const textOutside = (parent, child) => parent.textContent.replace(child.textContent, '');

  // img가 글자가 있는 문단 안에 들어 있는가 (에디터 맨 위 단계나 그림만 든 블록이면 아니다)
  function inTextBlock(img) {
    const b = img.isConnected && img.parentElement && img.parentElement.closest(TEXT_BLOCK);
    if (!b || b === editor || !editor.contains(b)) return false;
    // 사이트가 감싼 요소(버튼 글자 포함) 안에 있으면 그 글자는 빼고 본다
    const holder = ADAPTER.imageWrapper ? img.closest(ADAPTER.imageWrapper) : null;
    return !blank(holder && b.contains(holder) ? textOutside(b, holder) : b.textContent);
  }

  function stripTrailingBr(block) {
    if (block.lastChild && block.lastChild.nodeName === 'BR') block.lastChild.remove();
  }

  // 문단의 n번째 글자 자리에 노드를 넣는다
  function insertAt(block, n, node) {
    const w = doc.createTreeWalker(block, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      if (n <= t.data.length) {
        const r = doc.createRange();
        r.setStart(t, n);
        r.insertNode(node);
        return;
      }
      n -= t.data.length;
    }
    stripTrailingBr(block);
    block.append(node);
  }

  // 기본 보정: 블록으로 들어간 이미지를 붙여넣은 자리로 옮기고, 붙여넣기로 쪼개진 문단을 다시 합친다.
  // 에디터가 문단을 새 요소로 다시 만들어도 알아보도록, 요소가 아니라 붙여넣기 직전의 앞뒤 글자로 자리를 찾는다.
  function fix(img, ctx, p) {
    if (ADAPTER.replaceOnUpload && p.mode === 'upload') {
      // 플랫폼이 붙인 이미지 블록 속성을 떼어 내려고, 같은 주소의 새 img로 바꾼다 (티스토리)
      const fresh = doc.createElement('img');
      fresh.src = img.currentSrc || img.src;
      img.replaceWith(fresh);
      img = fresh;
    }
    // 사이트가 이미지를 버튼 등과 함께 감싸 넣는 경우 (디시 div.imgwrap). 감싼 요소째로 다루고, 보정 뒤에는 img만 남긴다
    const holder = ADAPTER.imageWrapper ? img.closest(ADAPTER.imageWrapper) : null;
    if (holder) {
      const host = holder.parentElement && holder.parentElement.closest(TEXT_BLOCK);
      if (host && host !== editor && editor.contains(host) && !blank(textOutside(host, holder))) holder.replaceWith(img); // 감싼 요소가 문단 안에 있으면 그 자리에 img만
    }
    if (!inTextBlock(img)) {
      let wrap = holder && holder.isConnected ? holder : img; // 그림만 든 블록 (figure, span, 빈 p, 사이트의 감싼 요소 등)
      while (wrap.parentElement && wrap.parentElement !== editor && blank(textOutside(wrap.parentElement, wrap))) wrap = wrap.parentElement;
      const prev = wrap.previousElementSibling;
      const next = wrap.nextElementSibling;
      const { head, tail } = ctx;
      if (!blank(head) && prev && same(prev.textContent, head) && (blank(tail) || (next && same(next.textContent, tail)))) {
        // 문단이 둘로 나뉜 경우: 앞 문단 끝에 넣고 뒤 문단을 이어 붙인다
        stripTrailingBr(prev);
        if (/\s$/.test(norm(head)) && !/\s$/.test(norm(prev.textContent))) prev.append(doc.createTextNode(' '));
        prev.append(img);
        if (next && !blank(tail)) {
          if (/^\s/.test(norm(tail)) && !/^\s/.test(norm(next.textContent))) prev.append(doc.createTextNode(' '));
          prev.append(...next.childNodes);
          next.remove();
        } else if (next && blank(next.textContent) && !next.querySelector('img')) {
          next.remove(); // 붙여넣기 뒤에 생긴 빈 문단
        }
      } else {
        // 문단이 나뉘지 않은 경우: 앞이나 뒤에 붙여넣기 전 문단이 그대로 있으면 그 안의 붙여넣은 자리에 넣는다
        const whole = [prev, next].find((b) => b && !blank(head + tail) && same(b.textContent, head + tail));
        if (!whole) return { reason: 'layout_refused', img };
        insertAt(whole, head.length, img);
        if (blank(head) && prev && prev !== whole && blank(prev.textContent) && !prev.querySelector('img')) prev.remove();
      }
      if (wrap !== img && wrap.isConnected) wrap.remove();
    }
    applyStyle(img, p);
    caretAfter(img);
    return { reason: '', img };
  }

  // 글자 상자 높이로 맞추고 기준선 아래 깊이만큼 내린다
  function applyStyle(img, p) {
    const css = {
      display: 'inline',
      'vertical-align': `${-p.baselineDepth}px`,
      width: `${p.displayWidth}px`,
      height: `${p.displayHeight}px`,
      margin: '0',
      padding: '0',
      border: '0',
      float: 'none',
      'max-width': 'none',
    };
    for (const k in css) img.style.setProperty(k, css[k], 'important');
    img.width = Math.round(p.displayWidth);
    img.height = Math.round(p.displayHeight);
    img.alt = FIXED_ALT;
    img.removeAttribute('title');
  }

  function caretAfter(img) {
    const range = doc.createRange();
    range.setStartAfter(img);
    range.collapse(true);
    const sel = doc.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  // 이미지 앞뒤에 원문이 남았는지 (지우지 않고 알리기만 한다)
  function residual(img, p) {
    const item = items.find((i) => i.itemId === p.itemId);
    const block = img.isConnected && img.parentElement.closest(BLOCK);
    if (!item || !block) return false;
    const a = doc.createRange();
    const b = doc.createRange();
    a.setStart(block, 0);
    a.setEndBefore(img);
    b.setStartAfter(img);
    b.setEnd(block, block.childNodes.length);
    const n = item.text.length + 2;
    return a.toString().slice(-n).includes(item.text) || b.toString().slice(0, n).includes(item.text);
  }

  // 정렬 확인용: 이미지와 바로 옆 글자의 위·아래 끝 차이 (0에 가까울수록 같은 줄에 맞음)
  function offset(img) {
    if (!img.isConnected) return {};
    const t = [img.previousSibling, img.nextSibling].find((n) => n && n.nodeType === 3 && n.data.length);
    if (!t) return {};
    const i = t === img.previousSibling ? t.data.length - 1 : 0;
    const r = doc.createRange();
    r.setStart(t, i);
    r.setEnd(t, i + 1);
    const a = img.getBoundingClientRect();
    const b = r.getBoundingClientRect();
    return { dTop: +(a.top - b.top).toFixed(1), dBottom: +(a.bottom - b.bottom).toFixed(1) };
  }

  // 진단용: 에디터 루트에서 이미지까지의 태그 경로와 이미지 주소 종류 (원문은 담기지 않는다)
  function describe(img) {
    if (!img.isConnected) return '(삭제됨)';
    const parts = [];
    for (let n = img; n && n !== editor; n = n.parentElement) {
      let s = n.tagName.toLowerCase();
      if (n.classList.length) s += `.${n.classList[0]}`;
      if (n.getAttribute('contenteditable') === 'false') s += '[ce=false]';
      parts.unshift(s);
    }
    return parts.join(' > ');
  }

  function srcKind(img) {
    const s = img.currentSrc || img.src || '';
    if (s.startsWith('blob:')) return 'blob';
    if (s.startsWith('data:')) return 'data';
    try {
      return new URL(s).host;
    } catch {
      return '?';
    }
  }

  // 저장 보정 모듈이 있는 사이트: 저장될 HTML에서 우리 이미지가 문단 안에 남는지 (tinymce-guard.js가 계산해 문서에 남긴다)
  function saveCheck() {
    if (!ADAPTER.saveGuard) return undefined;
    delete document.documentElement.dataset.pgSaveCheck;
    document.dispatchEvent(new CustomEvent('pg:check')); // 페이지 문맥의 리스너가 바로 실행된다
    return document.documentElement.dataset.pgSaveCheck || '연결 안 됨';
  }

  function report(p, m) {
    chrome.runtime.sendMessage({ type: 'FIX_RESULT', itemId: p.itemId, ...m }).catch(() => {});
  }

  const settle = () =>
    new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, ADAPTER.verifyMs))));

  async function handlePaste(file, ctx, p) {
    const info = await inspect(file);
    if (info.width !== p.width || info.height !== p.height) return; // 우리 이미지가 아니면 아무것도 하지 않는다
    const send = (m) => report(p, { printMatch: info.print === p.alphaPrint, ...m });
    let img = await findImg(ctx, p, ADAPTER.findMs);
    if (!img) {
      const seen = [...editor.querySelectorAll('img')]
        .filter((i) => !ctx.known.has(i))
        .slice(0, 3)
        .map((i) => `${srcKind(i)} ${i.naturalWidth}×${i.naturalHeight}`);
      return send({ ok: false, reason: 'not_found', structure: `새로 들어온 이미지: ${seen.join(', ') || '없음'}`, src: '-' });
    }
    const before = describe(img);
    const src = srcKind(img);
    const attrs = [...img.attributes].map((a) => a.name).join(', '); // 진단용: 플랫폼이 넣은 img의 속성 이름만
    let { reason, img: placed } = fix(img, ctx, p);
    img = placed;
    await settle();
    // 에디터가 업로드 뒤 이미지를 새 요소로 바꿨으면 한 번만 다시 보정한다 (FR-INS-02)
    let refixed = false;
    if (!reason && !img.isConnected) {
      ctx.known.add(img);
      const again = await findImg(ctx, p, 3000);
      if (again) {
        refixed = true;
        ({ reason, img } = fix(again, ctx, p));
        await settle();
      }
    }
    const ok = !reason && inTextBlock(img) && img.ownerDocument.defaultView.getComputedStyle(img).display === 'inline';
    send({
      ok,
      reason: reason || (ok ? '' : 'reverted'),
      residual: residual(img, p),
      ...offset(img),
      structure: `${before} → ${describe(img)}${refixed ? ' (다시 보정함)' : ''}`,
      src,
      attrs,
      saveCheck: saveCheck(),
      url: /^https?:/.test(img.currentSrc || img.src) ? img.currentSrc || img.src : '', // 플랫폼이 올린 이미지 주소 (HTML 모드 시험용)
      ms: Math.round(performance.now() - ctx.t0),
    });
  }

  // '이미지 내장' 방식: 붙여넣기를 가로채, 패널이 보낸 PNG(data URI)를 커서 자리에 인라인 img로 직접 넣는다.
  // 플랫폼은 이 붙여넣기를 보지 못하므로 업로드도, 이미지 블록도 생기지 않는다
  async function embed(ctx, p) {
    const sel = doc.getSelection();
    const r = sel.getRangeAt(0);
    r.deleteContents();
    const img = doc.createElement('img');
    img.src = p.dataUrl;
    applyStyle(img, p);
    r.insertNode(img);
    caretAfter(img);
    const ev = doc.createEvent('Event'); // 에디터가 내용이 바뀐 것을 알도록
    ev.initEvent('input', true, false);
    editor.dispatchEvent(ev);
    await settle();
    const extra = [...editor.querySelectorAll('img')].filter((i) => i !== img && !ctx.known.has(i) && i.alt !== FIXED_ALT).length;
    const block = img.isConnected && img.parentElement && img.parentElement.closest(TEXT_BLOCK);
    const ok = !!block && block !== editor && img.ownerDocument.defaultView.getComputedStyle(img).display === 'inline';
    report(p, {
      ok,
      reason: ok ? '' : 'reverted',
      residual: residual(img, p),
      ...offset(img),
      structure: `붙여넣기를 가로채 직접 넣음 → ${describe(img)}${extra ? ` · 에디터가 이미지 ${extra}개를 따로 넣음` : ''}`,
      src: srcKind(img),
      saveCheck: saveCheck(),
      ms: Math.round(performance.now() - ctx.t0),
    });
  }

  function onPaste(e) {
    if (!pending || !editor || !editor.isConnected || !editor.contains(e.target)) return;
    const dt = e.clipboardData;
    const files = [...(dt ? dt.files : [])];
    // 우리 복사인지: 패널이 함께 넣은 HTML의 일회용 표시, 또는 표시 글자
    const ours = !!dt && ((pending.nonce && dt.getData('text/html').includes(`data-pg="${pending.nonce}"`)) || dt.getData('text/plain') === MARK_TEXT);
    // 붙여넣기 직전 문맥: 커서가 있던 문단에서 커서 앞 글자(head)와 선택 영역 뒤 글자(tail)
    const sel = doc.getSelection();
    let head = '';
    let tail = '';
    if (sel.rangeCount) {
      const r = sel.getRangeAt(0);
      const anchor = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
      const block = anchor.closest(TEXT_BLOCK);
      if (block && block !== editor && editor.contains(block)) {
        const a = doc.createRange();
        const b = doc.createRange();
        a.setStart(block, 0);
        a.setEnd(r.startContainer, r.startOffset);
        b.setStart(r.endContainer, r.endOffset);
        b.setEnd(block, block.childNodes.length);
        head = a.toString();
        tail = b.toString();
      }
    }
    const ctx = { head, tail, known: new Set(editor.querySelectorAll('img')), t0: performance.now() };
    const caretBlock = sel.rangeCount && (sel.getRangeAt(0).startContainer.nodeType === 1 ? sel.getRangeAt(0).startContainer : sel.getRangeAt(0).startContainer.parentElement).closest(TEXT_BLOCK);
    if (ADAPTER.canEmbed && pending.mode === 'embed' && ours && pending.dataUrl && caretBlock && caretBlock !== editor && editor.contains(caretBlock)) {
      e.preventDefault();
      e.stopImmediatePropagation(); // 에디터의 붙여넣기 처리(업로드, 이미지 블록)를 막는다
      embed(ctx, pending);
      return;
    }
    if (files.length !== 1 || files[0].type !== 'image/png') return;
    handlePaste(files[0], ctx, pending); // preventDefault는 부르지 않는다. 붙여넣기는 에디터가 한다
  }

  chrome.runtime.onMessage.addListener((m, _sender, reply) => {
    if (m.type === 'COLLECT') reply(collect());
    else if (m.type === 'SET_RESULT') reply(setResult(m.snapshotId, m.items));
    else if (m.type === 'STYLE') reply(Object.fromEntries(m.itemIds.map((id) => [id, measure(items.find((i) => i.itemId === id))])));
    else if (m.type === 'PENDING_SET') {
      pending = m.pending;
      attach(false); // 탐지 뒤 에디터가 새로 만들어졌어도 붙여넣기를 놓치지 않게
      reply(true);
    }
  });
})();
