// 렌더링 워커 (FR-07): 번들 폰트로 OffscreenCanvas에 글자를 하나씩 그려 투명 PNG를 만든다.
// 원문은 이 워커 밖(서버, 로그)으로 나가지 않는다.

const VERSION = 'proto-1';
// 문자 종류별 폰트와 왜곡 범위 (rot: 회전 ±도, shear: 기울임 ±, jitter: 세로 흔들림 ±글자 크기 비율)
const CLASSES = {
  hangul: { name: 'GamjaFlower', family: 'PG-Hangul', file: 'fonts/GamjaFlower-KSX.ttf', rot: 12, shear: 0.2, jitter: 0.05, test: '가' },
  latin: { name: 'PermanentMarker', family: 'PG-Latin', file: 'fonts/PermanentMarker-Regular.ttf', rot: 6, shear: 0.12, jitter: 0.03, test: 'A' },
  digit: { name: 'Silkscreen', family: 'PG-Pixel', file: 'fonts/Silkscreen-Regular.ttf', rot: 6, shear: 0.12, jitter: 0.03, test: '1' },
  symbol: { name: 'Silkscreen', family: 'PG-Pixel', file: 'fonts/Silkscreen-Regular.ttf', rot: 0, shear: 0, jitter: 0, test: '@' },
};

let coverage = {};
let initP = null;

async function init() {
  const cov = await (await fetch('fonts/coverage.json')).json();
  const loaded = new Set();
  for (const k of Object.values(CLASSES)) {
    if (!coverage[k.file]) {
      const set = new Set();
      for (const [a, b] of cov[k.file]) for (let cp = a; cp <= b; cp++) set.add(cp);
      coverage[k.file] = set;
    }
    if (loaded.has(k.family)) continue;
    const face = new FontFace(k.family, await (await fetch(k.file)).arrayBuffer());
    await face.load();
    self.fonts.add(face);
    loaded.add(k.family);
  }
  selfTest();
}

// 폰트가 실제로 적용되는지 확인한다. 대체 글꼴과 픽셀이 같으면 실패 (조용히 대체 글꼴로 그리지 않기 위해)
function selfTest() {
  const x = new OffscreenCanvas(64, 64).getContext('2d', { willReadFrequently: true });
  const draw = (font, ch) => {
    x.clearRect(0, 0, 64, 64);
    x.font = font;
    x.fillText(ch, 8, 48);
    return x.getImageData(0, 0, 64, 64).data.join();
  };
  for (const [cls, k] of Object.entries(CLASSES)) {
    if (draw(`40px "${k.family}"`, k.test) === draw('40px monospace', k.test)) throw new Error(`font_fallback(${cls})`);
  }
}

function classify(ch) {
  const cp = ch.codePointAt(0);
  if (/\s/.test(ch)) return 'space';
  if ((cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0x1100 && cp <= 0x11ff) || (cp >= 0x3130 && cp <= 0x318f)) return 'hangul';
  if (/[A-Za-z]/.test(ch)) return 'latin';
  if (/[0-9]/.test(ch)) return 'digit';
  return 'symbol';
}

// 같은 입력은 같은 이미지가 되도록 입력 해시를 씨앗으로 쓰는 난수 (mulberry32)
async function rngFor(text, size, scale) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${VERSION}|${text}|${size}|${scale}`)));
  let a = ((d[0] << 24) | (d[1] << 16) | (d[2] << 8) | d[3]) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// 기울임 → 회전을 적용한 글자 잉크 상자 (기준선 가운데가 원점)
function extents(t, adv, rot, sh) {
  const x0 = -adv / 2 - t.actualBoundingBoxLeft, x1 = -adv / 2 + t.actualBoundingBoxRight;
  const y0 = -t.actualBoundingBoxAscent, y1 = t.actualBoundingBoxDescent;
  const c = Math.cos(rot), s = Math.sin(rot);
  const xs = [], ys = [];
  for (const [x, y] of [[x0, y0], [x1, y0], [x0, y1], [x1, y1]]) {
    const xk = x + sh * y;
    xs.push(xk * c - y * s);
    ys.push(xk * s + y * c);
  }
  return { xmin: Math.min(...xs), xmax: Math.max(...xs), ymin: Math.min(...ys), ymax: Math.max(...ys) };
}

async function alphaPrint(rgba) {
  const a = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < a.length; i++) a[i] = rgba[i * 4 + 3];
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', a));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function render({ text, style, scale: s }) {
  if (!text || text.length > 64 || /[\u0000-\u001f]/.test(text)) throw new Error('invalid_text');
  const chars = [...text];
  for (const ch of chars) {
    const cls = classify(ch);
    if (cls !== 'space' && !coverage[CLASSES[cls].file].has(ch.codePointAt(0))) throw new Error('unsupported_char');
  }

  const rand = await rngFor(text, style.fontSize, s);
  const H = Math.round((style.ascent + style.descent) * s); // 이미지 높이 = 본문 글자 상자
  const base = Math.round(style.ascent * s);                  // 위끝에서 기준선까지
  const px = style.fontSize * s;
  const pad = Math.ceil(s);
  const m = new OffscreenCanvas(1, 1).getContext('2d');

  const glyphs = [];
  let pen = pad;
  for (const ch of chars) {
    const cls = classify(ch);
    if (cls === 'space') { pen += px * 0.3; continue; }
    const k = CLASSES[cls];
    const font = `${px}px "${k.family}"`;
    m.font = font;
    const t = m.measureText(ch);
    const g = {
      ch, font, name: k.name, adv: t.width,
      rot: ((rand() * 2 - 1) * k.rot * Math.PI) / 180,
      sh: (rand() * 2 - 1) * k.shear,
      dy: (rand() * 2 - 1) * k.jitter * px,
    };
    const e = extents(t, g.adv, g.rot, g.sh);
    const by = base + g.dy;
    g.f = 1; // 이미지 높이를 넘는 글자만 줄인다
    if (by + e.ymin < 1) g.f = Math.min(g.f, (by - 1) / -e.ymin);
    if (by + e.ymax > H - 1) g.f = Math.min(g.f, (H - 1 - by) / e.ymax);
    const half = (g.adv * g.f) / 2;
    g.cx = pen + Math.max(-e.xmin * g.f, half);
    pen = g.cx + Math.max(e.xmax * g.f, half) + px * 0.04;
    glyphs.push(g);
  }

  const W = Math.ceil(pen + pad);
  const canvas = new OffscreenCanvas(W, H);
  const x = canvas.getContext('2d', { willReadFrequently: true });
  x.fillStyle = style.color; // 본문 글자색, 배경은 투명
  for (const g of glyphs) {
    x.save();
    x.translate(g.cx, base + g.dy);
    x.rotate(g.rot);
    x.transform(1, 0, g.sh, 1, 0, 0);
    x.scale(g.f, g.f);
    x.font = g.font;
    x.fillText(g.ch, -g.adv / 2, 0);
    x.restore();
  }

  const data = x.getImageData(0, 0, W, H).data;
  let ink = false;
  for (let i = 3; i < data.length; i += 4) if (data[i]) { ink = true; break; }
  if (!ink) throw new Error('self_check_failed');

  return {
    ok: true,
    png: await canvas.convertToBlob({ type: 'image/png' }),
    width: W,
    height: H,
    displayWidth: W / s,
    displayHeight: H / s,
    baselineDepth: (H - base) / s,
    scale: s,
    fonts: [...new Set(glyphs.map((g) => g.name))],
    alphaPrint: await alphaPrint(data),
    warnings: W / s > style.maxWidth ? ['too_wide'] : [],
  };
}

self.onmessage = async ({ data: m }) => {
  if (m.type === 'INIT') {
    initP = init();
    try {
      await initP;
      postMessage({ type: 'READY', ok: true });
    } catch (err) {
      postMessage({ type: 'READY', ok: false, reason: String(err.message || err) });
    }
  } else if (m.type === 'RENDER') {
    try {
      await initP;
      postMessage({ type: 'RENDERED', reqId: m.reqId, ...(await render(m)) });
    } catch (err) {
      postMessage({ type: 'RENDERED', reqId: m.reqId, ok: false, error: String(err.message || err) });
    }
  }
};
