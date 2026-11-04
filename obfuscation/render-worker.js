// 렌더링 워커 (FR-07, 설계서 3.3): 번들 폰트로 글자마다 회전·기울임을 주고, 사인파(wave)로 휘어 투명 PNG를 만든다.
// 한글과 숫자·기호는 fillText로 그린 뒤 픽셀을 옮기고(후처리 wave), 영문은 윤곽선을 휜 뒤 칠한다(그리는 단계 wave).
// 원문은 이 워커 밖(서버, 로그)으로 나가지 않는다.
importScripts('lib/opentype.min.js');

const VERSION = 'proto-2';
// 종류별 설정 (설계서 3.3.4를 실험(experiments/)으로 고친 값). 값을 바꾸면 차단 시험을 다시 한다
// rot: 회전 ±도, shear: 기울임 ±(가로 기울기 비율)
// wave: 'post'(후처리) 또는 'draw'(그리는 단계), strength: 왜곡 강도 (그리는 단계는 5 이하. 넘으면 사인파가 접힘)
// size: 글자 크기 비율. 기준 글자(가, x, 0)의 잉크 높이를 NanumGothic과 같게 맞춘 값으로, 실험과 같은 조건이다
const CLASSES = {
  hangul: { name: 'EastSeaDokdo', family: 'PG-Hangul', file: 'fonts/EastSeaDokdo-Regular.ttf', rot: 12, shear: 0.2, wave: 'post', strength: 2, size: 1.844, test: '가' },
  latin: { name: 'PatrickHand', family: 'PG-Latin', file: 'fonts/PatrickHand-Regular.ttf', rot: 0, shear: 0, wave: 'draw', strength: 3, size: 1.1535, test: 'A' },
  digit: { name: 'ShortStack', family: 'PG-Digit', file: 'fonts/ShortStack-Regular.ttf', rot: 0, shear: 0, wave: 'post', strength: 3, size: 1.1268, test: '1' },
  symbol: { name: 'ShortStack', family: 'PG-Digit', file: 'fonts/ShortStack-Regular.ttf', rot: 0, shear: 0, wave: 'post', strength: 3, size: 1.1268, test: '@' },
};
const WAVE_BASE_PX = 17; // wave 단위 u = 그리는 글자 크기 / 17 (본문 17px, 배율 1이면 u = 1)
const SPACE = 0.3; // 공백 폭 (글자 크기 비율)
const GAP = 0.04; // 글자 상자 사이 간격 (글자 크기 비율)
const LINE_FILL = 1.5; // 그림 높이의 최대치 (글자 크기 비율). 줄 높이를 알 때만 쓴다

let coverage = {};
const outlines = {}; // 폰트 파일 → opentype.js 폰트 (그리는 단계 종류만)
let initP = null;

async function fetchBuf(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${res.status}`);
  return res.arrayBuffer();
}

// 준비 1~4단계 (설계서 3.3.2)
async function init() {
  try {
    const cov = JSON.parse(new TextDecoder().decode(await fetchBuf('fonts/coverage.json')));
    const loaded = new Set();
    for (const k of Object.values(CLASSES)) {
      if (!coverage[k.file]) {
        const set = new Set();
        for (const [a, b] of cov[k.file]) for (let cp = a; cp <= b; cp++) set.add(cp);
        coverage[k.file] = set;
      }
      if (loaded.has(k.family)) continue;
      const buf = await fetchBuf(k.file);
      if (k.wave === 'draw') outlines[k.file] = opentype.parse(buf.slice(0));
      const face = new FontFace(k.family, buf); // 배치(measureText)는 그리는 단계 종류도 이 폰트로 잰다
      await face.load();
      self.fonts.add(face);
      loaded.add(k.family);
    }
  } catch {
    throw new Error('font_load_failed');
  }
  selfTest();
}

// 폰트가 실제로 적용되는지 확인한다. fillText 종류는 대체 글꼴과 픽셀이 같으면 실패 (조용히 대체 글꼴로 그리지 않기 위해).
// 그리는 단계 종류는 윤곽선을 직접 칠하므로 시험 글자의 글리프 번호가 0이 아닌지만 본다
function selfTest() {
  const x = new OffscreenCanvas(64, 64).getContext('2d', { willReadFrequently: true });
  const draw = (font, ch) => {
    x.clearRect(0, 0, 64, 64);
    x.font = font;
    x.fillText(ch, 8, 48);
    return x.getImageData(0, 0, 64, 64).data.join();
  };
  for (const [cls, k] of Object.entries(CLASSES)) {
    const ok = k.wave === 'draw'
      ? outlines[k.file].charToGlyphIndex(k.test) !== 0
      : draw(`40px "${k.family}"`, k.test) !== draw('40px monospace', k.test);
    if (!ok) throw new Error(`font_fallback(${cls})`);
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

// 같은 입력은 같은 이미지가 되도록 입력 해시를 씨앗으로 쓰는 난수 (mulberry32). wave는 난수를 쓰지 않는다
async function seedFrom(text, size, scale) {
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

// 그리기 계획: 이미지 크기와 글자마다 변형 값, 위치, 레이어를 정한다 (설계서 3.3.4 크기와 배치)
function planGlyphs(chars, style, s, rand) {
  // 이미지 높이: 본문 줄 높이를 알면 글자 크기 × 1.5까지 쓰되 줄 높이 − 1px을 넘지 않게 하고(글자 상자 위아래로 반씩),
  // 모르면 본문 글자 상자 (설계서). 그림이 줄 높이를 넘지 않으므로 줄 간격은 그대로이고, 기준선은 본문과 같은 자리에 둔다.
  // 1px은 반올림으로 줄이 벌어지지 않게 남긴다. 티스토리 본문(16px, 줄 높이 28px)에서는 24px이다
  const box = style.ascent + style.descent;
  const line = style.lineHeight > box + 1 ? Math.max(box, Math.min(style.fontSize * LINE_FILL, style.lineHeight - 1)) : box;
  const H = Math.round(line * s);
  const base = Math.round(((line - box) / 2 + style.ascent) * s); // 위끝에서 기준선까지
  const px = style.fontSize * s;                              // 그리는 글자 크기
  const u = px / WAVE_BASE_PX;
  const pad = Math.ceil(s);
  const m = new OffscreenCanvas(1, 1).getContext('2d');

  const glyphs = [];
  let pen = 0;
  for (const ch of chars) {
    const cls = classify(ch);
    if (cls === 'space') { pen += px * SPACE; continue; }
    const k = CLASSES[cls];
    const font = `${px * k.size}px "${k.family}"`;
    m.font = font;
    const t = m.measureText(ch);
    const g = {
      ch, k, font, adv: t.width, A: k.strength * u,
      rot: ((rand() * 2 - 1) * k.rot * Math.PI) / 180,
      sh: (rand() * 2 - 1) * k.shear,
    };
    rand(); // 예전 세로 흔들림(지금은 없음) 자리. 같은 입력에서 같은 그림이 나오도록 난수 순서를 지킨다
    const e = extents(t, g.adv, g.rot, g.sh);
    // 위아래 wave 여백(1.1·A)과 가장자리 1px을 뺀 높이를 변형된 글자 상자가 넘을 때만 줄이고,
    // 넘지 않으면 크기는 그대로 두고 그 범위 안으로 세로 위치만 옮긴다
    const top = 1 + 1.1 * g.A, bottom = H - 1 - 1.1 * g.A;
    g.f = Math.min(1, (bottom - top) / (e.ymax - e.ymin));
    g.by = Math.min(Math.max(base, top - e.ymin * g.f), bottom - e.ymax * g.f);
    const half = (g.adv * g.f) / 2;
    if (glyphs.length) pen += px * GAP;
    g.cx = pen + Math.max(-e.xmin * g.f, half);
    pen = g.cx + Math.max(e.xmax * g.f, half);
    glyphs.push(g);
  }

  // 양쪽 여백: ceil(s)px + 양 끝 글자의 0.7·A (wave가 밀어낸 잉크가 잘리지 않게)
  const left = pad + 0.7 * glyphs[0].A, right = pad + 0.7 * glyphs[glyphs.length - 1].A;
  for (const g of glyphs) g.cx += left;
  const W = Math.ceil(left + pen + right);

  // wave 방식과 왜곡 강도가 같은 글자끼리 한 레이어
  const layers = new Map();
  for (const g of glyphs) {
    const key = `${g.k.wave}:${g.k.strength}`;
    if (!layers.has(key)) layers.set(key, { wave: g.k.wave, A: g.A, glyphs: [] });
    layers.get(key).glyphs.push(g);
  }
  return { W, H, base, u, px, color: style.color, glyphs, layers: [...layers.values()] };
}

// 레이어별로 그려 투명 캔버스 하나에 합성한다
function drawPng(plan) {
  const { W, H, u, px, color } = plan;
  const canvas = new OffscreenCanvas(W, H);
  const out = canvas.getContext('2d', { willReadFrequently: true });
  for (const layer of plan.layers) {
    const lc = new OffscreenCanvas(W, H);
    const x = lc.getContext('2d', { willReadFrequently: true });
    x.fillStyle = color;
    if (layer.wave === 'post') {
      for (const g of layer.glyphs) {
        x.save();
        x.translate(g.cx, g.by);
        x.rotate(g.rot);
        x.transform(1, 0, g.sh, 1, 0, 0);
        x.scale(g.f, g.f);
        x.font = g.font;
        x.fillText(g.ch, -g.adv / 2, 0);
        x.restore();
      }
      pixelWave(x, W, H, layer.A, u, color);
    } else {
      const inv = layer.A ? makeInvWarp(layer.A, u) : null;
      for (const g of layer.glyphs) {
        const path = outlines[g.k.file].getPath(g.ch, -g.adv / 2, 0, px * g.k.size);
        tracePath(x, path.commands, glyphXf(g), inv);
        x.fill();
      }
    }
    out.drawImage(lc, 0, 0);
  }
  return { canvas, data: out.getImageData(0, 0, W, H).data };
}

// 글자별 변환 (fillText 레이어의 translate → rotate → 기울임 → scale과 같은 순서)
function glyphXf(g) {
  const c = Math.cos(g.rot), s = Math.sin(g.rot);
  return (x, y) => {
    x *= g.f; y *= g.f;
    x += g.sh * y;
    return [g.cx + x * c - y * s, g.by + x * s + y * c];
  };
}

// ---------- 사인파 식 (설계서 3.3.4 wave, obf_core.wave와 같은 식) ----------
// 이동량 d(x, y) = (0.7·A·sin(y/(4u)), 1.1·A·sin(x/(5u))). 결과 픽셀 q는 원본의 q + d(q)를 가져온다

// 후처리 wave: 다 그린 픽셀을 옮긴다 (쌍선형 보간, 범위 밖은 가장자리 값)
// 알파만 보간하고 색은 본문 글자색으로 채운다 (색까지 보간하면 투명 픽셀의 색이 섞여 가장자리가 어두워진다)
function pixelWave(ctx, W, H, A, u, color) {
  if (!A) return;
  const src = ctx.getImageData(0, 0, W, H).data;
  const g = new Float32Array(W * H);
  for (let i = 0; i < g.length; i++) g[i] = src[i * 4 + 3];
  const [r, gr, b] = rgbOf(color);
  // 세로 이동은 x에만, 가로 이동은 y에만 달려 있어서 미리 계산해 둔다
  const dyOfX = new Float32Array(W), dxOfY = new Float32Array(H);
  for (let i = 0; i < W; i++) dyOfX[i] = Math.sin(i / (5 * u)) * A * 1.1;
  for (let i = 0; i < H; i++) dxOfY[i] = Math.sin(i / (4 * u)) * A * 0.7;
  const out = ctx.createImageData(W, H), d = out.data;
  const xm = W - 1, ym = H - 1;
  for (let y = 0, k = 0; y < H; y++) {
    for (let x = 0; x < W; x++, k += 4) {
      let sx = x + dxOfY[y], sy = y + dyOfX[x];
      sx = sx < 0 ? 0 : sx > xm ? xm : sx;
      sy = sy < 0 ? 0 : sy > ym ? ym : sy;
      const x0 = sx | 0, y0 = sy | 0;
      const x1 = x0 < xm ? x0 + 1 : x0, y1 = y0 < ym ? y0 + 1 : y0;
      const fx = sx - x0, fy = sy - y0, r0 = y0 * W, r1 = y1 * W;
      d[k] = r; d[k + 1] = gr; d[k + 2] = b;
      d[k + 3] = (g[r0 + x0] * (1 - fx) + g[r0 + x1] * fx) * (1 - fy)
               + (g[r1 + x0] * (1 - fx) + g[r1 + x1] * fx) * fy;
    }
  }
  ctx.putImageData(out, 0, 0);
}

// CSS 색 문자열 → [r, g, b]
function rgbOf(color) {
  const c = new OffscreenCanvas(1, 1).getContext('2d', { willReadFrequently: true });
  c.fillStyle = color;
  c.fillRect(0, 0, 1, 1);
  return c.getImageData(0, 0, 1, 1).data;
}

// 그리는 단계 wave: 점 p를 받아 q + d(q) = p를 만족하는 q를 뉴턴법으로 구한다 (보통 3~4번이면 수렴).
// 픽셀 (i, j)의 중심은 연속 좌표 (j + 0.5, i + 0.5)라서 0.5를 빼고 계산한다.
function makeInvWarp(amp, u) {
  const A = 0.7 * amp, B = 1.1 * amp, ky = 1 / (4 * u), kx = 1 / (5 * u);
  return (px, py) => {
    let qx = px - A * Math.sin((py - 0.5) * ky);
    let qy = py - B * Math.sin((px - 0.5) * kx);
    for (let i = 0; i < 10; i++) {
      const ay = (qy - 0.5) * ky, ax = (qx - 0.5) * kx;
      const fx = qx + A * Math.sin(ay) - px, fy = qy + B * Math.sin(ax) - py;
      const j12 = A * ky * Math.cos(ay), j21 = B * kx * Math.cos(ax);
      const det = 1 - j12 * j21;
      const ex = (fx - j12 * fy) / det, ey = (fy - j21 * fx) / det;
      qx -= ex; qy -= ey;
      if (Math.abs(ex) + Math.abs(ey) < 1e-3) break;
    }
    return [qx, qy];
  };
}

// 윤곽선(opentype.js 경로 명령)을 캔버스 경로로 옮긴다. 점마다 xf(글자별 변환)를 먼저 적용해 캔버스 좌표를 얻고 inv로 옮긴다.
// inv가 있으면 직선·곡선을 캔버스 좌표에서 1px 이하 조각으로 쪼갠다 (사인파로 휘면 직선도 곡선이 되기 때문).
// 글자별 변환은 아핀이라 제어점에 먼저 적용해도 같은 곡선이 된다
function tracePath(ctx, cmds, xf, inv) {
  let cx = 0, cy = 0, sx = 0, sy = 0;
  const pt = (x, y, move) => {
    if (inv) [x, y] = inv(x, y);
    if (move) ctx.moveTo(x, y); else ctx.lineTo(x, y);
  };
  const pieces = (len) => Math.max(1, Math.ceil(len));
  const lineTo = (x, y) => {
    const k = inv ? pieces(Math.hypot(x - cx, y - cy)) : 1;
    for (let i = 1; i <= k; i++) pt(cx + (x - cx) * i / k, cy + (y - cy) * i / k);
  };
  ctx.beginPath();
  for (const c of cmds) {
    const [x, y] = c.type === 'Z' ? [sx, sy] : xf(c.x, c.y);
    if (c.type === 'M') {
      pt(x, y, true);
      cx = sx = x; cy = sy = y;
    } else if (c.type === 'L') {
      lineTo(x, y);
      cx = x; cy = y;
    } else if (c.type === 'Q') {
      const [x1, y1] = xf(c.x1, c.y1);
      if (!inv) ctx.quadraticCurveTo(x1, y1, x, y);
      else {
        const k = pieces(Math.hypot(x1 - cx, y1 - cy) + Math.hypot(x - x1, y - y1));
        for (let i = 1; i <= k; i++) {
          const t = i / k, s = 1 - t;
          pt(s * s * cx + 2 * s * t * x1 + t * t * x, s * s * cy + 2 * s * t * y1 + t * t * y);
        }
      }
      cx = x; cy = y;
    } else if (c.type === 'C') {
      const [x1, y1] = xf(c.x1, c.y1), [x2, y2] = xf(c.x2, c.y2);
      if (!inv) ctx.bezierCurveTo(x1, y1, x2, y2, x, y);
      else {
        const k = pieces(Math.hypot(x1 - cx, y1 - cy) + Math.hypot(x2 - x1, y2 - y1) + Math.hypot(x - x2, y - y2));
        for (let i = 1; i <= k; i++) {
          const t = i / k, s = 1 - t;
          pt(s * s * s * cx + 3 * s * s * t * x1 + 3 * s * t * t * x2 + t * t * t * x,
             s * s * s * cy + 3 * s * s * t * y1 + 3 * s * t * t * y2 + t * t * t * y);
        }
      }
      cx = x; cy = y;
    } else if (c.type === 'Z') {
      if (inv && (cx !== sx || cy !== sy)) lineTo(sx, sy);
      ctx.closePath();
      cx = sx; cy = sy;
    }
  }
}

async function alphaPrint(rgba) {
  const a = new Uint8Array(rgba.length / 4);
  for (let i = 0; i < a.length; i++) a[i] = rgba[i * 4 + 3];
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', a));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

// 그리기 1~7단계 (설계서 3.3.2)
async function render({ text, style, scale: s }) {
  if (!text || text.length > 64 || /[\u0000-\u001f]/.test(text)) throw new Error('invalid_text');
  const chars = [...text];
  for (const ch of chars) {
    const cls = classify(ch);
    if (cls !== 'space' && !coverage[CLASSES[cls].file].has(ch.codePointAt(0))) throw new Error('unsupported_char');
  }
  if (chars.every((ch) => classify(ch) === 'space')) throw new Error('self_check_failed'); // 칠할 글자가 없음

  const plan = planGlyphs(chars, style, s, await seedFrom(text, style.fontSize, s));
  const { canvas, data } = drawPng(plan);
  let ink = false;
  for (let i = 3; i < data.length; i += 4) if (data[i]) { ink = true; break; }
  if (!ink) throw new Error('self_check_failed');

  const { W, H, base } = plan;
  return {
    ok: true,
    png: await canvas.convertToBlob({ type: 'image/png' }),
    width: W,
    height: H,
    displayWidth: W / s,
    displayHeight: H / s,
    baselineDepth: (H - base) / s,
    scale: s,
    fonts: [...new Set(plan.glyphs.map((g) => g.k.name))],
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
