/* Phospora app UI */
(function () {
  'use strict';
  const C = window.PhosporaCore;
  const APP_VERSION = 'v8';
  const $ = id => document.getElementById(id);
  const SCENE_LABEL = { portrait: '인물', landscape: '풍경', food: '음식·사물', architecture: '건축·거리', etc: '기타' };
  const DETAIL_UI = [
    ['exposure', '노출'], ['temperature', '색온도'], ['contrast', '대비'], ['saturation', '채도'],
    ['highlights', '밝은 부분'], ['shadows', '어두운 부분'], ['vignette', '가장자리 어둡게'],
    ['grain', '필름 입자'], ['sharpness', '선명도'], ['dehaze', '뿌연 느낌 제거'],
  ];
  const state = {
    bitmap: null, fileName: 'photo', imgW: 0, imgH: 0, analysis: null,
    mainScene: 'etc', auxScenes: [], ratioId: 'original', candidates: [], selectedId: null,
    crop: { x: 0.07, y: 0.09, w: 0.86, h: 0.76 }, preset: 'warm', intensity: 60,
    detail: Object.assign({}, C.DETAIL_DEFAULTS), hsl: {}, hslSector: 'blue',
    anamorphic: false, horizonFix: true, rotate: 0, keystone: 0, format: 'jpg',
    toneDir: 'warm', recommendedPreset: null, reference: null, referenceName: '',
    comparing: false, saved: false, showAll: false,
  };
  C.HUE_SECTORS.forEach(s => state.hsl[s.id] = { sat: 0, light: 0 });
  // approved sample defaults for mood sliders
  state.detail.subjectEmphasis = 40; state.detail.softness = 25;
  state.detail.sky = 35; state.detail.lightBoost = 20;

  /* ---------- helpers ---------- */
  function notice(msg) { const n = $('notice'); if (!msg) { n.hidden = true; return; } n.textContent = msg; n.hidden = false; }
  function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }
  function rotationDeg() {
    const auto = state.horizonFix && state.analysis ? -state.analysis.tiltDeg : 0;
    return auto + state.rotate;
  }
  function inscribedCrop() {
    const c = state.crop, aspect = state.imgW / state.imgH;
    const shrink = C.rotationShrink(c.w * aspect, c.h, rotationDeg());
    const w = c.w * shrink, h = c.h * shrink;
    return { x: c.x + (c.w - w) / 2, y: c.y + (c.h - h) / 2, w, h, shrink };
  }
  function moodOff() {
    return state.comparing || state.preset === 'original' || state.intensity === 0;
  }
  function sharpAmount() {
    // v8: slider 0 means no sharpening (hidden 0.25 base removed)
    return Math.max(0, state.detail.sharpness) / 50 * 0.6;
  }
  // cropRect/viewport unify preview and save coordinates (v8 fix 1):
  // preview renders the full frame (viewport = whole photo) while save
  // renders only the crop (viewport = crop); spatial effects are computed
  // crop-relative in core, so both agree inside the crop.
  function colorParams(cropRect, viewport) {
    const a = state.analysis;
    const detail = Object.assign({}, state.detail);
    if (state.mainScene !== 'landscape') detail.sky = 0; // sky slider only in landscape
    let subject = null;
    if (a) {
      const s = a.subject;
      subject = { cx: s.cx, cy: s.cy,
        rx: Math.max(0.16, (s.x1 - s.x0) / 2 + 0.1), ry: Math.max(0.16, (s.y1 - s.y0) / 2 + 0.1) };
    }
    return {
      preset: state.comparing ? 'original' : state.preset,
      intensity: state.intensity, detail: state.comparing ? Object.assign({}, C.DETAIL_DEFAULTS) : detail,
      hsl: state.comparing ? {} : state.hsl,
      exposureStats: a ? a.exposure : null,
      anamorphic: state.anamorphic && !state.comparing,
      light: a ? a.light : null,
      toneDir: state.comparing ? 'neutral' : state.toneDir,
      sceneTemp: state.comparing ? 0 : C.sceneTempOffset(a, state.mainScene),
      subject, bgColor: a ? a.bgColor : null, skinColor: a ? a.skinColor : null,
      reference: state.comparing ? null : state.reference,
      crop: cropRect, viewport,
      faceBoxes: a ? (a.faceBoxes && a.faceBoxes.length ? a.faceBoxes : (a.headBox ? [a.headBox] : [])) : [],
      subjectMask: a ? a.subjectMask : null,
    };
  }
  function renderHistogram(hist) {
    const wrap = $('histogram'); if (!wrap || !hist) return;
    wrap.innerHTML = '';
    hist.bins.forEach((v, i) => {
      const bar = document.createElement('div');
      bar.className = 'bar' + (i === 31 && hist.clipHigh > 0.003 ? ' hot' : i === 0 && hist.clipLow > 0.01 ? ' cold' : '');
      bar.style.height = Math.max(6, Math.round(v * 100)) + '%';
      wrap.appendChild(bar);
    });
    const hi = hist.clipHigh * 100, lo = hist.clipLow * 100;
    let msg;
    if (hi >= 0.5) msg = '보정 후 밝은 영역 ' + hi.toFixed(1) + '%가 날아가 있어요. 노출을 조금 낮추면 하늘 디테일이 살아납니다.';
    else if (lo >= 2) msg = '보정 후 어두운 영역 ' + lo.toFixed(1) + '%가 뭉개져 있어요. 어두운 부분을 올리면 디테일이 살아납니다.';
    else msg = '보정 후 밝은 영역과 어두운 영역 모두 날아간 부분이 거의 없습니다.';
    $('histNote').textContent = msg;
  }
  // draw source bitmap into ctx covering (dw,dh) with rotation+keystone, source crop offset in px
  function drawTransformed(ctx, dw, dh, srcCropPx) {
    const bmp = state.bitmap, W = state.imgW, H = state.imgH;
    const sx = dw / srcCropPx.w, sy = dh / srcCropPx.h;
    const rot = rotationDeg() * Math.PI / 180;
    const k = state.keystone / 50 * 0.35;
    ctx.fillStyle = '#111'; ctx.fillRect(0, 0, dw, dh);
    const slices = Math.max(1, Math.min(48, Math.round(dh / 24)));
    for (let i = 0; i < slices; i++) {
      const y0 = dh * i / slices, y1 = dh * (i + 1) / slices;
      const vCenter = (srcCropPx.y + (y0 + y1) / 2 / sy) / H; // 0..1 in frame
      const scaleX = 1 + k * (0.5 - vCenter);
      ctx.save();
      ctx.beginPath(); ctx.rect(0, y0, dw, y1 - y0 + 1); ctx.clip();
      ctx.translate(dw / 2, dh / 2);
      ctx.scale(scaleX, 1);
      ctx.translate(-dw / 2, -dh / 2);
      ctx.translate(-srcCropPx.x * sx, -srcCropPx.y * sy);
      ctx.translate(W / 2 * sx, H / 2 * sy);
      ctx.rotate(rot);
      ctx.scale(sx, sy);
      ctx.drawImage(bmp, -W / 2, -H / 2, W, H);
      ctx.restore();
    }
  }

  /* ---------- preview ---------- */
  const previewCanvas = $('previewCanvas');
  function renderPreview() {
    if (!state.bitmap) return;
    const maxW = 900;
    const scale = Math.min(1, maxW / state.imgW);
    const dw = Math.max(2, Math.round(state.imgW * scale)), dh = Math.max(2, Math.round(state.imgH * scale));
    previewCanvas.width = dw; previewCanvas.height = dh;
    const ctx = previewCanvas.getContext('2d');
    drawTransformed(ctx, dw, dh, { x: 0, y: 0, w: state.imgW, h: state.imgH });
    const img = ctx.getImageData(0, 0, dw, dh);
    if (!state.comparing) {
      const cropR = inscribedCrop();
      C.applyColor(img.data, dw, dh, colorParams(cropR, { x: 0, y: 0, w: 1, h: 1 }), 0, 0, dw, dh);
      if (!moodOff()) C.soften(img.data, dw, dh, state.detail.softness);
      C.sharpen(img.data, dw, dh, sharpAmount());
      ctx.putImageData(img, 0, 0);
    }
    // histogram reflects the corrected preview inside the crop (v8 fix 6)
    renderHistogram(C.histogramFrom(img.data, dw, dh, inscribedCrop()));
    positionCropBox();
  }
  const renderPreviewDebounced = debounce(renderPreview, 60);
  function positionCropBox() {
    const c = inscribedCrop(), box = $('cropBox');
    box.style.left = (c.x * 100) + '%'; box.style.top = (c.y * 100) + '%';
    box.style.width = (c.w * 100) + '%'; box.style.height = (c.h * 100) + '%';
  }

  /* ---------- candidates ---------- */
  function regenerateCandidates(keepSelection) {
    const a = state.analysis; if (!a) return;
    const shrink = C.rotationShrink(state.crop.w * (state.imgW / state.imgH), state.crop.h, rotationDeg());
    state.candidates = C.generateCandidates(a, state.imgW / state.imgH, state.ratioId,
      state.mainScene, state.auxScenes, { horizonFix: state.horizonFix, rotationShrink: shrink });
    const usable = state.candidates.filter(c => !c.excluded);
    let sel = keepSelection ? usable.find(c => c.id === state.selectedId) : null;
    if (!sel) sel = usable[0];
    if (sel) selectCandidate(sel.id, true);
    else {
      // no usable candidate at this ratio: never promote an excluded crop.
      // Anchor a safe crop on the subject and say so plainly.
      state.selectedId = null;
      state.crop = C.safeCrop(a, state.imgW / state.imgH, state.ratioId);
      $('cropBadge').textContent = '원본 유지 권고';
      $('scoreBadge').textContent = '구도 -점';
      $('reasonText').textContent = '이 비율에서는 주제가 잘리는 후보뿐이라 추천하지 않습니다. 원본 비율이나 4:5를 권합니다.';
      positionCropBox();
    }
    renderCandidates();
  }
  function selectCandidate(id, applyCrop) {
    const cand = state.candidates.find(c => c.id === id);
    if (!cand) return;
    state.selectedId = id;
    if (applyCrop) state.crop = Object.assign({}, cand.crop);
    $('cropBadge').textContent = cand.name;
    $('scoreBadge').textContent = '구도 ' + cand.score + '점';
    $('reasonText').textContent = cand.reason;
    positionCropBox();
    document.querySelectorAll('.cand').forEach(el => el.classList.toggle('on', el.dataset.id === id));
  }
  function thumbFor(crop) {
    // canvas aspect matches the crop aspect; CSS contain shows the whole crop.
    // (Fixed 160x104 + object-fit:cover used to cut head/feet in thumbnails.)
    const ratio = (crop.w * state.imgW) / Math.max(1, crop.h * state.imgH);
    const cv = document.createElement('canvas');
    cv.width = 192; cv.height = Math.max(36, Math.min(192, Math.round(192 / ratio)));
    const ctx = cv.getContext('2d');
    drawTransformed(ctx, cv.width, cv.height, { x: crop.x * state.imgW, y: crop.y * state.imgH, w: crop.w * state.imgW, h: crop.h * state.imgH });
    return cv;
  }
  function candCard(cand) {
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'cand' + (cand.excluded ? ' excluded' : '');
    btn.dataset.id = cand.id;
    btn.appendChild(thumbFor(cand.crop));
    const t = document.createElement('div'); t.className = 't'; t.textContent = cand.name;
    const s = document.createElement('div'); s.className = 's'; s.textContent = cand.score + '점';
    btn.append(t, s);
    btn.title = cand.excluded ? '머리나 주제가 잘려 추천에서 제외됨' : cand.reason;
    btn.addEventListener('click', () => {
      selectCandidate(cand.id, true); markUnsaved();
      if (cand.excluded)
        notice('주의: 이 후보는 머리나 주제가 잘려 추천에서 제외된 구도입니다. 직접 고른 경우에만 적용됩니다.');
      else notice(null);
    });
    return btn;
  }
  function renderCandidates() {
    const row = $('candRow'), all = $('candAll');
    row.innerHTML = ''; all.innerHTML = '';
    const recs = C.recommended(state.candidates);
    if (!recs.length) row.textContent = '이 비율에서 추천할 구도가 없습니다. 원본 비율이나 4:5를 권합니다.';
    recs.forEach(c => row.appendChild(candCard(c)));
    state.candidates.forEach(c => all.appendChild(candCard(c)));
    all.hidden = !state.showAll;
    $('allCandBtn').textContent = state.showAll ? '모든 구도 접기 ▴' : '모든 구도 보기 · ' + state.candidates.length + '종 전체 ▾';
    document.querySelectorAll('.cand').forEach(el => el.classList.toggle('on', el.dataset.id === state.selectedId));
  }

  /* ---------- chips ---------- */
  function renderSceneChips() {
    const wrap = $('sceneChips'); wrap.innerHTML = '';
    for (const id of ['portrait', 'landscape', 'food', 'architecture', 'etc']) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip' + (state.mainScene === id ? ' on' : '');
      const tag = state.mainScene === id ? '주 장면 · ' : state.auxScenes.includes(id) ? '보조 · ' : '';
      b.innerHTML = (tag ? '<span class="tag">' + tag + '</span>' : '') + SCENE_LABEL[id];
      b.addEventListener('click', () => {
        if (state.mainScene === id) return;
        state.auxScenes = state.auxScenes.filter(s => s !== id);
        if (state.mainScene !== 'etc') state.auxScenes = [state.mainScene, ...state.auxScenes].slice(0, 2);
        state.mainScene = id;
        renderSceneChips(); updateSkyRow(); updatePresetRecommendation(); regenerateCandidates(false); markUnsaved();
      });
      wrap.appendChild(b);
    }
  }
  function renderRatioChips() {
    const r1 = $('ratioRow1'), r2 = $('ratioRow2');
    r1.innerHTML = ''; r2.innerHTML = '';
    for (const r of C.RATIOS) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'ratio' + (state.ratioId === r.id ? ' on' : '');
      b.innerHTML = r.label + (r.intent ? '<small>' + r.intent + '</small>' : '');
      b.addEventListener('click', () => {
        state.ratioId = r.id;
        renderRatioChips(); regenerateCandidates(false); markUnsaved();
      });
      (r.movie ? r2 : r1).appendChild(b);
    }
  }
  function renderPresetChips() {
    const wrap = $('presetChips'); wrap.innerHTML = '';
    for (const [id, p] of Object.entries(C.PRESETS)) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip' + (state.preset === id ? ' on' : '');
      b.dataset.preset = id;
      b.innerHTML = p.label + (state.recommendedPreset === id ? '<span class="rec">추천</span>' : '');
      b.addEventListener('click', () => { state.preset = id; renderPresetChips(); renderPreview(); markUnsaved(); });
      wrap.appendChild(b);
    }
  }
  function updatePresetRecommendation() {
    if (!state.analysis) return;
    const rec = C.recommendPreset(state.analysis, state.mainScene);
    state.recommendedPreset = rec.id;
    $('presetRecNote').textContent = '추천 · ' + rec.reason;
    renderPresetChips();
  }
  function updateSkyRow() {
    $('skyRow').hidden = state.mainScene !== 'landscape';
  }
  function renderHslChips() {
    const wrap = $('hslChips'); wrap.innerHTML = '';
    for (const s of C.HUE_SECTORS) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'chip' + (state.hslSector === s.id ? ' on' : '');
      b.textContent = s.label;
      b.addEventListener('click', () => {
        state.hslSector = s.id; renderHslChips();
        $('hslSat').value = state.hsl[s.id].sat; $('hslSatOut').textContent = state.hsl[s.id].sat;
        $('hslLight').value = state.hsl[s.id].light; $('hslLightOut').textContent = state.hsl[s.id].light;
      });
      wrap.appendChild(b);
    }
  }
  function buildDetailSliders() {
    const wrap = $('detailSliders'); wrap.innerHTML = '';
    for (const [key, label] of DETAIL_UI) {
      const row = document.createElement('div'); row.className = 'slider-row';
      const lab = document.createElement('label'); lab.textContent = label; lab.htmlFor = 'detail-' + key;
      const input = document.createElement('input');
      input.type = 'range'; input.id = 'detail-' + key; input.min = -50; input.max = 50; input.step = 1; input.value = 0;
      const out = document.createElement('output'); out.textContent = '0';
      input.addEventListener('input', () => {
        state.detail[key] = Number(input.value); out.textContent = input.value;
        renderPreviewDebounced(); markUnsaved();
      });
      row.append(lab, input, out); wrap.appendChild(row);
    }
  }

  /* ---------- manual crop rescoring (v8 fix 4) ---------- */
  let rescoreQueued = false;
  function rescoreManualCrop() {
    if (rescoreQueued) return;
    rescoreQueued = true;
    requestAnimationFrame(() => {
      rescoreQueued = false;
      const a = state.analysis; if (!a) return;
      const crop = inscribedCrop();
      const type = state.selectedId || 'thirds';
      const maxCrop = C.fitCrop(state.imgW / state.imgH,
        (C.RATIOS.find(r => r.id === state.ratioId) || {}).value || state.imgW / state.imgH, 1);
      const sc = C.scoreCrop(crop, type, a, state.ratioId, state.mainScene, state.auxScenes,
        { horizonFix: state.horizonFix, maxCropH: maxCrop.h, maxCropW: maxCrop.w });
      $('scoreBadge').textContent = '구도 ' + Math.round(sc.total) + '점';
      const warn = sc.headCut ? '주의: 머리가 잘리는 위치입니다. '
        : sc.faceCut ? '주의: 얼굴이 잘리는 위치입니다. '
        : sc.topCut ? '주의: 주제 윗부분이 잘리는 위치입니다. '
        : sc.boundaryShare >= 0.03 ? '주의: 주제가 경계에서 잘리는 위치입니다. '
        : sc.severPenalty >= 8 ? '주의: 주제가 경계에서 잘립니다. ' : '';
      $('reasonText').textContent = warn + C.buildReason(type, sc, a, state.ratioId, crop);
    });
  }

  /* ---------- crop drag / resize ---------- */
  function setupCropDrag() {
    const stage = $('stage'), box = $('cropBox');
    let drag = null;
    const pos = e => {
      const r = stage.getBoundingClientRect();
      return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
    };
    box.addEventListener('pointerdown', e => {
      const handle = e.target.dataset ? e.target.dataset.handle : null;
      drag = { handle, start: pos(e), crop: Object.assign({}, state.crop) };
      box.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    box.addEventListener('pointermove', e => {
      if (!drag) return;
      const p = pos(e), dx = p.x - drag.start.x, dy = p.y - drag.start.y, c0 = drag.crop;
      const ratioDef = C.RATIOS.find(r => r.id === state.ratioId);
      const aspect = state.imgW / state.imgH;
      const ratio = ratioDef && ratioDef.value ? ratioDef.value : (c0.w * aspect) / c0.h;
      if (!drag.handle) {
        state.crop.x = C.clamp(c0.x + dx, 0, 1 - c0.w);
        state.crop.y = C.clamp(c0.y + dy, 0, 1 - c0.h);
      } else {
        const right = drag.handle.includes('r'), bottom = drag.handle.includes('b');
        let w = C.clamp(c0.w + (right ? dx : -dx), 0.08, 1);
        let h = (w * aspect) / ratio;
        if (h > 1) { h = 1; w = (h * ratio) / aspect; }
        state.crop.w = w; state.crop.h = h;
        state.crop.x = right ? c0.x : C.clamp(c0.x + c0.w - w, 0, 1 - w);
        state.crop.y = bottom ? c0.y : C.clamp(c0.y + c0.h - h, 0, 1 - h);
        state.crop.x = C.clamp(state.crop.x, 0, 1 - w);
        state.crop.y = C.clamp(state.crop.y, 0, 1 - h);
      }
      positionCropBox(); markUnsaved(); rescoreManualCrop();
    });
    const end = () => { drag = null; rescoreManualCrop(); };
    box.addEventListener('pointerup', end);
    box.addEventListener('pointercancel', end);
  }

  /* ---------- loading ---------- */
  async function analyzeBitmap() {
    const longEdge = 160;
    const scale = longEdge / Math.max(state.imgW, state.imgH);
    const w = Math.max(8, Math.round(state.imgW * scale)), h = Math.max(8, Math.round(state.imgH * scale));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(state.bitmap, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    state.analysis = C.analyze(img.data, w, h);
    // v8 models: MediaPipe face boxes + U2Net subject mask, lazy-loaded with
    // heuristic fallback. Browser FaceDetector remains as an extra fallback
    // when the model download fails.
    let modelNote = '';
    if (window.PhosporaModels) {
      try {
        const m = await window.PhosporaModels.analyzeWithModels(state.bitmap,
          t => notice(t));
        const a = state.analysis;
        let applied = [];
        if (m.faces && m.faces.length && C.applyFaceBoxes(a, m.faces))
          applied.push('얼굴 ' + m.faces.length + '개 정밀 감지');
        if (m.mask && C.applySubjectMask(a, m.mask, m.maskW, m.maskH))
          applied.push('주제 영역 정밀 분석');
        a.modelInfo = { faceMs: m.faceMs, maskMs: m.maskMs, errors: m.errors };
        if (applied.length) modelNote = ' · ' + applied.join(' · ');
        else if (m.errors.length) modelNote = ' · 정밀 분석 모델을 불러오지 못해 기본 분석으로 진행합니다';
        notice(null);
      } catch (e) {
        modelNote = ' · 정밀 분석 모델을 불러오지 못해 기본 분석으로 진행합니다';
        notice(null);
      }
    }
    if (!state.analysis.faceBoxes.length && 'FaceDetector' in window) {
      try {
        const faces = await new window.FaceDetector({ fastMode: true }).detect(state.bitmap);
        if (faces && faces.length) {
          C.applyFaceBoxes(state.analysis, faces.map(f => ({
            x0: f.boundingBox.x / state.imgW, y0: f.boundingBox.y / state.imgH,
            x1: (f.boundingBox.x + f.boundingBox.width) / state.imgW,
            y1: (f.boundingBox.y + f.boundingBox.height) / state.imgH,
          })));
        }
      } catch (e) { /* heuristic fallback stays */ }
    }
    state.mainScene = state.analysis.mainScene;
    state.auxScenes = state.analysis.auxScenes.slice();
    const rec = C.recommendRatio(state.analysis, state.imgW / state.imgH);
    state.ratioId = rec.id === 'original' ? 'original' : rec.id;
    const a = state.analysis;
    $('detectNote').textContent =
      (a.hasFace ? '얼굴 감지됨'
        : a.personLikely ? '인물로 보이는 영역을 감지해 머리·발이 잘리지 않게 채점했습니다'
        : '얼굴이 감지되지 않아 주제 분포 기준으로 분석했습니다') +
      ' · 기울기 ' + a.tiltDeg.toFixed(1) + '°' + modelNote +
      (a.mainScene === 'etc' ? ' · 장면 신뢰도가 낮아 공통 기준으로 채점합니다' : '');
    $('tiltLabel').textContent = '(' + a.tiltDeg.toFixed(1) + '°)';
    $('faceNote').textContent = (a.hasFace || a.personLikely)
      ? '얼굴 영역만 밝기를 올립니다. 손·벽 등 얼굴 밖 피부색은 건드리지 않습니다.'
      : '얼굴이 감지되지 않아 이 조정은 효과가 없습니다.';
    $('flareNote').hidden = !(state.anamorphic && !a.light);
    // keystone auto suggestion for architecture
    state.keystone = state.mainScene === 'architecture' ? Math.round(C.clamp(a.tiltDeg * 4, -30, 30)) : 0;
    $('keystoneSlider').value = state.keystone; $('keystoneOut').textContent = state.keystone;
  }
  async function loadBitmap(bitmap, name) {
    state.bitmap = bitmap; state.fileName = name || 'photo';
    state.imgW = bitmap.width; state.imgH = bitmap.height;
    state.saved = false; state.rotate = 0; $('rotateSlider').value = 0; $('rotateOut').textContent = '0.0°';
    notice(null);
    await analyzeBitmap();
    $('emptyState').hidden = true;
    $('editor').hidden = false;
    $('reselectBtn').hidden = false;
    renderSceneChips(); renderRatioChips(); renderHslChips();
    updatePresetRecommendation(); updateSkyRow();
    renderPreview();
    regenerateCandidates(false);
    renderPreview();
    window.scrollTo({ top: 0 });
  }
  async function handleFile(file) {
    if (!file) return;
    const kind = C.fileKind(file.name);
    if (kind === 'raw') {
      notice('RAW 파일(' + file.name + ')은 이 앱에서 직접 열 수 없습니다.\n카메라 앱에서 RAW+JPG로 저장해 JPG를 넣거나, JPG로 변환한 뒤 다시 선택해 주세요. 구도 분석 결과는 JPG와 동일합니다.');
      return;
    }
    // HEIC: try decoding first (some browsers support it); guide only on failure.

    try {
      let bitmap;
      try { bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
      catch (e) { bitmap = await createImageBitmap(file); }
      if (Math.min(bitmap.width, bitmap.height) < 64) {
        notice('사진이 너무 작습니다(' + bitmap.width + '×' + bitmap.height + '). 분석은 진행하지만 저장 품질이 낮을 수 있습니다.');
      }
      await loadBitmap(bitmap, file.name.replace(/\.[^.]+$/, ''));
    } catch (e) {
      if (kind === 'heic')
        notice('HEIC 파일(' + file.name + ')을 이 브라우저에서 열 수 없습니다.\n갤러리에서 JPG로 변환해 저장한 뒤 다시 선택해 주세요.');
      else
        notice('사진을 열지 못했습니다. JPG·PNG·WebP 파일인지 확인해 주세요.');
    }
  }
  function makeSample() {
    const cv = document.createElement('canvas'); cv.width = 1280; cv.height = 800;
    const x = cv.getContext('2d');
    const sky = x.createLinearGradient(0, 0, 0, 460);
    sky.addColorStop(0, '#8FB4C9'); sky.addColorStop(1, '#D9C9A8');
    x.fillStyle = sky; x.fillRect(0, 0, 1280, 460);
    x.fillStyle = '#F2D492'; x.beginPath(); x.arc(1020, 150, 58, 0, 7); x.fill();
    x.fillStyle = '#5B7285'; x.beginPath(); x.moveTo(0, 460); x.lineTo(300, 210); x.lineTo(520, 390); x.lineTo(700, 260); x.lineTo(900, 460); x.closePath(); x.fill();
    x.fillStyle = '#47614F'; x.beginPath(); x.moveTo(560, 460); x.lineTo(900, 250); x.lineTo(1280, 460); x.closePath(); x.fill();
    const ground = x.createLinearGradient(0, 460, 0, 800);
    ground.addColorStop(0, '#7D9474'); ground.addColorStop(1, '#3E5539');
    x.fillStyle = ground; x.fillRect(0, 460, 1280, 340);
    for (let i = 0; i < 2600; i++) {
      x.fillStyle = 'rgba(' + (40 + Math.random() * 70) + ',' + (90 + Math.random() * 70) + ',50,.5)';
      x.fillRect(Math.random() * 1280, 460 + Math.random() * 340, 3, 3);
    }
    // person silhouette right of center
    x.fillStyle = '#6E2A32'; x.fillRect(838, 520, 44, 150);
    x.fillStyle = '#DFAE87'; x.beginPath(); x.arc(860, 492, 27, 0, 7); x.fill();
    x.fillStyle = '#2E2A33'; x.fillRect(842, 668, 15, 92); x.fillRect(864, 668, 15, 92);
    createImageBitmap(cv).then(bmp => loadBitmap(bmp, 'sample'));
  }

  /* ---------- save (strip processing) ---------- */
  async function save() {
    if (!state.bitmap) return;
    const btn = $('saveBtn'); btn.disabled = true; btn.textContent = '저장 중…';
    $('saveStatus').textContent = '';
    try {
      const c = inscribedCrop();
      let outW = Math.round(c.w * state.imgW), outH = Math.round(c.h * state.imgH);
      const MAX_PIXELS = 60000000, MAX_SIDE = 16000;
      let downscaled = false;
      while (outW * outH > MAX_PIXELS || outW > MAX_SIDE || outH > MAX_SIDE) {
        outW = Math.round(outW * 0.8); outH = Math.round(outH * 0.8); downscaled = true;
      }
      if (downscaled) notice('기기 한계로 장변 ' + Math.max(outW, outH) + 'px로 줄여 저장합니다. 원본 해상도 저장은 이 기기 캔버스 한계를 넘었습니다.');
      const out = document.createElement('canvas'); out.width = outW; out.height = outH;
      const octx = out.getContext('2d');
      const stripH = 256, overlap = 3; // soften radius 2 + sharpen 1
      const sharpAmt = sharpAmount();
      for (let y0 = 0; y0 < outH; y0 += stripH) {
        const hh = Math.min(stripH, outH - y0);
        const padTop = y0 > 0 ? overlap : 0, padBot = y0 + hh < outH ? overlap : 0;
        const strip = document.createElement('canvas');
        strip.width = outW; strip.height = hh + padTop + padBot;
        const sctx = strip.getContext('2d', { willReadFrequently: true });
        const srcY = (c.y + (y0 - padTop) / outH * c.h) * state.imgH;
        const srcH = (hh + padTop + padBot) / outH * c.h * state.imgH;
        drawTransformed(sctx, outW, strip.height, { x: c.x * state.imgW, y: srcY, w: c.w * state.imgW, h: srcH });
        const img = sctx.getImageData(0, 0, outW, strip.height);
        C.applyColor(img.data, outW, strip.height, colorParams(c, c), 0, y0 - padTop, outW, outH);
        if (!moodOff()) C.soften(img.data, outW, strip.height, state.detail.softness);
        C.sharpen(img.data, outW, strip.height, sharpAmt);
        sctx.putImageData(img, 0, 0);
        octx.drawImage(strip, 0, padTop, outW, hh, 0, y0, outW, hh);
        strip.width = 0; strip.height = 0;
        await new Promise(r => setTimeout(r, 0));
      }
      const type = state.format === 'png' ? 'image/png' : 'image/jpeg';
      const blob = await new Promise(res => out.toBlob(res, type, 0.92));
      out.width = 0; out.height = 0;
      if (!blob) throw new Error('encode failed');
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = state.fileName + '_phospora.' + (state.format === 'png' ? 'png' : 'jpg');
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 4000);
      state.saved = true;
      $('saveStatus').textContent = '저장했습니다 · ' + outW + '×' + outH + ' · ' + (blob.size / 1024 / 1024).toFixed(1) + 'MB · EXIF 미포함';
      checkForUpdate();
    } catch (e) {
      $('saveStatus').textContent = '저장에 실패했습니다. 사진이 너무 크면 비율을 바꿔 크롭을 줄인 뒤 다시 시도해 주세요.';
    } finally {
      btn.disabled = false; btn.textContent = '원본 해상도로 저장';
    }
  }

  /* ---------- wiring ---------- */
  function markUnsaved() { state.saved = false; }
  function init() {
    $('versionBadge').textContent = APP_VERSION;
    $('footVersion').textContent = APP_VERSION;
    buildDetailSliders(); setupCropDrag();
    const fileInput = $('fileInput');
    $('pickBtn').addEventListener('click', () => fileInput.click());
    $('reselectBtn').addEventListener('click', () => fileInput.click());
    $('sampleBtn').addEventListener('click', makeSample);
    fileInput.addEventListener('change', () => { handleFile(fileInput.files[0]); fileInput.value = ''; });
    $('allCandBtn').addEventListener('click', () => { state.showAll = !state.showAll; renderCandidates(); });
    $('horizonToggle').addEventListener('change', e => {
      state.horizonFix = e.target.checked;
      renderPreview(); regenerateCandidates(true); markUnsaved();
    });
    $('rotateSlider').addEventListener('input', e => {
      state.rotate = Number(e.target.value);
      $('rotateOut').textContent = state.rotate.toFixed(1) + '°';
      renderPreviewDebounced(); positionCropBox(); markUnsaved();
    });
    $('rotateSlider').addEventListener('change', () => regenerateCandidates(true));
    $('keystoneSlider').addEventListener('input', e => {
      state.keystone = Number(e.target.value);
      $('keystoneOut').textContent = state.keystone;
      renderPreviewDebounced(); markUnsaved();
    });
    $('intensitySlider').addEventListener('input', e => {
      state.intensity = Number(e.target.value);
      $('intensityOut').textContent = state.intensity;
      renderPreviewDebounced(); markUnsaved();
    });
    $('anamorphicToggle').addEventListener('change', e => {
      state.anamorphic = e.target.checked;
      $('flareNote').hidden = !(state.anamorphic && state.analysis && !state.analysis.light);
      renderPreview(); markUnsaved();
    });
    $('detailToggle').addEventListener('click', () => {
      const panel = $('detailPanel'), open = panel.hidden;
      panel.hidden = !open;
      $('detailToggle').setAttribute('aria-expanded', String(open));
      $('detailChevron').textContent = open ? '▴' : '▾';
    });
    $('faceSlider').addEventListener('input', e => {
      state.detail.faceBrighten = Number(e.target.value);
      $('faceOut').textContent = e.target.value;
      renderPreviewDebounced(); markUnsaved();
    });
    const hslWarnCheck = () => {
      const cur = state.hsl[state.hslSector];
      $('hslWarn').hidden = !(Math.abs(cur.sat) >= 45 || Math.abs(cur.light) >= 40);
    };
    $('hslSat').addEventListener('input', e => {
      state.hsl[state.hslSector].sat = Number(e.target.value);
      $('hslSatOut').textContent = e.target.value;
      hslWarnCheck(); renderPreviewDebounced(); markUnsaved();
    });
    $('hslLight').addEventListener('input', e => {
      state.hsl[state.hslSector].light = Number(e.target.value);
      $('hslLightOut').textContent = e.target.value;
      hslWarnCheck(); renderPreviewDebounced(); markUnsaved();
    });
    $('detailReset').addEventListener('click', () => {
      const mood = { subjectEmphasis: state.detail.subjectEmphasis, softness: state.detail.softness,
        sky: state.detail.sky, lightBoost: state.detail.lightBoost };
      state.detail = Object.assign({}, C.DETAIL_DEFAULTS, mood);
      C.HUE_SECTORS.forEach(s => state.hsl[s.id] = { sat: 0, light: 0 });
      buildDetailSliders();
      $('faceSlider').value = 0; $('faceOut').textContent = '0';
      $('hslSat').value = 0; $('hslSatOut').textContent = '0';
      $('hslLight').value = 0; $('hslLightOut').textContent = '0';
      renderPreview(); markUnsaved();
    });
    document.querySelectorAll('#formatChips .chip').forEach(chip => {
      chip.addEventListener('click', () => {
        state.format = chip.dataset.format;
        document.querySelectorAll('#formatChips .chip').forEach(c => c.classList.toggle('on', c === chip));
        const mp = state.imgW * state.imgH / 1e6;
        $('formatNote').textContent = state.format === 'png'
          ? 'PNG는 파일 용량이 큽니다' + (mp > 12 ? ' (이 사진은 약 ' + mp.toFixed(0) + 'MP라 수십 MB가 될 수 있습니다)' : '') + '. EXIF·위치 정보는 포함되지 않습니다.'
          : 'EXIF·위치 정보는 저장본에 포함되지 않습니다.';
      });
    });
    const compare = $('compareBtn');
    const cmpOn = e => { e.preventDefault(); state.comparing = true; renderPreview(); };
    const cmpOff = () => { if (state.comparing) { state.comparing = false; renderPreview(); } };
    compare.addEventListener('pointerdown', cmpOn);
    compare.addEventListener('pointerup', cmpOff);
    compare.addEventListener('pointerleave', cmpOff);
    compare.addEventListener('pointercancel', cmpOff);
    document.querySelectorAll('#toneRow .tone').forEach(btn => {
      btn.addEventListener('click', () => {
        state.toneDir = btn.dataset.tone;
        document.querySelectorAll('#toneRow .tone').forEach(b => b.classList.toggle('on', b === btn));
        renderPreview(); markUnsaved();
      });
    });
    const moodWire = (sliderId, outId, key) => {
      $(sliderId).addEventListener('input', e => {
        state.detail[key] = Number(e.target.value);
        $(outId).textContent = e.target.value;
        renderPreviewDebounced(); markUnsaved();
      });
    };
    moodWire('subjectSlider', 'subjectOut', 'subjectEmphasis');
    moodWire('softSlider', 'softOut', 'softness');
    moodWire('skySlider', 'skyOut', 'sky');
    moodWire('lightSlider', 'lightOut', 'lightBoost');
    const refInput = $('refInput');
    $('refPickBtn').addEventListener('click', () => refInput.click());
    refInput.addEventListener('change', async () => {
      const file = refInput.files[0]; refInput.value = '';
      if (!file) return;
      try {
        let bmp;
        try { bmp = await createImageBitmap(file, { imageOrientation: 'from-image' }); }
        catch (e) { bmp = await createImageBitmap(file); }
        const scale = 160 / Math.max(bmp.width, bmp.height);
        const w = Math.max(8, Math.round(bmp.width * scale)), h = Math.max(8, Math.round(bmp.height * scale));
        const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
        const ctx = cv.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bmp, 0, 0, w, h);
        const img = ctx.getImageData(0, 0, w, h);
        state.reference = Object.assign(C.analyzeReference(img.data, w, h), { strength: 0.65 });
        state.referenceName = file.name;
        $('refDesc').textContent = '"' + file.name + '" 색감을 따라 적용 중입니다. 강도는 자동으로 맞춰집니다.';
        $('refClearBtn').hidden = false;
        renderPreview(); markUnsaved();
      } catch (e) {
        notice('참고 사진을 열지 못했습니다. JPG·PNG·WebP 파일인지 확인해 주세요.');
      }
    });
    $('refClearBtn').addEventListener('click', () => {
      state.reference = null; state.referenceName = '';
      $('refDesc').textContent = '마음에 드는 사진의 색감을 이 사진에 맞춰 적용합니다';
      $('refClearBtn').hidden = true;
      renderPreview(); markUnsaved();
    });
    $('saveBtn').addEventListener('click', save);
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
    checkForUpdate();
    setInterval(checkForUpdate, 5 * 60 * 1000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) checkForUpdate(); });
    // test hook (used by headless verification)
    window.__phospora = { state, loadBitmap, makeSample, save, core: C };
  }

  /* ---------- forced auto update (deferred while editing) ---------- */
  let updatePending = false;
  async function checkForUpdate() {
    try {
      const res = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
      if (!res.ok) return;
      const data = await res.json();
      if (!data.version || data.version === APP_VERSION) return;
      updatePending = true;
      const busy = state.bitmap && !state.saved;
      if (busy) {
        const u = $('updateStatus');
        u.textContent = '새 버전(' + data.version + ')이 있습니다. 저장한 뒤 자동으로 업데이트됩니다.';
        u.hidden = false;
        return;
      }
      const key = 'phospora-reloaded-' + data.version;
      if (sessionStorage.getItem(key)) return;
      sessionStorage.setItem(key, '1');
      if ('caches' in window) {
        const keys = await caches.keys();
        // keep the downloaded model cache across app updates
        await Promise.all(keys.filter(k => k !== 'phospora-models').map(k => caches.delete(k)));
      }
      if (navigator.serviceWorker) {
        const reg = await navigator.serviceWorker.getRegistration();
        if (reg) await reg.update().catch(() => {});
      }
      location.reload();
    } catch (e) { /* offline: keep current build */ }
  }

  document.addEventListener('DOMContentLoaded', init);
})();
