import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { loadDocument, getFileExtension } from './index.js';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'webp']);

export const PAGE_SIZES = {
  letter: { width: 612, height: 792, label: 'US Letter' },
  a4: { width: 595.28, height: 841.89, label: 'A4' },
};

/**
 * Normalize common typographic Unicode characters into WinAnsi equivalents
 * for crisp vector Helvetica PDF rendering.
 */
function normalizeToWinAnsi(str) {
  return String(str || '')
    .replace(/[\u2018\u2019\u201A]/g, "'")
    .replace(/[\u201C\u201D\u201E]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u2022/g, '*')
    .replace(/\u00A0/g, ' ')
    .replace(/\t/g, '    ');
}

function hasNonWinAnsiChars(str) {
  for (let i = 0; i < str.length; i++) {
    const code = str.charCodeAt(i);
    if (code === 10 || code === 13) continue;
    if (code < 32 || (code > 126 && code < 160) || code > 255) {
      return true;
    }
  }
  return false;
}

/**
 * Inspect a File queued for merging (extracting page count for PDFs without heavy work).
 */
export async function inspectMergeFile(file) {
  const ext = getFileExtension(file.name);
  const id = `mf_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

  if (ext === 'pdf') {
    try {
      const buf = await file.arrayBuffer();
      const pdf = await PDFDocument.load(buf, { ignoreEncryption: true });
      return {
        id,
        file,
        name: file.name,
        ext: 'pdf',
        size: file.size || buf.byteLength,
        pageCount: pdf.getPageCount(),
        kind: 'pdf',
      };
    } catch {
      return {
        id,
        file,
        name: file.name,
        ext: 'pdf',
        size: file.size || 0,
        pageCount: 1,
        kind: 'pdf',
      };
    }
  }

  if (IMAGE_EXTENSIONS.has(ext) || (file.type && file.type.startsWith('image/'))) {
    return {
      id,
      file,
      name: file.name,
      ext: ext || 'img',
      size: file.size || 0,
      pageCount: 1,
      kind: 'image',
    };
  }

  // Supported text / office / web docs (docx, doc, html, md, me, txt)
  return {
    id,
    file,
    name: file.name,
    ext: ext || 'txt',
    size: file.size || 0,
    pageCount: null, // calculated on render
    kind: 'document',
  };
}

/**
 * Word-wrap lines to fit within maxWidth using pdf-lib font width measurement.
 */
function wrapTextLines(text, font, fontSize, maxWidth) {
  const rawParagraphs = text.replace(/\r\n?/g, '\n').split('\n');
  const lines = [];

  for (const para of rawParagraphs) {
    if (!para.trim()) {
      lines.push('');
      continue;
    }
    const words = para.split(/\s+/);
    let current = '';

    for (const word of words) {
      const candidate = current ? `${current} ${word}` : word;
      if (font.widthOfTextAtSize(candidate, fontSize) <= maxWidth) {
        current = candidate;
      } else {
        if (current) lines.push(current);
        // Break overly long unbroken tokens (URLs, IDs)
        if (font.widthOfTextAtSize(word, fontSize) > maxWidth) {
          let chunk = '';
          for (const ch of word) {
            if (font.widthOfTextAtSize(chunk + ch, fontSize) <= maxWidth) {
              chunk += ch;
            } else {
              if (chunk) lines.push(chunk);
              chunk = ch;
            }
          }
          current = chunk;
        } else {
          current = word;
        }
      }
    }
    if (current) lines.push(current);
  }
  return lines;
}

/**
 * Fallback paginated Canvas renderer for documents with CJK / non-Latin Unicode characters
 * that StandardFonts.Helvetica cannot encode directly.
 */
async function appendUnicodeTextPagesViaCanvas(mergedPdf, text, title, pageSize) {
  if (typeof document === 'undefined') return 0;
  const scale = 2;
  const wPx = Math.round(pageSize.width * scale);
  const hPx = Math.round(pageSize.height * scale);
  const margin = Math.round(52 * scale);
  const maxWidth = wPx - margin * 2;
  const fontSize = Math.round(11 * scale);
  const lineHeight = Math.round(16.5 * scale);

  const measureCanvas = document.createElement('canvas');
  const mCtx = measureCanvas.getContext('2d');
  if (!mCtx) return 0;
  mCtx.font = `${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans CJK SC", sans-serif`;

  // Wrap character-by-character / word-aware for mixed CJK & Latin
  const wrapped = [];
  for (const rawLine of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (!rawLine.trim()) {
      wrapped.push('');
      continue;
    }
    let cur = '';
    for (const ch of rawLine) {
      if (mCtx.measureText(cur + ch).width <= maxWidth) {
        cur += ch;
      } else {
        if (cur) wrapped.push(cur);
        cur = ch;
      }
    }
    if (cur) wrapped.push(cur);
  }

  const headerOffset = title ? Math.round(28 * scale) : 0;
  const linesPerFirstPage = Math.max(1, Math.floor((hPx - margin * 2 - headerOffset) / lineHeight));
  const linesPerNextPage = Math.max(1, Math.floor((hPx - margin * 2) / lineHeight));

  let idx = 0;
  let added = 0;
  while (idx < wrapped.length || added === 0) {
    const isFirst = added === 0;
    const cap = isFirst ? linesPerFirstPage : linesPerNextPage;
    const slice = wrapped.slice(idx, idx + cap);
    idx += slice.length;

    const canvas = document.createElement('canvas');
    canvas.width = wPx;
    canvas.height = hPx;
    const ctx = canvas.getContext('2d', { alpha: false });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, wPx, hPx);

    let y = margin + fontSize;
    if (isFirst && title) {
      ctx.fillStyle = '#666157';
      ctx.font = `600 ${Math.round(9.5 * scale)}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
      ctx.fillText(title, margin, y);
      y += Math.round(8 * scale);
      ctx.fillStyle = '#e5e0d6';
      ctx.fillRect(margin, y, maxWidth, Math.round(1 * scale));
      y += Math.round(20 * scale);
    }

    ctx.fillStyle = '#1f1e1b';
    ctx.font = `${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Noto Sans CJK SC", sans-serif`;
    for (const line of slice) {
      if (line) ctx.fillText(line, margin, y);
      y += lineHeight;
    }

    const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
    const b64 = dataUrl.split(',')[1];
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

    const img = await mergedPdf.embedJpg(bytes);
    const page = mergedPdf.addPage([pageSize.width, pageSize.height]);
    page.drawImage(img, { x: 0, y: 0, width: pageSize.width, height: pageSize.height });

    canvas.width = 0;
    canvas.height = 0;
    added++;
  }

  return added;
}

/**
 * Append clean paginated vector text pages into mergedPdf.
 */
async function appendTextDocumentPages(mergedPdf, text, fileName, pageSize, includeHeader = true) {
  const normalized = normalizeToWinAnsi(text || '');
  const cleanTitle = includeHeader ? normalizeToWinAnsi(fileName || '') : '';

  // If non-WinAnsi characters (e.g. CJK, Cyrillic, Arabic, emoji) are present, render via system-font canvas
  if (hasNonWinAnsiChars(normalized) || hasNonWinAnsiChars(cleanTitle)) {
    const rendered = await appendUnicodeTextPagesViaCanvas(
      mergedPdf,
      text || '',
      includeHeader ? fileName : '',
      pageSize
    );
    if (rendered > 0) return rendered;
  }

  // Strip any remaining non-WinAnsi chars safely for Node/non-canvas fallback
  const safeText = normalized.replace(/[^\x0A\x0D\x20-\x7E\xA0-\xFF]/g, '?');
  const safeTitle = cleanTitle.replace(/[^\x20-\x7E\xA0-\xFF]/g, '?');

  const fontReg = await mergedPdf.embedFont(StandardFonts.Helvetica);
  const fontBold = await mergedPdf.embedFont(StandardFonts.HelveticaBold);

  const margin = 52;
  const maxWidth = pageSize.width - margin * 2;
  const fontSize = 10.5;
  const lineHeight = 15.5;
  const lines = wrapTextLines(safeText, fontReg, fontSize, maxWidth);

  let page = mergedPdf.addPage([pageSize.width, pageSize.height]);
  let pagesAdded = 1;
  let y = pageSize.height - margin;

  if (safeTitle) {
    page.drawText(safeTitle, {
      x: margin,
      y: y - 9,
      size: 9,
      font: fontBold,
      color: rgb(0.4, 0.38, 0.34),
    });
    page.drawLine({
      start: { x: margin, y: y - 16 },
      end: { x: pageSize.width - margin, y: y - 16 },
      thickness: 0.75,
      color: rgb(0.86, 0.84, 0.8),
    });
    y -= 32;
  }

  for (const line of lines) {
    if (y - lineHeight < margin) {
      page = mergedPdf.addPage([pageSize.width, pageSize.height]);
      pagesAdded++;
      y = pageSize.height - margin;
    }
    if (line) {
      page.drawText(line, {
        x: margin,
        y: y - fontSize,
        size: fontSize,
        font: fontReg,
        color: rgb(0.12, 0.12, 0.11),
      });
    }
    y -= lineHeight;
  }

  return pagesAdded;
}

/**
 * Convert an image Blob (WebP, PNG, JPG) to embeddable bytes and draw centered on a PDF page.
 */
async function appendImagePage(mergedPdf, file, pageSize) {
  const ext = getFileExtension(file.name);
  const rawBytes = new Uint8Array(await file.arrayBuffer());
  let embeddedImg = null;

  if (ext === 'png' || file.type === 'image/png') {
    embeddedImg = await mergedPdf.embedPng(rawBytes);
  } else if (ext === 'jpg' || ext === 'jpeg' || file.type === 'image/jpeg') {
    embeddedImg = await mergedPdf.embedJpg(rawBytes);
  } else if (typeof document !== 'undefined') {
    // Convert WebP or other browser-supported image via canvas to JPEG
    const url = URL.createObjectURL(file);
    try {
      const imgEl = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = reject;
        el.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = imgEl.naturalWidth || imgEl.width;
      canvas.height = imgEl.naturalHeight || imgEl.height;
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(imgEl, 0, 0);
      const dataUrl = canvas.toDataURL('image/jpeg', 0.92);
      const bin = atob(dataUrl.split(',')[1]);
      const jpgBytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) jpgBytes[i] = bin.charCodeAt(i);
      embeddedImg = await mergedPdf.embedJpg(jpgBytes);
      canvas.width = 0;
      canvas.height = 0;
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  if (!embeddedImg) {
    throw new Error(`Could not embed image "${file.name}" into PDF.`);
  }

  const margin = 36;
  const maxW = pageSize.width - margin * 2;
  const maxH = pageSize.height - margin * 2;
  const scale = Math.min(maxW / embeddedImg.width, maxH / embeddedImg.height, 1);
  const drawW = embeddedImg.width * scale;
  const drawH = embeddedImg.height * scale;

  const page = mergedPdf.addPage([pageSize.width, pageSize.height]);
  page.drawImage(embeddedImg, {
    x: (pageSize.width - drawW) / 2,
    y: (pageSize.height - drawH) / 2,
    width: drawW,
    height: drawH,
  });

  return 1;
}

/**
 * Merge an ordered array of heterogeneous files (PDF, DOCX, DOC, HTML, MD, ME, TXT, PNG, JPG, WebP)
 * into a single PDF completely offline in browser memory.
 */
export async function mergeFilesToPdf(items, options = {}, onProgress) {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Add at least one file to merge into a PDF.');
  }

  const pageSize = PAGE_SIZES[options.pageSize] || PAGE_SIZES.letter;
  const scrubMetadata = options.scrubMetadata !== false;
  const includeDocHeaders = options.includeDocHeaders !== false;

  const mergedPdf = await PDFDocument.create();
  let totalPages = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (onProgress) onProgress(i + 1, items.length, item.name);

    const ext = getFileExtension(item.name);

    if (item.kind === 'pdf' || ext === 'pdf') {
      const buf = await item.file.arrayBuffer();
      const srcPdf = await PDFDocument.load(buf, { ignoreEncryption: true });
      const copied = await mergedPdf.copyPages(srcPdf, srcPdf.getPageIndices());
      for (const p of copied) {
        mergedPdf.addPage(p);
        totalPages++;
      }
    } else if (item.kind === 'image' || IMAGE_EXTENSIONS.has(ext)) {
      totalPages += await appendImagePage(mergedPdf, item.file, pageSize);
    } else {
      const loaded = await loadDocument(item.file);
      totalPages += await appendTextDocumentPages(
        mergedPdf,
        loaded.previewText || '',
        item.name,
        pageSize,
        includeDocHeaders
      );
    }
  }

  if (scrubMetadata) {
    mergedPdf.setTitle('');
    mergedPdf.setAuthor('');
    mergedPdf.setSubject('');
    mergedPdf.setKeywords([]);
    mergedPdf.setCreator('');
    mergedPdf.setProducer('Folio — Offline Document Studio');
  }

  const pdfBytes = await mergedPdf.save();
  const rawOutName = (options.outputName || 'merged_document').trim().replace(/\.pdf$/i, '');
  const safeName = (rawOutName || 'merged_document').replace(/[\\/:*?"<>|]+/g, '_');
  const fileName = `${safeName}.pdf`;
  const blob = new Blob([pdfBytes], { type: 'application/pdf' });

  return {
    blob,
    fileName,
    mimeType: 'application/pdf',
    fileCount: items.length,
    totalPages,
    metadataScrubbed: scrubMetadata,
  };
}
