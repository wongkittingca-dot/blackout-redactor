import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
import { PDFDocument } from 'pdf-lib';
import { detectPII, formatReplacement } from '../pii/engine.js';

// Polyfill Promise.try for older Android WebViews / Node 22
if (typeof Promise.try !== 'function') {
  Promise.try = function (fn, ...args) {
    return new Promise((resolve) => resolve(fn(...args)));
  };
}

// Register pdf.js worker in-process so 100% offline / file:// / sandboxed PWA works with zero network fetches
if (typeof globalThis !== 'undefined' && !globalThis.pdfjsWorker) {
  globalThis.pdfjsWorker = pdfjsWorker;
}

/**
 * Compute normalized [0..1] viewport-space bounding boxes for every text item on a PDF page,
 * concatenating items into readable text while tracking character -> box spans.
 */
function buildPageTextMap(textContent, viewport) {
  const items = textContent.items || [];
  let pageText = '';
  const spans = [];

  let prevY = null;
  let prevEndX = null;

  for (const item of items) {
    if (!item || typeof item.str !== 'string') continue;
    const str = item.str;
    if (str.length === 0) {
      if (item.hasEOL && pageText.length > 0 && !pageText.endsWith('\n')) {
        pageText += '\n';
        prevY = null;
        prevEndX = null;
      }
      continue;
    }

    // Transform PDF text matrix into viewport pixel coordinates (origin top-left)
    const tx = pdfjsLib.Util.transform(viewport.transform, item.transform);
    const fontHeight = Math.hypot(tx[2], tx[3]) || Math.abs(item.height * viewport.scale) || 12;
    const xPx = tx[4];
    const baselineYPx = tx[5];
    const widthPx = Math.max(1, (item.width || 0) * viewport.scale);
    const topPx = baselineYPx - fontHeight * 0.88;
    const heightPx = fontHeight * 1.18;

    // Insert line break or space based on geometric proximity
    if (prevY !== null) {
      const dy = Math.abs(baselineYPx - prevY);
      if (dy > fontHeight * 0.55) {
        if (!pageText.endsWith('\n')) pageText += '\n';
      } else if (prevEndX !== null) {
        const gap = xPx - prevEndX;
        if (gap > fontHeight * 0.18 && !pageText.endsWith(' ') && !str.startsWith(' ')) {
          pageText += ' ';
        }
      }
    }

    const start = pageText.length;
    pageText += str;
    const end = pageText.length;

    spans.push({
      start,
      end,
      str,
      // Normalized coordinates [0..1]
      nx: xPx / viewport.width,
      ny: topPx / viewport.height,
      nw: widthPx / viewport.width,
      nh: heightPx / viewport.height,
    });

    prevY = baselineYPx;
    prevEndX = xPx + widthPx;

    if (item.hasEOL && !pageText.endsWith('\n')) {
      pageText += '\n';
      prevY = null;
      prevEndX = null;
    }
  }

  return { pageText, spans };
}

let _measureCtx = null;
function getMeasureCtx() {
  if (_measureCtx !== null) return _measureCtx;
  try {
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      const ctx = c.getContext('2d');
      if (ctx && typeof ctx.measureText === 'function') {
        ctx.font = '16px Helvetica, Arial, sans-serif';
        _measureCtx = ctx;
        return _measureCtx;
      }
    }
  } catch {}
  _measureCtx = false;
  return false;
}

function estimateProportionalWidth(str) {
  if (!str) return 0;
  const ctx = getMeasureCtx();
  if (ctx) {
    const w = ctx.measureText(str).width;
    if (w > 0) return w;
  }
  // Proportional glyph width fallback (Helvetica-like ratios) for non-canvas environments
  let total = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if ("ilI1.,:;|!'` ".includes(ch)) total += 0.36;
    else if ('rtfjt()-/[]'.includes(ch)) total += 0.5;
    else if ('MWm@%#&'.includes(ch)) total += 1.38;
    else if (/[A-Z]/.test(ch)) total += 1.1;
    else if (/[0-9]/.test(ch)) total += 0.92;
    else total += 0.85;
  }
  return total;
}

/**
 * Given a character range [localStart, localEnd] on a page, compute tight normalized boxes
 * using proportional glyph width ratios inside each contributing span, plus safety padding
 * so zero edge characters ever peek outside the burned redaction bar.
 */
function computeBoxesForRange(spans, localStart, localEnd) {
  const rawBoxes = [];

  for (const sp of spans) {
    const ovStart = Math.max(localStart, sp.start);
    const ovEnd = Math.min(localEnd, sp.end);
    if (ovStart >= ovEnd) continue;

    const fullStr = sp.str || '';
    const relStart = ovStart - sp.start;
    const relEnd = ovEnd - sp.start;

    let fracStart = 0;
    let fracEnd = 1;
    if (fullStr.length > 0 && (relStart > 0 || relEnd < fullStr.length)) {
      const fullW = estimateProportionalWidth(fullStr);
      if (fullW > 0) {
        fracStart = estimateProportionalWidth(fullStr.slice(0, relStart)) / fullW;
        fracEnd = estimateProportionalWidth(fullStr.slice(0, relEnd)) / fullW;
      } else {
        fracStart = relStart / fullStr.length;
        fracEnd = relEnd / fullStr.length;
      }
    }

    const padX = 0.0055;
    const padY = 0.0025;
    const x = sp.nx + sp.nw * fracStart;
    const w = Math.max(0.006, sp.nw * (fracEnd - fracStart));
    const clampedX = Math.max(0, x - padX);
    const clampedY = Math.max(0, sp.ny - padY);
    rawBoxes.push({
      x: clampedX,
      y: clampedY,
      w: Math.min(1 - clampedX, w + padX * 2),
      h: Math.min(1 - clampedY, sp.nh + padY * 2),
    });
  }

  if (rawBoxes.length <= 1) return rawBoxes;

  // Merge boxes on the same visual line
  rawBoxes.sort((a, b) => (Math.abs(a.y - b.y) < 0.008 ? a.x - b.x : a.y - b.y));
  const merged = [rawBoxes[0]];
  for (let i = 1; i < rawBoxes.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = rawBoxes[i];
    const sameLine = Math.abs(prev.y - cur.y) < Math.max(prev.h, cur.h) * 0.6;
    const horizontalClose = cur.x <= prev.x + prev.w + 0.025;
    if (sameLine && horizontalClose) {
      const right = Math.max(prev.x + prev.w, cur.x + cur.w);
      const bottom = Math.max(prev.y + prev.h, cur.y + cur.h);
      prev.x = Math.min(prev.x, cur.x);
      prev.y = Math.min(prev.y, cur.y);
      prev.w = right - prev.x;
      prev.h = bottom - prev.y;
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

export async function loadPdfDocument(file) {
  const arrayBuffer = await file.arrayBuffer();
  const dataCopy = new Uint8Array(arrayBuffer.slice(0));

  const loadingTask = pdfjsLib.getDocument({
    data: dataCopy,
    disableWorkerRendering: true,
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const pdfProxy = await loadingTask.promise;

  // Inspect PDF metadata
  const metadataKeys = [];
  try {
    const meta = await pdfProxy.getMetadata();
    const info = meta?.info || {};
    for (const key of ['Author', 'Title', 'Subject', 'Creator', 'Producer', 'Keywords']) {
      if (info[key] && String(info[key]).trim()) {
        metadataKeys.push(`${key}: ${String(info[key]).trim().slice(0, 32)}`);
      }
    }
  } catch {
    // Ignore metadata read errors
  }

  const pages = [];
  for (let pageNum = 1; pageNum <= pdfProxy.numPages; pageNum++) {
    const page = await pdfProxy.getPage(pageNum);
    const viewport = page.getViewport({ scale: 1.0 });
    const textContent = await page.getTextContent();
    const { pageText, spans } = buildPageTextMap(textContent, viewport);

    pages.push({
      pageNumber: pageNum,
      widthPt: viewport.width,
      heightPt: viewport.height,
      text: pageText,
      spans,
    });
  }

  const previewText = pages
    .map((p) => `--- Page ${p.pageNumber} ---\n${p.text}`)
    .join('\n\n');

  return {
    type: 'pdf',
    ext: 'pdf',
    fileName: file.name,
    mimeType: 'application/pdf',
    arrayBuffer,
    pdfProxy,
    numPages: pdfProxy.numPages,
    pages,
    previewText,
    metadataKeys,
  };
}

export function scanPdfDocument(doc, options) {
  const allMatches = [];
  let globalOffset = 0;

  for (const page of doc.pages) {
    const header = `--- Page ${page.pageNumber} ---\n`;
    globalOffset += header.length;

    const pageMatches = detectPII(page.text, options);
    for (const m of pageMatches) {
      const boxes = computeBoxesForRange(page.spans, m.start, m.end);
      allMatches.push({
        ...m,
        id: `p${page.pageNumber}_${m.start}_${m.end}`,
        pageNumber: page.pageNumber,
        localStart: m.start,
        localEnd: m.end,
        start: globalOffset + m.start,
        end: globalOffset + m.end,
        boxes,
      });
    }

    globalOffset += page.text.length + 2; // matches '\n\n' joiner
  }

  return { matches: allMatches };
}

/**
 * Render a PDF page to an HTMLCanvasElement for interactive mobile preview.
 */
export async function renderPdfPageToCanvas(doc, pageNumber, canvas, targetWidthPx = 720) {
  const page = await doc.pdfProxy.getPage(pageNumber);
  const baseViewport = page.getViewport({ scale: 1.0 });
  const scale = Math.min(2.5, Math.max(0.75, targetWidthPx / baseViewport.width));
  const viewport = page.getViewport({ scale });

  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(viewport.width * dpr);
  canvas.height = Math.round(viewport.height * dpr);
  canvas.style.width = '100%';
  canvas.style.height = 'auto';

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  const renderViewport = page.getViewport({ scale: scale * dpr });
  await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

  return { width: viewport.width, height: viewport.height };
}

/**
 * Draw burned-in irreversible redaction bars directly onto a 2D canvas context.
 */
function paintRedactionBoxes(ctx, widthPx, heightPx, boxes, style, customText) {
  ctx.save();
  for (const item of boxes) {
    const rx = Math.max(0, Math.floor(item.x * widthPx) - 1);
    const ry = Math.max(0, Math.floor(item.y * heightPx) - 1);
    const rw = Math.min(widthPx - rx, Math.ceil(item.w * widthPx) + 2);
    const rh = Math.min(heightPx - ry, Math.ceil(item.h * heightPx) + 2);

    ctx.fillStyle = '#0D0E11';
    ctx.fillRect(rx, ry, rw, rh);

    if (style !== 'block' && rh >= 12 && rw >= 30) {
      const label =
        item.manual
          ? style === 'custom'
            ? customText || '[REDACTED]'
            : '[REDACTED]'
          : formatReplacement(item.text || '', item.category, style, customText);

      const fontSize = Math.max(8, Math.min(rh * 0.65, 18));
      ctx.font = `600 ${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
      ctx.fillStyle = '#F5F4F0';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';

      // Clip text inside redaction box so it never bleeds out
      ctx.save();
      ctx.beginPath();
      ctx.rect(rx + 2, ry, Math.max(0, rw - 4), rh);
      ctx.clip();
      ctx.fillText(label, rx + rw / 2, ry + rh / 2 + 0.5);
      ctx.restore();
    }
  }
  ctx.restore();
}

/**
 * True Irreversible PDF Redaction:
 * Renders each PDF page to pixels at crisp resolution, permanently burns opaque
 * redaction bars over the pixels (destroying underlying text streams completely),
 * and assembles a fresh, metadata-scrubbed PDF with pdf-lib.
 */
export async function exportPdfDocument(doc, matches, options = {}, manualBoxes = [], onProgress) {
  const style = options.style || 'block';
  const customText = options.customText || '[REDACTED]';
  const scrubMetadata = options.scrubMetadata !== false;
  const dpiScale = options.highResPdf ? 2.5 : 2.0; // 144 DPI standard / 180 DPI high-res (memory-safe on Android)

  const activeMatches = matches.filter((m) => m.enabled);
  const outPdf = await PDFDocument.create();

  for (let pageNum = 1; pageNum <= doc.numPages; pageNum++) {
    if (onProgress) {
      onProgress(pageNum, doc.numPages);
    }

    const page = await doc.pdfProxy.getPage(pageNum);
    const baseViewport = page.getViewport({ scale: 1.0 });
    const renderViewport = page.getViewport({ scale: dpiScale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.round(renderViewport.width);
    canvas.height = Math.round(renderViewport.height);
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({ canvasContext: ctx, viewport: renderViewport }).promise;

    // Collect all enabled auto-detected + manual boxes for this page
    const pageBoxes = [];
    for (const m of activeMatches) {
      if (m.pageNumber !== pageNum || !m.boxes) continue;
      for (const b of m.boxes) {
        pageBoxes.push({ ...b, text: m.text, category: m.category, manual: false });
      }
    }
    for (const mb of manualBoxes) {
      if (mb.pageNumber === pageNum) {
        pageBoxes.push({ ...mb, manual: true });
      }
    }

    // Burn redactions permanently into canvas pixels
    paintRedactionBoxes(ctx, canvas.width, canvas.height, pageBoxes, style, customText);

    // Encode flattened raster page (JPEG quality 0.92 keeps Android file sizes crisp & compact)
    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const base64 = dataUrl.split(',')[1];
    const binaryStr = atob(base64);
    const imgBytes = new Uint8Array(binaryStr.length);
    for (let i = 0; i < binaryStr.length; i++) {
      imgBytes[i] = binaryStr.charCodeAt(i);
    }

    const embeddedImg = await outPdf.embedJpg(imgBytes);
    const outPage = outPdf.addPage([baseViewport.width, baseViewport.height]);
    outPage.drawImage(embeddedImg, {
      x: 0,
      y: 0,
      width: baseViewport.width,
      height: baseViewport.height,
    });

    // Release canvas memory immediately for Android low-RAM friendliness
    canvas.width = 0;
    canvas.height = 0;
  }

  if (scrubMetadata) {
    outPdf.setTitle('');
    outPdf.setAuthor('');
    outPdf.setSubject('');
    outPdf.setKeywords([]);
    outPdf.setCreator('');
    outPdf.setProducer('Folio — Offline Document Studio (Flattened)');
  }

  const pdfBytes = await outPdf.save();
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });
  const baseName = doc.fileName.replace(/\.[^.]+$/, '');
  const outName = `${baseName}_redacted.pdf`;

  return {
    blob,
    fileName: outName,
    mimeType: 'application/pdf',
    redactedCount: activeMatches.length + manualBoxes.length,
    metadataScrubbed: scrubMetadata,
    flattenedPdf: true,
    exportNote: 'All pages were rasterized & flattened with burned-in bars — zero selectable sensitive text remains.',
  };
}
