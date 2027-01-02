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

  // connected components over a boolean mask; value(i) weights mass. Boxes normalized 0..1.
  function components(w, h, active, value) {
    const seen = new Uint8Array(w * h), out = [], stack = [];
    for (let start = 0; start < w * h; start++) {
      if (seen[start] || !active(start)) continue;
      let count = 0, mass = 0, x0 = 1, y0 = 1, x1 = 0, y1 = 0, cx = 0, cy = 0;
      stack.length = 0; stack.push(start); seen[start] = 1;
      while (stack.length) {
        const i = stack.pop(), x = i % w, y = (i / w) | 0, nx = x / w, ny = y / h;
        count++; mass += value(i); cx += nx; cy += ny;
        if (nx < x0) x0 = nx; if (nx > x1) x1 = nx; if (ny < y0) y0 = ny; if (ny > y1) y1 = ny;
        if (x > 0 && !seen[i - 1] && active(i - 1)) { seen[i - 1] = 1; stack.push(i - 1); }
        if (x < w - 1 && !seen[i + 1] && active(i + 1)) { seen[i + 1] = 1; stack.push(i + 1); }
        if (y > 0 && !seen[i - w] && active(i - w)) { seen[i - w] = 1; stack.push(i - w); }
        if (y < h - 1 && !seen[i + w] && active(i + w)) { seen[i + w] = 1; stack.push(i + w); }
      }
      out.push({ count, mass, x0, y0, x1, y1, cx: cx / count, cy: cy / count });
    }
    return out;
  }
  // subject-cut penalties (points, before 0.95 calibration). Disclosed in report.
  const CUT_PENALTY = { head: 30, sever: 26, margin: 6, centerOutside: 14, excludeSever: 15 };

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
    const rowHorizCols = new Float32Array(h); // columns with a strong horizontal edge, per row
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
        horizEdge++; rowHorizCols[y]++;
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
    let hasFace = skinRatio > 0.012 && skinCount > 12;
    const skinBox = hasFace ? { x0: skx0, y0: sky0, x1: skx1, y1: sky1 } : null;
    const skinCenter = hasFace ? { x: skcx / skinCount, y: skcy / skinCount } : null;
    // person estimate from skin components: a small full-body figure has too little
    // skin for hasFace, but face/arms/legs clusters aligned vertically still show.
    // Wide skin-colored regions (deck, wall) are dropped by the width filter.
    let personLikely = false, personBox = null, headBox = null;
    // Huge skin-colored areas (beige wall, stone, wood) are not a person: a real
    // face/arm/leg cluster is compact. Without the area cap the wall became the
    // "person" and the crop anchored on empty ceiling (v6 mirror-selfie defect).
    const skinComps = components(w, h, i => skin[i] > 0, () => 1)
      .filter(c => c.count >= 3 && (c.x1 - c.x0) < 0.45 && c.count / n <= 0.09)
      .sort((a2, b2) => b2.count - a2.count);
    if (skinComps.length) {
      const seed = skinComps[0];
      const alignTol = clamp((seed.x1 - seed.x0) * 1.2, 0.07, 0.16);
      const aligned = skinComps.filter(c => Math.abs(c.cx - seed.cx) < alignTol);
      const cnt = aligned.reduce((a2, c) => a2 + c.count, 0);
      const ux0 = Math.min(...aligned.map(c => c.x0)), ux1 = Math.max(...aligned.map(c => c.x1));
      const uy0 = Math.min(...aligned.map(c => c.y0)), uy1 = Math.max(...aligned.map(c => c.y1));
      const ucx = aligned.reduce((a2, c) => a2 + c.cx * c.count, 0) / cnt;
      // a person spans vertically with the head in the upper part; skin-colored
      // ground/stone clutter near the bottom is not a person (statue/pavilion)
      if (cnt >= 14 && cnt / n > 0.001 && (uy1 - uy0) > 0.18 && uy0 < 0.72) {
        personLikely = true;
        // cap width by height: a person is physically taller than wide, so a
        // 0.6-wide "person" is background skin-colored clutter, not a body.
        const pw = clamp(Math.min(Math.max((ux1 - ux0) * 2.3, 0.09),
          Math.max(0.09, (uy1 - uy0) * (w / h) * 0.62)), 0.09, 0.6);
        personBox = { x0: clamp(ucx - pw / 2, 0, 1), y0: clamp(uy0 - 0.045, 0, 1),
          x1: clamp(ucx + pw / 2, 0, 1), y1: clamp(uy1 + 0.045, 0, 1) };
        const topComps = aligned.filter(c => c.y0 <= uy0 + 0.04);
        const hx0 = Math.min(...topComps.map(c => c.x0)), hx1 = Math.max(...topComps.map(c => c.x1));
        const hy1 = Math.max(...topComps.map(c => c.y1));
        const hcx = topComps.reduce((a2, c) => a2 + c.cx * c.count, 0) /
          topComps.reduce((a2, c) => a2 + c.count, 0);
        const hw = clamp(Math.max((hx1 - hx0) * 1.7, 0.055), 0.055, 0.3);
        // face+hands skin can be one component; cap head height from head width
        // (physical head w/h ~0.75) so headBox does not swallow the torso.
        const headHCap = Math.max(0.07, (hx1 - hx0) * (w / h) / 0.75);
        const headY1 = Math.min(hy1, uy0 + headHCap);
        headBox = { x0: clamp(hcx - hw / 2, 0, 1), y0: clamp(uy0 - 0.05, 0, 1),
          x1: clamp(hcx + hw / 2, 0, 1), y1: clamp(headY1 + 0.015, 0, 1), cx: hcx, cy: (uy0 + headY1) / 2 };
      }
    }
    if (hasFace && !personBox && (skx1 - skx0) < 0.7 && (sky1 - sky0) < 0.85) {
      // fallback: skin too diffuse for components, but a frame-sized skin box
      // is a beige wall, not a person — no fallback then (FaceDetector in the
      // app can still supply a real face box)
      personLikely = true;
      personBox = { x0: skx0, y0: clamp(sky0 - 0.045, 0, 1), x1: skx1, y1: clamp(sky1 + 0.045, 0, 1) };
      headBox = Object.assign({}, personBox, { cx: skinCenter.x, cy: skinCenter.y });
    }
    if (!personLikely) hasFace = false; // skin-colored stone/wood/wall is not a face
    // protected subject regions: strong-saliency components that are not background-sized.
    // Cutting through one (person, dog, bike) is penalized in scoreCrop.
    const strongThr = mean + sd * 1.35;
    const strongComps = components(w, h, i => (sal[i] + skin[i] * 1.4) > strongThr,
      i => sal[i] + skin[i] * 1.4);
    const strongMass = strongComps.reduce((a2, c) => a2 + c.mass, 0) || 1;
    const protectedRegions = strongComps
      .map(c => ({ x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1, cx: c.cx, cy: c.cy, massShare: c.mass / strongMass, count: c.count }))
      .filter(c => c.massShare >= 0.015 && c.count >= 6 &&
        // a tall central subject (statue, pavilion, tree) is protected even when
        // it is wider than the old 0.52 cap that silently dropped it (v6 defect)
        (((c.x1 - c.x0) <= 0.52 && (c.x1 - c.x0) * (c.y1 - c.y0) <= 0.42) ||
         ((c.y1 - c.y0) >= 0.4 && (c.x1 - c.x0) <= 0.85 && c.cx > 0.18 && c.cx < 0.82)))
      .sort((a2, b2) => b2.massShare - a2.massShare).slice(0, 6);
    // tall subject: physically taller than wide, occupying much of the frame height.
    // Drives ratio recommendation and the "wide ratio cuts it" warning.
    const tallOf = reg => reg && (reg.y1 - reg.y0) >= 0.5 &&
      (reg.y1 - reg.y0) > (reg.x1 - reg.x0) * (w / h) * 0.9;
    const tallSubject = protectedRegions.find(tallOf) ||
      (tallOf(personBox) ? personBox : null);
    // strong-saliency map for boundary-sever measurement (subject contours only,
    // background texture below the threshold does not count as a cut subject)
    const strongSal = new Float32Array(n);
    let strongTotal = 0;
    for (let i = 0; i < n; i++) {
      strongSal[i] = Math.max(0, sal[i] + skin[i] * 1.4 - thr);
      strongTotal += strongSal[i];
    }
    // subject: person estimate first; skin expansion only for a compact face cluster
    // (expanding a face+hands+legs skin span exploded the box and dragged cy down).
    let subject;
    if (personBox) {
      subject = Object.assign({}, personBox,
        { cx: (personBox.x0 + personBox.x1) / 2, cy: (personBox.y0 + personBox.y1) / 2 });
    } else if (hasFace) {
      const sw = clamp(Math.max(0.12, (skx1 - skx0) * 2.4), 0.12, 0.8);
      const sh = clamp(Math.max(0.2, (sky1 - sky0) * 3.2), 0.2, 0.9);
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
    // a real horizon spans most of the width; a stone ledge or roof line does not.
    // Reason text and the horizon rule require this span, not just edge strength.
    let horizonSpan = 0;
    if (horizonY != null) {
      const hy = Math.round(horizonY * h);
      for (let y = Math.max(0, hy - 2); y <= Math.min(h - 1, hy + 2); y++)
        horizonSpan = Math.max(horizonSpan, rowHorizCols[y] / w);
    }
    const tiltDeg = tiltDen ? clamp((tiltNum / tiltDen) * 180 / Math.PI, -12, 12) : 0;
    const vertRatio = vertEdge / Math.max(1, vertEdge + horizEdge);
    const vertBlocks = new Uint8Array(10);
    for (let x = 0; x < w; x++) if (vertCols[x]) vertBlocks[Math.min(9, Math.floor(x / w * 10))] = 1;
    const vertSpread = vertBlocks.reduce((a, b) => a + b, 0) / 10;
    const centerMass = (() => { let c = 0, t = 0; for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const s = sal[y * w + x]; t += s; if (x > w * 0.27 && x < w * 0.73 && y > h * 0.27 && y < h * 0.73) c += s; } return t ? c / t : 0; })();
    // scene scores (heuristic, disclosed coefficients)
    const sceneScores = {
      // skin-colored stone/wood/wall must not read as a portrait scene
      portrait: personLikely ? clamp(skinRatio * 11, 0, 1) * (hasFace ? 1 : 0.55)
        : clamp(skinRatio * 3, 0, 0.3),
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
    if (personLikely && mainScene !== 'portrait' && !auxScenes.includes('portrait'))
      auxScenes.push('portrait');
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
      w, h, subject, skinBox, skinCenter, hasFace, skinRatio, personLikely, personBox, headBox, protectedRegions,
      faceBox: null, faceBoxes: [], subjectMask: null, modelInfo: null, tallSubject, horizonSpan, totalMass: salSum, strongTotal,
      saliencyCenter: { x: cx, y: cy },
      spreadX: salSum ? Math.sqrt(varX / salSum) : 0.25,
      spreadY: salSum ? Math.sqrt(varY / salSum) : 0.25,
      massBalance: { lr: salSum ? (massR - massL) / salSum : 0, tb: salSum ? (massB - massT) / salSum : 0 },
      horizonY, horizonStrength, tiltDeg, vertRatio, centerMass,
      sceneScores, mainScene, auxScenes, sceneConfidence: confidence,
      gazeDir: headBox ? Math.sign(cx - headBox.cx) || 1 : hasFace ? Math.sign(cx - skinCenter.x) || 1 : 0,
      light: brightCount > n * 0.0006 ? { x: brightX / brightCount, y: brightY / brightCount, strength: clamp(brightCount / n * 60, 0.15, 1) } : null,
      histogram,
      bgColor: bgCount ? { r: bgR / bgCount, g: bgG / bgCount, b: bgB / bgCount } : null,
      skinColor: skinCount ? { r: skR / skinCount, g: skG / skinCount, b: skB / skinCount } : null,
      exposure: { meanL, meanR, meanG, meanB, meanSat: satSum / n, warmth: meanR - meanB, p5, p50, p95, p99, clipHigh: clipHigh / n, clipLow: clipLow / n, wbGain: { r: clamp(gray / Math.max(1, meanR), 0.72, 1.38), g: clamp(gray / Math.max(1, meanG), 0.72, 1.38), b: clamp(gray / Math.max(1, meanB), 0.72, 1.38) } },
      sal, skin, strongSal,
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
  function boxCut(crop, box) {
    return !!box && (crop.x > box.x0 + 0.008 || crop.y > box.y0 + 0.008 ||
      crop.x + crop.w < box.x1 - 0.008 || crop.y + crop.h < box.y1 - 0.008);
  }
  function boxInside(crop, box, margin) {
    margin = margin || 0;
    return !!box && crop.x <= box.x0 - margin + 0.001 && crop.y <= box.y0 - margin + 0.001 &&
      crop.x + crop.w >= box.x1 + margin - 0.001 && crop.y + crop.h >= box.y1 + margin - 0.001;
  }
  // 0 = region fully in or fully out; 1 = cut through the middle.
  // A small excluded slice (feet just below the edge) still scores ~0.4.
  function severSeverity(crop, reg) {
    const ox = Math.max(0, Math.min(crop.x + crop.w, reg.x1) - Math.max(crop.x, reg.x0));
    const oy = Math.max(0, Math.min(crop.y + crop.h, reg.y1) - Math.max(crop.y, reg.y0));
    const area = Math.max(0.0001, (reg.x1 - reg.x0) * (reg.y1 - reg.y0));
    const ov = (ox * oy) / area;
    if (ov <= 0.02 || ov >= 0.985) return 0;
    return Math.sqrt(clamp((Math.min(ov, 1 - ov) - 0.02) / 0.48, 0, 1));
  }
  // region inside but flush against a crop edge (feet/headroom) is penalized
  function marginPenalty(crop, reg) {
    if (!reg || !boxInside(crop, reg)) return 0;
    const gaps = [
      { g: reg.x0 - crop.x, edge: crop.x }, { g: crop.x + crop.w - reg.x1, edge: 1 - crop.x - crop.w },
      { g: reg.y0 - crop.y, edge: crop.y }, { g: crop.y + crop.h - reg.y1, edge: 1 - crop.y - crop.h },
    ];
    let pen = 0;
    for (const { g, edge } of gaps)
      if (edge > 0.01 && g < 0.025) pen = Math.max(pen, CUT_PENALTY.margin * (1 - Math.max(0, g) / 0.025));
    return pen;
  }
  // Boundary sever: strong subject mass continuing across a crop edge means the
  // edge cuts through a subject (dog legs below, statue head above, roof above),
  // whatever the component segmentation missed. Measured per edge segment as
  // min(inside band, outside band) strong mass. A subject that already touches
  // the original frame edge on that side was cut by the photographer, not by
  // this crop, so those segments are exempt (pillar close-up case).
  function boundarySever(crop, a) {
    const total = a.strongTotal || 0;
    if (!total) return { share: 0, edge: null };
    const band = 0.035, segs = 16;
    let best = 0, bestEdge = null;
    const edges = [
      { id: 'top', active: crop.y > 0.012, horiz: true, at: crop.y, dir: -1 },
      { id: 'bottom', active: crop.y + crop.h < 0.988, horiz: true, at: crop.y + crop.h, dir: 1 },
      { id: 'left', active: crop.x > 0.012, horiz: false, at: crop.x, dir: -1 },
      { id: 'right', active: crop.x + crop.w < 0.988, horiz: false, at: crop.x + crop.w, dir: 1 },
    ];
    for (const e of edges) {
      if (!e.active) continue;
      let cont = 0;
      for (let s = 0; s < segs; s++) {
        const t0 = s / segs, t1 = (s + 1) / segs;
        let inside, outside, frame;
        if (e.horiz) {
          const x0 = crop.x + crop.w * t0, x1 = crop.x + crop.w * t1;
          inside = rectMass(a, x0, e.dir < 0 ? e.at : e.at - band, x1, e.dir < 0 ? e.at + band : e.at, true);
          outside = rectMass(a, x0, e.dir < 0 ? e.at - band : e.at, x1, e.dir < 0 ? e.at : e.at + band, true);
          frame = rectMass(a, x0, e.dir < 0 ? 0 : 0.975, x1, e.dir < 0 ? 0.025 : 1, true);
        } else {
          const y0 = crop.y + crop.h * t0, y1 = crop.y + crop.h * t1;
          inside = rectMass(a, e.dir < 0 ? e.at : e.at - band, y0, e.dir < 0 ? e.at + band : e.at, y1, true);
          outside = rectMass(a, e.dir < 0 ? e.at - band : e.at, y0, e.dir < 0 ? e.at : e.at + band, y1, true);
          frame = rectMass(a, e.dir < 0 ? 0 : 0.975, y0, e.dir < 0 ? 0.025 : 1, y1, true);
        }
        const c = Math.min(inside, outside);
        if (frame > outside * 0.6 && frame > c * 0.6) continue; // already frame-cut
        cont += c;
      }
      const share = cont / total;
      if (share > best) { best = share; bestEdge = e.id; }
    }
    return { share: best, edge: bestEdge };
  }
  function integralOf(a, strong) {
    const key = strong ? '_intStrong' : '_int';
    if (a[key]) return a[key];
    const W = a.w, H = a.h, I = new Float64Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++) {
      let row = 0;
      for (let x = 0; x < W; x++) {
        row += strong ? (a.strongSal ? a.strongSal[y * W + x] : 0)
          : a.sal[y * W + x] + a.skin[y * W + x] * 1.4;
        I[(y + 1) * (W + 1) + x + 1] = I[y * (W + 1) + x + 1] + row;
      }
    }
    a[key] = I; return I;
  }
  function rectMass(a, x0, y0, x1, y1, strong) {
    const W = a.w, H = a.h, I = integralOf(a, strong);
    const cx0 = clamp(Math.floor(x0 * W), 0, W), cx1 = clamp(Math.ceil(x1 * W), 0, W);
    const cy0 = clamp(Math.floor(y0 * H), 0, H), cy1 = clamp(Math.ceil(y1 * H), 0, H);
    return I[cy1 * (W + 1) + cx1] - I[cy0 * (W + 1) + cx1] - I[cy1 * (W + 1) + cx0] + I[cy0 * (W + 1) + cx0];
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
    const headCut = boxCut(crop, a.headBox);
    // faceCut must not use the global skinBox: skin-colored wall/stone pixels
    // span the whole frame, so every crop "cut the face", every candidate was
    // excluded, and the fallback promoted excluded crops into the top 3 (v6).
    const faceCut = headCut || boxCut(crop, a.faceBox) ||
      (a.faceBoxes || []).some(b => boxCut(crop, b));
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
      if (a.horizonY != null && (a.horizonSpan || 0) >= 0.4) {
        const hy = (a.horizonY - crop.y) / crop.h;
        rule = 25 * clamp(1 - Math.min(Math.abs(hy - 1 / 3), Math.abs(hy - 2 / 3)) * 3.2, 0, 1) * (0.45 + a.horizonStrength * 0.55);
      } else rule = 6; // no width-spanning horizon: a ledge/roof line is not one
    } else if (type === 'diagonal') rule = 25 * clamp(0.35 + Math.abs(scx - 0.5) + Math.abs(scy - 0.5) * 0.8 + a.vertRatio * 0.25, 0, 1);
    else if (type === 'gaze') rule = 25 * clamp((a.gazeDir > 0 ? (1 - scx) : scx) * 1.25, 0, 1);
    else rule = 25 * clamp(1 - dist / 0.6, 0, 1); // thirds / golden
    rule = clamp(rule + ratioFitBonus(type, ratioId), 0, 25);
    // balance: subject mass inside crop, left/right + top/bottom (integral image)
    const band = 0.045;
    const tot = rectMass(a, crop.x, crop.y, crop.x + crop.w, crop.y + crop.h);
    const mL = rectMass(a, crop.x, crop.y, crop.x + crop.w / 2, crop.y + crop.h);
    const mR = tot - mL;
    const mT = rectMass(a, crop.x, crop.y, crop.x + crop.w, crop.y + crop.h / 2);
    const mB = tot - mT;
    const inner = rectMass(a, crop.x + band, crop.y + band, crop.x + crop.w - band, crop.y + crop.h - band);
    const edge = Math.max(0, tot - inner);
    const bal = tot ? 1 - (Math.abs(mL - mR) + Math.abs(mT - mB)) / (2 * tot) : 0.5;
    const balanceScore = clamp(15 * (type === 'negative' || type === 'gaze' ? 0.55 + bal * 0.45 : bal), 0, 15);
    const horizonScore = clamp(10 - Math.abs(a.tiltDeg) * (opts.horizonFix ? 0.12 : 0.85), 2, 10);
    const resScore = clamp(10 * Math.pow(crop.w * crop.h, 0.55) * (opts.rotationShrink || 1), 0, 10);
    const edgeScore = clamp(10 * (1 - (tot ? edge / tot : 0) * 2.6) - (faceCut ? 6 : 0), 0, 10);
    const adj = sceneAdjustment(type, mainScene, auxScenes);
    // subject completeness: cutting through the person / a protected region, a head
    // cut, a flush edge, or the person center outside the crop all cost real points.
    const typeFactor = type === 'closeup' ? 0.25 : type === 'closeupContext' ? 0.5 : 1;
    // if the region cannot fit in this crop size at all (full body in a wide ratio
    // on a portrait photo), severing is unavoidable: quarter penalty, no exclusion.
    const severFor = reg => {
      // unavoidability is judged against the largest crop this ratio allows,
      // not the chosen scale: picking a smaller scale must not earn relaxation
      const fitRatio = Math.max((reg.y1 - reg.y0) / (opts.maxCropH || crop.h),
        (reg.x1 - reg.x0) / (opts.maxCropW || crop.w));
      const factor = fitRatio <= 1.02 ? 1 : fitRatio > 1.25 ? 0.25 : 0.6;
      return severSeverity(crop, reg) * factor;
    };
    let sever = a.personBox ? severFor(a.personBox) : 0;
    for (const reg of a.protectedRegions || [])
      sever = Math.max(sever, severFor(reg) * clamp(reg.massShare * 6, 0.35, 1) * 0.9);
    // boundary sever catches subjects segmentation missed (white dog on bright
    // pavement, statue/pavilion tops). Coefficients disclosed in report.
    const bSev = boundarySever(crop, a);
    // Including the subject's top and cutting below the waist is normal framing
    // when the subject cannot fit the crop height at all (wide ratio, portrait
    // photo). Cutting off the top, or cutting a subject that would have fit
    // (dog at the feet), keeps the full penalty.
    const topReg = a.headBox || a.tallSubject || a.personBox;
    const tallReg = a.tallSubject || a.personBox;
    if (bSev.edge === 'bottom' && topReg && tallReg &&
        crop.y <= topReg.y0 + 0.03 && (tallReg.y1 - tallReg.y0) > (opts.maxCropH || crop.h) * 1.12)
      bSev.share *= 0.2;
    if ((bSev.edge === 'left' || bSev.edge === 'right') && tallReg &&
        (tallReg.x1 - tallReg.x0) > (opts.maxCropW || crop.w) * 1.12)
      bSev.share *= 0.2;
    const boundaryPenalty = CUT_PENALTY.sever * clamp(bSev.share * 12, 0, 1) * typeFactor;
    const severPenalty = Math.max(CUT_PENALTY.sever * sever * typeFactor, boundaryPenalty);
    // empty crop: almost none of the strong subject mass inside (blank
    // ceiling/wall). Strong mass, not total: a skin-colored wall inflates total.
    const massShare = a.strongTotal
      ? rectMass(a, crop.x, crop.y, crop.x + crop.w, crop.y + crop.h, true) / a.strongTotal : 1;
    // excluding the top quarter of a tall subject (statue head, pavilion roof)
    // is not a valid framing, unless the person's head is inside (face close-up)
    const topCut = !!(a.tallSubject &&
      crop.y > a.tallSubject.y0 + (a.tallSubject.y1 - a.tallSubject.y0) * 0.25 &&
      !(a.headBox && boxInside(crop, a.headBox)));
    const headPenalty = headCut ? CUT_PENALTY.head : 0;
    const marginPen = Math.max(marginPenalty(crop, a.personBox), marginPenalty(crop, a.headBox));
    let centerPenalty = 0;
    if (a.personBox) {
      const pcx = (a.personBox.x0 + a.personBox.x1) / 2, pcy = (a.personBox.y0 + a.personBox.y1) / 2;
      if (pcx < crop.x || pcx > crop.x + crop.w || pcy < crop.y || pcy > crop.y + crop.h)
        centerPenalty = CUT_PENALTY.centerOutside * typeFactor;
    }
    const total = clamp((posScore + rule + balanceScore + horizonScore + resScore + edgeScore + adj
      - severPenalty - headPenalty - marginPen - centerPenalty) * 0.95, 0, 98);
    return {
      total: Math.round(total * 10) / 10, faceCut, headCut, severPenalty,
      boundaryShare: bSev.share, boundaryEdge: bSev.edge, massShare, topCut,
      parts: { pos: posScore, rule, balance: balanceScore, horizon: horizonScore, resolution: resScore, edge: edgeScore, sceneAdj: adj,
        severPenalty, headPenalty, marginPenalty: marginPen, centerPenalty },
      subjFrac, dist,
    };
  }
  function generateCandidates(a, imgAspect, ratioId, mainScene, auxScenes, opts) {
    opts = opts || {};
    const ratioDef = RATIOS.find(r => r.id === ratioId) || RATIOS[0];
    const ratio = ratioDef.value || imgAspect;
    const types = COMPOSITIONS.filter(c => c.id !== 'gaze' || a.hasFace || a.personLikely);
    const maxCrop = fitCrop(imgAspect, ratio, 1);
    opts = Object.assign({}, opts, { maxCropH: maxCrop.h, maxCropW: maxCrop.w });
    const out = [];
    for (const c of types) {
      const t = targetFor(c.id, a);
      let best = null;
      const SCALES = { thirds: [0.92, 0.84, 0.74, 0.64], golden: [0.92, 0.84, 0.74, 0.64], center: [0.84, 0.74, 0.64, 0.54], diagonal: [0.95, 0.86, 0.76, 0.66], negative: [1, 0.95, 0.9], closeup: [0.58, 0.48, 0.4, 0.33, 0.27], closeupContext: [0.74, 0.66, 0.58, 0.5], horizon: [1, 0.94, 0.88, 0.8], gaze: [0.9, 0.8, 0.7] };
      for (const scale of SCALES[c.id] || [0.9, 0.8, 0.7]) {
        const { w, h } = fitCrop(imgAspect, ratio, scale);
        if (w < 0.03 || h < 0.03) continue;
        // anchor subject at target, then search offsets plus positions that keep
        // the head / person / protected regions fully inside with a small margin.
        // (Local offsets alone never reached the face in portrait+wide-ratio photos.)
        const baseX = clamp(a.subject.cx - t.x * w, 0, 1 - w);
        const baseY = clamp(a.subject.cy - t.y * h, 0, 1 - h);
        const positions = [];
        for (const dx of [-0.14, -0.09, -0.045, 0, 0.045, 0.09, 0.14])
          for (const dy of [-0.14, -0.09, -0.045, 0, 0.045, 0.09, 0.14])
            positions.push([baseX + dx, baseY + dy]);
        const regs = [a.headBox, a.faceBox, ...(a.faceBoxes || []), a.personBox, a.tallSubject,
          ...(a.protectedRegions || []).slice(0, 6), a.subject].filter(Boolean);
        // union of person + a subject at their feet (dog) so an anchor crop
        // exists that contains both, not just the person alone
        if (a.personBox) for (const reg of a.protectedRegions || []) {
          if (reg.y1 > a.personBox.y1 - 0.08 && reg.x1 > a.personBox.x0 - 0.18 && reg.x0 < a.personBox.x1 + 0.18)
            regs.push({ x0: Math.min(a.personBox.x0, reg.x0), y0: Math.min(a.personBox.y0, reg.y0),
              x1: Math.max(a.personBox.x1, reg.x1), y1: Math.max(a.personBox.y1, reg.y1) });
        }
        for (const reg of regs) {
          const rcx = (reg.x0 + reg.x1) / 2, rcy = (reg.y0 + reg.y1) / 2;
          positions.push(
            [baseX, reg.y1 + 0.03 - h], [baseX, reg.y0 - 0.03],
            [reg.x1 + 0.03 - w, baseY], [reg.x0 - 0.03, baseY],
            [rcx - w / 2, rcy - h / 2], [baseX, rcy - h / 2], [rcx - w / 2, baseY],
            [rcx - w / 2, reg.y1 + 0.03 - h], [rcx - w / 2, reg.y0 - 0.03]);
        }
        for (const [px, py] of positions) {
          const crop = { x: clamp(px, 0, 1 - w), y: clamp(py, 0, 1 - h), w, h };
          const sc = scoreCrop(crop, c.id, a, ratioId, mainScene, auxScenes, opts);
          // scale preference per type nudges search toward intended framing
          const pref = -Math.abs(scale - t.scale) * 14;
          // search must prefer a usable crop over an excluded one for the same type.
          // faceCut/empty/boundary must be here too, or the type's best is an
          // excluded crop while a usable position exists (v6 selfie defect).
          const bad = sc.headCut || sc.faceCut || sc.topCut || sc.severPenalty >= CUT_PENALTY.excludeSever ||
            sc.massShare < 0.07 || sc.boundaryShare >= 0.085;
          const val = sc.total + pref - (bad ? 40 : 0);
          if (!best || val > best.val) best = { val, crop, score: sc };
        }
      }
      if (!best) continue;
      // head/face cut, severe subject cut, or an empty crop: excluded in any scene
      const excluded = best.score.headCut || best.score.faceCut || best.score.topCut ||
        best.score.severPenalty >= CUT_PENALTY.excludeSever ||
        best.score.massShare < 0.07 || best.score.boundaryShare >= 0.085;
      out.push({
        id: c.id, name: c.name, crop: best.crop,
        score: Math.round(best.score.total), parts: best.score.parts,
        faceCut: best.score.faceCut, headCut: best.score.headCut,
        severPenalty: best.score.severPenalty, excluded,
        boundaryShare: best.score.boundaryShare, boundaryEdge: best.score.boundaryEdge,
        massShare: best.score.massShare,
        reason: buildReason(c.id, best.score, a, ratioId, best.crop),
      });
    }
    out.sort((x, y) => (x.excluded === y.excluded ? y.score - x.score : x.excluded ? 1 : -1));
    return out;
  }
  // top recommendations: excluded candidates NEVER fill the top 3, not even as
  // a fallback. If nothing is usable the caller shows the keep-original notice
  // instead of promoting a head-cut/empty crop (v6 mirror-selfie defect).
  function recommended(cands) {
    return cands.filter(c => !c.excluded).slice(0, 3);
  }
  // safe fallback crop for a ratio with no usable candidate: largest crop of
  // that ratio anchored so the head/person/tall subject top stays inside.
  function safeCrop(a, imgAspect, ratioId) {
    const ratioDef = RATIOS.find(r => r.id === ratioId) || RATIOS[0];
    const ratio = ratioDef.value || imgAspect;
    const { w, h } = fitCrop(imgAspect, ratio, 1);
    const reg = a.headBox || a.faceBox || a.tallSubject || a.personBox || a.subject;
    const cx = reg ? (reg.x0 + reg.x1) / 2 : 0.5;
    const top = reg ? reg.y0 - 0.03 : 0;
    return { x: clamp(cx - w / 2, 0, 1 - w), y: clamp(top, 0, 1 - h), w, h };
  }
  function wideSpread(a) {
    // "주제가 좌우로 펼쳐져" only when mass really spreads wider than tall
    // and no tall subject dominates the frame
    return a.spreadX > 0.21 && a.spreadX > a.spreadY * 1.12 && !a.tallSubject &&
      !(a.personBox && (a.personBox.y1 - a.personBox.y0) > 0.42);
  }
  function ratioReason(a, ratioId) {
    const subjH = a.subject.y1 - a.subject.y0, subjW = a.subject.x1 - a.subject.x0;
    if ((ratioId === '1.85:1' || ratioId === '4:5') && (subjH > subjW * 1.15 || a.hasFace))
      return '피사체가 세로로 커서 ' + ratioId + '에서 머리 위 공간이 확보됩니다.';
    if ((ratioId === '2.39:1' || ratioId === '1.85:1') && a.tallSubject &&
        (a.tallSubject.y1 - a.tallSubject.y0) > 0.5)
      return '세로로 긴 주제라 ' + ratioId + '에서는 위아래가 잘립니다. 4:5나 원본 비율이 더 맞습니다.';
    if (ratioId === '2.39:1' && a.personBox && (a.personBox.y1 - a.personBox.y0) > 0.42)
      return '전신 인물이 있어 2.39:1에서는 머리나 발이 잘리기 쉽습니다.';
    if (ratioId === '2.39:1' && wideSpread(a))
      return '주제가 좌우로 펼쳐져 있어 2.39:1에서 배경 맥락이 살아납니다.';
    if (ratioId === '2.39:1' && subjH > subjW * 1.3)
      return '피사체가 세로로 커서 2.39:1에서는 위아래가 많이 잘립니다.';
    return null;
  }
  function recommendRatio(a, imgAspect) {
    const subjH = a.subject.y1 - a.subject.y0, subjW = a.subject.x1 - a.subject.x0;
    const aspect = imgAspect || (a.w / a.h);
    // portrait photo: never default to a wide movie ratio. 4:5 when the photo
    // is near that shape, otherwise keep the original framing.
    if (aspect < 0.95) {
      if (aspect >= 0.68 && (a.tallSubject || a.personLikely || subjH > subjW))
        return { id: '4:5', reason: '세로 사진이라 4:5가 주제를 온전히 담습니다.' };
      return { id: 'original', reason: '세로 사진이라 원본 비율 유지를 권합니다.' };
    }
    if (a.tallSubject && (a.tallSubject.y1 - a.tallSubject.y0) > 0.55 && aspect < 1.45)
      return { id: 'original', reason: '세로로 긴 주제라 원본 비율 유지를 권합니다.' };
    if (a.personBox && (a.personBox.y1 - a.personBox.y0) > 0.38)
      return { id: '1.85:1', reason: '전신 인물이 있어 세로 공간이 있는 1.85:1이 더 맞습니다.' };
    if (a.hasFace || subjH > subjW * 1.2) return { id: '1.85:1', reason: ratioReason(a, '1.85:1') };
    if (wideSpread(a) || ((a.horizonSpan || 0) >= 0.45 && a.horizonStrength > 0.4))
      return { id: '2.39:1', reason: '주제가 좌우로 펼쳐져 있어 2.39:1에서 배경 맥락이 살아납니다.' };
    return { id: 'original', reason: null };
  }
  function buildReason(type, sc, a, ratioId, crop) {
    const bits = [];
    const name = (COMPOSITIONS.find(c => c.id === type) || {}).name || type;
    // statements first that must match the actual crop contents
    const personCut = a.personBox && crop && boxCut(crop, a.personBox);
    if (personCut && ratioId !== 'original' &&
        (a.personBox.y1 - a.personBox.y0) > crop.h * 0.98)
      bits.push('전신이 ' + ratioId + ' 높이에 다 들어가지 않아 ' +
        (ratioId === '1.85:1' ? '4:5나 원본 비율이' : '1.85:1이나 4:5가') + ' 더 맞습니다');
    if (sc.headCut) bits.push('머리가 잘려 추천에서 제외됐습니다');
    else if (crop && a.personLikely && boxInside(crop, a.headBox) &&
        a.headBox.x1 - a.headBox.x0 < 0.35) bits.push('얼굴이 경계에 걸리지 않습니다');
    const edgeName = { top: '위쪽', bottom: '아래쪽', left: '왼쪽', right: '오른쪽' }[sc.boundaryEdge];
    if (sc.boundaryShare >= 0.03 && edgeName)
      bits.push(edgeName + ' 주제가 경계에서 잘립니다');
    else if (crop && a.personBox && boxInside(crop, a.personBox, 0.002))
      bits.push((a.personBox.y1 - a.personBox.y0) > 0.35
        ? '머리부터 발끝까지 온전히 들어갑니다' : '인물이 온전히 들어갑니다');
    else if (sc.severPenalty >= 8) bits.push('주제가 경계에서 잘려 감점됐습니다');
    if (sc.total < 50 && ratioId !== 'original')
      bits.push('이 비율에서는 맞는 구도가 적어 원본 비율이나 4:5를 권합니다');
    if (sc.parts.pos >= 24) bits.push('피사체 위치가 ' + name + ' 기준에 가깝습니다');
    if (type === 'horizon' && a.horizonY != null && (a.horizonSpan || 0) >= 0.45 &&
        sc.parts.rule >= 16) bits.push('수평선이 1/3 지점에 놓입니다');
    if (sc.parts.balance >= 11) bits.push('여백 균형이 좋습니다');
    if (sc.parts.resolution >= 8.5) bits.push('해상도 손실이 적습니다');
    if (!bits.length) bits.push(name + ' 구도 기준에 가장 가깝습니다');
    const rr = ratioReason(a, ratioId);
    const personInside = crop && a.personBox && boxInside(crop, a.personBox);
    if (rr && bits.length < 3 && !personInside) bits.push(rr.replace(/\.$/, ''));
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
    // v8: "원본" preset and intensity 0 are truly uncorrected with default
    // detail sliders: tone direction, scene temperature, mood sliders,
    // reference match and anamorphic stay off. Explicit detail sliders
    // (exposure, contrast, ...) still apply because the user moved them.
    const moodOff = params.preset === 'original' || t === 0;
    const toneDir = moodOff ? 0 : params.toneDir === 'warm' ? 0.32 : params.toneDir === 'cool' ? -0.32 : 0;
    const temp = d.temperature / 100 + toneDir + (moodOff ? 0 : (params.sceneTemp || 0));
    const gainR = lerp(1, wb.r, wbNorm) * (1 + temp * 0.18);
    const gainG = lerp(1, wb.g, wbNorm);
    const gainB = lerp(1, wb.b, wbNorm) * (1 - temp * 0.18);
    const shT = P.shadowTint.map(v => lerp(1, v, t)), hiT = P.highTint.map(v => lerp(1, v, t));
    const midT = (P.midTint || [1, 1, 1]).map(v => lerp(1, v, t));
    const subjAmt = moodOff ? 0 : clamp((d.subjectEmphasis || 0) / 100, 0, 1);
    const skyAmt = moodOff ? 0 : clamp((d.sky || 0) / 100, 0, 1);
    const lightAmt = moodOff ? 0 : clamp((d.lightBoost || 0) / 100, 0, 1);
    const subj = params.subject || null;
    const ref = moodOff ? null : (params.reference || null);
    const refStrength = ref ? clamp(ref.strength == null ? 0.65 : ref.strength, 0, 1) : 0;
    const dehaze = clamp(d.dehaze / 50, 0, 1) * 0.55; // cap disclosed
    const faceAmt = clamp(d.faceBrighten / 50, 0, 1) * 0.5;
    const hsl = params.hsl || {};
    const hslActive = HUE_SECTORS.some(s => hsl[s.id] && (hsl[s.id].sat || hsl[s.id].light));
    // v8 coordinate unification: spatial effects are computed in crop-relative
    // coordinates derived from source-normalized positions, so the preview
    // (full frame, viewport = whole photo) and the saved crop (viewport =
    // crop rect) place subject emphasis / vignette / sky / flare identically
    // inside the crop. Anchors (subject, light, face boxes, mask) are given
    // in source-normalized coordinates.
    const cropR = params.crop || { x: 0, y: 0, w: 1, h: 1 };
    const viewR = params.viewport || cropR;
    const faceBoxes = params.faceBoxes || (params.headBox ? [params.headBox] : null);
    const subjMask = params.subjectMask || null;
    for (let y = 0; y < h; y++) {
      const gy = globalY + y;
      for (let x = 0; x < w; x++) {
        const gx = globalX + x, i = (y * w + x) * 4;
        const sx = viewR.x + ((gx + 0.5) / Math.max(1, fullW)) * viewR.w;
        const sy = viewR.y + ((gy + 0.5) / Math.max(1, fullH)) * viewR.h;
        const rx = (sx - cropR.x) / Math.max(0.001, cropR.w);
        const ry = (sy - cropR.y) / Math.max(0.001, cropR.h);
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
        // backlit face brightening: skin mask AND inside a face/head box
        // (v8). Skin-colored hands, neck, wood or wall outside the box are
        // untouched. Feathered at the box edge; exactly 0 outside.
        if (faceAmt > 0 && skinM > 0 && faceBoxes && faceBoxes.length) {
          let boxM = 0;
          for (const fb of faceBoxes) {
            if (sx >= fb.x0 && sx <= fb.x1 && sy >= fb.y0 && sy <= fb.y1) {
              const edgeDist = Math.min(sx - fb.x0, fb.x1 - sx, sy - fb.y0, fb.y1 - sy);
              boxM = Math.max(boxM, clamp(edgeDist / 0.02, 0, 1));
            }
          }
          if (boxM > 0) {
            const k = 1 + faceAmt * skinM * boxM * clamp(1 - lum / 300, 0.25, 1);
            r *= k; g *= k; b *= k;
          }
        }
        // skin tone matched to background (matepostit rule 2)
        if (skinM > 0 && params.bgColor && params.skinColor && params.preset !== 'original' && !P.mono) {
          const bgWarm = (params.bgColor.r - params.bgColor.b) / 255;
          const skWarm = (params.skinColor.r - params.skinColor.b) / 255;
          const shift = clamp((bgWarm - skWarm) * 0.2, -0.05, 0.05) * skinM * t;
          r *= 1 + shift; b *= 1 - shift;
        }
        // subject emphasis (Gilsu feature 1 + matepostit rule 1: subject warm, surround cool+dark)
        if (subjAmt > 0 && (subj || subjMask)) {
          let m;
          if (subjMask) {
            // U2Net subject mask sampled in source coordinates: identical
            // placement in preview and saved crop.
            const mx = clamp(Math.floor(sx * subjMask.w), 0, subjMask.w - 1);
            const my = clamp(Math.floor(sy * subjMask.h), 0, subjMask.h - 1);
            m = subjMask.data[my * subjMask.w + mx] / 255;
          } else {
            const scx = (subj.cx - cropR.x) / Math.max(0.001, cropR.w);
            const scy = (subj.cy - cropR.y) / Math.max(0.001, cropR.h);
            const ex = (rx - scx) / Math.max(0.08, subj.rx / Math.max(0.001, cropR.w));
            const ey = (ry - scy) / Math.max(0.08, subj.ry / Math.max(0.001, cropR.h));
            m = Math.exp(-(ex * ex + ey * ey) * 0.9);
          }
          const dark = 1 - subjAmt * 0.3 * (1 - m);
          r *= dark * (1 + subjAmt * 0.07 * m - subjAmt * 0.05 * (1 - m));
          g *= dark;
          b *= dark * (1 - subjAmt * 0.05 * m + subjAmt * 0.08 * (1 - m));
        }
        // sky only (Gilsu feature 3)
        if (skyAmt > 0) {
          const sm = skyMaskValue(oR, oG, oB, sy);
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
        // vignette centered on the crop (crop-relative coordinates, v8)
        if (vig > 0) {
          const dist = Math.hypot(rx - 0.5, ry - 0.5) / Math.SQRT1_2;
          const f = 1 - vig * Math.pow(clamp((dist - 0.42) / 0.58, 0, 1), 1.7);
          r *= f; g *= f; b *= f;
        }
        // anamorphic flare + elliptical glow (approximation around bright light source)
        if (params.anamorphic && !moodOff && params.light) {
          const lx = (params.light.x - cropR.x) / Math.max(0.001, cropR.w);
          const ly = (params.light.y - cropR.y) / Math.max(0.001, cropR.h);
          const dy = (ry - ly) / 0.012;
          const streak = Math.exp(-dy * dy) * Math.exp(-Math.abs(rx - lx) / 0.34) * params.light.strength;
          const ex = (rx - lx) / 0.16, ey = (ry - ly) / 0.055;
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

  /* ---------------- v8: histogram + model result integration ---------------- */
  // histogram of an RGBA buffer, optionally restricted to a normalized rect.
  // Used on the color-corrected preview so the bars and clipping text match
  // what the user currently sees (v8 fix 6).
  function histogramFrom(data, w, h, rect) {
    const x0 = rect ? clamp(Math.floor(rect.x * w), 0, w) : 0;
    const y0 = rect ? clamp(Math.floor(rect.y * h), 0, h) : 0;
    const x1 = rect ? clamp(Math.ceil((rect.x + rect.w) * w), x0 + 1, w) : w;
    const y1 = rect ? clamp(Math.ceil((rect.y + rect.h) * h), y0 + 1, h) : h;
    const bins = new Array(32).fill(0);
    let clipHigh = 0, clipLow = 0, n = 0;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      const i = (y * w + x) * 4;
      const L = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
      bins[Math.min(31, Math.floor(L / 8))]++;
      if (L >= 250) clipHigh++;
      if (L <= 5) clipLow++;
      n++;
    }
    const max = Math.max(1, ...bins);
    return { bins: bins.map(v => v / max), clipHigh: n ? clipHigh / n : 0, clipLow: n ? clipLow / n : 0 };
  }
  // regions from a subject mask (Float32Array/Uint8Array 0..1 or 0..255)
  function maskRegions(mask, mw, mh, threshold) {
    const thr = threshold == null ? 0.5 : threshold;
    const scale = mask instanceof Uint8Array || mask instanceof Uint8ClampedArray ? 1 / 255 : 1;
    const val = i => mask[i] * scale;
    let total = 0, cover = 0;
    for (let i = 0; i < mw * mh; i++) { total += val(i); if (val(i) > thr) cover++; }
    const comps = components(mw, mh, i => val(i) > thr, i => val(i));
    const regions = comps
      .map(c => ({ x0: c.x0, y0: c.y0, x1: Math.min(1, c.x1 + 1 / mw), y1: Math.min(1, c.y1 + 1 / mh),
        cx: c.cx, cy: c.cy, massShare: total ? c.mass / total : 0, count: c.count, fromMask: true }))
      .filter(c => c.massShare >= 0.03 && c.count >= 8)
      .sort((a2, b2) => b2.massShare - a2.massShare).slice(0, 6);
    return { regions, coverage: mw * mh ? cover / (mw * mh) : 0, totalMass: total };
  }
  function iou(a2, b2) {
    const ox = Math.max(0, Math.min(a2.x1, b2.x1) - Math.max(a2.x0, b2.x0));
    const oy = Math.max(0, Math.min(a2.y1, b2.y1) - Math.max(a2.y0, b2.y0));
    const inter = ox * oy;
    const union = (a2.x1 - a2.x0) * (a2.y1 - a2.y0) + (b2.x1 - b2.x0) * (b2.y1 - b2.y0) - inter;
    return union > 0 ? inter / union : 0;
  }
  // Fold a U2Net subject mask into an analysis: protected regions (statue,
  // dog, product), boundary-sever mass, tall subject, subject box, and the
  // mask itself for subject-emphasis color. Returns true when applied.
  function applySubjectMask(a, mask, mw, mh) {
    const found = maskRegions(mask, mw, mh, 0.5);
    const coverage = found.coverage;
    // a mask covering almost everything or almost nothing is not a subject
    if (!found.regions.length || coverage < 0.008 || coverage > 0.88) return false;
    // frame-filling regions (mountain range, facade) cannot be protected:
    // every crop cuts them, so they only add unavoidable penalties. They
    // still feed subject-emphasis color via the stored mask below.
    const regions = found.regions.filter(r =>
      (r.x1 - r.x0) * (r.y1 - r.y0) <= 0.38 && (r.x1 - r.x0) <= 0.9);
    const scale = mask instanceof Uint8Array || mask instanceof Uint8ClampedArray ? 1 / 255 : 1;
    // resample mask onto the analysis grid and merge into strong mass so
    // boundary sever sees the real subject contour, not just saliency
    const W = a.w, H = a.h;
    let strongTotal = 0;
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const mx = Math.min(mw - 1, Math.floor(x / W * mw));
      const my = Math.min(mh - 1, Math.floor(y / H * mh));
      const mv = mask[my * mw + mx] * scale;
      a.strongSal[y * W + x] = Math.max(a.strongSal[y * W + x], mv * 1.6);
      strongTotal += a.strongSal[y * W + x];
    }
    a.strongTotal = strongTotal;
    delete a._intStrong; delete a._int;
    const merged = regions.slice();
    for (const reg of a.protectedRegions || [])
      if (!merged.some(m => iou(m, reg) > 0.45)) merged.push(reg);
    a.protectedRegions = merged.sort((x, y) => y.massShare - x.massShare).slice(0, 6);
    const tallOf = reg => reg && (reg.y1 - reg.y0) >= 0.5 &&
      (reg.y1 - reg.y0) > (reg.x1 - reg.x0) * (a.w / a.h) * 0.9;
    a.tallSubject = a.protectedRegions.find(tallOf) || a.tallSubject ||
      (tallOf(a.personBox) ? a.personBox : null);
    if (!a.personBox && regions.length) {
      const main = regions[0];
      a.subject = { x0: main.x0, y0: main.y0, x1: main.x1, y1: main.y1, cx: main.cx, cy: main.cy };
    }
    // stored mask for color subject emphasis (0..255 bytes)
    const bytes = new Uint8ClampedArray(mw * mh);
    for (let i = 0; i < mw * mh; i++) bytes[i] = clamp(mask[i] * scale, 0, 1) * 255;
    a.subjectMask = { data: bytes, w: mw, h: mh };
    a.maskCoverage = coverage;
    return true;
  }
  // Fold detected face boxes (MediaPipe / FaceDetector) into an analysis.
  // All faces are protected; the largest drives head/person estimates.
  function applyFaceBoxes(a, boxes) {
    const valid = (boxes || []).filter(b => b && b.x1 > b.x0 && b.y1 > b.y0 &&
      b.x0 >= -0.05 && b.y0 >= -0.05 && b.x1 <= 1.05 && b.y1 <= 1.05)
      .map(b => ({ x0: clamp(b.x0, 0, 1), y0: clamp(b.y0, 0, 1), x1: clamp(b.x1, 0, 1), y1: clamp(b.y1, 0, 1) }))
      .sort((x, y) => (y.x1 - y.x0) * (y.y1 - y.y0) - (x.x1 - x.x0) * (x.y1 - x.y0));
    if (!valid.length) return false;
    a.faceBoxes = valid;
    a.faceBox = valid[0];
    a.hasFace = true;
    a.personLikely = true;
    const f = valid[0], fw = f.x1 - f.x0, fh = f.y1 - f.y0;
    const fcx = (f.x0 + f.x1) / 2, fcy = (f.y0 + f.y1) / 2;
    a.skinCenter = { x: fcx, y: fcy };
    a.headBox = { x0: clamp(f.x0 - fw * 0.18, 0, 1), y0: clamp(f.y0 - fh * 0.35, 0, 1),
      x1: clamp(f.x1 + fw * 0.18, 0, 1), y1: clamp(f.y1 + fh * 0.15, 0, 1), cx: fcx, cy: fcy };
    if (!a.personBox || a.personBox.y0 > f.y0 + fh || Math.abs((a.personBox.x0 + a.personBox.x1) / 2 - fcx) > 0.3) {
      a.personBox = { x0: clamp(fcx - fw * 1.6, 0, 1), y0: a.headBox.y0,
        x1: clamp(fcx + fw * 1.6, 0, 1), y1: clamp(f.y1 + fh * 4.2, 0, 1) };
    } else {
      a.personBox.y0 = Math.min(a.personBox.y0, a.headBox.y0);
    }
    a.subject = Object.assign({}, a.personBox,
      { cx: (a.personBox.x0 + a.personBox.x1) / 2, cy: (a.personBox.y0 + a.personBox.y1) / 2 });
    a.gazeDir = Math.sign(a.saliencyCenter.x - fcx) || 1;
    if (a.mainScene !== 'portrait' && !a.auxScenes.includes('portrait')) a.auxScenes.push('portrait');
    return true;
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
    scoreCrop, generateCandidates, recommended, safeCrop, ratioReason, recommendRatio, rotationShrink, fitCrop,
    CUT_PENALTY, boxCut, boxInside, severSeverity, marginPenalty, boundarySever, wideSpread,
    PRESETS, DETAIL_DEFAULTS, HUE_SECTORS, applyColor, sharpen, soften, fileKind, hashNoise,
    PIPELINE_ORDER, HSL_CAP, isSky, skyMaskValue, sceneTempOffset, recommendPreset, analyzeReference,
    buildReason, histogramFrom, maskRegions, applySubjectMask, applyFaceBoxes, iou,
  };
});
