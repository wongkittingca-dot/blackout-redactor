import { createWorker } from 'tesseract.js';

let workerPromise = null;
let progressListener = null;

async function resolveReachableOcrBase(preferredRelative = './ocr/') {
  const candidates = [];
  const addCandidate = (rel, base) => {
    try {
      const u = new URL(rel, base).href.replace(/\/?$/, '/');
      if (!candidates.includes(u)) candidates.push(u);
    } catch {}
  };

  if (typeof window !== 'undefined' && window.location?.href) {
    // Normalize directory URL even when /jw is visited without trailing slash
    const href = window.location.href;
    addCandidate(preferredRelative, href);
    addCandidate('./ocr/', href);
    addCandidate('../ocr/', href);
  }
  try {
    if (import.meta?.url) {
      addCandidate('../ocr/', import.meta.url);
      addCandidate('../../ocr/', import.meta.url);
    }
  } catch {}

  for (const base of candidates) {
    try {
      const resp = await fetch(`${base}worker.min.js`, { method: 'HEAD' });
      if (resp && resp.ok) return base;
    } catch {}
  }
  return candidates[0] || './ocr/';
}

async function getOcrWorker(ocrBasePath = './ocr/') {
  if (!workerPromise) {
    workerPromise = (async () => {
      const base = await resolveReachableOcrBase(ocrBasePath);
      return createWorker('eng', 1, {
        workerPath: `${base}worker.min.js`,
        corePath: `${base}tesseract-core-lstm.wasm.js`,
        langPath: base.replace(/\/$/, ''),
        workerBlobURL: false,
        logger: (m) => {
          if (typeof progressListener === 'function') {
            progressListener(m);
          }
        },
      });
    })().catch((err) => {
      workerPromise = null;
      const msg =
        (err && typeof err.message === 'string' && err.message) ||
        (typeof err === 'string' && err) ||
        (err && err.type ? `OCR worker error (${err.type})` : 'Could not initialize local OCR worker.');
      throw new Error(msg);
    });
  }
  return workerPromise;
}

/**
 * Optionally upscale small screenshots and boost grayscale contrast
 * to improve Tesseract accuracy on crisp UI screen caps.
 */
async function prepareImageForOcr(imageBlob, enhanceContrast = true) {
  const url = URL.createObjectURL(imageBlob);
  try {
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode pasted image.'));
      el.src = url;
    });

    const srcW = img.naturalWidth || img.width || 1;
    const srcH = img.naturalHeight || img.height || 1;
    const scale = srcW < 1000 ? 2 : 1;

    const canvas = document.createElement('canvas');
    canvas.width = Math.min(3200, Math.round(srcW * scale));
    canvas.height = Math.min(3200, Math.round(srcH * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    if (enhanceContrast) {
      const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const d = imgData.data;

      // Estimate average luminance to detect dark-mode screenshots and invert cleanly
      let lumSum = 0;
      const sampleStep = Math.max(4, Math.floor(d.length / 4000) * 4);
      let samples = 0;
      for (let i = 0; i < d.length; i += sampleStep) {
        lumSum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        samples++;
      }
      const isDarkBg = samples > 0 && lumSum / samples < 110;

      for (let i = 0; i < d.length; i += 4) {
        let g = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        if (isDarkBg) g = 255 - g;
        // Mild S-curve contrast boost
        g = Math.max(0, Math.min(255, (g - 128) * 1.35 + 128));
        d[i] = g;
        d[i + 1] = g;
        d[i + 2] = g;
        d[i + 3] = 255;
      }
      ctx.putImageData(imgData, 0, 0);
    }

    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Run 100% local WebAssembly OCR (Tesseract LSTM) on an image File or Blob.
 */
export async function recognizeImageText(imageBlob, options = {}) {
  const { ocrBasePath = './ocr/', enhanceContrast = true, onProgress } = options;

  if (typeof window !== 'undefined' && window.location.protocol === 'file:') {
    throw new Error(
      'Offline OCR requires WebAssembly Worker loading over HTTP(S) (use the installed PWA or GitHub Pages URL rather than file://).'
    );
  }

  progressListener = (m) => {
    if (!onProgress) return;
    const statusMap = {
      'loading tesseract core': 'Loading local OCR engine…',
      'initializing tesseract': 'Initializing OCR engine…',
      'loading language traineddata': 'Loading local English model…',
      'initializing api': 'Preparing recognition…',
      'recognizing text': 'Reading text from image…',
    };
    const label = statusMap[m.status] || m.status || 'Reading image…';
    const pct = typeof m.progress === 'number' ? Math.round(m.progress * 100) : 0;
    onProgress({ label, pct });
  };

  try {
    onProgress?.({ label: 'Preparing image…', pct: 5 });
    const canvas = await prepareImageForOcr(imageBlob, enhanceContrast);
    const worker = await getOcrWorker(ocrBasePath);
    const result = await worker.recognize(canvas);
    const text = (result?.data?.text || '').replace(/\n{3,}/g, '\n\n').trim();
    const confidence = Math.round(result?.data?.confidence || 0);
    return { text, confidence };
  } finally {
    progressListener = null;
  }
}
