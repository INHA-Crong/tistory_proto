// 티스토리 글쓰기 페이지의 페이지 문맥(MAIN world)에서 돈다.
// 티스토리 에디터(TinyMCE)는 내용을 HTML로 바꿀 때 문단 안의 이미지를 문단 밖으로 빼서 따로 <p>로 감싼다.
// 그래서 저장 직전에 우리 이미지(alt="가려진 정보")를 글자 표시로 바꿔 두었다가, HTML이 만들어진 뒤 그대로 되돌린다.
// 저장된 글을 다시 열 때도 같은 방법을 거꾸로 쓴다. 원문은 읽어서 어디로 보내지 않는다.
(() => {
  const ALT = '가려진 정보';
  const key = Math.random().toString(36).slice(2, 8);
  const token = (i) => `PGIMG${key}x${i}x`;
  const tokenRe = new RegExp(`PGIMG${key}x(\\d+)x`, 'g');
  const root = document.documentElement;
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

  function protect(ed) {
    let saving = [];
    let loading = [];

    // 저장: HTML로 바꾸기 전(복제본)에 우리 img를 글자 표시로 바꾼다. 에디터 화면은 그대로다
    ed.on(
      'PreProcess',
      (e) => {
        saving = [];
        if (!e.node || !e.node.querySelectorAll) return;
        e.node.querySelectorAll(`img[alt="${ALT}"]`).forEach((img) => {
          const html = imgHtml(img);
          if (!html) return;
          img.replaceWith(img.ownerDocument.createTextNode(token(saving.length)));
          saving.push(html);
        });
      },
      true // 다른 처리보다 먼저
    );
    // 저장: HTML이 만들어진 뒤 글자 표시를 img로 되돌린다
    ed.on('PostProcess', (e) => {
      if (!saving.length || typeof e.content !== 'string') return;
      e.content = e.content.replace(tokenRe, (m, i) => saving[+i] || '');
      saving = [];
    });

    // 불러오기: 저장된 글의 우리 img를 글자 표시로 바꿔 에디터에 넣고, 들어간 뒤 img로 되돌린다
    ed.on(
      'BeforeSetContent',
      (e) => {
        loading = [];
        if (typeof e.content !== 'string' || e.content.indexOf(ALT) < 0) return;
        e.content = e.content.replace(/<img\b[^>]*>/gi, (tag) => {
          const el = new DOMParser().parseFromString(tag, 'text/html').body.firstElementChild;
          if (!el || el.getAttribute('alt') !== ALT) return tag;
          const html = imgHtml(el);
          if (!html) return tag;
          loading.push(html);
          return token(loading.length - 1);
        });
      },
      true
    );
    ed.on('SetContent', () => {
      if (!loading.length) return;
      const list = loading;
      loading = [];
      const d = ed.getDoc();
      const walker = d.createTreeWalker(ed.getBody(), NodeFilter.SHOW_TEXT);
      const hits = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.data.indexOf(`PGIMG${key}x`) >= 0) hits.push(n);
      for (const t of hits) {
        const frag = d.createDocumentFragment();
        let last = 0;
        t.data.replace(tokenRe, (m, i, at) => {
          frag.append(t.data.slice(last, at));
          const tpl = d.createElement('template');
          tpl.innerHTML = list[+i] || '';
          if (tpl.content.firstChild) frag.append(tpl.content.firstChild);
          last = at + m.length;
          return m;
        });
        frag.append(t.data.slice(last));
        t.replaceWith(frag);
      }
    });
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

  // 연결 상태를 문서에 남긴다 (콘텐츠 스크립트가 읽어 패널에 보여 준다. 원문은 없다)
  function scan() {
    const t = window.tinymce;
    if (!t) {
      root.dataset.pgHook = 'no-tinymce';
      return;
    }
    const eds = editors();
    for (const ed of eds) {
      if (ed.__pgProtected) continue;
      ed.__pgProtected = true;
      protect(ed);
    }
    root.dataset.pgHook = eds.length ? `ok:${eds.length}:${t.majorVersion || '?'}.${t.minorVersion || '?'}` : 'no-editor';
  }

  // 저장될 HTML 미리 보기: 우리 img 중 글자 있는 문단 안에 남는 개수 / 전체 개수
  document.addEventListener('pg:check', () => {
    let total = 0;
    let inline = 0;
    for (const ed of editors()) {
      let html = '';
      try {
        html = ed.getContent();
      } catch {
        continue;
      }
      const d = new DOMParser().parseFromString(html, 'text/html');
      d.querySelectorAll(`img[alt="${ALT}"]`).forEach((img) => {
        total++;
        const b = img.parentElement && img.parentElement.closest('p,li,h1,h2,h3,h4,h5,h6,blockquote,td');
        if (b && b.textContent.replace(/[\s\u00a0]/g, '') !== '') inline++;
      });
    }
    root.dataset.pgSaveCheck = `${inline}/${total}`;
  });

  scan();
  const timer = setInterval(scan, 1000); // 에디터가 늦게 만들어지는 경우
  setTimeout(() => clearInterval(timer), 60000);
})();
