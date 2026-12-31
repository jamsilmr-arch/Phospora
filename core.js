/* Phospora core logic: analysis, composition candidates, scoring, color pipeline.
   Pure functions only — loadable in browser (window.PhosporaCore) and Node (module.exports). */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.PhosporaCore = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;

  /* ---------------- Analysis ---------------- */
  function isSkin(r, g, b) {
    // YCbCr skin rule (classic heuristic)
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    return r > 60 && r - g > 16 && g - b > 6 && cb >= 77 && cb <= 127 && cr >= 133 && cr <= 173;
  }
  function skinMaskValue(r, g, b) {
    if (!isSkin(r, g, b)) return 0;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    return clamp(1 - Math.abs(cr - 153) / 40, 0.25, 1); // soft value for feathering
  }

  // rgba: Uint8ClampedArray, w/h of analysis thumbnail. Coordinates normalized 0..1.
  function analyze(rgba, w, h) {
    const n = w * h;
    const lum = new Float32Array(n), sal = new Float32Array(n), skin = new Float32Array(n);
    let sumL = 0, sumR = 0, sumG = 0, sumB = 0, skinCount = 0;
    let clipHigh = 0, clipLow = 0, satSum = 0;
    let bgR = 0, bgG = 0, bgB = 0, bgCount = 0, skR = 0, skG = 0, skB = 0;
    let skyCount = 0, greenCount = 0, brightCount = 0, brightX = 0, brightY = 0;
    const hist = new Float32Array(256);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, p = i * 4;
      const r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
      const L = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      lum[i] = L; hist[Math.round(L)]++;
      sumL += L; sumR += r; sumG += g; sumB += b;
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      const sat = mx === 0 ? 0 : (mx - mn) / mx;
      satSum += sat;
      if (L >= 250) clipHigh++;
      if (L <= 5) clipLow++;
      if (isSkin(r, g, b)) { skin[i] = 1; skinCount++; skR += r; skG += g; skB += b; }
      else { bgR += r; bgG += g; bgB += b; bgCount++; }
      if (y < h * 0.45 && b > r + 18 && b >= g && L > 90) skyCount++;
      if (g > r + 12 && g > b + 6 && L > 40) greenCount++;
      if (L > 200 && r > b + 70) { brightCount++; brightX += x / w; brightY += y / h; }
      sal[i] = sat * 0.9;
    }
    // gradient saliency
    let salSum = 0, cx = 0, cy = 0;
    const rowEdge = new Float32Array(h);
    let vertEdge = 0, horizEdge = 0, tiltNum = 0, tiltDen = 0;
    const vertCols = new Uint8Array(w);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = lum[i + 1] - lum[i - 1], gy = lum[i + w] - lum[i - w];
      const mag = Math.hypot(gx, gy) / 255;
      sal[i] += mag * 1.6;
      rowEdge[y] += Math.abs(gy) / 255;
      if (Math.abs(gx) > 28 && Math.abs(gx) > Math.abs(gy) * 2.2) { vertEdge++; vertCols[x] = 1; }
      if (Math.abs(gy) > 28 && Math.abs(gy) > Math.abs(gx) * 2.2) {
        horizEdge++;
        const ang = Math.atan2(gx, Math.abs(gy)); // deviation of a near-horizontal edge
        tiltNum += ang * Math.abs(gy); tiltDen += Math.abs(gy);
      }
    }
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, s = sal[i] + skin[i] * 1.4;
      salSum += s; cx += s * (x / w); cy += s * (y / h);
    }
    cx = salSum ? cx / salSum : 0.5; cy = salSum ? cy / salSum : 0.5;
    let varX = 0, varY = 0, massL = 0, massR = 0, massT = 0, massB = 0;
    // subject bbox: cells above saliency threshold (90th percentile approx via mean+sd)
    let mean = salSum / n, sd = 0;
    for (let i = 0; i < n; i++) sd += (sal[i] + skin[i] * 1.4 - mean) ** 2;
    sd = Math.sqrt(sd / n);
    const thr = mean + sd * 0.9;
    let bx0 = 1, by0 = 1, bx1 = 0, by1 = 0, above = 0;
    let skx0 = 1, sky0 = 1, skx1 = 0, sky1 = 0, skcx = 0, skcy = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x, s = sal[i] + skin[i] * 1.4, nx = x / w, ny = y / h;
      varX += s * (nx - cx) ** 2; varY += s * (ny - cy) ** 2;
      if (nx < 0.5) massL += s; else massR += s;
      if (ny < 0.5) massT += s; else massB += s;
      if (s > thr) { above++; bx0 = Math.min(bx0, nx); bx1 = Math.max(bx1, nx); by0 = Math.min(by0, ny); by1 = Math.max(by1, ny); }
      if (skin[i]) { skx0 = Math.min(skx0, nx); skx1 = Math.max(skx1, nx); sky0 = Math.min(sky0, ny); sky1 = Math.max(sky1, ny); skcx += nx; skcy += ny; }
    }
    if (!above) { bx0 = 0.3; by0 = 0.3; bx1 = 0.7; by1 = 0.7; }
    const skinRatio = skinCount / n;
    const hasFace = skinRatio > 0.012 && skinCount > 12;
    const skinBox = hasFace ? { x0: skx0, y0: sky0, x1: skx1, y1: sky1 } : null;
    const skinCenter = hasFace ? { x: skcx / skinCount, y: skcy / skinCount } : null;
    // subject: skin cluster expanded when face-like, else saliency bbox
    let subject;
    if (hasFace) {
      const sw = Math.max(0.12, (skx1 - skx0) * 2.4), sh = Math.max(0.2, (sky1 - sky0) * 3.2);
      const scx = skinCenter.x, scy = clamp(skinCenter.y + sh * 0.18, 0, 1);
      subject = { x0: clamp(scx - sw / 2, 0, 1), y0: clamp(scy - sh / 2, 0, 1), x1: clamp(scx + sw / 2, 0, 1), y1: clamp(scy + sh / 2, 0, 1), cx: scx, cy: scy };
    } else {
      subject = { x0: bx0, y0: by0, x1: bx1, y1: by1, cx, cy };
    }
    // horizon: strongest horizontal-edge row in middle band
    let horizonY = null, bestRow = 0;
    for (let y = Math.floor(h * 0.18); y < h * 0.85; y++) if (rowEdge[y] > bestRow) { bestRow = rowEdge[y]; horizonY = y / h; }
    const horizonStrength = clamp(bestRow / (w * 0.35), 0, 1);
    if (horizonStrength < 0.12) horizonY = null;
    const tiltDeg = tiltDen ? clamp((tiltNum / tiltDen) * 180 / Math.PI, -12, 12) : 0;
    const vertRatio = vertEdge / Math.max(1, vertEdge + horizEdge);
    const vertBlocks = new Uint8Array(10);
    for (let x = 0; x < w; x++) if (vertCols[x]) vertBlocks[Math.min(9, Math.floor(x / w * 10))] = 1;
    const vertSpread = vertBlocks.reduce((a, b) => a + b, 0) / 10;
    const centerMass = (() => { let c = 0, t = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const s = sal[y * w + x]; t += s; if (x > w * 0.27 && x < w * 0.73 && y > h * 0.27 && y < h * 0.73) c += s; } return t ? c / t : 0; })();
    // scene scores (heuristic, disclosed coefficients)
    const sceneScores = {
      portrait: clamp(skinRatio * 11, 0, 1) * (hasFace ? 1 : 0.4),
      landscape: clamp(skyCount / n * 1.7 + greenCount / n * 1.4 + horizonStrength * 0.45, 0, 1) * clamp(1.2 - vertSpread, 0.35, 1),
      food: clamp(centerMass * 1.45 - skinRatio * 2 - vertRatio * 0.25, 0, 1) * (hasFace ? 0.3 : 1),
      architecture: clamp(vertRatio * 1.7 - 0.5, 0, 1) * clamp(vertSpread * 1.4, 0.15, 1) * (hasFace ? 0.35 : 1),
    };
    const ranked = Object.entries(sceneScores).sort((a, b) => b[1] - a[1]);
    let mainScene = 'etc', auxScenes = [], confidence = ranked[0][1];
    if (ranked[0][1] >= 0.34) {
      mainScene = ranked[0][0];
      auxScenes = ranked.slice(1).filter(([, v]) => v >= 0.34 && v >= ranked[0][1] * 0.55).map(([k]) => k);
    }
    // exposure / white balance stats
    let acc = 0, p5 = 0, p50 = 128, p95 = 255, p99 = 255;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= n * 0.05 && !p5) p5 = i; if (acc >= n * 0.5 && p50 === 128) p50 = i; if (acc >= n * 0.95 && p95 === 255) p95 = i; if (acc >= n * 0.99) { p99 = i; break; } }
    const histBins = new Array(32).fill(0);
    for (let i = 0; i < 256; i++) histBins[Math.min(31, i >> 3)] += hist[i];
    const histMax = Math.max(1, ...histBins);
    const histogram = { bins: histBins.map(v => v / histMax), clipHigh: clipHigh / n, clipLow: clipLow / n };
    const meanL = sumL / n, meanR = sumR / n, meanG = sumG / n, meanB = sumB / n;
    const gray = (meanR + meanG + meanB) / 3 || 1;
    return {
      w, h, subject, skinBox, skinCenter, hasFace, skinRatio,
      saliencyCenter: { x: cx, y: cy },
      spreadX: salSum ? Math.sqrt(varX / salSum) : 0.25,
      spreadY: salSum ? Math.sqrt(varY / salSum) : 0.25,
      massBalance: { lr: salSum ? (massR - massL) / salSum : 0, tb: salSum ? (massB - massT) / salSum : 0 },
      horizonY, horizonStrength, tiltDeg, vertRatio, centerMass,
      sceneScores, mainScene, auxScenes, sceneConfidence: confidence,
      gazeDir: hasFace ? Math.sign(cx - skinCenter.x) || 1 : 0,
      light: brightCount > n * 0.0006 ? { x: brightX / brightCount, y: brightY / brightCount, strength: clamp(brightCount / n * 60, 0.15, 1) } : null,
      histogram,
      bgColor: bgCount ? { r: bgR / bgCount, g: bgG / bgCount, b: bgB / bgCount } : null,
      skinColor: skinCount ? { r: skR / skinCount, g: skG / skinCount, b: skB / skinCount } : null,
      exposure: { meanL, meanR, meanG, meanB, meanSat: satSum / n, warmth: meanR - meanB, p5, p50, p95, p99, clipHigh: clipHigh / n, clipLow: clipLow / n, wbGain: { r: clamp(gray / Math.max(1, meanR), 0.72, 1.38), g: clamp(gray / Math.max(1, meanG), 0.72, 1.38), b: clamp(gray / Math.max(1, meanB), 0.72, 1.38) } },
      sal, skin,
    };
  }

  /* ---------------- Composition candidates ---------------- */
  const COMPOSITIONS = [
    { id: 'thirds', name: '삼분할' },
    { id: 'golden', name: '황금비' },
    { id: 'center', name: '중앙·대칭' },
    { id: 'diagonal', name: '대각선' },
    { id: 'negative', name: '여백' },
    { id: 'closeup', name: '클로즈업' },
    { id: 'closeupContext', name: '맥락 클로즈업' },
    { id: 'horizon', name: '수평선 강조' },
    { id: 'gaze', name: '시선 방향 여백' },
  ];
  const RATIOS = [
    { id: 'original', label: '원본', value: null },
    { id: '1:1', label: '1:1', value: 1 },
    { id: '4:5', label: '4:5', value: 0.8 },
    { id: '3:4', label: '3:4', value: 0.75 },
    { id: '16:9', label: '16:9', value: 16 / 9 },
    { id: '1.85:1', label: '1.85:1', value: 1.85, intent: '인물·세로 공간·중앙 구도', movie: true },
    { id: '2.39:1', label: '2.39:1', value: 2.39, intent: '풍경·양끝 구도·대각선', movie: true },
  ];
  // scene adjustment table (points, before ±10 clamp). Disclosed in report.
  const SCENE_ADJ = {
    portrait: { center: 4, closeup: 6, closeupContext: 5, gaze: 7, thirds: 3, negative: -3, horizon: -6, diagonal: -2, golden: 2 },
    landscape: { horizon: 8, negative: 5, thirds: 4, diagonal: 3, golden: 3, closeup: -7, closeupContext: -5, center: -2, gaze: -4 },
    food: { center: 7, diagonal: 5, closeup: 5, closeupContext: 3, thirds: 2, negative: -2, horizon: -8, gaze: -6, golden: 2 },
    architecture: { diagonal: 6, center: 4, thirds: 3, horizon: 2, negative: 2, closeup: -4, closeupContext: -2, gaze: -6, golden: 2 },
    etc: {},
  };
  function sceneAdjustment(type, mainScene, auxScenes) {
    let adj = (SCENE_ADJ[mainScene] || {})[type] || 0;
    for (const a of auxScenes || []) adj += ((SCENE_ADJ[a] || {})[type] || 0) * 0.5;
    return clamp(adj, -10, 10);
  }
  function ratioFitBonus(type, ratioId) {
    if (ratioId === '1.85:1') return { center: 4, closeup: 4, closeupContext: 3, gaze: 2, thirds: 1 }[type] || 0;
    if (ratioId === '2.39:1') return { diagonal: 4, negative: 4, horizon: 4, thirds: 1 }[type] || 0;
    if (ratioId === '4:5' || ratioId === '3:4') return { center: 2, closeup: 2, closeupContext: 2 }[type] || 0;
    return 0;
  }
  function targetFor(type, a) {
    const left = a.subject.cx > 0.5;
    switch (type) {
      case 'thirds': return { x: left ? 2 / 3 : 1 / 3, y: a.subject.cy > 0.5 ? 2 / 3 : 1 / 3, scale: 0.86 };
      case 'golden': return { x: left ? 0.618 : 0.382, y: a.subject.cy > 0.5 ? 0.618 : 0.382, scale: 0.86 };
      case 'center': return { x: 0.5, y: 0.48, scale: 0.8 };
      case 'diagonal': return { x: left ? 0.7 : 0.3, y: a.subject.cy > 0.5 ? 0.68 : 0.32, scale: 0.9 };
      case 'negative': return { x: left ? 0.72 : 0.28, y: 0.62, scale: 1.0 };
      case 'closeup': return { x: 0.5, y: 0.45, scale: 0.4 };
      case 'closeupContext': return { x: 0.5, y: 0.46, scale: 0.64 };
      case 'horizon': return { x: a.subject.cx, y: 0.5, scale: 0.95 };
      case 'gaze': return { x: a.gazeDir > 0 ? 0.3 : 0.7, y: 0.45, scale: 0.85 };
      default: return { x: 0.5, y: 0.5, scale: 0.85 };
    }
  }
  function fitCrop(imgAspect, ratio, scale) {
    // max crop of given aspect inside unit image, scaled; returns w,h in normalized units
    let cw, ch;
    if (ratio >= imgAspect) { cw = 1; ch = imgAspect / ratio; } else { ch = 1; cw = ratio / imgAspect; }
    return { w: cw * scale, h: ch * scale };
  }
  function scoreCrop(crop, type, a, ratioId, mainScene, auxScenes, opts) {
    opts = opts || {};
    const s = a.subject;
    const scx = (s.cx - crop.x) / crop.w, scy = (s.cy - crop.y) / crop.h;
    const t = targetFor(type, a);
    const dist = Math.hypot(scx - t.x, scy - t.y);
    // cut penalty: subject bbox outside crop
    const cutX = Math.max(0, crop.x - s.x0) + Math.max(0, s.x1 - (crop.x + crop.w));
    const cutY = Math.max(0, crop.y - s.y0) + Math.max(0, s.y1 - (crop.y + crop.h));
    const faceCut = a.skinBox ? (crop.x > a.skinBox.x0 + 0.01 || crop.y > a.skinBox.y0 + 0.01 || crop.x + crop.w < a.skinBox.x1 - 0.01 || crop.y + crop.h < a.skinBox.y1 - 0.01) : false;
    const posScore = clamp(30 * (1 - dist / 0.75) - (cutX + cutY) * 55, 0, 30);
    // rule fit
    let rule = 12;
    const subjFrac = ((s.x1 - s.x0) * (s.y1 - s.y0)) / Math.max(0.001, crop.w * crop.h);
    if (type === 'center') rule = 25 * clamp(1 - Math.abs(scx - 0.5) * 2.4 - Math.abs(a.massBalance.lr) * 0.5, 0, 1);
    else if (type === 'negative') rule = 25 * clamp((0.34 - subjFrac) / 0.3, 0, 1) * clamp(crop.w * crop.h, 0.35, 1);
    else if (type === 'closeup') {
      // bold crop: reward subject share; portrait keeps a mild context floor penalty only at extremes
      rule = 25 * clamp(subjFrac / 0.5, 0, 1);
      if (mainScene === 'portrait' && subjFrac > 0.8) rule -= (subjFrac - 0.8) * 18;
    }
    else if (type === 'closeupContext') {
      // context floor: background share at least ~45% of frame is ideal; too tight is penalized
      const ideal = clamp(1 - Math.abs(subjFrac - 0.38) / 0.34, 0, 1);
      rule = 25 * ideal;
      if (subjFrac > 0.62) rule -= (subjFrac - 0.62) * 22;
    }
    else if (type === 'horizon') {
      if (a.horizonY != null) {
        const hy = (a.horizonY - crop.y) / crop.h;
        rule = 25 * clamp(1 - Math.min(Math.abs(hy - 1 / 3), Math.abs(hy - 2 / 3)) * 3.2, 0, 1) * (0.45 + a.horizonStrength * 0.55);
      } else rule = 6;
    } else if (type === 'diagonal') rule = 25 * clamp(0.35 + Math.abs(scx - 0.5) + Math.abs(scy - 0.5) * 0.8 + a.vertRatio * 0.25, 0, 1);
    else if (type === 'gaze') rule = 25 * clamp((a.gazeDir > 0 ? (1 - scx) : scx) * 1.25, 0, 1);
    else rule = 25 * clamp(1 - dist / 0.6, 0, 1); // thirds / golden
    rule = clamp(rule + ratioFitBonus(type, ratioId), 0, 25);
    // balance: saliency mass inside crop, left/right + top/bottom
    let mL = 0, mR = 0, mT = 0, mB = 0, edge = 0, tot = 0;
    const aw = a.w, ah = a.h, band = 0.045;
    for (let y = 0; y < ah; y += 2) for (let x = 0; x < aw; x += 2) {
      const nx = x / aw, ny = y / ah;
      if (nx < crop.x || nx > crop.x + crop.w || ny < crop.y || ny > crop.y + crop.h) continue;
      const v = a.sal[y * aw + x] + a.skin[y * aw + x] * 1.4;
      tot += v;
      if (nx < crop.x + crop.w / 2) mL += v; else mR += v;
      if (ny < crop.y + crop.h / 2) mT += v; else mB += v;
      if (nx - crop.x < band || crop.x + crop.w - nx < band || ny - crop.y < band || crop.y + crop.h - ny < band) edge += v;
    }
    const bal = tot ? 1 - (Math.abs(mL - mR) + Math.abs(mT - mB)) / (2 * tot) : 0.5;
    const balanceScore = clamp(15 * (type === 'negative' || type === 'gaze' ? 0.55 + bal * 0.45 : bal), 0, 15);
    const horizonScore = clamp(10 - Math.abs(a.tiltDeg) * (opts.horizonFix ? 0.12 : 0.85), 2, 10);
    const resScore = clamp(10 * Math.pow(crop.w * crop.h, 0.55) * (opts.rotationShrink || 1), 0, 10);
    const edgeScore = clamp(10 * (1 - (tot ? edge / tot : 0) * 2.6) - (faceCut ? 6 : 0), 0, 10);
    const adj = sceneAdjustment(type, mainScene, auxScenes);
    const total = clamp((posScore + rule + balanceScore + horizonScore + resScore + edgeScore + adj) * 0.95, 0, 98);
    return {
      total: Math.round(total * 10) / 10, faceCut,
      parts: { pos: posScore, rule, balance: balanceScore, horizon: horizonScore, resolution: resScore, edge: edgeScore, sceneAdj: adj },
      subjFrac, dist,
    };
  }
  function generateCandidates(a, imgAspect, ratioId, mainScene, auxScenes, opts) {
    opts = opts || {};
    const ratioDef = RATIOS.find(r => r.id === ratioId) || RATIOS[0];
    const ratio = ratioDef.value || imgAspect;
    const types = COMPOSITIONS.filter(c => c.id !== 'gaze' || a.hasFace);
    const out = [];
    for (const c of types) {
      const t = targetFor(c.id, a);
      let best = null;
      const SCALES = { thirds: [0.92, 0.84, 0.74, 0.64], golden: [0.92, 0.84, 0.74, 0.64], center: [0.84, 0.74, 0.64, 0.54], diagonal: [0.95, 0.86, 0.76, 0.66], negative: [1, 0.95, 0.9], closeup: [0.58, 0.48, 0.4, 0.33, 0.27], closeupContext: [0.74, 0.66, 0.58, 0.5], horizon: [1, 0.94, 0.88, 0.8], gaze: [0.9, 0.8, 0.7] };
      for (const scale of SCALES[c.id] || [0.9, 0.8, 0.7]) {
        const { w, h } = fitCrop(imgAspect, ratio, scale);
        if (w < 0.03 || h < 0.03) continue;
        // anchor subject at target, then local search offsets
        const baseX = clamp(a.subject.cx - t.x * w, 0, 1 - w);
        const baseY = clamp(a.subject.cy - t.y * h, 0, 1 - h);
        for (const dx of [-0.09, -0.045, 0, 0.045, 0.09]) for (const dy of [-0.09, -0.045, 0, 0.045, 0.09]) {
          const crop = { x: clamp(baseX + dx, 0, 1 - w), y: clamp(baseY + dy, 0, 1 - h), w, h };
          const sc = scoreCrop(crop, c.id, a, ratioId, mainScene, auxScenes, opts);
          // scale preference per type nudges search toward intended framing
          const pref = -Math.abs(scale - t.scale) * 14;
          const val = sc.total + pref;
          if (!best || val > best.val) best = { val, crop, score: sc };
        }
      }
      if (!best) continue;
      const excluded = mainScene === 'portrait' && best.score.faceCut;
      out.push({
        id: c.id, name: c.name, crop: best.crop,
        score: Math.round(best.score.total), parts: best.score.parts,
        faceCut: best.score.faceCut, excluded,
        reason: buildReason(c.id, best.score, a, ratioId),
      });
    }
    out.sort((x, y) => (x.excluded === y.excluded ? y.score - x.score : x.excluded ? 1 : -1));
    return out;
  }
  function ratioReason(a, ratioId) {
    const subjH = a.subject.y1 - a.subject.y0, subjW = a.subject.x1 - a.subject.x0;
    if ((ratioId === '1.85:1' || ratioId === '4:5') && (subjH > subjW * 1.15 || a.hasFace))
      return '피사체가 세로로 커서 ' + ratioId + '에서 머리 위 공간이 확보됩니다.';
    if (ratioId === '2.39:1' && (a.spreadX > 0.21 || a.horizonStrength > 0.4))
      return '살리언시가 좌우로 펼쳐져 있어 2.39:1에서 배경 맥락이 살아납니다.';
    if (ratioId === '2.39:1' && subjH > subjW * 1.3)
      return '피사체가 세로로 커서 2.39:1에서는 위아래가 많이 잘립니다.';
    return null;
  }
  function recommendRatio(a) {
    const subjH = a.subject.y1 - a.subject.y0, subjW = a.subject.x1 - a.subject.x0;
    if (a.hasFace || subjH > subjW * 1.2) return { id: '1.85:1', reason: ratioReason(a, '1.85:1') };
    if (a.spreadX > 0.21 || a.horizonStrength > 0.4) return { id: '2.39:1', reason: ratioReason(a, '2.39:1') };
    return { id: 'original', reason: null };
  }
  function buildReason(type, sc, a, ratioId) {
    const bits = [];
    const name = (COMPOSITIONS.find(c => c.id === type) || {}).name || type;
    if (sc.parts.pos >= 24) bits.push('피사체 위치가 ' + name + ' 기준에 가깝습니다');
    if (a.hasFace && !sc.faceCut) bits.push('얼굴이 잘리지 않습니다');
    if (type === 'horizon' && a.horizonY != null && sc.parts.rule >= 16) bits.push('수평선이 1/3 지점에 놓입니다');
    if (sc.parts.balance >= 11) bits.push('여백 균형이 좋습니다');
    if (sc.parts.resolution >= 8.5) bits.push('해상도 손실이 적습니다');
    if (sc.faceCut) bits.push('얼굴이 경계에 걸려 주의가 필요합니다');
    if (!bits.length) bits.push(name + ' 구도 기준에 가장 가깝습니다');
    const rr = ratioReason(a, ratioId);
    if (rr) bits.push(rr.replace(/\.$/, ''));
    return bits.slice(0, 3).join(', ') + '.';
  }
  // inscribed crop shrink factor for rotation (deg) of a w x h crop
  function rotationShrink(w, h, deg) {
    const t = Math.abs(deg) * Math.PI / 180;
    if (t < 0.0001) return 1;
    const s = Math.min(w / (w * Math.cos(t) + h * Math.sin(t)), h / (w * Math.sin(t) + h * Math.cos(t)));
    return clamp(s, 0.3, 1);
  }

  /* ---------------- Color pipeline ---------------- */
  const PRESETS = {
    warm:      { label: '웜 시네마', exposureNorm: 0.75, wbNorm: 0.8, sCurve: 0.34, blackLift: 0.045, sat: 0.86, shadowTint: [0.95, 1.04, 0.98], midTint: [1.06, 0.99, 0.91], highTint: [0.98, 1.0, 1.06], vignette: 0.32, grain: 0.35, mono: 0 },
    teal:      { label: '틸 앤 오렌지', exposureNorm: 0.8, wbNorm: 0.85, sCurve: 0.52, blackLift: 0.02, sat: 0.92, shadowTint: [0.84, 1.06, 1.1], midTint: [1.09, 0.98, 0.86], highTint: [0.94, 1.0, 1.1], vignette: 0.42, grain: 0.3, mono: 0 },
    fade:      { label: '필름 페이드', exposureNorm: 0.7, wbNorm: 0.7, sCurve: 0.2, blackLift: 0.13, sat: 0.72, shadowTint: [0.98, 1.03, 1.0], midTint: [1.04, 1.0, 0.94], highTint: [0.99, 1.0, 1.04], vignette: 0.25, grain: 0.75, mono: 0 },
    dark:      { label: '다크 시네마', exposureNorm: 0.55, wbNorm: 0.8, sCurve: 0.58, blackLift: 0.015, sat: 0.8, shadowTint: [0.9, 1.03, 1.04], midTint: [1.04, 0.99, 0.93], highTint: [0.96, 1.0, 1.07], vignette: 0.62, grain: 0.45, mono: 0, exposureBias: -0.14 },
    mono:      { label: '흑백', exposureNorm: 0.75, wbNorm: 0, sCurve: 0.46, blackLift: 0.05, sat: 0, shadowTint: [1, 1, 1], highTint: [1, 1, 1], vignette: 0.4, grain: 0.55, mono: 1 },
    neutral:   { label: '중립 자동 보정', exposureNorm: 0.9, wbNorm: 0.95, sCurve: 0.12, blackLift: 0.01, sat: 1.03, shadowTint: [1, 1, 1], highTint: [1, 1, 1], vignette: 0, grain: 0, mono: 0 },
    original:  { label: '원본', exposureNorm: 0, wbNorm: 0, sCurve: 0, blackLift: 0, sat: 1, shadowTint: [1, 1, 1], highTint: [1, 1, 1], vignette: 0, grain: 0, mono: 0 },
  };
  const DETAIL_DEFAULTS = { exposure: 0, temperature: 0, contrast: 0, saturation: 0, highlights: 0, shadows: 0, vignette: 0, grain: 0, sharpness: 0, dehaze: 0, faceBrighten: 0, subjectEmphasis: 0, softness: 0, sky: 0, lightBoost: 0 };
  const PIPELINE_ORDER = ['dehaze', 'exposure-wb-normalize', 'black-lift', 's-curve-rolloff', 'highlight-shadow', 'saturation-skin-protect', 'split-tone-3way', 'hsl-capped', 'face-brighten', 'subject-emphasis', 'sky', 'light-boost', 'reference-match', 'vignette', 'anamorphic', 'grain'];
  const HSL_CAP = { sat: 35, light: 30 }; // banding guard, disclosed
  function isSky(r, g, b, ny) {
    return ny < 0.68 && b > r + 14 && b >= g - 6 && (0.2126 * r + 0.7152 * g + 0.0722 * b) > 70;
  }
  function skyMaskValue(r, g, b, ny) {
    if (!isSky(r, g, b, ny)) return 0;
    return clamp((b - r - 14) / 60, 0.25, 1) * clamp(1 - Math.max(0, ny - 0.5) / 0.3, 0.3, 1);
  }
  // scene temperature offset (Gilsu rule 6): daylight warm, sunset keeps color
  function sceneTempOffset(a, scene) {
    if (!a || !a.exposure) return 0;
    const warm = a.exposure.warmth || 0;
    if (warm > 34) return 0.1;            // sunset-like: push warmth further
    if (scene === 'landscape') return 0.06;
    if (scene === 'food') return 0.05;
    if (scene === 'architecture') return -0.02;
    return 0.02;
  }
  // preset recommendation (Gilsu feature 5). Thresholds disclosed in report.
  function recommendPreset(a, scene) {
    if (!a || !a.exposure) return { id: 'warm', reason: '기본 추천' };
    const e = a.exposure;
    if (e.meanL < 62) return { id: 'dark', reason: '어두운 장면이라 다크 시네마가 어울립니다' };
    if (e.warmth > 34 && e.meanL >= 62) return { id: 'warm', reason: '노을빛이 강해 웜 시네마가 색을 살립니다' };
    if (e.meanSat < 0.13 && e.meanL > 90) return { id: 'fade', reason: '채도가 낮고 뿌연 날이라 필름 페이드가 어울립니다' };
    if (scene === 'architecture' || (e.warmth < -18 && e.meanL < 120)) return { id: 'teal', reason: '도시·차가운 빛이라 틸 앤 오렌지가 어울립니다' };
    if (scene === 'portrait' || scene === 'food' || scene === 'landscape') return { id: 'warm', reason: '일상·인물·풍경 전반에 무난한 웜 시네마입니다' };
    return { id: 'neutral', reason: '장면이 뚜렷하지 않아 중립 자동 보정을 권합니다' };
  }
  function analyzeReference(rgba, w, h) {
    const a = analyze(rgba, w, h);
    return { meanR: a.exposure.meanR, meanG: a.exposure.meanG, meanB: a.exposure.meanB,
      meanL: a.exposure.meanL, meanSat: a.exposure.meanSat, p5: a.exposure.p5, p50: a.exposure.p50, p95: a.exposure.p95 };
  }
  function hashNoise(x, y) {
    let n = (x * 374761393 + y * 668265263) | 0;
    n = (n ^ (n >> 13)) | 0; n = Math.imul(n, 1274126177);
    return ((n ^ (n >> 16)) >>> 0) / 4294967295 - 0.5;
  }
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2;
    if (mx === mn) return [0, 0, l];
    const d = mx - mn, s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
    let h;
    if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0));
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return [h * 60, s, l];
  }
  function hslToRgb(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    if (s === 0) { const v = l * 255; return [v, v, v]; }
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const f = t => { t = ((t % 1) + 1) % 1; if (t < 1 / 6) return p + (q - p) * 6 * t; if (t < 1 / 2) return q; if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6; return p; };
    return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
  }
  const HUE_SECTORS = [ // center hue deg
    { id: 'red', label: '빨강', hue: 0 }, { id: 'orange', label: '주황', hue: 32 },
    { id: 'yellow', label: '노랑', hue: 58 }, { id: 'green', label: '초록', hue: 125 },
    { id: 'blue', label: '파랑', hue: 215 }, { id: 'purple', label: '보라', hue: 275 },
  ];
  // params: {preset, intensity(0..100), detail:{...-50..50}, hsl:{sectorId:{sat,light}}, exposureStats, light:{x,y,strength}|null, anamorphic:bool}
  // Processes in place. globalX/globalY = offset of this strip in full output; fullW/fullH = full output size.
  function applyColor(data, w, h, params, globalX, globalY, fullW, fullH) {
    const P = PRESETS[params.preset] || PRESETS.warm;
    const t = clamp((params.intensity == null ? 60 : params.intensity) / 100, 0, 1);
    const d = Object.assign({}, DETAIL_DEFAULTS, params.detail || {});
    const stats = params.exposureStats;
    const expNorm = P.exposureNorm * t, wbNorm = P.wbNorm * t;
    const sCurve = P.sCurve * t + d.contrast / 100 * 0.5;
    const lift = P.blackLift * t;
    const satMul = lerp(1, P.sat, t) * (1 + d.saturation / 100);
    const vig = clamp(P.vignette * t + d.vignette / 100, 0, 0.9);
    const grainAmt = clamp(P.grain * t + d.grain / 100, 0, 1.2) * 14;
    // highlight protection first (Gilsu rule 2): cap gain so p95 stays below clipping
    let expGain = stats ? lerp(1, clamp(118 / Math.max(20, stats.meanL), 0.62, 1.7), expNorm) : 1;
    if (stats && expNorm > 0) {
      const cap = clamp(246 / Math.max(30, stats.p95 || 200), 0.55, 1.7);
      expGain = Math.min(expGain, lerp(expGain, Math.min(expGain, cap), expNorm));
    }
    expGain *= Math.pow(2, (P.exposureBias || 0) * t + d.exposure / 50);
    const wb = stats ? stats.wbGain : { r: 1, g: 1, b: 1 };
    const toneDir = params.toneDir === 'warm' ? 0.32 : params.toneDir === 'cool' ? -0.32 : 0;
    const temp = d.temperature / 100 + toneDir + (params.sceneTemp || 0);
    const gainR = lerp(1, wb.r, wbNorm) * (1 + temp * 0.18);
    const gainG = lerp(1, wb.g, wbNorm);
    const gainB = lerp(1, wb.b, wbNorm) * (1 - temp * 0.18);
    const shT = P.shadowTint.map(v => lerp(1, v, t)), hiT = P.highTint.map(v => lerp(1, v, t));
    const midT = (P.midTint || [1, 1, 1]).map(v => lerp(1, v, t));
    const subjAmt = clamp((d.subjectEmphasis || 0) / 100, 0, 1);
    const skyAmt = clamp((d.sky || 0) / 100, 0, 1);
    const lightAmt = clamp((d.lightBoost || 0) / 100, 0, 1);
    const subj = params.subject || null;
    const ref = params.reference || null;
    const refStrength = ref ? clamp(ref.strength == null ? 0.65 : ref.strength, 0, 1) : 0;
    const dehaze = clamp(d.dehaze / 50, 0, 1) * 0.55; // cap disclosed
    const faceAmt = clamp(d.faceBrighten / 50, 0, 1) * 0.5;
    const hsl = params.hsl || {};
    const hslActive = HUE_SECTORS.some(s => hsl[s.id] && (hsl[s.id].sat || hsl[s.id].light));
    const cxF = fullW / 2, cyF = fullH / 2, maxDist = Math.hypot(cxF, cyF) || 1;
    for (let y = 0; y < h; y++) {
      const gy = globalY + y;
      for (let x = 0; x < w; x++) {
        const gx = globalX + x, i = (y * w + x) * 4;
        let r = data[i], g = data[i + 1], b = data[i + 2];
        const oR = r, oG = g, oB = b;
        const skinM = skinMaskValue(r, g, b); // from original color, before WB
        // dehaze (dark-channel approximation, capped)
        if (dehaze > 0) {
          const dark = Math.min(r, g, b) / 255;
          const k = 1 - dehaze * clamp(dark * 1.6, 0, 0.85);
          r = clamp((r / 255 - dehaze * 0.32) / Math.max(0.25, k), 0, 1) * 255;
          g = clamp((g / 255 - dehaze * 0.32) / Math.max(0.25, k), 0, 1) * 255;
          b = clamp((b / 255 - dehaze * 0.32) / Math.max(0.25, k), 0, 1) * 255;
        }
        r *= expGain * gainR; g *= expGain * gainG; b *= expGain * gainB;
        // per-channel tone: S-curve with soft highlight rolloff + black lift + highlight/shadow sliders
        const tone = v => {
          let u = clamp(v / 255, 0, 1.6);
          u = u / (1 + Math.max(0, u - 1) * 0.9); // rolloff above 1
          u = clamp(u, 0, 1);
          u = lift + u * (1 - lift); // black lift first (Gilsu rule 1)
          u = u + sCurve * Math.sin((u - 0.5) * Math.PI) * 0.16;
          const lumW = u;
          u += (d.shadows / 100) * 0.35 * (1 - lumW) * (1 - lumW); // shadow recovery after lift
          u += (d.highlights / 100) * 0.35 * lumW * lumW;
          return clamp(u, 0, 1);
        };
        r = tone(r) * 255; g = tone(g) * 255; b = tone(b) * 255;
        // saturation with skin protection
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const effSat = lerp(satMul, Math.max(satMul, 0.94), skinM * 0.85);
        r = lum + (r - lum) * effSat; g = lum + (g - lum) * effSat; b = lum + (b - lum) * effSat;
        if (P.mono) { const m = lerp(lum, 0.2126 * r + 0.7152 * g + 0.0722 * b, 1); const mm = lerp(m, lum, 0); r = g = b = lerp(mm, m, t); if (t < 1) { /* partial mono handled by sat */ } }
        // split toning
        const u = clamp(lum / 255, 0, 1), shW = (1 - u) * (1 - u), hiW = u * u;
        const midW = clamp(1 - Math.abs(2 * u - 1), 0, 1) * 0.7; // midtone axis (Gilsu rule 3)
        const wSum = shW + hiW + midW;
        const baseW = Math.max(0, 1 - wSum);
        const wDen = wSum + baseW || 1; // normalize so neutral tints stay neutral
        r *= (shT[0] * shW + midT[0] * midW + hiT[0] * hiW + baseW) / wDen;
        g *= (shT[1] * shW + midT[1] * midW + hiT[1] * hiW + baseW) / wDen;
        b *= (shT[2] * shW + midT[2] * midW + hiT[2] * hiW + baseW) / wDen;
        // HSL sector adjustment
        if (hslActive) {
          const [hh, ss, ll] = rgbToHsl(clamp(r, 0, 255), clamp(g, 0, 255), clamp(b, 0, 255));
          if (ss > 0.04) {
            for (const sec of HUE_SECTORS) {
              const adj = hsl[sec.id]; if (!adj || (!adj.sat && !adj.light)) continue;
              let dh = Math.abs(hh - sec.hue); dh = Math.min(dh, 360 - dh);
              const wgt = clamp(1 - dh / 55, 0, 1);
              if (!wgt) continue;
              const cappedSat = clamp(adj.sat, -HSL_CAP.sat, HSL_CAP.sat);
              const cappedLight = clamp(adj.light, -HSL_CAP.light, HSL_CAP.light);
              const ns = clamp(ss * (1 + (cappedSat / 50) * wgt), 0, 1);
              const nl = clamp(ll * (1 + (cappedLight / 100) * wgt), 0, 1);
              [r, g, b] = hslToRgb(hh, ns, nl);
            }
          }
        }
        // backlit face brightening: skin mask only, feathered by soft mask value
        if (faceAmt > 0 && skinM > 0) {
          const k = 1 + faceAmt * skinM * clamp(1 - lum / 300, 0.25, 1);
          r *= k; g *= k; b *= k;
        }
        // skin tone matched to background (matepostit rule 2)
        if (skinM > 0 && params.bgColor && params.skinColor && params.preset !== 'original' && !P.mono) {
          const bgWarm = (params.bgColor.r - params.bgColor.b) / 255;
          const skWarm = (params.skinColor.r - params.skinColor.b) / 255;
          const shift = clamp((bgWarm - skWarm) * 0.2, -0.05, 0.05) * skinM * t;
          r *= 1 + shift; b *= 1 - shift;
        }
        // subject emphasis (Gilsu feature 1 + matepostit rule 1: subject warm, surround cool+dark)
        if (subjAmt > 0 && subj) {
          const nx = gx / Math.max(1, fullW), ny = gy / Math.max(1, fullH);
          const ex = (nx - subj.cx) / Math.max(0.08, subj.rx), ey = (ny - subj.cy) / Math.max(0.08, subj.ry);
          const m = Math.exp(-(ex * ex + ey * ey) * 0.9);
          const dark = 1 - subjAmt * 0.3 * (1 - m);
          r *= dark * (1 + subjAmt * 0.07 * m - subjAmt * 0.05 * (1 - m));
          g *= dark;
          b *= dark * (1 - subjAmt * 0.05 * m + subjAmt * 0.08 * (1 - m));
        }
        // sky only (Gilsu feature 3)
        if (skyAmt > 0) {
          const sm = skyMaskValue(oR, oG, oB, gy / Math.max(1, fullH));
          if (sm > 0) {
            const k = skyAmt * sm;
            const l2 = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            r = lerp(r, l2 + (r - l2) * 1.25, k * 0.7) * (1 - k * 0.05);
            g = lerp(g, l2 + (g - l2) * 1.25, k * 0.7);
            b = lerp(b, l2 + (b - l2) * 1.35, k * 0.8) * (1 + k * 0.06);
          }
        }
        // light areas only (Gilsu feature 4)
        if (lightAmt > 0) {
          const oLum = (0.2126 * oR + 0.7152 * oG + 0.0722 * oB) / 255;
          const lm = clamp((oLum - 0.62) / 0.3, 0, 1);
          if (lm > 0) {
            const k = lightAmt * lm;
            r *= 1 + k * 0.22; g *= 1 + k * 0.14; b *= 1 + k * 0.04;
          }
        }
        // reference color matching (matepostit feature 1)
        if (ref && refStrength > 0 && stats) {
          const gr = clamp(ref.meanR / Math.max(8, stats.meanR), 0.6, 1.65);
          const gg = clamp(ref.meanG / Math.max(8, stats.meanG), 0.6, 1.65);
          const gb = clamp(ref.meanB / Math.max(8, stats.meanB), 0.6, 1.65);
          r *= lerp(1, gr, refStrength); g *= lerp(1, gg, refStrength); b *= lerp(1, gb, refStrength);
          const srcRange = Math.max(24, (stats.p95 || 220) - (stats.p5 || 20));
          const refRange = Math.max(24, ref.p95 - ref.p5);
          const cs = lerp(1, clamp(refRange / srcRange, 0.7, 1.4), refStrength * 0.7);
          const pivot = (ref.p50 || 128);
          r = pivot + (r - pivot) * cs; g = pivot + (g - pivot) * cs; b = pivot + (b - pivot) * cs;
        }
        // vignette (full-image coordinates)
        if (vig > 0) {
          const dist = Math.hypot(gx - cxF, gy - cyF) / maxDist;
          const f = 1 - vig * Math.pow(clamp((dist - 0.42) / 0.58, 0, 1), 1.7);
          r *= f; g *= f; b *= f;
        }
        // anamorphic flare + elliptical glow (approximation around bright light source)
        if (params.anamorphic && params.light) {
          const lx = params.light.x * fullW, ly = params.light.y * fullH;
          const dy = (gy - ly) / (fullH * 0.012 + 2);
          const streak = Math.exp(-dy * dy) * Math.exp(-Math.abs(gx - lx) / (fullW * 0.34)) * params.light.strength;
          const ex = (gx - lx) / (fullW * 0.16 + 2), ey = (gy - ly) / (fullH * 0.055 + 2);
          const glow = Math.exp(-(ex * ex + ey * ey)) * params.light.strength * 0.5;
          const add = (streak * 0.55 + glow) * 120;
          r += add * 0.75; g += add * 0.92; b += add * 1.15; // blue-ish streak
        }
        if (grainAmt > 0) {
          const nz = hashNoise(gx, gy) * grainAmt;
          r += nz; g += nz; b += nz;
        }
        data[i] = clamp(r, 0, 255); data[i + 1] = clamp(g, 0, 255); data[i + 2] = clamp(b, 0, 255);
      }
    }
  }
  // Local-contrast softening (Gilsu feature 2): blend toward 5x5 box blur. amount 0..100.
  function soften(data, w, h, amount) {
    const amt = clamp((amount || 0) / 100, 0, 1) * 0.75;
    if (amt <= 0 || w < 5 || h < 5) return;
    const src = new Uint8ClampedArray(data);
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        let sum = 0;
        for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) sum += src[i + (dy * w + dx) * 4 + c];
        const blur = sum / 25;
        data[i + c] = clamp(src[i + c] + (blur - src[i + c]) * amt, 0, 255);
      }
    }
  }
  // Unsharp mask on a strip that includes overlap rows; amount capped (halo guard).
  function sharpen(data, w, h, amount) {
    const amt = clamp(amount, 0, 0.85); // cap disclosed
    if (amt <= 0 || w < 3 || h < 3) return;
    const src = new Uint8ClampedArray(data);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) {
        const blur = (src[i - 4 + c] + src[i + 4 + c] + src[i - w * 4 + c] + src[i + w * 4 + c]) / 4;
        data[i + c] = clamp(src[i + c] + (src[i + c] - blur) * amt, 0, 255);
      }
    }
  }
  const UNSUPPORTED = ['dng', 'cr2', 'cr3', 'nef', 'arw', 'orf', 'rw2', 'heic', 'heif'];
  function fileKind(name) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    if (['jpg', 'jpeg', 'png', 'webp'].includes(ext)) return 'supported';
    if (UNSUPPORTED.includes(ext)) return ext === 'heic' || ext === 'heif' ? 'heic' : 'raw';
    return 'unknown';
  }
  return {
    clamp, lerp, isSkin, skinMaskValue, analyze,
    COMPOSITIONS, RATIOS, SCENE_ADJ, sceneAdjustment, ratioFitBonus,
    scoreCrop, generateCandidates, ratioReason, recommendRatio, rotationShrink, fitCrop,
    PRESETS, DETAIL_DEFAULTS, HUE_SECTORS, applyColor, sharpen, soften, fileKind, hashNoise,
    PIPELINE_ORDER, HSL_CAP, isSky, skyMaskValue, sceneTempOffset, recommendPreset, analyzeReference,
  };
});
