// 저장 보정 (tinymce-guard.js). 가짜 TinyMCE로 이벤트 순서와 "문단 안 이미지를 문단 밖으로 빼는" 직렬화를 흉내 낸다.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { JSDOM } from 'jsdom';
const EXT = new URL('../extension', import.meta.url).pathname;
const GUARD = fs.readFileSync(`${EXT}/save-guard/tinymce-guard.js`, 'utf8');
const IMG = (extra = '') => `<img src="data:image/png;base64,AAAA" width="46" height="19" alt="가려진 정보" style="display: inline; vertical-align: -4px;" ${extra}>`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeEditor(innerHtml, { initialized = false } = {}) {
  const doc = new JSDOM(`<body>${innerHtml}</body>`).window.document;
  const hs = {};
  const ed = {
    initialized,
    on(n, f, prepend) { (hs[n] = hs[n] || []); prepend ? hs[n].unshift(f) : hs[n].push(f); return ed; },
    off(n, f) { hs[n] = (hs[n] || []).filter((x) => x !== f); return ed; },
    fire(n, e = {}) { for (const f of [...(hs[n] || [])]) f(e); return e; },
    getDoc: () => doc, getBody: () => doc.body,
    getContent() {
      this.fire('BeforeGetContent');
      const node = doc.body.cloneNode(true);
      this.fire('PreProcess', { node });
      for (const img of [...node.querySelectorAll('p img')]) { // 이미지를 문단 밖으로 뺀다 (티스토리 규칙)
        const p = img.closest('p'); const before = doc.createElement('p'); const after = doc.createElement('p');
        let cur = before; for (const c of [...p.childNodes]) { if (c === img) { cur = after; continue; } cur.append(c); }
        const mid = doc.createElement('p'); mid.append(img);
        p.replaceWith(before, mid, after);
      }
      const e = this.fire('PostProcess', { content: node.innerHTML });
      // PostProcess 뒤에도 티스토리 처리가 남아 있다: 남은 자리표시 앞뒤를 가르는 대신, 이미지가 있으면 또 가른다 (GetContent에서 되돌려야 안전)
      const g = this.fire('GetContent', { content: e.content });
      return g.content;
    },
    setContent(html) {
      const e = this.fire('BeforeSetContent', { content: html });
      doc.body.innerHTML = e.content; this.fire('SetContent');
    },
  };
  return ed;
}

function boot(editorsAt = 'after') {
  const dom = new JSDOM('<body></body>', { url: 'https://blog.tistory.com/manage/newpost/', runScripts: 'dangerously' });
  const w = dom.window; const fetched = [];
  w.fetch = async (url, init) => { fetched.push({ url, init }); return {}; };
  return { w, fetched, root: w.document.documentElement };
}

// ===== 1. 늦게 만들어진 에디터가 아니라 "만들어지는 순간" 연결 (AddEditor) =====
{
  const { w, root } = boot();
  const handlers = {}; const created = [];
  w.eval(GUARD); // document_start: 아직 window.tinymce 없음
  assert.equal(root.dataset.pgHook, 'no-tinymce');
  const mgr = { majorVersion: '6', minorVersion: '8', editors: [], get: () => mgr.editors, on: (n, f) => { handlers[n] = f; } };
  w.tinymce = mgr; // 세터가 잡아서 AddEditor를 건다
  assert.equal(typeof handlers.AddEditor, 'function', 'window.tinymce가 생기는 순간 AddEditor에 연결');
  const ed = makeEditor('<p>저는 이고</p>'); mgr.editors.push(ed); handlers.AddEditor({ editor: ed });
  assert.equal(ed.__pgProtected, true, '에디터가 만들어지자마자 보호');
  await sleep(120);
  assert.equal(root.dataset.pgHook, 'ok:1:6.8'); assert.equal(root.dataset.pgHookTiming, 'early');
  console.log('1 연결: AddEditor 즉시, pgHook =', root.dataset.pgHook, root.dataset.pgHookTiming);
}

// ===== 2~6. 저장·불러오기 =====
const { w, fetched, root } = boot();
const ed = makeEditor(`<p>저는 ${IMG()}이고, 연락은 ${IMG()}로 하시면 됩니다.</p><p>둘째 문단</p>`);
w.tinymce = { majorVersion: '6', minorVersion: '8', get: () => [ed], activeEditor: ed };
w.eval(GUARD);
assert.equal(root.dataset.pgHook, 'ok:1:6.8');

{ const bare = makeEditor(`<p>저는 ${IMG()}이고</p>`); const out = bare.getContent(); assert.ok(/<p>저는 <\/p><p><img/.test(out), '대조군은 갈라져야 함'); console.log('2 대조군(보정 없음)은 갈라짐 확인'); }

const html = ed.getContent();
assert.ok(html.startsWith('<p>저는 <img'), '이미지가 문장 안에 남아야 함: ' + html);
assert.equal((html.match(/<p>/g) || []).length, 2); assert.equal((html.match(/alt="가려진 정보"/g) || []).length, 2);
assert.ok(!html.includes('PGIMG'), '자리표시가 남으면 안 됨');
assert.equal(ed.getBody().querySelector('p').querySelectorAll('img').length, 2, '작성창 화면은 그대로');
console.log('3 저장 시 한 문단 유지 OK');
assert.equal(ed.getContent(), html); assert.equal(ed.getContent(), html); console.log('4 반복 저장 OK');

w.document.dispatchEvent(new w.CustomEvent('pg:check'));
assert.equal(root.dataset.pgSaveCheck, '2/2'); console.log('5 pg:check =', root.dataset.pgSaveCheck);

ed.setContent(html);
assert.equal(ed.getBody().querySelector('p').querySelectorAll('img').length, 2); assert.ok(!ed.getBody().innerHTML.includes('PGIMG'));
assert.equal(root.dataset.pgLoad, '2/2'); console.log('6 불러오기 OK, pgLoad =', root.dataset.pgLoad);
// 이미지가 없는 글을 불러오면 0/0
ed.setContent('<p>그냥 글</p>'); assert.equal(root.dataset.pgLoad, '0/0'); ed.setContent(html);

// ===== 7. 이미 불러온 에디터에 늦게 연결하면 late =====
{
  const { w: w2, root: r2 } = boot();
  const late = makeEditor('<p>x</p>', { initialized: true });
  w2.tinymce = { majorVersion: '6', minorVersion: '8', get: () => [late] }; w2.eval(GUARD);
  assert.equal(r2.dataset.pgHookTiming, 'late'); console.log('7 늦은 연결은 late로 표시 OK');
}

// ===== 8. 위험한 src / 이벤트 속성 제거 =====
{
  const { w: w3 } = boot();
  const evil = makeEditor(`<p>가 <img alt="가려진 정보" src="javascript:alert(1)">나 <img alt="가려진 정보" src="data:image/png;base64,AAAA" onerror="x()" data-mce-foo="1">다</p>`);
  w3.tinymce = { majorVersion: '6', minorVersion: '8', get: () => [evil] }; w3.eval(GUARD);
  const eh = evil.getContent();
  assert.ok(!/onerror|data-mce-foo/.test(eh), '허용하지 않은 속성은 버려짐: ' + eh); console.log('8 속성 정리 OK');
}

// ===== 9. 보내기 직전 보정: 설정 없이 JSON·form 모두 =====
const split = `<p>저는 </p><p>${IMG()}</p><p>이고, 연락은 </p><p>${IMG()}</p><p>로 하시면 됩니다.</p><p>둘째 문단</p>`;
const count = (s) => (s.match(/<p>/g) || []).length;
await w.fetch('/manage/post.json?x=secret', { method: 'POST', body: JSON.stringify({ content: split, title: 't' }) });
let sent = JSON.parse(fetched.at(-1).init.body);
assert.equal(sent.title, 't'); assert.equal(count(sent.content), 2); assert.ok(sent.content.startsWith('<p>저는 <img'));
console.log('9a JSON 본문: 갈라진 이미지 합침 OK');
await w.fetch('/manage/post', { method: 'POST', body: new URLSearchParams({ content: split, title: 't' }).toString() });
const form = new URLSearchParams(fetched.at(-1).init.body);
assert.equal(count(form.get('content')), 2); assert.equal(form.get('title'), 't'); console.log('9b form 본문 OK');
const fd = new w.FormData(); fd.append('content', split);
await w.fetch('/manage/post', { method: 'POST', body: fd });
assert.equal(count(fetched.at(-1).init.body.get('content')), 2); console.log('9c FormData OK');
// 우리 이미지가 없는 요청은 건드리지 않는다
const plain = JSON.stringify({ content: '<p>그냥</p>' });
await w.fetch('/api/x', { method: 'POST', body: plain }); assert.equal(fetched.at(-1).init.body, plain); console.log('9d 상관없는 요청은 그대로 OK');
// 에디터 화면의 이미지 수와 다르면 고치지 않는다
const other = `<p>다른 글</p><p>${IMG()}</p>`;
await w.fetch('/manage/post.json', { method: 'POST', body: JSON.stringify({ content: other }) });
assert.equal(JSON.parse(fetched.at(-1).init.body).content, other); console.log('9e 이미지 수가 다르면 손대지 않음 OK');
console.log('ALL SAVE-GUARD TESTS PASSED');
