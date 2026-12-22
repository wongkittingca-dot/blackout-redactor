import { loadPdfDocument, renderPdfPageToCanvas } from '../handlers/pdfHandler.js';
import { exportSignedPdf, formatPageNumberLabel } from '../handlers/pdfSigner.js';

const SIGN_COLORS = [
  { id: 'ink', label: 'Sumi Ink', hex: '#1F1E1B' },
  { id: 'navy', label: 'Classic Navy', hex: '#1E3A5F' },
  { id: 'red', label: 'Hanko Red', hex: '#B34836' },
];

const WM_PRESETS = ['CONFIDENTIAL', 'COPY', 'DRAFT', 'DO NOT DISTRIBUTE'];

function getTodayIso() {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Trim empty transparent margins around a drawn signature canvas so it places tightly on PDFs.
 */
function trimSignatureCanvas(sourceCanvas) {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const ctx = sourceCanvas.getContext('2d');
  const data = ctx.getImageData(0, 0, w, h).data;

  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;
  let hasPixels = false;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const alpha = data[(y * w + x) * 4 + 3];
      if (alpha > 15) {
        hasPixels = true;
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
      }
    }
  }
  if (!hasPixels) return null;

  const pad = 12;
  const tx = Math.max(0, minX - pad);
  const ty = Math.max(0, minY - pad);
  const tw = Math.min(w - tx, maxX - minX + pad * 2 + 1);
  const th = Math.min(h - ty, maxY - minY + pad * 2 + 1);

  const trimmed = document.createElement('canvas');
  trimmed.width = tw;
  trimmed.height = th;
  trimmed.getContext('2d').drawImage(sourceCanvas, tx, ty, tw, th, 0, 0, tw, th);
  return {
    dataUrl: trimmed.toDataURL('image/png'),
    aspect: tw / Math.max(1, th),
  };
}

export function createSignController(ctx) {
  const { escapeHtml, formatBytes, renderModeSwitcher, ICONS, onRender, onOpenInRedact, onOpenInOrganize } = ctx;

  let savedSig = null;
  try {
    const stored =
      localStorage.getItem('folio_saved_sig') || localStorage.getItem('blackout_saved_sig');
    if (stored) savedSig = JSON.parse(stored);
  } catch {}

  const sign = {
    doc: null,
    fileSize: 0,
    annotations: [], // { id, pageNumber, kind: 'signature'|'text'|'date'|'check', x, y, w, h, text?, dataUrl?, color }
    undoStack: [],
    redoStack: [],
    selectedAnnId: null,
    activeTool: 'select', // 'select' | 'signature' | 'text' | 'date' | 'check'
    activeTab: 'document', // 'document' | 'setting' (mobile)
    currentPage: 1,
    textDraft: '',
    dateDraft: getTodayIso(),
    inkColor: '#1F1E1B',
    savedSignature: savedSig, // { dataUrl, aspect }
    rememberSignature: Boolean(savedSig),
    showSigPad: false,
    sigPadColor: '#1F1E1B',
    watermark: {
      enabled: false,
      text: 'CONFIDENTIAL',
      opacity: 0.16,
      color: '#B34836',
    },
    pageNumbers: {
      enabled: false,
      format: 'slash', // 'slash' | 'page_of' | 'plain'
      position: 'bottom-center', // 'bottom-center' | 'bottom-right' | 'top-right'
    },
    flatten: false,
    scrubMetadata: true,
    loading: '',
    error: '',
    exporting: false,
    exportStatus: '',
    result: null,
  };

  let cachedDocRef = null;
  const pageCanvasCache = new Map();

  function cloneAnns(list) {
    return list.map((a) => ({ ...a }));
  }

  function pushUndo() {
    sign.undoStack.push(cloneAnns(sign.annotations));
    if (sign.undoStack.length > 60) sign.undoStack.shift();
    sign.redoStack = [];
  }

  function handleUndo() {
    if (sign.undoStack.length === 0) return;
    sign.redoStack.push(cloneAnns(sign.annotations));
    sign.annotations = sign.undoStack.pop();
    sign.selectedAnnId = null;
    onRender();
    requestAnimationFrame(() => renderCanvases());
  }

  function handleRedo() {
    if (sign.redoStack.length === 0) return;
    sign.undoStack.push(cloneAnns(sign.annotations));
    sign.annotations = sign.redoStack.pop();
    sign.selectedAnnId = null;
    onRender();
    requestAnimationFrame(() => renderCanvases());
  }

  function syncSignatureStorage() {
    try {
      if (sign.rememberSignature && sign.savedSignature) {
        localStorage.setItem('folio_saved_sig', JSON.stringify(sign.savedSignature));
        localStorage.removeItem('blackout_saved_sig');
      } else {
        localStorage.removeItem('folio_saved_sig');
        localStorage.removeItem('blackout_saved_sig');
      }
    } catch {}
  }

  function persistSignature(sigObj) {
    sign.savedSignature = sigObj;
    syncSignatureStorage();
  }

  function clearSavedSignature() {
    sign.savedSignature = null;
    if (sign.activeTool === 'signature') sign.activeTool = 'select';
    syncSignatureStorage();
    onRender();
    requestAnimationFrame(() => renderCanvases());
  }

  async function openPdf(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      sign.error = 'Sign & Stamp supports PDF files. Use Merge to convert other formats into a PDF first.';
      onRender();
      return;
    }
    sign.error = '';
    sign.result = null;
    sign.loading = `Loading ${file.name}…`;
    onRender();

    try {
      const loaded = await loadPdfDocument(file);
      sign.doc = loaded;
      sign.fileSize = file.size || loaded.arrayBuffer.byteLength;
      sign.annotations = [];
      sign.undoStack = [];
      sign.redoStack = [];
      sign.selectedAnnId = null;
      sign.currentPage = 1;
      sign.activeTab = 'document';
      sign.activeTool = 'select';
      pageCanvasCache.clear();
      cachedDocRef = loaded;
    } catch (err) {
      sign.error = err?.message || 'Could not load PDF locally.';
      sign.doc = null;
    } finally {
      sign.loading = '';
      onRender();
      if (sign.doc) requestAnimationFrame(() => renderCanvases());
    }
  }

  async function renderCanvases() {
    if (!sign.doc) return;
    if (cachedDocRef !== sign.doc) {
      pageCanvasCache.clear();
      cachedDocRef = sign.doc;
    }
    const canvases = document.querySelectorAll('canvas[data-sign-page]');
    for (const canvas of canvases) {
      const pageNum = Number(canvas.getAttribute('data-sign-page'));
      const cached = pageCanvasCache.get(pageNum);
      if (cached && cached.width > 0) {
        canvas.width = cached.width;
        canvas.height = cached.height;
        canvas.style.width = '100%';
        canvas.style.height = 'auto';
        canvas.getContext('2d', { alpha: false }).drawImage(cached, 0, 0);
        continue;
      }
      const parentWidth = canvas.parentElement?.clientWidth || 680;
      try {
        await renderPdfPageToCanvas(sign.doc, pageNum, canvas, Math.min(820, parentWidth));
        const off = document.createElement('canvas');
        off.width = canvas.width;
        off.height = canvas.height;
        off.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
        pageCanvasCache.set(pageNum, off);
      } catch (err) {
        console.error('Sign PDF render error:', pageNum, err);
      }
    }
  }

  function jumpToPage(pageNum) {
    if (!sign.doc) return;
    const clamped = Math.max(1, Math.min(sign.doc.numPages, Number(pageNum) || 1));
    sign.currentPage = clamped;
    const sel = document.getElementById('select-sign-page');
    if (sel) sel.value = String(clamped);
    const prev = document.getElementById('btn-sign-prev');
    const next = document.getElementById('btn-sign-next');
    if (prev) prev.disabled = clamped <= 1;
    if (next) next.disabled = clamped >= sign.doc.numPages;

    const el = document.getElementById(`sign-page-${clamped}`);
    if (el) {
      const tb = document.getElementById('sign-floating-toolbar');
      const clearance = tb ? tb.getBoundingClientRect().bottom + 10 : 72;
      window.scrollTo({
        top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - clearance),
        behavior: 'smooth',
      });
    }
  }

  function placeAnnotation(pageNumber, normX, normY) {
    let newAnn = null;
    const id = `ann_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;

    if (sign.activeTool === 'signature') {
      if (!sign.savedSignature?.dataUrl) {
        sign.showSigPad = true;
        onRender();
        requestAnimationFrame(() => initSigPadCanvas());
        return;
      }
      const w = 0.28;
      const aspect = sign.savedSignature.aspect || 2.6;
      const h = Math.max(0.035, Math.min(0.16, (w / aspect) * 0.78));
      newAnn = {
        id,
        pageNumber,
        kind: 'signature',
        x: Math.max(0.02, Math.min(0.98 - w, normX - w / 2)),
        y: Math.max(0.02, Math.min(0.98 - h, normY - h / 2)),
        w,
        h,
        dataUrl: sign.savedSignature.dataUrl,
        color: sign.inkColor,
      };
    } else if (sign.activeTool === 'text') {
      const txt = (sign.textDraft || '').trim();
      if (!txt) {
        sign.error = 'Type text in the input box above before tapping the page.';
        onRender();
        requestAnimationFrame(() => renderCanvases());
        return;
      }
      const h = 0.032;
      const w = Math.max(0.12, Math.min(0.72, txt.length * 0.015 + 0.04));
      newAnn = {
        id,
        pageNumber,
        kind: 'text',
        x: Math.max(0.02, Math.min(0.98 - w, normX - w / 2)),
        y: Math.max(0.02, Math.min(0.98 - h, normY - h / 2)),
        w,
        h,
        text: txt,
        color: sign.inkColor,
      };
    } else if (sign.activeTool === 'date') {
      const txt = (sign.dateDraft || getTodayIso()).trim();
      const h = 0.03;
      const w = Math.max(0.14, Math.min(0.35, txt.length * 0.015 + 0.03));
      newAnn = {
        id,
        pageNumber,
        kind: 'date',
        x: Math.max(0.02, Math.min(0.98 - w, normX - w / 2)),
        y: Math.max(0.02, Math.min(0.98 - h, normY - h / 2)),
        w,
        h,
        text: txt,
        color: sign.inkColor,
      };
    } else if (sign.activeTool === 'check') {
      const w = 0.062;
      const h = 0.046;
      newAnn = {
        id,
        pageNumber,
        kind: 'check',
        x: Math.max(0.02, Math.min(0.98 - w, normX - w / 2)),
        y: Math.max(0.02, Math.min(0.98 - h, normY - h / 2)),
        w,
        h,
        color: sign.inkColor,
      };
    }

    if (newAnn) {
      pushUndo();
      sign.annotations.push(newAnn);
      sign.selectedAnnId = newAnn.id;
      sign.error = '';
      onRender();
      requestAnimationFrame(() => renderCanvases());
    }
  }

  function scaleSelectedAnnotation(factor) {
    const ann = sign.annotations.find((a) => a.id === sign.selectedAnnId);
    if (!ann) return;
    pushUndo();
    const newW = Math.max(0.028, Math.min(0.85, ann.w * factor));
    const newH = Math.max(0.02, Math.min(0.45, ann.h * factor));
    ann.x = Math.max(0.01, Math.min(0.99 - newW, ann.x - (newW - ann.w) / 2));
    ann.y = Math.max(0.01, Math.min(0.99 - newH, ann.y - (newH - ann.h) / 2));
    ann.w = newW;
    ann.h = newH;
    onRender();
    requestAnimationFrame(() => renderCanvases());
  }

  function deleteSelectedAnnotation() {
    if (!sign.selectedAnnId) return;
    pushUndo();
    sign.annotations = sign.annotations.filter((a) => a.id !== sign.selectedAnnId);
    sign.selectedAnnId = null;
    onRender();
    requestAnimationFrame(() => renderCanvases());
  }

  async function handleExport() {
    if (!sign.doc || sign.exporting) return;
    sign.exporting = true;
    sign.error = '';
    sign.exportStatus = 'Embedding signatures, stamps & watermarks…';
    onRender();

    try {
      sign.result = await exportSignedPdf(
        sign.doc.arrayBuffer,
        sign.doc.pdfProxy,
        sign.annotations,
        {
          fileName: sign.doc.fileName,
          watermark: sign.watermark,
          pageNumbers: sign.pageNumbers,
          flatten: sign.flatten,
          scrubMetadata: sign.scrubMetadata,
        },
        (cur, total, phase) => {
          const lbl = document.getElementById('sign-progress-label');
          if (lbl) lbl.textContent = `${phase}: page ${cur} of ${total}…`;
        }
      );
    } catch (err) {
      sign.error = err?.message || 'Could not export signed PDF.';
    } finally {
      sign.exporting = false;
      onRender();
      requestAnimationFrame(() => renderCanvases());
    }
  }

  function downloadResult() {
    if (!sign.result?.blob) return;
    const url = URL.createObjectURL(sign.result.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = sign.result.fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function shareResult() {
    if (!sign.result?.blob || !navigator.share) return;
    try {
      const file = new File([sign.result.blob], sign.result.fileName, { type: 'application/pdf' });
      if (navigator.canShare && !navigator.canShare({ files: [file] })) {
        downloadResult();
        return;
      }
      await navigator.share({ title: sign.result.fileName, files: [file] });
    } catch (err) {
      if (err?.name !== 'AbortError') downloadResult();
    }
  }

  function initSigPadCanvas() {
    const canvas = document.getElementById('sig-pad-canvas');
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = canvas.getBoundingClientRect();
    canvas.width = Math.round((rect.width || 320) * dpr);
    canvas.height = Math.round((rect.height || 190) * dpr);

    const ctx2d = canvas.getContext('2d');
    ctx2d.scale(dpr, dpr);
    ctx2d.lineCap = 'round';
    ctx2d.lineJoin = 'round';
    ctx2d.lineWidth = 2.6;
    ctx2d.strokeStyle = sign.sigPadColor;

    let drawing = false;
    let lastPt = null;

    const getPt = (e) => {
      const r = canvas.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    canvas.addEventListener('pointerdown', (e) => {
      if (!e.isPrimary) return;
      e.preventDefault();
      canvas.setPointerCapture(e.pointerId);
      ctx2d.strokeStyle = sign.sigPadColor;
      drawing = true;
      lastPt = getPt(e);
      ctx2d.beginPath();
      ctx2d.arc(lastPt.x, lastPt.y, 1.3, 0, Math.PI * 2);
      ctx2d.fillStyle = sign.sigPadColor;
      ctx2d.fill();
    });

    canvas.addEventListener('pointermove', (e) => {
      if (!drawing || !lastPt || !e.isPrimary) return;
      e.preventDefault();
      const pt = getPt(e);
      ctx2d.beginPath();
      ctx2d.moveTo(lastPt.x, lastPt.y);
      ctx2d.lineTo(pt.x, pt.y);
      ctx2d.stroke();
      lastPt = pt;
    });

    const stop = () => {
      drawing = false;
      lastPt = null;
    };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
  }

  function renderPageOverlay(pageNumber) {
    const parts = [];
    const total = sign.doc.numPages;

    if (sign.watermark.enabled && sign.watermark.text?.trim()) {
      parts.push(`
        <div class="sign-wm-preview">
          <span class="sign-wm-text" style="color:${escapeHtml(sign.watermark.color)};opacity:${
        sign.watermark.opacity
      };">${escapeHtml(sign.watermark.text)}</span>
        </div>
      `);
    }

    if (sign.pageNumbers.enabled) {
      const pnLabel = formatPageNumberLabel(pageNumber, total, sign.pageNumbers.format);
      parts.push(
        `<div class="sign-pn-preview ${escapeHtml(sign.pageNumbers.position)}">${escapeHtml(
          pnLabel
        )}</div>`
      );
    }

    for (const ann of sign.annotations) {
      if (ann.pageNumber !== pageNumber) continue;
      const selCls = ann.id === sign.selectedAnnId ? 'is-selected' : '';
      let inner = '';
      if (ann.kind === 'signature' && ann.dataUrl) {
        inner = `<img src="${ann.dataUrl}" alt="Signature" />`;
      } else if (ann.kind === 'check') {
        inner = `<div class="sign-ann-check" style="color:${escapeHtml(
          ann.color
        )};"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 12.5 9.5 18 20 6.5"/></svg></div>`;
      } else {
        inner = `<div class="sign-ann-text" style="color:${escapeHtml(
          ann.color
        )};font-size:clamp(10px, ${(ann.h * 46).toFixed(2)}vw, 24px);">${escapeHtml(
          ann.text || ''
        )}</div>`;
      }

      parts.push(`
        <div
          class="sign-ann ${selCls}"
          data-ann-id="${escapeHtml(ann.id)}"
          data-ann-page="${pageNumber}"
          style="left:${(ann.x * 100).toFixed(3)}%;top:${(ann.y * 100).toFixed(
        3
      )}%;width:${(ann.w * 100).toFixed(3)}%;height:${(ann.h * 100).toFixed(3)}%;"
        >
          ${inner}
          <div class="sign-resize-handle" data-resize-ann="${escapeHtml(ann.id)}" title="Drag to resize"></div>
        </div>
      `);
    }

    return parts.join('');
  }

  function renderSettingPane() {
    return `
      <div class="settings-panel">
        <div class="panel-card">
          <h3 class="panel-title">Handwritten Signature</h3>
          ${
            sign.savedSignature?.dataUrl
              ? `<div class="sig-preview-box"><img src="${sign.savedSignature.dataUrl}" alt="Saved signature" /></div>`
              : `<p style="margin:0 0 10px;font-size:13px;color:var(--ink-muted);">Draw with your finger or mouse, or upload a PNG signature.</p>`
          }
          <div class="toolbar-group" style="gap:8px;">
            <button id="btn-open-sigpad" class="btn-secondary" style="min-height:38px;font-size:12.5px;flex:1;" type="button">
              ${sign.savedSignature ? 'Draw New' : 'Draw Signature'}
            </button>
            <label class="btn-secondary add-more-wrap" style="min-height:38px;font-size:12.5px;flex:1;cursor:pointer;">
              Upload PNG
              <input id="sig-upload-input" class="dropzone-file-input" type="file" accept="image/png,image/jpeg,image/webp" />
            </label>
            ${
              sign.savedSignature
                ? `<button id="btn-clear-saved-sig" class="btn-secondary" style="min-height:38px;font-size:12.5px;padding:0 12px;" type="button" title="Remove signature from memory and device storage">Clear</button>`
                : ''
            }
          </div>
          <div class="switch-row" style="margin-top:8px;padding-bottom:0;">
            <div class="switch-label">
              <strong>Remember signature</strong>
              <span>${
                sign.rememberSignature
                  ? 'Saved in browser storage on this device'
                  : 'Session only (cleared when tab closes)'
              }</span>
            </div>
            <input id="toggle-remember-sig" class="match-checkbox" type="checkbox" ${
              sign.rememberSignature ? 'checked' : ''
            } />
          </div>
        </div>

        <div class="panel-card">
          <h3 class="panel-title">Diagonal Watermark</h3>
          <div class="switch-row" style="padding-top:0;">
            <div class="switch-label">
              <strong>Enable Watermark</strong>
              <span>Applied across every page</span>
            </div>
            <input id="toggle-wm-enabled" class="match-checkbox" type="checkbox" ${
              sign.watermark.enabled ? 'checked' : ''
            } />
          </div>
          ${
            sign.watermark.enabled
              ? `<div style="margin-top:10px;display:flex;flex-direction:column;gap:10px;">
                  <input id="wm-text-input" class="text-input" type="text" value="${escapeHtml(
                    sign.watermark.text
                  )}" placeholder="e.g. CONFIDENTIAL" />
                  <div class="preset-row">
                    ${WM_PRESETS.map(
                      (p) =>
                        `<button type="button" class="chip-btn" style="min-height:30px;font-size:11.5px;" data-wm-preset="${escapeHtml(
                          p
                        )}">${escapeHtml(p)}</button>`
                    ).join('')}
                  </div>
                  <div>
                    <div style="display:flex;justify-content:space-between;font-size:12px;color:var(--ink-muted);margin-bottom:4px;">
                      <span>Opacity</span><span>${Math.round(sign.watermark.opacity * 100)}%</span>
                    </div>
                    <input id="wm-opacity-slider" class="range-slider" type="range" min="0.08" max="0.45" step="0.02" value="${
                      sign.watermark.opacity
                    }" />
                  </div>
                  <div style="display:flex;align-items:center;justify-content:space-between;">
                    <span style="font-size:12.5px;color:var(--ink-secondary);">Color</span>
                    <div class="color-dots">
                      ${SIGN_COLORS.map(
                        (c) =>
                          `<button type="button" class="color-dot-btn ${
                            sign.watermark.color === c.hex ? 'active' : ''
                          }" style="background:${c.hex};" data-wm-color="${c.hex}" aria-label="${
                            c.label
                          }"></button>`
                      ).join('')}
                    </div>
                  </div>
                </div>`
              : ''
          }
        </div>

        <div class="panel-card">
          <h3 class="panel-title">Page Numbers</h3>
          <div class="switch-row" style="padding-top:0;">
            <div class="switch-label">
              <strong>Add Page Numbers</strong>
              <span>Number every page automatically</span>
            </div>
            <input id="toggle-pn-enabled" class="match-checkbox" type="checkbox" ${
              sign.pageNumbers.enabled ? 'checked' : ''
            } />
          </div>
          ${
            sign.pageNumbers.enabled
              ? `<div style="margin-top:10px;display:flex;flex-direction:column;gap:10px;">
                  <div class="style-grid">
                    ${[
                      ['slash', '1 / N'],
                      ['page_of', 'Page 1 of N'],
                      ['plain', '1'],
                    ]
                      .map(
                        ([k, lbl]) =>
                          `<button type="button" class="style-option ${
                            sign.pageNumbers.format === k ? 'active' : ''
                          }" data-pn-format="${k}">${lbl}</button>`
                      )
                      .join('')}
                  </div>
                  <div class="style-grid">
                    ${[
                      ['bottom-center', 'Bottom Center'],
                      ['bottom-right', 'Bottom Right'],
                      ['top-right', 'Top Right'],
                    ]
                      .map(
                        ([k, lbl]) =>
                          `<button type="button" class="style-option ${
                            sign.pageNumbers.position === k ? 'active' : ''
                          }" data-pn-pos="${k}">${lbl}</button>`
                      )
                      .join('')}
                  </div>
                </div>`
              : ''
          }
        </div>

        <div class="panel-card">
          <h3 class="panel-title">Export Security</h3>
          <div class="switch-row" style="padding-top:0;">
            <div class="switch-label">
              <strong>Flatten Signed PDF</strong>
              <span>Burn signatures &amp; watermarks permanently into pixels</span>
            </div>
            <input id="toggle-sign-flatten" class="match-checkbox" type="checkbox" ${
              sign.flatten ? 'checked' : ''
            } />
          </div>
          <div class="switch-row">
            <div class="switch-label">
              <strong>Scrub Metadata</strong>
              <span>Clear author, title &amp; creator properties</span>
            </div>
            <input id="toggle-sign-metadata" class="match-checkbox" type="checkbox" ${
              sign.scrubMetadata ? 'checked' : ''
            } />
          </div>
        </div>
      </div>
    `;
  }

  function renderScreen() {
    if (!sign.doc) {
      return `
        <main class="main-content">
          ${renderModeSwitcher()}
          <section class="merge-screen">
            ${
              sign.error
                ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                    sign.error
                  )}</span><button id="btn-sign-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
                : ''
            }
            <div class="hero-card">
              <h2 class="hero-heading">Sign, fill, watermark, or number a PDF</h2>
              <p class="hero-lead">
                Draw a signature with your finger or mouse, place text, dates, and checkmarks anywhere on a PDF, or add diagonal watermarks and page numbers — 100% offline.
              </p>
              <div id="sign-dropzone" class="dropzone">
                <input id="sign-file-input" class="dropzone-file-input" type="file" aria-label="Choose a PDF to sign or stamp" />
                <div class="dropzone-icon" aria-hidden="true">
                  ${
                    ICONS.signHero ||
                    `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`
                  }
                </div>
                <p class="dropzone-title">${
                  sign.loading ? escapeHtml(sign.loading) : 'Select a PDF from device'
                }</p>
                <span class="dropzone-cta" aria-hidden="true">Choose PDF</span>
                <p class="dropzone-hint">Signatures never leave this device</p>
                <div class="format-chips"><span class="format-chip">PDF</span></div>
              </div>
            </div>

            <div class="trust-strip">
              <div class="trust-item">
                <strong>Finger Signature</strong>
                Draw or upload PNG, place &amp; resize.
              </div>
              <div class="trust-item">
                <strong>Fill &amp; Stamp</strong>
                Add text, dates &amp; crisp checkmarks.
              </div>
              <div class="trust-item">
                <strong>Watermarks</strong>
                Diagonal stamps &amp; 1 / N numbers.
              </div>
            </div>
          </section>
        </main>
      `;
    }

    const totalActiveItems =
      sign.annotations.length +
      (sign.watermark.enabled ? 1 : 0) +
      (sign.pageNumbers.enabled ? 1 : 0);
    const hasSelection = Boolean(sign.selectedAnnId);

    return `
      <main class="main-content with-dock">
        ${renderModeSwitcher()}
        <section class="workspace">
          ${
            sign.error
              ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                  sign.error
                )}</span><button id="btn-sign-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
              : ''
          }

          <div class="doc-header-bar">
            <div class="doc-meta">
              <span class="doc-badge">PDF</span>
              <div class="doc-name-wrap">
                <div class="doc-filename" title="${escapeHtml(sign.doc.fileName)}">${escapeHtml(
      sign.doc.fileName
    )}</div>
                <div class="doc-stats">
                  <span>${formatBytes(sign.fileSize)}</span>
                  <span>·</span>
                  <span>${sign.doc.numPages} page${sign.doc.numPages === 1 ? '' : 's'}</span>
                  <span>·</span>
                  <span class="stat-highlight">${sign.annotations.length} stamp${
      sign.annotations.length === 1 ? '' : 's'
    }</span>
                </div>
              </div>
            </div>
            <button id="btn-sign-new" class="icon-btn" type="button">Change PDF</button>
          </div>

          <nav class="mobile-tabs" style="grid-template-columns:repeat(2,1fr);" aria-label="Sign sections">
            <button type="button" class="tab-btn ${
              sign.activeTab === 'document' ? 'active' : ''
            }" data-sign-tab="document">Document</button>
            <button type="button" class="tab-btn ${
              sign.activeTab === 'setting' ? 'active' : ''
            }" data-sign-tab="setting">Watermark &amp; Setting</button>
          </nav>

          <div class="workspace-grid">
            <div class="workspace-pane ${sign.activeTab === 'document' ? '' : 'pane-hidden-mobile'}">
              <div class="floating-doc-toolbar" id="sign-floating-toolbar" role="toolbar" aria-label="Sign and stamp controls">
                <div class="floating-row">
                  <div class="toolbar-group">
                    <button id="btn-sign-undo" class="chip-btn icon-compact" type="button" ${
                      sign.undoStack.length ? '' : 'disabled'
                    } aria-label="Undo" title="Undo">${ICONS.undo}</button>
                    <button id="btn-sign-redo" class="chip-btn icon-compact" type="button" ${
                      sign.redoStack.length ? '' : 'disabled'
                    } aria-label="Redo" title="Redo">${ICONS.redo}</button>
                    <button class="chip-btn ${
                      sign.activeTool === 'signature' ? 'danger-active' : ''
                    }" type="button" data-sign-tool="signature">${ICONS.draw}<span>Sign</span></button>
                    <button class="chip-btn ${
                      sign.activeTool === 'text' ? 'danger-active' : ''
                    }" type="button" data-sign-tool="text">${ICONS.textFields ? `${ICONS.textFields}<span>Text</span>` : 'Text'}</button>
                    <button class="chip-btn ${
                      sign.activeTool === 'date' ? 'danger-active' : ''
                    }" type="button" data-sign-tool="date">${ICONS.calendar ? `${ICONS.calendar}<span>Date</span>` : 'Date'}</button>
                    <button class="chip-btn ${
                      sign.activeTool === 'check' ? 'danger-active' : ''
                    }" type="button" data-sign-tool="check" aria-label="Checkmark">${ICONS.check || '✓'}</button>
                  </div>

                  ${
                    sign.doc.numPages > 1
                      ? `<div class="page-nav-pill" aria-label="PDF page navigation">
                          <button id="btn-sign-prev" class="page-nav-btn" type="button" ${
                            sign.currentPage <= 1 ? 'disabled' : ''
                          } aria-label="Previous page">${ICONS.prev}</button>
                          <select id="select-sign-page" class="page-nav-select" aria-label="Jump to page">
                            ${Array.from({ length: sign.doc.numPages }, (_, i) => i + 1)
                              .map(
                                (p) =>
                                  `<option value="${p}" ${
                                    p === sign.currentPage ? 'selected' : ''
                                  }>${p}/${sign.doc.numPages}</option>`
                              )
                              .join('')}
                          </select>
                          <button id="btn-sign-next" class="page-nav-btn" type="button" ${
                            sign.currentPage >= sign.doc.numPages ? 'disabled' : ''
                          } aria-label="Next page">${ICONS.next}</button>
                        </div>`
                      : ''
                  }
                </div>

                ${
                  sign.activeTool === 'text'
                    ? `<div class="quick-redact-form">
                        <input id="sign-text-input" class="quick-redact-input" style="padding-right:10px;" type="text" value="${escapeHtml(
                          sign.textDraft
                        )}" placeholder="Type text, then tap page to place…" />
                        <div class="color-dots">
                          ${SIGN_COLORS.map(
                            (c) =>
                              `<button type="button" class="color-dot-btn ${
                                sign.inkColor === c.hex ? 'active' : ''
                              }" style="background:${c.hex};" data-sign-color="${c.hex}" aria-label="${
                                c.label
                              }"></button>`
                          ).join('')}
                        </div>
                      </div>`
                    : sign.activeTool === 'date'
                    ? `<div class="quick-redact-form">
                        <input id="sign-date-input" class="quick-redact-input" style="padding-right:10px;" type="text" value="${escapeHtml(
                          sign.dateDraft
                        )}" placeholder="YYYY-MM-DD" />
                        <button id="btn-sign-today" class="chip-btn" type="button">Today</button>
                      </div>`
                    : hasSelection
                    ? `<div class="floating-row" style="padding-top:2px;border-top:1px solid var(--border);">
                        <span style="font-size:12px;color:var(--ink-muted);">Selected stamp</span>
                        <div class="toolbar-group">
                          <button id="btn-ann-smaller" class="chip-btn" style="min-height:32px;padding:3px 9px;" type="button">Size −</button>
                          <button id="btn-ann-larger" class="chip-btn" style="min-height:32px;padding:3px 9px;" type="button">Size +</button>
                          <button id="btn-ann-delete" class="chip-btn danger-active" style="min-height:32px;padding:3px 10px;" type="button">Remove</button>
                        </div>
                      </div>`
                    : sign.activeTool === 'signature'
                    ? `<div class="floating-row" style="padding-top:2px;border-top:1px solid var(--border);">
                        <span style="font-size:12px;color:var(--ink-secondary);">${
                          sign.savedSignature
                            ? 'Tap anywhere on a page to place signature.'
                            : 'Draw or upload your signature first.'
                        }</span>
                        <button id="btn-inline-sigpad" class="chip-btn" style="min-height:32px;padding:3px 10px;" type="button">${
                          sign.savedSignature ? 'Edit Sig' : 'Draw Sig'
                        }</button>
                      </div>`
                    : ''
                }
              </div>

              <div class="doc-viewer-card">
                <div class="viewer-hint-bar">
                  <span>${
                    sign.activeTool === 'select'
                      ? 'Pick Sign, Text, Date, or ✓ above · Drag placed stamps to move.'
                      : `Tap any page to place ${
                          sign.activeTool === 'check' ? 'checkmark ✓' : sign.activeTool
                        } · Tap tool again to switch to Select.`
                  }</span>
                </div>
                <div class="pdf-pages-stack">
                  ${sign.doc.pages
                    .map(
                      (p) => `
                    <div class="pdf-page-wrapper" id="sign-page-${p.pageNumber}">
                      <div class="pdf-page-label">
                        <span>Page ${p.pageNumber} of ${sign.doc.numPages}</span>
                        <span>${
                          sign.annotations.filter((a) => a.pageNumber === p.pageNumber).length
                        } stamp(s)</span>
                      </div>
                      <div class="sign-stage ${
                        sign.activeTool !== 'select' ? 'placing' : ''
                      }" data-sign-stage="${p.pageNumber}">
                        <canvas data-sign-page="${p.pageNumber}"></canvas>
                        ${renderPageOverlay(p.pageNumber)}
                      </div>
                    </div>
                  `
                    )
                    .join('')}
                </div>
              </div>
            </div>

            <div class="sidebar-stack">
              <div class="workspace-pane ${sign.activeTab === 'setting' ? '' : 'pane-hidden-mobile'}">
                ${renderSettingPane()}
              </div>
            </div>
          </div>
        </section>
      </main>

      <div class="bottom-dock">
        <div class="bottom-dock-inner">
          <div class="dock-summary">
            <div class="dock-count">${totalActiveItems} change${
      totalActiveItems === 1 ? '' : 's'
    } ready</div>
            <div class="dock-sub">${
              sign.flatten ? 'Flattened PDF · uneditable' : 'Lossless vector PDF · on-device'
            }</div>
          </div>
          <button id="btn-sign-save" class="btn-primary" type="button" ${
            sign.exporting ? 'disabled' : ''
          }>
            ${sign.exporting ? 'Saving…' : 'Save Signed PDF'}
          </button>
        </div>
      </div>
    `;
  }

  function renderModal() {
    if (sign.showSigPad) {
      return `
        <div class="modal-backdrop" id="sigpad-backdrop">
          <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Draw signature">
            <div class="modal-header">
              <h2 class="modal-title">Draw Signature</h2>
              <button id="btn-close-sigpad" class="icon-btn" type="button" aria-label="Close">✕</button>
            </div>
            <div class="sig-pad-wrap">
              <canvas id="sig-pad-canvas" class="sig-pad-canvas"></canvas>
            </div>
            <div class="floating-row" style="margin-bottom:14px;">
              <div class="color-dots">
                ${SIGN_COLORS.map(
                  (c) =>
                    `<button type="button" class="color-dot-btn ${
                      sign.sigPadColor === c.hex ? 'active' : ''
                    }" style="background:${c.hex};" data-sigpad-color="${c.hex}" aria-label="${
                      c.label
                    }"></button>`
                ).join('')}
              </div>
              <button id="btn-clear-sigpad" class="chip-btn" type="button">Clear</button>
            </div>
            <div class="switch-row" style="margin-bottom:14px;padding:6px 0 0;">
              <div class="switch-label">
                <strong>Remember on this device</strong>
                <span>Off = this session only (RAM)</span>
              </div>
              <input id="sigpad-remember-check" class="match-checkbox" type="checkbox" ${
                sign.rememberSignature ? 'checked' : ''
              } />
            </div>
            <div class="modal-actions">
              <button id="btn-save-sigpad" class="btn-primary" type="button">Use Signature</button>
              <button id="btn-cancel-sigpad" class="btn-secondary" type="button">Cancel</button>
            </div>
          </div>
        </div>
      `;
    }

    if (!sign.exporting && !sign.result) return '';
    if (sign.exporting) {
      return `
        <div class="modal-backdrop">
          <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Saving signed PDF">
            <div class="modal-header"><h2 class="modal-title">Applying Stamps Locally…</h2></div>
            <p id="sign-progress-label" style="margin:0;color:var(--ink-secondary);font-size:14px;">${escapeHtml(
              sign.exportStatus
            )}</p>
            <div class="progress-bar-track"><div class="progress-bar-fill" style="width:60%;"></div></div>
          </div>
        </div>
      `;
    }

    const res = sign.result;
    const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
    return `
      <div class="modal-backdrop" id="sign-modal-backdrop">
        <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Signed PDF ready">
          <div class="modal-header">
            <h2 class="modal-title">Signed PDF Ready</h2>
            <button id="btn-sign-close-modal" class="icon-btn" type="button" aria-label="Close">✕</button>
          </div>
          <div class="audit-card">
            <h3>✓ Applied On-Device</h3>
            <ul class="audit-list">
              <li><strong>Output file:</strong> <code>${escapeHtml(res.fileName)}</code> (${formatBytes(
      res.blob.size
    )})</li>
              <li><strong>Stamps placed:</strong> ${res.annotationCount}${
      res.watermarkApplied ? ' · Watermark applied' : ''
    }${res.pageNumbersApplied ? ' · Page numbers added' : ''}</li>
              <li><strong>Mode:</strong> ${
                res.flattened ? 'Flattened (permanently burned in)' : 'Lossless vector PDF'
              }</li>
            </ul>
          </div>
          <div class="modal-actions-3">
            <button id="btn-sign-download" class="btn-primary" type="button">Download PDF</button>
            ${
              canShare
                ? `<button id="btn-sign-share" class="btn-secondary" type="button">Share to App…</button>`
                : `<button id="btn-sign-close-2" class="btn-secondary" type="button">Keep Editing</button>`
            }
            <button id="btn-sign-to-redact" class="btn-secondary" type="button">Open in Redact →</button>
            <button id="btn-sign-to-org" class="btn-secondary" type="button">Open in Organize →</button>
          </div>
        </div>
      </div>
    `;
  }

  function attachStagePointerEvents() {
    document.querySelectorAll('.sign-stage').forEach((stage) => {
      const pageNum = Number(stage.getAttribute('data-sign-stage'));

      // Tap empty stage area to place active tool or clear selection
      stage.addEventListener('click', (e) => {
        if (e.target.closest('.sign-ann')) return;
        const rect = stage.getBoundingClientRect();
        const nx = (e.clientX - rect.left) / rect.width;
        const ny = (e.clientY - rect.top) / rect.height;

        if (sign.activeTool !== 'select') {
          placeAnnotation(pageNum, nx, ny);
        } else if (sign.selectedAnnId) {
          sign.selectedAnnId = null;
          onRender();
          requestAnimationFrame(() => renderCanvases());
        }
      });
    });

    // Drag-to-move and drag-corner-resize on placed annotations
    document.querySelectorAll('.sign-ann').forEach((el) => {
      const annId = el.getAttribute('data-ann-id');
      const stage = el.closest('.sign-stage');
      if (!stage) return;

      el.addEventListener('pointerdown', (e) => {
        if (!e.isPrimary) return;
        e.stopPropagation();
        const ann = sign.annotations.find((a) => a.id === annId);
        if (!ann) return;

        const isResize = Boolean(e.target.closest('.sign-resize-handle'));
        const stageRect = stage.getBoundingClientRect();
        const startX = e.clientX;
        const startY = e.clientY;
        const origX = ann.x;
        const origY = ann.y;
        const origW = ann.w;
        const origH = ann.h;
        let moved = false;

        el.setPointerCapture(e.pointerId);

        const onMove = (ev) => {
          const dx = (ev.clientX - startX) / stageRect.width;
          const dy = (ev.clientY - startY) / stageRect.height;
          if (!moved && (Math.abs(dx) > 0.003 || Math.abs(dy) > 0.003)) {
            moved = true;
            pushUndo();
          }
          if (!moved) return;

          if (isResize) {
            ann.w = Math.max(0.03, Math.min(0.95 - origX, origW + dx));
            ann.h = Math.max(0.02, Math.min(0.6 - origY, origH + dy));
            el.style.width = `${(ann.w * 100).toFixed(3)}%`;
            el.style.height = `${(ann.h * 100).toFixed(3)}%`;
          } else {
            ann.x = Math.max(0, Math.min(1 - origW, origX + dx));
            ann.y = Math.max(0, Math.min(1 - origH, origY + dy));
            el.style.left = `${(ann.x * 100).toFixed(3)}%`;
            el.style.top = `${(ann.y * 100).toFixed(3)}%`;
          }
        };

        const onUp = () => {
          el.removeEventListener('pointermove', onMove);
          el.removeEventListener('pointerup', onUp);
          el.removeEventListener('pointercancel', onUp);
          sign.selectedAnnId = annId;
          onRender();
          requestAnimationFrame(() => renderCanvases());
        };

        el.addEventListener('pointermove', onMove);
        el.addEventListener('pointerup', onUp);
        el.addEventListener('pointercancel', onUp);
      });
    });
  }

  function bindEvents() {
    document.getElementById('btn-sign-dismiss-err')?.addEventListener('click', () => {
      sign.error = '';
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });

    const input = document.getElementById('sign-file-input');
    input?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) openPdf(f);
    });

    const dz = document.getElementById('sign-dropzone');
    if (dz) {
      ['dragenter', 'dragover'].forEach((evt) =>
        dz.addEventListener(evt, (e) => {
          e.preventDefault();
          dz.classList.add('drag-over');
        })
      );
      ['dragleave', 'drop'].forEach((evt) =>
        dz.addEventListener(evt, (e) => {
          e.preventDefault();
          dz.classList.remove('drag-over');
        })
      );
      dz.addEventListener('drop', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const f = e.dataTransfer?.files?.[0];
        if (f) openPdf(f);
      });
    }

    document.getElementById('btn-sign-new')?.addEventListener('click', () => {
      sign.doc = null;
      sign.annotations = [];
      sign.undoStack = [];
      sign.redoStack = [];
      sign.selectedAnnId = null;
      sign.result = null;
      sign.error = '';
      onRender();
    });

    document.querySelectorAll('[data-sign-tab]').forEach((btn) =>
      btn.addEventListener('click', () => {
        sign.activeTab = btn.getAttribute('data-sign-tab');
        onRender();
        if (sign.activeTab === 'document') requestAnimationFrame(() => renderCanvases());
      })
    );

    document.getElementById('btn-sign-undo')?.addEventListener('click', handleUndo);
    document.getElementById('btn-sign-redo')?.addEventListener('click', handleRedo);

    document.querySelectorAll('[data-sign-tool]').forEach((btn) =>
      btn.addEventListener('click', () => {
        const tool = btn.getAttribute('data-sign-tool');
        if (tool === 'signature' && !sign.savedSignature) {
          sign.activeTool = 'signature';
          sign.showSigPad = true;
          onRender();
          requestAnimationFrame(() => initSigPadCanvas());
          return;
        }
        sign.activeTool = sign.activeTool === tool ? 'select' : tool;
        sign.selectedAnnId = null;
        onRender();
        requestAnimationFrame(() => renderCanvases());
      })
    );

    document.getElementById('btn-sign-prev')?.addEventListener('click', () => jumpToPage(sign.currentPage - 1));
    document.getElementById('btn-sign-next')?.addEventListener('click', () => jumpToPage(sign.currentPage + 1));
    document.getElementById('select-sign-page')?.addEventListener('change', (e) => jumpToPage(Number(e.target.value)));

    document.getElementById('sign-text-input')?.addEventListener('input', (e) => {
      sign.textDraft = e.target.value;
    });
    document.getElementById('sign-date-input')?.addEventListener('input', (e) => {
      sign.dateDraft = e.target.value;
    });
    document.getElementById('btn-sign-today')?.addEventListener('click', () => {
      sign.dateDraft = getTodayIso();
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });

    document.querySelectorAll('[data-sign-color]').forEach((b) =>
      b.addEventListener('click', () => {
        sign.inkColor = b.getAttribute('data-sign-color');
        onRender();
        requestAnimationFrame(() => renderCanvases());
      })
    );

    document.getElementById('btn-ann-smaller')?.addEventListener('click', () => scaleSelectedAnnotation(0.84));
    document.getElementById('btn-ann-larger')?.addEventListener('click', () => scaleSelectedAnnotation(1.18));
    document.getElementById('btn-ann-delete')?.addEventListener('click', deleteSelectedAnnotation);

    const openPad = () => {
      sign.showSigPad = true;
      onRender();
      requestAnimationFrame(() => initSigPadCanvas());
    };
    document.getElementById('btn-open-sigpad')?.addEventListener('click', openPad);
    document.getElementById('btn-inline-sigpad')?.addEventListener('click', openPad);
    document.getElementById('btn-clear-saved-sig')?.addEventListener('click', clearSavedSignature);
    document.getElementById('toggle-remember-sig')?.addEventListener('change', (e) => {
      sign.rememberSignature = e.target.checked;
      syncSignatureStorage();
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });

    // Upload PNG signature
    document.getElementById('sig-upload-input')?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (!f) return;
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const c = document.createElement('canvas');
          c.width = img.naturalWidth || 300;
          c.height = img.naturalHeight || 120;
          c.getContext('2d').drawImage(img, 0, 0);
          persistSignature({
            dataUrl: c.toDataURL('image/png'),
            aspect: c.width / Math.max(1, c.height),
          });
          sign.activeTool = 'signature';
          sign.activeTab = 'document';
          onRender();
          requestAnimationFrame(() => renderCanvases());
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(f);
    });

    // Signature Pad Modal events
    if (sign.showSigPad) {
      document.getElementById('sigpad-remember-check')?.addEventListener('change', (e) => {
        sign.rememberSignature = e.target.checked;
        syncSignatureStorage();
      });
      document.querySelectorAll('[data-sigpad-color]').forEach((b) =>
        b.addEventListener('click', () => {
          sign.sigPadColor = b.getAttribute('data-sigpad-color');
          document.querySelectorAll('[data-sigpad-color]').forEach((el) =>
            el.classList.toggle('active', el.getAttribute('data-sigpad-color') === sign.sigPadColor)
          );
        })
      );
      document.getElementById('btn-clear-sigpad')?.addEventListener('click', () => {
        const c = document.getElementById('sig-pad-canvas');
        if (c) c.getContext('2d').clearRect(0, 0, c.width, c.height);
      });
      const closePad = () => {
        sign.showSigPad = false;
        onRender();
        requestAnimationFrame(() => renderCanvases());
      };
      document.getElementById('btn-close-sigpad')?.addEventListener('click', closePad);
      document.getElementById('btn-cancel-sigpad')?.addEventListener('click', closePad);
      document.getElementById('sigpad-backdrop')?.addEventListener('click', (e) => {
        if (e.target.id === 'sigpad-backdrop') closePad();
      });
      document.getElementById('btn-save-sigpad')?.addEventListener('click', () => {
        const c = document.getElementById('sig-pad-canvas');
        const trimmed = c ? trimSignatureCanvas(c) : null;
        if (!trimmed) {
          sign.error = 'Please draw your signature first.';
          sign.showSigPad = false;
          onRender();
          requestAnimationFrame(() => renderCanvases());
          return;
        }
        persistSignature(trimmed);
        sign.showSigPad = false;
        sign.activeTool = 'signature';
        sign.activeTab = 'document';
        onRender();
        requestAnimationFrame(() => renderCanvases());
      });
    }

    // Watermark & Page Number Settings
    document.getElementById('toggle-wm-enabled')?.addEventListener('change', (e) => {
      sign.watermark.enabled = e.target.checked;
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });
    document.getElementById('wm-text-input')?.addEventListener('input', (e) => {
      sign.watermark.text = e.target.value;
      document.querySelectorAll('.sign-wm-text').forEach((el) => {
        el.textContent = sign.watermark.text;
      });
    });
    document.querySelectorAll('[data-wm-preset]').forEach((b) =>
      b.addEventListener('click', () => {
        sign.watermark.text = b.getAttribute('data-wm-preset');
        onRender();
        requestAnimationFrame(() => renderCanvases());
      })
    );
    document.getElementById('wm-opacity-slider')?.addEventListener('input', (e) => {
      sign.watermark.opacity = Number(e.target.value);
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });
    document.querySelectorAll('[data-wm-color]').forEach((b) =>
      b.addEventListener('click', () => {
        sign.watermark.color = b.getAttribute('data-wm-color');
        onRender();
        requestAnimationFrame(() => renderCanvases());
      })
    );

    document.getElementById('toggle-pn-enabled')?.addEventListener('change', (e) => {
      sign.pageNumbers.enabled = e.target.checked;
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });
    document.querySelectorAll('[data-pn-format]').forEach((b) =>
      b.addEventListener('click', () => {
        sign.pageNumbers.format = b.getAttribute('data-pn-format');
        onRender();
        requestAnimationFrame(() => renderCanvases());
      })
    );
    document.querySelectorAll('[data-pn-pos]').forEach((b) =>
      b.addEventListener('click', () => {
        sign.pageNumbers.position = b.getAttribute('data-pn-pos');
        onRender();
        requestAnimationFrame(() => renderCanvases());
      })
    );

    document.getElementById('toggle-sign-flatten')?.addEventListener('change', (e) => {
      sign.flatten = e.target.checked;
      onRender();
      requestAnimationFrame(() => renderCanvases());
    });
    document.getElementById('toggle-sign-metadata')?.addEventListener('change', (e) => {
      sign.scrubMetadata = e.target.checked;
    });

    // Save & Export Modal
    document.getElementById('btn-sign-save')?.addEventListener('click', handleExport);
    document.getElementById('btn-sign-download')?.addEventListener('click', downloadResult);
    document.getElementById('btn-sign-share')?.addEventListener('click', shareResult);

    const closeModal = () => {
      sign.result = null;
      onRender();
      requestAnimationFrame(() => renderCanvases());
    };
    document.getElementById('btn-sign-close-modal')?.addEventListener('click', closeModal);
    document.getElementById('btn-sign-close-2')?.addEventListener('click', closeModal);
    document.getElementById('sign-modal-backdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'sign-modal-backdrop') closeModal();
    });

    document.getElementById('btn-sign-to-redact')?.addEventListener('click', () => {
      if (!sign.result?.blob) return;
      const f = new File([sign.result.blob], sign.result.fileName, { type: 'application/pdf' });
      sign.result = null;
      onOpenInRedact(f);
    });
    document.getElementById('btn-sign-to-org')?.addEventListener('click', () => {
      if (!sign.result?.blob) return;
      const f = new File([sign.result.blob], sign.result.fileName, { type: 'application/pdf' });
      sign.result = null;
      onOpenInOrganize(f);
    });

    if (sign.doc) {
      attachStagePointerEvents();
    }
  }

  return {
    openPdf,
    renderScreen,
    renderModal,
    bindEvents,
    renderCanvases,
    hasDoc: () => Boolean(sign.doc),
  };
}
