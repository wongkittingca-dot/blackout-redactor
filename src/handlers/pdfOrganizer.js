import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.min.mjs';
import * as pdfjsWorker from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs';
import { PDFDocument, degrees } from 'pdf-lib';
import JSZip from 'jszip';

if (typeof Promise.try !== 'function') {
  Promise.try = function (fn, ...args) {
    return new Promise((resolve) => resolve(fn(...args)));
  };
}

if (typeof globalThis !== 'undefined' && !globalThis.pdfjsWorker) {
  globalThis.pdfjsWorker = pdfjsWorker;
}

/**
 * Parse a human page range expression like "1-3, 5, 8-10" against totalPages.
 * Returns an ordered array of unique 1-based page indices (preserving user order).
 */
export function parsePageRange(rangeStr, totalPages) {
  const raw = String(rangeStr || '').trim();
  if (!raw || !totalPages || totalPages < 1) return [];

  const seen = new Set();
  const result = [];
  const tokens = raw.split(/[,\s;]+/).filter(Boolean);

  for (const token of tokens) {
    const dashMatch = /^(\d+)-(\d+)$/.exec(token);
    if (dashMatch) {
      let start = parseInt(dashMatch[1], 10);
      let end = parseInt(dashMatch[2], 10);
      if (start < 1 && end < 1) continue;
      const step = start <= end ? 1 : -1;
      for (let p = start; step > 0 ? p <= end : p >= end; p += step) {
        if (p >= 1 && p <= totalPages && !seen.has(p)) {
          seen.add(p);
          result.push(p);
        }
      }
    } else if (/^\d+$/.test(token)) {
      const p = parseInt(token, 10);
      if (p >= 1 && p <= totalPages && !seen.has(p)) {
        seen.add(p);
        result.push(p);
      }
    } else {
      throw new Error(`Invalid page range token "${token}". Use formats like "1-3, 5, 7-9".`);
    }
  }

  return result;
}

/**
 * Load a PDF for page organization (thumbnails, reorder, rotate, duplicate, delete, split).
 */
export async function loadPdfForOrganize(file) {
  const arrayBuffer = await file.arrayBuffer();
  const dataCopy = new Uint8Array(arrayBuffer.slice(0));

  const loadingTask = pdfjsLib.getDocument({
    data: dataCopy,
    disableWorkerRendering: true,
    useSystemFonts: true,
    isEvalSupported: false,
  });
  const pdfProxy = await loadingTask.promise;

  const pages = [];
  for (let i = 1; i <= pdfProxy.numPages; i++) {
    pages.push({
      uid: `pg_${i}_${Math.random().toString(36).slice(2, 6)}`,
      originalPageNumber: i,
      rotation: 0, // additional rotation in degrees: 0, 90, 180, 270
      selected: false,
    });
  }

  return {
    fileName: file.name,
    fileSize: file.size || arrayBuffer.byteLength,
    arrayBuffer,
    pdfProxy,
    originalPageCount: pdfProxy.numPages,
    pages,
  };
}

/**
 * Render a compact page thumbnail onto a canvas for the Organizer grid.
 */
export async function renderPdfThumbnail(pdfProxy, originalPageNumber, canvas, targetWidth = 220) {
  const page = await pdfProxy.getPage(originalPageNumber);
  const baseViewport = page.getViewport({ scale: 1.0 });
  const scale = Math.max(0.25, Math.min(1.2, targetWidth / baseViewport.width));
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const viewport = page.getViewport({ scale: scale * dpr });

  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);

  const ctx = canvas.getContext('2d', { alpha: false });
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  await page.render({ canvasContext: ctx, viewport }).promise;
}

/**
 * Apply pageOps (reorder, rotate, duplicate, delete) to produce a new lossless PDF.
 */
export async function exportOrganizedPdf(arrayBuffer, pageOps, options = {}) {
  if (!pageOps || pageOps.length === 0) {
    throw new Error('At least one page must remain to export a PDF.');
  }

  const scrubMetadata = options.scrubMetadata !== false;
  const srcPdf = await PDFDocument.load(arrayBuffer.slice(0), { ignoreEncryption: true });
  const outPdf = await PDFDocument.create();

  for (const op of pageOps) {
    const srcIdx = op.originalPageNumber - 1;
    const [copied] = await outPdf.copyPages(srcPdf, [srcIdx]);
    const existingAngle = copied.getRotation()?.angle || 0;
    const added = ((op.rotation || 0) % 360 + 360) % 360;
    if (added !== 0) {
      copied.setRotation(degrees((existingAngle + added) % 360));
    }
    outPdf.addPage(copied);
  }

  if (scrubMetadata) {
    outPdf.setTitle('');
    outPdf.setAuthor('');
    outPdf.setSubject('');
    outPdf.setKeywords([]);
    outPdf.setCreator('');
    outPdf.setProducer('Folio — Offline Document Studio');
  }

  const pdfBytes = await outPdf.save();
  const baseName = (options.fileName || 'document.pdf').replace(/\.pdf$/i, '');
  const suffix = options.suffix || 'organized';
  const fileName = `${baseName}_${suffix}.pdf`;

  return {
    blob: new Blob([pdfBytes], { type: 'application/pdf' }),
    fileName,
    mimeType: 'application/pdf',
    pageCount: pageOps.length,
    metadataScrubbed: scrubMetadata,
  };
}

/**
 * Extract specific 1-based positions from the current pageOps order into a new PDF.
 */
export async function extractPagesToPdf(arrayBuffer, pageOps, oneBasedPositions, options = {}) {
  const selectedOps = [];
  for (const pos of oneBasedPositions) {
    const op = pageOps[pos - 1];
    if (op) selectedOps.push(op);
  }
  if (selectedOps.length === 0) {
    throw new Error('No valid pages matched the selected range.');
  }
  return exportOrganizedPdf(arrayBuffer, selectedOps, {
    ...options,
    suffix: options.suffix || 'extracted',
  });
}

/**
 * Split every page in pageOps into its own standalone 1-page PDF and bundle into a ZIP.
 */
export async function splitAllPagesToZip(arrayBuffer, pageOps, options = {}, onProgress) {
  if (!pageOps || pageOps.length === 0) {
    throw new Error('No pages available to split.');
  }

  const scrubMetadata = options.scrubMetadata !== false;
  const srcPdf = await PDFDocument.load(arrayBuffer.slice(0), { ignoreEncryption: true });
  const zip = new JSZip();
  const baseName = (options.fileName || 'document.pdf').replace(/\.pdf$/i, '');
  const padLen = String(pageOps.length).length < 2 ? 2 : String(pageOps.length).length;

  for (let i = 0; i < pageOps.length; i++) {
    const op = pageOps[i];
    if (onProgress) onProgress(i + 1, pageOps.length);

    const singlePdf = await PDFDocument.create();
    const [copied] = await singlePdf.copyPages(srcPdf, [op.originalPageNumber - 1]);
    const existingAngle = copied.getRotation()?.angle || 0;
    const added = ((op.rotation || 0) % 360 + 360) % 360;
    if (added !== 0) {
      copied.setRotation(degrees((existingAngle + added) % 360));
    }
    singlePdf.addPage(copied);

    if (scrubMetadata) {
      singlePdf.setTitle('');
      singlePdf.setAuthor('');
      singlePdf.setSubject('');
      singlePdf.setKeywords([]);
      singlePdf.setCreator('');
      singlePdf.setProducer('Folio — Offline Document Studio');
    }

    const bytes = await singlePdf.save();
    const numStr = String(i + 1).padStart(padLen, '0');
    zip.file(`${baseName}_page_${numStr}.pdf`, bytes);
  }

  const zipBlob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/zip',
    compression: 'DEFLATE',
  });

  return {
    blob: zipBlob,
    fileName: `${baseName}_split_pages.zip`,
    mimeType: 'application/zip',
    pageCount: pageOps.length,
    metadataScrubbed: scrubMetadata,
    isZip: true,
  };
}
