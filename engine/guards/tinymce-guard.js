// 저장 보정 모듈 (엔진): TinyMCE 에디터용. 페이지 문맥(MAIN world)에서 돈다. (v0.5까지 이름: tistory-main.js)
// 지금은 티스토리 글쓰기 페이지에 넣는다 (manifest.json). 사이트 어댑터(platforms.js)의 saveGuard: 'tinymce'가 이 모듈이다.
// 티스토리 에디터(TinyMCE)는 내용을 HTML로 바꿀 때 문단 안의 이미지를 문단 밖으로 빼서 따로 <p>로 감싼다.
// 그래서 저장할 때 우리 이미지(alt="가려진 정보")를 글자 표시로 바꿔 두었다가, HTML이 다 만들어진 뒤 되돌린다.
// 저장된 글을 다시 열 때도 같은 방법을 거꾸로 쓴다. 원문은 읽어서 어디로 보내지 않는다.
//
// 막는 곳 (v0.6.5)
//  1. 불러오기: BeforeSetContent(맨 앞)에서 글자 표시로, SetContent(맨 뒤)에서 img로
//  2. 저장(getContent): PreProcess(맨 앞)에서 글자 표시로, GetContent(맨 뒤, getContent의 마지막 단계)에서 img로.
//     getContent 밖에서 직렬화할 때만 PostProcess(맨 뒤)에서 되돌린다
//  3. 보내기: 저장 요청(fetch, XMLHttpRequest)의 본문에 우리 이미지가 '그림만 든 문단'으로 갈라져 있으면,
//     에디터 화면에서의 위치(앞뒤에 글자가 있었는지)대로 다시 합친다. 에디터 밖 단계에서 갈라진 경우를 위한 마지막 방어
//  4. 기록: 저장할 때마다 단계별로 우리 이미지가 몇 개 문장 안에 있었는지(개수만) 이 사이트의 localStorage에 남긴다
// 순서(앞 단계 맨 앞, 뒷 단계 맨 뒤)는 저장·불러오기 직전과 페이지 조작 때마다 다시 지킨다 (티스토리가 자기 처리를 나중에 붙여도)
(() => {
  const ALT = '가려진 정보';
  const TEXT_BLOCK = 'p,li,h1,h2,h3,h4,h5,h6,blockquote,td';
  const key = Math.random().toString(36).slice(2, 8);
  const tokenRe = new RegExp(`PGIMG${key}x(\\d+)x`, 'g');
  const tokenMark = `PGIMG${key}x`;
  const kept = new Map(); // 번호 → 원래 img 태그. 글자 표시마다 번호가 달라 저장이 겹쳐도 섞이지 않는다
  let seq = 0;
  const tokenFor = (html) => {
    const n = seq++;
    kept.set(n, html);
    return `${tokenMark}${n}x`;
  };
  const untoken = (s) =>
    s.replace(tokenRe, (m, n) => {
      const html = kept.get(+n);
      if (html === undefined) return m;
      kept.delete(+n);
      return html;
    });

  const setData = (name, value) => {
    const el = document.documentElement; // document_start에는 아직 없을 수도 있다
    if (el && el.dataset[name] !== value) el.dataset[name] = value;
  };
  const blank = (s) => s.replace(/[\s\u00a0\u200b\ufeff]/g, '') === '';
  let late = false; // 이미 내용을 불러온 에디터에 연결한 적이 있는가
  const esc = (v) => String(v).replace(/[&"<>]/g, (c) => ({ '&': '&amp;', '"': '&quot;', '<': '&lt;', '>': '&gt;' })[c]);

  // 우리 img를 허용한 속성만으로 다시 만든다 (에디터 내부 속성 data-mce-*, 이벤트 속성 등은 버린다)
  function imgHtml(img) {
    const src = img.getAttribute('src') || img.getAttribute('data-mce-src') || '';
    if (!/^(data:image\/png;base64,[\w+/=]+|https:\/\/[^\s"<>]+)$/.test(src)) return null;
    const style = img.getAttribute('style') || img.getAttribute('data-mce-style') || '';
    const w = parseInt(img.getAttribute('width'), 10);
    const h = parseInt(img.getAttribute('height'), 10);
    return `<img src="${esc(src)}"${w ? ` width="${w}"` : ''}${h ? ` height="${h}"` : ''} alt="${ALT}" style="${esc(style)}">`;
  }

  // HTML 안 우리 이미지 개수와 그중 글자 있는 문단 안에 있는 개수 (기록용, 원문은 남기지 않는다)
  function countInline(html) {
    const d = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
    let total = 0;
    let inline = 0;
    d.querySelectorAll(`img[alt="${ALT}"]`).forEach((img) => {
      total++;
      const b = img.parentElement && img.parentElement.closest(TEXT_BLOCK);
      if (b && !blank(b.textContent)) inline++;
    });
    return `${inline}/${total}`;
  }

  // 저장 기록: 발행하면 페이지가 바뀌므로, 나중에 다시 열어 볼 수 있게 이 사이트의 localStorage에 남긴다 (개수와 요청 경로만)
  function trace(entry) {
    try {
      const list = JSON.parse(localStorage.getItem('pg-save-trace') || '[]');
      list.push({ t: Date.now(), ...entry });
      localStorage.setItem('pg-save-trace', JSON.stringify(list.slice(-8)));
    } catch {
      /* 저장소를 못 쓰면 기록만 빠진다 */
    }
  }

  // ---- 에디터 처리 (1, 2)
  const reorders = new Set();

  function protect(ed) {
    if (ed.__pgProtected) return;
    ed.__pgProtected = true;
    if (ed.initialized) late = true;
    let getting = 0; // getContent 안인가. 안이면 마지막 단계(GetContent)에서 되돌린다
    let loadCount = 0;
    let whole = false; // 이번 불러오기가 글 전체인가 (붙여넣기 같은 부분 삽입은 세지 않는다)

    // 저장 앞 단계: HTML로 바꾸기 전(복제본)에 우리 img를 글자 표시로 바꾼다. 에디터 화면은 그대로다
    const pre = (e) => {
      if (!e.node || !e.node.querySelectorAll) return;
      e.node.querySelectorAll(`img[alt="${ALT}"]`).forEach((img) => {
        const html = imgHtml(img);
        if (html) img.replaceWith(img.ownerDocument.createTextNode(tokenFor(html)));
      });
    };
    // getContent 밖의 직렬화(serializer를 바로 쓰는 경우)는 여기서 되돌린다
    const post = (e) => {
      if (getting > 0 || typeof e.content !== 'string') return;
      e.content = untoken(e.content);
    };
    const beforeGet = () => {
      getting++;
      queueMicrotask(() => {
        getting = 0; // getContent는 한 번에 끝나므로, 예외로 끝나도 다음에 영향을 주지 않게
      });
      orderSave();
    };
    // getContent의 마지막 단계: 다른 처리가 모두 끝난 HTML에서 되돌린다
    let lastCount = 0;
    const afterGet = (e) => {
      if (getting > 0) getting--;
      if (typeof e.content !== 'string' || e.content.indexOf(tokenMark) < 0) return;
      e.content = untoken(e.content);
      const now = Date.now();
      if (now - lastCount > 2000) {
        lastCount = now; // getContent가 자주 불려도 세는 것은 2초에 한 번
        const c = countInline(e.content);
        setData('pgLastGet', c);
        trace({ stage: 'get', inline: c });
      }
    };

    // 불러오기
    const beforeSet = (e) => {
      orderAfterSet();
      loadCount = 0;
      whole = !e.selection;
      if (typeof e.content !== 'string' || e.content.indexOf(ALT) < 0) {
        if (whole) setData('pgLoad', '0/0');
        return;
      }
      e.content = e.content.replace(/<img\b[^>]*>/gi, (tag) => {
        const el = new DOMParser().parseFromString(tag, 'text/html').body.firstElementChild;
        if (!el || el.getAttribute('alt') !== ALT) return tag;
        const html = imgHtml(el);
        if (!html) return tag;
        loadCount++;
        return tokenFor(html);
      });
    };
    const afterSet = () => {
      if (!loadCount) return;
      const total = loadCount;
      loadCount = 0;
      let restored = 0;
      const d = ed.getDoc();
      const walker = d.createTreeWalker(ed.getBody(), NodeFilter.SHOW_TEXT);
      const hits = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.data.indexOf(tokenMark) >= 0) hits.push(n);
      for (const t of hits) {
        const frag = d.createDocumentFragment();
        let last = 0;
        t.data.replace(tokenRe, (m, n, at) => {
          frag.append(t.data.slice(last, at));
          const html = kept.get(+n);
          if (html !== undefined) {
            kept.delete(+n);
            const tpl = d.createElement('template');
            tpl.innerHTML = html;
            if (tpl.content.firstChild) {
              frag.append(tpl.content.firstChild);
              restored++;
            }
          }
          last = at + m.length;
          return m;
        });
        frag.append(t.data.slice(last));
        t.replaceWith(frag);
      }
      if (whole) setData('pgLoad', `${restored}/${total}`); // 불러온 글에서 문장 안으로 되돌린 우리 이미지 수
    };

    // 순서 지키기: 앞 단계는 맨 앞, 뒷 단계는 맨 뒤.
    // off가 없는 에디터에서는 다시 붙이면 같은 처리가 두 번 돌므로, 처음 한 번만 붙이고 순서는 바꾸지 않는다
    const canMove = typeof ed.off === 'function';
    const attached = new Set();
    const move = (name, fn, first) => {
      if (!canMove) {
        if (attached.has(name)) return;
        attached.add(name);
        ed.on(name, fn, first);
        return;
      }
      ed.off(name, fn);
      ed.on(name, fn, first);
    };
    const orderSave = () => {
      move('PreProcess', pre, true);
      move('PostProcess', post, false);
      move('GetContent', afterGet, false);
    };
    const orderAfterSet = () => move('SetContent', afterSet, false);
    const reorder = () => {
      try {
        move('BeforeGetContent', beforeGet, true);
        orderSave();
        move('BeforeSetContent', beforeSet, true);
        orderAfterSet();
      } catch {
        /* 에디터가 없어졌으면 그만둔다 */
      }
    };
    reorder();
    ed.on('init', reorder);
    reorders.add(reorder);
  }

  // 저장 버튼 같은 페이지 조작 직전에도 순서를 다시 지킨다 (에디터 안 입력은 iframe이라 여기에 오지 않는다)
  for (const type of ['pointerdown', 'keydown']) {
    window.addEventListener(type, () => reorders.forEach((r) => r()), true);
  }

  function editors() {
    const t = window.tinymce;
    if (!t) return [];
    let list = [];
    try {
      const g = typeof t.get === 'function' ? t.get() : null;
      if (Array.isArray(g)) list = g;
      else if (g) list = [g];
    } catch {
      /* 버전마다 다름 */
    }
    if (!list.length && t.editors) list = Array.isArray(t.editors) ? t.editors : Object.values(t.editors);
    if (t.activeEditor && !list.includes(t.activeEditor)) list.push(t.activeEditor);
    return list.filter((ed) => ed && typeof ed.on === 'function' && typeof ed.getContent === 'function');
  }

  // ---- 보내기 직전 보정 (3)
  // 에디터 화면에서 우리 이미지마다 같은 문단 안 앞뒤에 글자가 있었는지 (원문은 담지 않고 있음/없음만)
  function liveContexts() {
    const out = [];
    for (const ed of editors()) {
      let body = null;
      try {
        body = ed.getBody();
      } catch {
        /* 아직 준비 전 */
      }
      if (!body) continue;
      const d = body.ownerDocument;
      body.querySelectorAll(`img[alt="${ALT}"]`).forEach((img) => {
        const b = img.parentElement && img.parentElement.closest(TEXT_BLOCK);
        if (!b || b === body) return out.push(null);
        const a = d.createRange();
        a.setStart(b, 0);
        a.setEndBefore(img);
        const z = d.createRange();
        z.setStartAfter(img);
        z.setEnd(b, b.childNodes.length);
        out.push({ before: !blank(a.toString()), after: !blank(z.toString()) });
      });
    }
    return out;
  }

  const isTextBlock = (el) => !!el && el.matches && el.matches(TEXT_BLOCK) && !blank(el.textContent);

  // HTML 하나를 고친다. 우리 이미지 수가 에디터 화면과 같을 때만 손댄다
  function repairHtml(html, ctx) {
    let out = html.indexOf(tokenMark) >= 0 ? untoken(html) : html; // 혹시 남은 글자 표시가 있으면 img로
    const d = new DOMParser().parseFromString(`<body>${out}</body>`, 'text/html');
    const imgs = [...d.body.querySelectorAll(`img[alt="${ALT}"]`)];
    let fixed = 0;
    if (imgs.length && imgs.length === ctx.length) {
      imgs.forEach((img, i) => {
        const c = ctx[i];
        if (!c || (!c.before && !c.after)) return;
        let holder = img; // 그림만 든 블록 (빈 p, figure 등)
        while (holder.parentElement && holder.parentElement !== d.body && blank(holder.parentElement.textContent)) holder = holder.parentElement;
        if (holder === img) return; // 이미 문장 안
        const prev = holder.previousElementSibling;
        const next = holder.nextElementSibling;
        if (c.before && isTextBlock(prev)) {
          prev.append(img);
          if (c.after && isTextBlock(next)) {
            prev.append(...next.childNodes);
            next.remove();
          }
        } else if (c.after && isTextBlock(next)) {
          next.prepend(img);
        } else {
          return;
        }
        if (holder.isConnected) holder.remove();
        fixed++;
      });
      if (fixed) out = d.body.innerHTML;
    }
    return { html: out, fixed };
  }

  const mayCarry = (v) => typeof v === 'string' && (v.indexOf(ALT) >= 0 || v.indexOf(tokenMark) >= 0);
  const decodeForm = (v) => {
    try {
      return decodeURIComponent(v.replace(/\+/g, ' '));
    } catch {
      return '';
    }
  };
  const looksLikeForm = (v) => /^[\w.%\-[\]]+=[^<]*?(&|$)/.test(v.slice(0, 200));

  // 본문(문자열, URLSearchParams, FormData)에서 우리 이미지가 든 값만 고친다. 고칠 것이 없으면 원래 본문을 그대로 돌려준다
  function repairBody(body, path) {
    if (body == null) return body;
    let ctx = null;
    let before = '';
    let after = '';
    let fixed = 0;
    const fix = (v) => {
      if (v.indexOf('<') < 0) return v.indexOf(tokenMark) >= 0 ? v.replace(tokenRe, '') : v; // HTML이 아닌 값(요약 글 등)에 남은 표시는 지운다
      if (!ctx) ctx = liveContexts();
      const r = repairHtml(v, ctx);
      if (v.indexOf(ALT) >= 0 || r.html.indexOf(ALT) >= 0) {
        before = before || countInline(v);
        after = countInline(r.html);
      }
      if (r.html !== v) fixed += Math.max(r.fixed, 1);
      return r.html;
    };
    const fixParams = (src) => {
      const dst = new URLSearchParams();
      for (const [k, v] of src) dst.append(k, mayCarry(v) ? fix(v) : v);
      return dst;
    };
    let out = body;
    if (typeof body === 'string') {
      const t = body.trim();
      if (mayCarry(body) && (t[0] === '{' || t[0] === '[')) {
        const walk = (o) => {
          if (Array.isArray(o)) return o.map(walk);
          if (o && typeof o === 'object') {
            for (const k of Object.keys(o)) o[k] = walk(o[k]);
            return o;
          }
          return mayCarry(o) ? fix(o) : o;
        };
        const obj = walk(JSON.parse(body));
        if (fixed) out = JSON.stringify(obj);
      } else if (looksLikeForm(body) && (mayCarry(body) || mayCarry(decodeForm(body)))) {
        const dst = fixParams(new URLSearchParams(body));
        if (fixed) out = dst.toString();
      } else if (mayCarry(body)) {
        const r = fix(body);
        if (fixed) out = r;
      }
    } else if (body instanceof URLSearchParams) {
      const dst = fixParams(body);
      if (fixed) out = dst;
    } else if (typeof FormData !== 'undefined' && body instanceof FormData) {
      const dst = new FormData();
      for (const [k, v] of body) dst.append(k, mayCarry(v) ? fix(v) : v);
      if (fixed) out = dst;
    }
    if (before) trace({ stage: 'send', path, before, after, fixed });
    return out;
  }

  const pathOf = (u) => {
    try {
      return new URL(String(u), location.href).pathname;
    } catch {
      return '?';
    }
  };

  try {
    const send = XMLHttpRequest.prototype.send;
    const open = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url, ...rest) {
      this.__pgPath = pathOf(url);
      return open.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function (body) {
      let b = body;
      try {
        b = repairBody(body, this.__pgPath || '?');
      } catch {
        b = body; // 고치다 실패하면 원래 본문을 보낸다
      }
      return send.call(this, b);
    };
  } catch {
    /* XMLHttpRequest가 없는 환경 */
  }
  try {
    const realFetch = window.fetch;
    if (typeof realFetch === 'function') {
      window.fetch = function (input, init) {
        if (init && init.body != null) {
          try {
            const b = repairBody(init.body, pathOf(typeof input === 'string' ? input : input && input.url));
            if (b !== init.body) init = { ...init, body: b };
          } catch {
            /* 원래대로 보낸다 */
          }
        }
        return realFetch.call(this, input, init);
      };
    }
  } catch {
    /* fetch를 바꿀 수 없는 환경 */
  }

  // ---- 연결
  // TinyMCE가 에디터를 만들 때 바로 연결한다 (저장된 글을 불러오기 전)
  let managerHooked = false;
  function hookManager(t) {
    if (managerHooked || !t || typeof t.on !== 'function') return;
    managerHooked = true;
    try {
      t.on('AddEditor', (e) => {
        const ed = e && e.editor;
        if (ed && typeof ed.on === 'function') protect(ed);
      });
    } catch {
      managerHooked = false;
    }
  }

  // 연결 상태를 문서에 남긴다 (콘텐츠 스크립트가 읽어 패널에 보여 준다. 원문은 없다)
  function scan() {
    const t = window.tinymce;
    if (!t) {
      setData('pgHook', 'no-tinymce');
      return;
    }
    hookManager(t);
    const eds = editors();
    for (const ed of eds) protect(ed);
    reorders.forEach((r) => r());
    setData('pgHook', eds.length ? `ok:${eds.length}:${t.majorVersion || '?'}.${t.minorVersion || '?'}` : 'no-editor');
    if (eds.length) setData('pgHookTiming', late ? 'late' : 'early');
  }

  // 저장될 HTML 미리 보기: 우리 img 중 글자 있는 문단 안에 남는 개수 / 전체 개수
  document.addEventListener('pg:check', () => {
    let inline = 0;
    let total = 0;
    for (const ed of editors()) {
      let html = '';
      try {
        html = ed.getContent();
      } catch {
        continue;
      }
      const [a, b] = countInline(html).split('/').map(Number);
      inline += a;
      total += b;
    }
    setData('pgSaveCheck', `${inline}/${total}`);
  });

  // window.tinymce가 만들어지는 순간을 잡는다. 페이지가 TinyMCE를 불러오자마자 에디터를 만들어도 놓치지 않도록
  if (!window.tinymce) {
    try {
      let current;
      Object.defineProperty(window, 'tinymce', {
        configurable: true,
        enumerable: true,
        get: () => current,
        set: (v) => {
          current = v;
          try {
            hookManager(v);
          } catch {
            /* 연결 실패는 아래 반복 확인이 대신한다 */
          }
        },
      });
    } catch {
      /* 이미 정의되어 있으면 아래 반복 확인으로 */
    }
  } else {
    hookManager(window.tinymce);
  }

  // 반복 확인: 처음 20초는 자주, 그 뒤 40초는 1초마다 (에디터가 늦게 만들어지는 경우)
  scan();
  const fast = setInterval(scan, 50);
  setTimeout(() => {
    clearInterval(fast);
    const slow = setInterval(scan, 1000);
    setTimeout(() => clearInterval(slow), 40000);
  }, 20000);
})();
