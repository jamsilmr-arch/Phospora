/* Phospora model integration (v8): MediaPipe FaceDetector + U2Net subject mask.
   Lazy-loaded at photo-analysis time from pinned CDN builds; first download is
   cached by the service worker (phospora-models cache). Inference runs entirely
   on-device: only model/runtime files are fetched, photos never leave the device.
   Any failure (offline, unsupported, timeout) resolves to nulls so the caller
   falls back to the heuristic analysis.
   Licenses: MediaPipe Apache-2.0, U2-Net Apache-2.0, ONNX Runtime MIT. */
(function () {
  'use strict';
  const MP_VERSION = '0.10.14';
  const MP_BUNDLE = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + MP_VERSION + '/vision_bundle.mjs';
  const MP_WASM = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@' + MP_VERSION + '/wasm';
  const MP_MODEL = 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite';
  const ORT_VERSION = '1.20.1';
  const ORT_JS = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@' + ORT_VERSION + '/dist/ort.wasm.min.js';
  const ORT_WASM_DIR = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@' + ORT_VERSION + '/dist/';
  // rembg's GitHub release asset has no CORS headers, so the byte-identical
  // Hugging Face mirror is used (SHA-256 verified against the rembg release:
  // 309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8).
  const U2NET_MODEL = 'https://huggingface.co/nfa04/u2netp-onnx/resolve/main/u2netp.onnx';
  const TIMEOUT_MS = 45000;

  let faceDetectorPromise = null;
  let ortSessionPromise = null;

  function withTimeout(promise, ms, label) {
    return Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(label + ' timeout')), ms)),
    ]);
  }
  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src; s.onload = resolve; s.onerror = () => reject(new Error('script load failed: ' + src));
      document.head.appendChild(s);
    });
  }
  function scaledCanvas(bitmap, longEdge) {
    const scale = Math.min(1, longEdge / Math.max(bitmap.width, bitmap.height));
    const w = Math.max(8, Math.round(bitmap.width * scale));
    const h = Math.max(8, Math.round(bitmap.height * scale));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d', { willReadFrequently: true }).drawImage(bitmap, 0, 0, w, h);
    return cv;
  }

  let faceFilesetPromise = null;
  async function makeFaceDetector(delegate) {
    if (!faceFilesetPromise) {
      faceFilesetPromise = (async () => {
        const vision = await import(/* @vite-ignore */ MP_BUNDLE);
        const fileset = await vision.FilesetResolver.forVisionTasks(MP_WASM);
        return { vision, fileset };
      })();
      faceFilesetPromise.catch(() => { faceFilesetPromise = null; });
    }
    const { vision, fileset } = await faceFilesetPromise;
    return vision.FaceDetector.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MP_MODEL, delegate },
      runningMode: 'IMAGE',
      minDetectionConfidence: 0.5,
    });
  }
  async function getFaceDetector() {
    if (!faceDetectorPromise) {
      // CPU first: single-image BlazeFace is fast on CPU and avoids WebGL
      // context failures seen with the GPU delegate on some devices.
      faceDetectorPromise = makeFaceDetector('CPU').catch(() => makeFaceDetector('GPU'));
      faceDetectorPromise.catch(() => { faceDetectorPromise = null; });
    }
    return faceDetectorPromise;
  }

  async function detectFaces(bitmap) {
    const cv = scaledCanvas(bitmap, 1024);
    let detector = await withTimeout(getFaceDetector(), TIMEOUT_MS, 'mediapipe load');
    const t0 = performance.now();
    let result;
    try {
      result = detector.detect(cv);
    } catch (e) {
      // A delegate can create successfully yet fail at detect time:
      // retry once on the other delegate.
      faceDetectorPromise = makeFaceDetector('GPU');
      detector = await withTimeout(faceDetectorPromise, TIMEOUT_MS, 'mediapipe retry load');
      result = detector.detect(cv);
    }
    const ms = performance.now() - t0;
    const boxes = (result.detections || []).map(d => {
      const b = d.boundingBox;
      return {
        x0: b.originX / cv.width, y0: b.originY / cv.height,
        x1: (b.originX + b.width) / cv.width, y1: (b.originY + b.height) / cv.height,
        score: d.categories && d.categories[0] ? d.categories[0].score : null,
      };
    });
    return { boxes, ms };
  }

  async function getOrtSession() {
    if (!ortSessionPromise) {
      ortSessionPromise = (async () => {
        if (!window.ort) await loadScript(ORT_JS);
        const ort = window.ort;
        ort.env.wasm.wasmPaths = ORT_WASM_DIR;
        ort.env.wasm.numThreads = 1; // GitHub Pages has no COOP/COEP for SAB threads
        ort.env.wasm.simd = true;
        const res = await fetch(U2NET_MODEL);
        if (!res.ok) throw new Error('u2net model HTTP ' + res.status);
        const buf = await res.arrayBuffer();
        return ort.InferenceSession.create(buf, { executionProviders: ['wasm'] });
      })();
      ortSessionPromise.catch(() => { ortSessionPromise = null; });
    }
    return ortSessionPromise;
  }

  async function subjectMask(bitmap) {
    const session = await withTimeout(getOrtSession(), TIMEOUT_MS, 'u2net load');
    const ort = window.ort;
    const SIZE = 320;
    const cv = document.createElement('canvas'); cv.width = SIZE; cv.height = SIZE;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, SIZE, SIZE);
    const img = ctx.getImageData(0, 0, SIZE, SIZE).data;
    // rembg preprocessing: divide by max pixel, then ImageNet mean/std
    let maxPx = 1;
    for (let i = 0; i < img.length; i += 4)
      maxPx = Math.max(maxPx, img[i], img[i + 1], img[i + 2]);
    const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
    const input = new Float32Array(3 * SIZE * SIZE);
    for (let i = 0; i < SIZE * SIZE; i++) {
      for (let c = 0; c < 3; c++)
        input[c * SIZE * SIZE + i] = (img[i * 4 + c] / maxPx - mean[c]) / std[c];
    }
    const t0 = performance.now();
    const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, SIZE, SIZE]) });
    const ms = performance.now() - t0;
    const pred = out[session.outputNames[0]].data;
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < pred.length; i++) { if (pred[i] < mn) mn = pred[i]; if (pred[i] > mx) mx = pred[i]; }
    const range = Math.max(1e-6, mx - mn);
    // downsample 320x320 -> 160x160 by 2x2 max for storage/sampling
    const MW = 160, MH = 160;
    const mask = new Float32Array(MW * MH);
    for (let y = 0; y < MH; y++) for (let x = 0; x < MW; x++) {
      let v = 0;
      for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++)
        v = Math.max(v, (pred[(y * 2 + dy) * SIZE + x * 2 + dx] - mn) / range);
      mask[y * MW + x] = v;
    }
    return { mask, w: MW, h: MH, ms };
  }

  // Runs both models; each independently falls back to null on failure.
  // onStatus(text) reports loading progress for the existing status area.
  async function analyzeWithModels(bitmap, onStatus) {
    const say = t => { if (onStatus) onStatus(t); };
    say('정밀 분석 모델을 불러오는 중입니다. 처음 한 번만 내려받습니다.');
    const [faceRes, maskRes] = await Promise.allSettled([
      withTimeout(detectFaces(bitmap), TIMEOUT_MS, 'face'),
      withTimeout(subjectMask(bitmap), TIMEOUT_MS, 'mask'),
    ]);
    const result = { faces: null, faceMs: null, mask: null, maskMs: null, errors: [] };
    if (faceRes.status === 'fulfilled') { result.faces = faceRes.value.boxes; result.faceMs = faceRes.value.ms; }
    else result.errors.push('얼굴 모델: ' + (faceRes.reason && faceRes.reason.message || faceRes.reason));
    if (maskRes.status === 'fulfilled') {
      result.mask = maskRes.value.mask; result.maskW = maskRes.value.w;
      result.maskH = maskRes.value.h; result.maskMs = maskRes.value.ms;
    } else result.errors.push('주제 모델: ' + (maskRes.reason && maskRes.reason.message || maskRes.reason));
    return result;
  }

  window.PhosporaModels = {
    analyzeWithModels,
    versions: { mediapipe: MP_VERSION, onnxruntime: ORT_VERSION },
  };
})();
