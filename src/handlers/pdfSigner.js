import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';

function hexToRgb01(hex) {
  const clean = String(hex || '#1F1E1B').replace('#', '');
  const num = parseInt(clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean, 16);
  if (Number.isNaN(num)) return rgb(0.12, 0.12, 0.11);
  return rgb(((num >> 16) & 255) / 255, ((num >> 8) & 255) / 255, (num & 255) / 255);
}

function dataUrlToUint8Array(dataUrl) {
  const base64 = String(dataUrl || '').split(',')[1] || '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function sanitizeWinAnsi(str) {
  return String(str || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/[^\x20-\x7E\xA0-\xFF]/g, '');
}

export function formatPageNumberLabel(pageNum, totalPages, format = 'slash') {
  switch (format) {
    case 'page_of':
      return `Page ${pageNum} of ${totalPages}`;
    case 'plain':
      return `${pageNum}`;
    case 'slash':
    default:
      return `${pageNum} / ${totalPages}`;
  }
}

/**
 * Draw a crisp vector checkmark inside a normalized box on a pdf-lib page.
 */
function drawVectorCheckmark(page, xPt, yBottomPt, wPt, hPt, color) {
  const thickness = Math.max(1.8, Math.min(wPt, hPt) * 0.14);
  const p1 = { x: xPt + wPt * 0.16, y: yBottomPt + hPt * 0.48 };
  const p2 = { x: xPt + wPt * 0.42, y: yBottomPt + hPt * 0.22 };
  const p3 = { x: xPt + wPt * 0.86, y: yBottomPt + hPt * 0.78 };

  page.drawLine({ start: p1, end: p2, thickness, color });
  page.drawLine({ start: p2, end: p3, thickness, color });
}

/**
 * Render non-Latin text annotation into a crisp transparent PNG dataUrl via Canvas
 * so any Unicode text (CJK, accented, etc.) embeds cleanly in pdf-lib.
 */
function renderUnicodeTextToPngDataUrl(text, colorHex, fontPx = 44) {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  if (!ctx) return null;
  const font = `500 ${fontPx}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans CJK SC", sans-serif`;
  ctx.font = font;
  const metrics = ctx.measureText(text);
  const pad = 10;
  c.width = Math.max(20, Math.ceil(metrics.width + pad * 2));
  c.height = Math.ceil(fontPx * 1.35 + pad * 2);
  ctx.font = font;
  ctx.fillStyle = colorHex || '#1F1E1B';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pad, c.height / 2);
  return c.toDataURL('image/png');
}

/**
 * Export a PDF with placed signatures, text/date/checkmark annotations, diagonal watermarks,
 * and page numbers.
 *
 * Supports:
 * - Lossless vector mode (default): preserves original PDF vector pages & embeds annotations directly
 * - Flattened mode (options.flatten === true): rasterizes final pages so signatures/watermarks cannot be lifted
 */
export async function exportSignedPdf(
  arrayBuffer,
  pdfProxy,
  annotations = [],
  options = {},
  onProgress
) {
  const scrubMetadata = options.scrubMetadata !== false;
  const watermark = options.watermark || { enabled: false };
  const pageNumbers = options.pageNumbers || { enabled: false };
  const flatten = options.flatten === true;

  const pdfDoc = await PDFDocument.load(arrayBuffer.slice(0), { ignoreEncryption: true });
  const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);
  const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

  const pages = pdfDoc.getPages();
  const totalPages = pages.length;

  // Cache embedded PNG signature images by dataUrl
  const pngCache = new Map();
  async function getEmbeddedPng(dataUrl) {
    if (pngCache.has(dataUrl)) return pngCache.get(dataUrl);
    const bytes = dataUrlToUint8Array(dataUrl);
    const img = await pdfDoc.embedPng(bytes);
    pngCache.set(dataUrl, img);
    return img;
  }

  for (let idx = 0; idx < totalPages; idx++) {
    const pageNum = idx + 1;
    if (onProgress) onProgress(pageNum, totalPages, 'Applying stamps');

    const page = pages[idx];
    const { width, height } = page.getSize();

    // 1. Diagonal Watermark
    if (watermark.enabled && String(watermark.text || '').trim()) {
      const wmText = sanitizeWinAnsi(watermark.text.trim()) || 'CONFIDENTIAL';
      const wmOpacity = Math.max(0.05, Math.min(0.6, Number(watermark.opacity) || 0.16));
      const wmColor = hexToRgb01(watermark.color || '#B34836');
      const baseSize = Math.min(width, height) * 0.11;
      const textWidth = fontBold.widthOfTextAtSize(wmText, baseSize);
      const fitScale = textWidth > width * 0.85 ? (width * 0.85) / textWidth : 1;
      const fontSize = Math.max(18, baseSize * fitScale);
      const finalWidth = fontBold.widthOfTextAtSize(wmText, fontSize);

      // Center rotated 38-degree diagonal watermark on page
      const angleDeg = 38;
      const rad = (angleDeg * Math.PI) / 180;
      const cx = width / 2;
      const cy = height / 2;
      const x = cx - (finalWidth / 2) * Math.cos(rad) + (fontSize * 0.35) * Math.sin(rad);
      const y = cy - (finalWidth / 2) * Math.sin(rad) - (fontSize * 0.35) * Math.cos(rad);

      page.drawText(wmText, {
        x,
        y,
        size: fontSize,
        font: fontBold,
        color: wmColor,
        opacity: wmOpacity,
        rotate: degrees(angleDeg),
      });
    }

    // 2. Page Numbers
    if (pageNumbers.enabled) {
      const label = formatPageNumberLabel(pageNum, totalPages, pageNumbers.format || 'slash');
      const pnSize = 9.5;
      const labelW = fontReg.widthOfTextAtSize(label, pnSize);
      const pos = pageNumbers.position || 'bottom-center';
      let x = (width - labelW) / 2;
      let y = 24;
      if (pos === 'bottom-right') {
        x = width - labelW - 36;
        y = 24;
      } else if (pos === 'top-right') {
        x = width - labelW - 36;
        y = height - 28;
      }
      page.drawText(label, {
        x,
        y,
        size: pnSize,
        font: fontReg,
        color: rgb(0.36, 0.34, 0.3),
      });
    }

    // 3. Placed Annotations on this page (signatures, text, date, checkmark)
    const pageAnns = annotations.filter((a) => a.pageNumber === pageNum);
    for (const ann of pageAnns) {
      const xPt = ann.x * width;
      const wPt = ann.w * width;
      const hPt = ann.h * height;
      // Convert normalized top-left y to PDF bottom-left y
      const yBottomPt = height - (ann.y + ann.h) * height;
      const color = hexToRgb01(ann.color || '#1F1E1B');

      if (ann.kind === 'signature' && ann.dataUrl) {
        const img = await getEmbeddedPng(ann.dataUrl);
        page.drawImage(img, {
          x: xPt,
          y: yBottomPt,
          width: wPt,
          height: hPt,
        });
      } else if (ann.kind === 'check') {
        drawVectorCheckmark(page, xPt, yBottomPt, wPt, hPt, color);
      } else if ((ann.kind === 'text' || ann.kind === 'date') && ann.text) {
        const rawText = String(ann.text);
        const safeAscii = sanitizeWinAnsi(rawText);
        if (safeAscii.length === rawText.length && safeAscii.length > 0) {
          const fontSize = Math.max(8, Math.min(48, hPt * 0.72));
          page.drawText(safeAscii, {
            x: xPt + 2,
            y: yBottomPt + hPt * 0.22,
            size: fontSize,
            font: fontReg,
            color,
          });
        } else {
          // Non-Latin Unicode text -> crisp transparent PNG embed
          const pngUrl = renderUnicodeTextToPngDataUrl(rawText, ann.color || '#1F1E1B');
          if (pngUrl) {
            const img = await getEmbeddedPng(pngUrl);
            const aspect = img.width / Math.max(1, img.height);
            const drawH = hPt;
            const drawW = Math.min(width - xPt - 10, drawH * aspect);
            page.drawImage(img, { x: xPt, y: yBottomPt, width: drawW, height: drawH });
          }
        }
      }
    }
  }

  if (scrubMetadata) {
    pdfDoc.setTitle('');
    pdfDoc.setAuthor('');
    pdfDoc.setSubject('');
    pdfDoc.setKeywords([]);
    pdfDoc.setCreator('');
    pdfDoc.setProducer('Folio — Offline Document Studio');
  }

  let finalBytes = await pdfDoc.save();

  // Optional permanent flattening (rasterizes final signed PDF so signatures/watermarks cannot be stripped)
  if (flatten && typeof document !== 'undefined') {
    const pdfjsLib = await import('pdfjs-dist/legacy/build/pdf.min.mjs');
    const loadingTask = pdfjsLib.getDocument({
      data: new Uint8Array(finalBytes.slice(0)),
      disableWorkerRendering: true,
      useSystemFonts: true,
      isEvalSupported: false,
    });
    const signedProxy = await loadingTask.promise;
    const flatPdf = await PDFDocument.create();

    for (let p = 1; p <= signedProxy.numPages; p++) {
      if (onProgress) onProgress(p, signedProxy.numPages, 'Flattening');
      const pg = await signedProxy.getPage(p);
      const baseVp = pg.getViewport({ scale: 1.0 });
      const renderVp = pg.getViewport({ scale: 2.0 });

      const canvas = document.createElement('canvas');
      canvas.width = Math.round(renderVp.width);
      canvas.height = Math.round(renderVp.height);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      await pg.render({ canvasContext: ctx, viewport: renderVp }).promise;

      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      const img = await flatPdf.embedJpg(dataUrlToUint8Array(dataUrl));
      const outPage = flatPdf.addPage([baseVp.width, baseVp.height]);
      outPage.drawImage(img, { x: 0, y: 0, width: baseVp.width, height: baseVp.height });

      canvas.width = 0;
      canvas.height = 0;
    }

    if (scrubMetadata) {
      flatPdf.setTitle('');
      flatPdf.setAuthor('');
      flatPdf.setSubject('');
      flatPdf.setKeywords([]);
      flatPdf.setCreator('');
      flatPdf.setProducer('Folio — Offline Document Studio (Flattened)');
    }
    finalBytes = await flatPdf.save();
  }

  const baseName = (options.fileName || 'document.pdf').replace(/\.pdf$/i, '');
  const fileName = `${baseName}_signed.pdf`;

  return {
    blob: new Blob([finalBytes], { type: 'application/pdf' }),
    fileName,
    mimeType: 'application/pdf',
    totalPages,
    annotationCount: annotations.length,
    watermarkApplied: Boolean(watermark.enabled && watermark.text?.trim()),
    pageNumbersApplied: Boolean(pageNumbers.enabled),
    flattened: flatten,
    metadataScrubbed: scrubMetadata,
  };
}
