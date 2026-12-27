import {
  PII_CATEGORIES,
  REDACTION_STYLES,
  formatReplacement,
  compileCustomRule,
} from './pii/engine.js';
import {
  loadDocument,
  scanDocument,
  exportDocument,
  renderPdfPageToCanvas,
} from './handlers/index.js';
import {
  inspectMergeFile,
  mergeFilesToPdf,
  PAGE_SIZES,
} from './handlers/pdfMerger.js';
import { createHistoryManager } from './state/history.js';
import { createOrganizeController } from './views/organizeView.js';
import { createSignController } from './views/signView.js';
import { createViewEditController } from './views/viewEditView.js';
import { createOcrController } from './views/ocrView.js';

const JW_LOGO_MARK_SVG = `<svg viewBox="0 0 512 248" fill="none" role="img" aria-label="JW Brand Logo"><path d="M56 0 H81 A6 6 0 0 1 87 6 V52 A56 56 0 0 0 143 108 H202 A46 46 0 0 1 248 154 V240 A8 8 0 0 1 240 248 H8 A8 8 0 0 1 0 240 V56 A56 56 0 0 1 56 0 Z" fill="#1C70DA"/><path d="M148.5 0 H242 A6 6 0 0 1 248 6 V46.5 A46.5 46.5 0 0 1 201.5 93 H148.5 A46.5 46.5 0 0 1 102 46.5 A46.5 46.5 0 0 1 148.5 0 Z" fill="#FFDE15"/><path d="M271 0 H504 A8 8 0 0 1 512 8 V241 A7 7 0 0 1 505 248 H486 A46 46 0 0 1 440 202 V143 A50 50 0 0 0 390 93 H310 A46 46 0 0 1 264 47 V7 A7 7 0 0 1 271 0 Z" fill="#FC6A49"/><path d="M311 108 H377 A47 47 0 0 1 424 155 V241 A7 7 0 0 1 417 248 H271 A7 7 0 0 1 264 241 V155 A47 47 0 0 1 311 108 Z" fill="#2AB56B"/></svg>`;

const DEFAULT_ICONS = {
  undo: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>`,
  redo: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 14l5-5-5-5"/><path d="M20 9H9.5a5.5 5.5 0 0 0 0 11H13"/></svg>`,
  draw: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  scroll: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18"/><path d="M8 7l4-4 4 4"/><path d="M8 17l4 4 4-4"/></svg>`,
  prev: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 18 9 12 15 6"/></svg>`,
  next: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="9 18 15 12 9 6"/></svg>`,
  up: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="18 15 12 9 6 15"/></svg>`,
  down: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="6 9 12 15 18 9"/></svg>`,
  close: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
};

export function mountFolioApp(config = {}) {
  const edition = config.edition === 'jw' ? 'jw' : 'japandi';
  const isJw = edition === 'jw';
  const ICONS = { ...DEFAULT_ICONS, ...(config.icons || {}) };

  // Register Offline Service Worker when served over HTTP(S)/localhost (skip on file://)
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  // ============================================================================
  // Application State & Undo/Redo History
  // ============================================================================
const history = createHistoryManager(60);

const state = {
  appMode: 'view', // 'view' | 'redact' | 'merge' | 'organize' | 'sign' | 'ocr'
  doc: null,
  originalFile: null,
  fileSize: 0,
  matches: [],
  manualBoxes: [], // For PDF manual touch-drawn boxes: { id, pageNumber, x, y, w, h }
  enabledCategories: Object.fromEntries(PII_CATEGORIES.map((c) => [c.id, c.enabled])),
  customRules: [], // { id, pattern, isRegex, caseSensitive, enabled }
  redactionStyle: 'block',
  customReplacement: '[REDACTED]',
  scrubMetadata: true,
  highResPdf: false,
  previewMasked: false,
  drawMode: false,
  currentPage: 1,
  quickRedactQuery: '',
  activeTab: 'document', // 'document' | 'matches' | 'setting' (mobile)
  selectedSnippet: '',
  loadingMessage: '',
  errorMessage: '',
  exporting: false,
  exportProgress: { current: 0, total: 0 },
  exportResult: null,
  // Merge to PDF state
  mergeItems: [],
  mergeOutputName: 'merged_document',
  mergePageSize: 'letter',
  mergeScrubMetadata: true,
  merging: false,
  mergeProgress: { current: 0, total: 0, fileName: '' },
  mergeResult: null,
};

// Support Android/Windows Chrome PWA File Handling API (LaunchQueue) — opens in View (Read) mode by default
if ('launchQueue' in window) {
  window.launchQueue.setConsumer(async (launchParams) => {
    if (!launchParams.files || launchParams.files.length === 0) return;
    try {
      const handle = launchParams.files[0];
      const file = await handle.getFile();
      state.appMode = 'view';
      await viewCtrl.openFile(file);
    } catch (err) {
      state.errorMessage = `Could not open launched file: ${err.message}`;
      render();
    }
  });
}

// Keyboard shortcuts for Undo (Ctrl/Cmd+Z) and Redo (Ctrl/Cmd+Shift+Z / Ctrl+Y)
window.addEventListener('keydown', (e) => {
  if (state.appMode !== 'redact' || !state.doc) return;
  const tag = document.activeElement?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return;
  const key = e.key.toLowerCase();
  if (key === 'z' && !e.shiftKey) {
    if (history.canUndo()) {
      e.preventDefault();
      handleUndo();
    }
  } else if ((key === 'z' && e.shiftKey) || key === 'y') {
    if (history.canRedo()) {
      e.preventDefault();
      handleRedo();
    }
  }
});

// ============================================================================
// Core Actions & History Helpers
// ============================================================================
function matchKey(m) {
  return `${m.start}:${m.end}:${m.text}`;
}

function captureSnapshot() {
  const matchToggles = {};
  for (const m of state.matches) {
    matchToggles[matchKey(m)] = m.enabled;
  }
  return {
    manualBoxes: state.manualBoxes,
    customRules: state.customRules,
    matchToggles,
  };
}

function pushHistory() {
  history.push(captureSnapshot());
}

function restoreSnapshot(snap) {
  if (!snap) return;
  state.manualBoxes = snap.manualBoxes || [];
  state.customRules = snap.customRules || [];
  if (state.customRules.length > 0) {
    state.enabledCategories.custom = true;
  }
  runScan(false, snap.matchToggles || {});
  render();
  if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
}

function handleUndo() {
  const prev = history.undo(captureSnapshot());
  if (prev) restoreSnapshot(prev);
}

function handleRedo() {
  const next = history.redo(captureSnapshot());
  if (next) restoreSnapshot(next);
}

function countMatchesForQuery(query) {
  const trimmed = (query || '').trim();
  if (!trimmed || !state.doc) return 0;
  const regex = compileCustomRule({
    pattern: trimmed,
    isRegex: trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0,
    caseSensitive: false,
  });
  if (!regex) return 0;

  let count = 0;
  const haystacks =
    state.doc.type === 'pdf'
      ? state.doc.pages.map((p) => p.text || '')
      : [state.doc.previewText || ''];

  for (const text of haystacks) {
    const r = new RegExp(regex.source, regex.flags);
    let m;
    let safety = 0;
    while ((m = r.exec(text)) !== null && safety++ < 2000) {
      if (!m[0]) {
        r.lastIndex++;
        continue;
      }
      count++;
    }
  }
  return count;
}

function formatBytes(bytes) {
  if (!bytes) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function openFile(file) {
  if (!file) return;
  state.errorMessage = '';
  state.loadingMessage = `Reading ${file.name} locally…`;
  state.exportResult = null;
  state.manualBoxes = [];
  state.selectedSnippet = '';
  state.drawMode = false;
  state.currentPage = 1;
  state.quickRedactQuery = '';
  history.clear();
  render();

  try {
    const doc = await loadDocument(file);
    state.doc = doc;
    state.originalFile = file;
    state.fileSize = file.size || 0;
    state.activeTab = 'document';
    runScan(false);
  } catch (err) {
    state.errorMessage = err?.message || 'Unable to parse this file locally.';
    state.doc = null;
    state.originalFile = null;
    state.matches = [];
  } finally {
    state.loadingMessage = '';
    render();
    if (state.doc?.type === 'pdf') {
      requestAnimationFrame(() => renderAllPdfCanvases());
    }
  }
}

function runScan(preserveToggleState = true, explicitToggleMap = null) {
  if (!state.doc) return;
  const previousStates = new Map();
  if (explicitToggleMap) {
    for (const [k, v] of Object.entries(explicitToggleMap)) {
      previousStates.set(k, v);
    }
  } else if (preserveToggleState) {
    for (const m of state.matches) {
      previousStates.set(matchKey(m), m.enabled);
    }
  }

  const { matches } = scanDocument(state.doc, {
    enabledCategories: state.enabledCategories,
    customRules: state.customRules,
  });

  state.matches = matches.map((m) => {
    const key = matchKey(m);
    return {
      ...m,
      enabled: previousStates.has(key) ? previousStates.get(key) : true,
    };
  });
}

function addCustomRule(pattern, jumpToFirst = false) {
  const trimmed = (pattern || '').trim();
  if (!trimmed) return;
  if (state.customRules.some((r) => r.pattern.toLowerCase() === trimmed.toLowerCase())) {
    return;
  }
  pushHistory();
  const newRuleId = `cr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  state.customRules.push({
    id: newRuleId,
    pattern: trimmed,
    isRegex: trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0,
    caseSensitive: false,
    enabled: true,
  });
  state.enabledCategories.custom = true;
  state.selectedSnippet = '';
  state.quickRedactQuery = '';
  runScan(true);
  render();

  const firstNewMatch = state.matches.find((m) => m.ruleId === newRuleId);
  if (state.doc?.type === 'pdf') {
    requestAnimationFrame(() => {
      renderAllPdfCanvases();
      if (jumpToFirst && firstNewMatch?.pageNumber) {
        jumpToPdfPage(firstNewMatch.pageNumber);
      }
    });
  } else if (jumpToFirst && firstNewMatch) {
    requestAnimationFrame(() => {
      const target = document.getElementById(`inline-${firstNewMatch.id}`);
      if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'center' });
        target.classList.add('flash-focus');
        setTimeout(() => target.classList.remove('flash-focus'), 1200);
      }
    });
  }
}

function removeCustomRule(ruleId) {
  pushHistory();
  state.customRules = state.customRules.filter((r) => r.id !== ruleId);
  runScan(true);
  render();
  if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
}

function toggleMatch(matchId) {
  const m = state.matches.find((item) => item.id === matchId);
  if (!m) return;
  pushHistory();
  m.enabled = !m.enabled;
  render();
  if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
}

function setAllMatches(enabled) {
  if (state.matches.length === 0) return;
  pushHistory();
  for (const m of state.matches) {
    m.enabled = enabled;
  }
  render();
  if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
}

function setCategoryMatches(catId, enabled) {
  pushHistory();
  for (const m of state.matches) {
    if (m.category === catId) m.enabled = enabled;
  }
  render();
  if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
}

function updatePageNavIndicators() {
  const select = document.getElementById('select-pdf-page');
  if (select && Number(select.value) !== state.currentPage) {
    select.value = String(state.currentPage);
  }
  const prevBtn = document.getElementById('btn-prev-page');
  const nextBtn = document.getElementById('btn-next-page');
  if (prevBtn) prevBtn.disabled = state.currentPage <= 1;
  if (nextBtn) nextBtn.disabled = state.currentPage >= (state.doc?.numPages || 1);
}

function jumpToPdfPage(pageNum) {
  if (!state.doc || state.doc.type !== 'pdf') return;
  const clamped = Math.max(1, Math.min(state.doc.numPages, Number(pageNum) || 1));
  state.currentPage = clamped;
  updatePageNavIndicators();
  const el = document.getElementById(`pdf-page-${clamped}`);
  if (el) {
    const toolbar = document.getElementById('floating-doc-toolbar');
    const topbar = document.querySelector('.topbar');
    const clearance = toolbar
      ? toolbar.getBoundingClientRect().bottom + 10
      : topbar
      ? topbar.getBoundingClientRect().bottom + 10
      : 72;
    const targetTop = Math.max(0, window.scrollY + el.getBoundingClientRect().top - clearance);
    window.scrollTo({ top: targetTop, behavior: 'smooth' });
  }
}

async function handleExport() {
  if (!state.doc || state.exporting) return;
  state.exporting = true;
  state.errorMessage = '';
  state.exportProgress = { current: 0, total: state.doc.numPages || 1 };
  render();

  try {
    const result = await exportDocument(
      state.doc,
      state.matches,
      {
        style: state.redactionStyle,
        customText: state.customReplacement,
        scrubMetadata: state.scrubMetadata,
        highResPdf: state.highResPdf,
      },
      state.manualBoxes,
      (current, total) => {
        state.exportProgress = { current, total };
        const fill = document.getElementById('export-progress-fill');
        const label = document.getElementById('export-progress-label');
        if (fill) fill.style.width = `${Math.round((current / Math.max(1, total)) * 100)}%`;
        if (label) label.textContent = `Flattening page ${current} of ${total}…`;
      }
    );
    state.exportResult = result;
  } catch (err) {
    state.errorMessage = `Export failed: ${err?.message || 'Unknown error'}`;
  } finally {
    state.exporting = false;
    render();
    if (state.doc?.type === 'pdf') {
      requestAnimationFrame(() => renderAllPdfCanvases());
    }
  }
}

function downloadExportedBlob() {
  if (!state.exportResult?.blob) return;
  const url = URL.createObjectURL(state.exportResult.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = state.exportResult.fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function shareExportedFile() {
  if (!state.exportResult?.blob || !navigator.share) return;
  try {
    const file = new File([state.exportResult.blob], state.exportResult.fileName, {
      type: state.exportResult.mimeType || 'application/octet-stream',
    });
    if (navigator.canShare && !navigator.canShare({ files: [file] })) {
      downloadExportedBlob();
      return;
    }
    await navigator.share({
      title: state.exportResult.fileName,
      text: `Redacted locally (${state.exportResult.redactedCount} item(s) removed).`,
      files: [file],
    });
  } catch (err) {
    if (err?.name !== 'AbortError') {
      downloadExportedBlob();
    }
  }
}

// ============================================================================
// PDF Canvas Rendering & Touch Box Drawing (with instant bitmap cache)
// ============================================================================
let cachedPdfDocRef = null;
const renderedPdfCache = new Map(); // pageNumber -> offscreen HTMLCanvasElement

async function renderAllPdfCanvases() {
  if (!state.doc || state.doc.type !== 'pdf') return;
  if (cachedPdfDocRef !== state.doc) {
    renderedPdfCache.clear();
    cachedPdfDocRef = state.doc;
  }
  const canvases = document.querySelectorAll('canvas[data-pdf-page]');
  for (const canvas of canvases) {
    const pageNum = Number(canvas.getAttribute('data-pdf-page'));
    const cached = renderedPdfCache.get(pageNum);
    if (cached && cached.width > 0 && cached.height > 0) {
      canvas.width = cached.width;
      canvas.height = cached.height;
      canvas.style.width = '100%';
      canvas.style.height = 'auto';
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.drawImage(cached, 0, 0);
      continue;
    }

    const parentWidth = canvas.parentElement?.clientWidth || 680;
    try {
      await renderPdfPageToCanvas(state.doc, pageNum, canvas, Math.min(820, parentWidth));
      // Store rendered bitmap in offscreen cache for instant zero-flicker re-blits
      const offscreen = document.createElement('canvas');
      offscreen.width = canvas.width;
      offscreen.height = canvas.height;
      offscreen.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
      renderedPdfCache.set(pageNum, offscreen);
    } catch (err) {
      console.error('PDF render error on page', pageNum, err);
    }
  }
  updatePdfOverlayOnly();
}

function updatePdfOverlayOnly() {
  if (!state.doc || state.doc.type !== 'pdf') return;
  for (let p = 1; p <= state.doc.numPages; p++) {
    const layer = document.querySelector(`.pdf-overlay-layer[data-overlay-page="${p}"]`);
    if (!layer) continue;
    layer.innerHTML = buildPdfPageOverlayHtml(p);
  }
}

function buildPdfPageOverlayHtml(pageNum) {
  const parts = [];
  for (const m of state.matches) {
    if (m.pageNumber !== pageNum || !m.boxes) continue;
    const cls = `pdf-box ${m.enabled ? 'enabled' : 'disabled'} ${
      state.previewMasked ? 'preview-masked' : ''
    }`;
    for (const b of m.boxes) {
      parts.push(
        `<div class="${cls}" data-toggle-match="${escapeHtml(m.id)}" title="${escapeHtml(
          m.category.toUpperCase()
        )}: ${escapeHtml(m.text)} (tap to toggle)" style="left:${(b.x * 100).toFixed(
          3
        )}%;top:${(b.y * 100).toFixed(3)}%;width:${(b.w * 100).toFixed(3)}%;height:${(
          b.h * 100
        ).toFixed(3)}%;"></div>`
      );
    }
  }
  for (const mb of state.manualBoxes) {
    if (mb.pageNumber !== pageNum) continue;
    parts.push(
      `<div class="pdf-box manual" data-remove-manual="${escapeHtml(
        mb.id
      )}" title="Manual redaction box (tap to remove)" style="left:${(mb.x * 100).toFixed(
        3
      )}%;top:${(mb.y * 100).toFixed(3)}%;width:${(mb.w * 100).toFixed(3)}%;height:${(
        mb.h * 100
      ).toFixed(3)}%;"></div>`
    );
  }
  return parts.join('');
}

let pdfPageObserver = null;

function setupPdfPageObserver() {
  if (pdfPageObserver) {
    pdfPageObserver.disconnect();
    pdfPageObserver = null;
  }
  if (!state.doc || state.doc.type !== 'pdf' || state.doc.numPages <= 1) return;
  if (typeof IntersectionObserver === 'undefined') return;

  const wrappers = document.querySelectorAll('.pdf-page-wrapper[data-pdf-wrapper-page]');
  if (wrappers.length === 0) return;

  pdfPageObserver = new IntersectionObserver(
    (entries) => {
      let bestPage = null;
      let bestRatio = 0;
      for (const entry of entries) {
        if (entry.isIntersecting && entry.intersectionRatio > bestRatio) {
          bestRatio = entry.intersectionRatio;
          bestPage = Number(entry.target.getAttribute('data-pdf-wrapper-page'));
        }
      }
      if (bestPage && bestPage !== state.currentPage) {
        state.currentPage = bestPage;
        updatePageNavIndicators();
      }
    },
    { threshold: [0.25, 0.5, 0.75] }
  );

  wrappers.forEach((w) => pdfPageObserver.observe(w));
}

function attachPdfDrawHandlers() {
  document.querySelectorAll('.pdf-canvas-stage').forEach((stage) => {
    const pageNum = Number(stage.getAttribute('data-stage-page'));
    let startPt = null;
    let draftEl = null;

    const getRelPos = (e) => {
      const rect = stage.getBoundingClientRect();
      const x = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
      return { x, y };
    };

    stage.addEventListener('pointerdown', (e) => {
      if (!state.drawMode || !e.isPrimary) return;
      if (e.target.closest('.pdf-box')) return;
      e.preventDefault();
      stage.setPointerCapture(e.pointerId);
      startPt = getRelPos(e);
      draftEl = document.createElement('div');
      draftEl.className = 'pdf-box-draft';
      stage.appendChild(draftEl);
    });

    stage.addEventListener('pointermove', (e) => {
      if (!startPt || !draftEl || !e.isPrimary) return;
      const cur = getRelPos(e);
      const x = Math.min(startPt.x, cur.x);
      const y = Math.min(startPt.y, cur.y);
      const w = Math.abs(cur.x - startPt.x);
      const h = Math.abs(cur.y - startPt.y);
      draftEl.style.left = `${x * 100}%`;
      draftEl.style.top = `${y * 100}%`;
      draftEl.style.width = `${w * 100}%`;
      draftEl.style.height = `${h * 100}%`;
    });

    const finishDraw = (e) => {
      if (!startPt || !draftEl) return;
      const cur = getRelPos(e);
      const x = Math.min(startPt.x, cur.x);
      const y = Math.min(startPt.y, cur.y);
      const w = Math.abs(cur.x - startPt.x);
      const h = Math.abs(cur.y - startPt.y);
      draftEl.remove();
      draftEl = null;
      startPt = null;

      if (w >= 0.015 && h >= 0.01) {
        pushHistory();
        state.manualBoxes.push({
          id: `mb_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
          pageNumber: pageNum,
          x,
          y,
          w,
          h,
        });
        render();
        requestAnimationFrame(() => renderAllPdfCanvases());
      }
    };

    stage.addEventListener('pointerup', finishDraw);
    stage.addEventListener('pointercancel', () => {
      draftEl?.remove();
      draftEl = null;
      startPt = null;
    });
  });

  setupPdfPageObserver();
}

// ============================================================================
// Rendering Templates
// ============================================================================
function renderTopBar() {
  if (isJw) {
    return `
      <header class="topbar">
        <div class="jw-spectral-bar" aria-hidden="true"><span></span><span></span><span></span><span></span></div>
        <div class="topbar-inner">
          <div class="brand">
            <div class="brand-mark-jw" aria-hidden="true">
              ${JW_LOGO_MARK_SVG}
              <span class="brand-divider"></span>
            </div>
            <div class="brand-text">
              <h1 class="brand-title">Folio</h1>
              <span class="brand-sub">Offline Document Studio</span>
            </div>
          </div>
          <div class="topbar-actions">
            <span class="privacy-pill" title="All parsing, merging, signing, and redaction run 100% locally on your device.">
              ${ICONS.shield || ''}
              <span>On-Device</span>
            </span>
            ${
              state.doc && state.appMode === 'redact'
                ? `<button id="btn-new-file" class="icon-btn" type="button" title="Open another document">New</button>`
                : ''
            }
          </div>
        </div>
      </header>
    `;
  }

  return `
    <header class="topbar">
      <div class="brand">
        <div class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 32 32" fill="none">
            <rect x="8" y="4.5" width="18" height="20.5" rx="2.5" fill="#DDD6C9"/>
            <rect x="5.5" y="7" width="18" height="20.5" rx="2.5" fill="#F6F4EF"/>
            <rect x="8.5" y="11.5" width="8.5" height="2" rx="0.8" fill="#C4BDB0"/>
            <rect x="8.5" y="15.5" width="12" height="2.6" rx="0.8" fill="#1F1E1B"/>
            <circle cx="19" cy="22.5" r="2.2" fill="#B34836"/>
          </svg>
        </div>
        <div class="brand-text">
          <h1 class="brand-title">Folio</h1>
          <span class="brand-sub">Offline Document Studio</span>
        </div>
      </div>
      <div class="topbar-actions">
        <span class="privacy-pill" title="All parsing and redaction runs locally in your browser with zero network uploads.">
          <span class="privacy-dot"></span>
          <span>On-Device</span>
        </span>
        ${
          state.doc
            ? `<button id="btn-new-file" class="icon-btn" type="button" title="Open another document">New</button>`
            : ''
        }
      </div>
    </header>
  `;
}

function renderModeSwitcher() {
  return `
    <nav class="mode-switcher mode-6" aria-label="Tool mode">
      <button type="button" class="mode-btn ${
        state.appMode === 'view' ? 'active' : ''
      }" data-mode="view">${isJw && ICONS.viewMode ? ICONS.viewMode : ''}<span>View</span></button>
      <button type="button" class="mode-btn ${
        state.appMode === 'redact' ? 'active' : ''
      }" data-mode="redact">${isJw && ICONS.redactMode ? ICONS.redactMode : ''}<span>Redact</span></button>
      <button type="button" class="mode-btn ${
        state.appMode === 'merge' ? 'active' : ''
      }" data-mode="merge">${isJw && ICONS.mergeMode ? ICONS.mergeMode : ''}<span>Merge</span></button>
      <button type="button" class="mode-btn ${
        state.appMode === 'organize' ? 'active' : ''
      }" data-mode="organize">${isJw && ICONS.organizeMode ? ICONS.organizeMode : ''}<span>Organize</span></button>
      <button type="button" class="mode-btn ${
        state.appMode === 'sign' ? 'active' : ''
      }" data-mode="sign">${isJw && ICONS.signMode ? ICONS.signMode : ''}<span>Sign</span></button>
      <button type="button" class="mode-btn ${
        state.appMode === 'ocr' ? 'active' : ''
      }" data-mode="ocr">${isJw && ICONS.ocrMode ? ICONS.ocrMode : ''}<span>OCR</span></button>
    </nav>
  `;
}

function renderImportScreen() {
  return `
    <main class="main-content">
      ${renderModeSwitcher()}
      <section class="import-screen">
        ${
          state.errorMessage
            ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                state.errorMessage
              )}</span><button id="btn-dismiss-error" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
            : ''
        }

        <div class="hero-card">
          <h2 class="hero-heading">Redact sensitive information locally</h2>
          <p class="hero-lead">
            Open a document on your device. Review detected personal data or add custom terms, then export a permanently scrubbed copy.
          </p>

          <div id="dropzone" class="dropzone">
            <input
              id="file-input"
              class="dropzone-file-input"
              type="file"
              aria-label="Choose a document to redact"
            />
            <div class="dropzone-icon" aria-hidden="true">
              ${
                isJw && ICONS.upload
                  ? ICONS.upload
                  : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
                      <polyline points="14 2 14 8 20 8"/>
                      <line x1="12" y1="17" x2="12" y2="11"/>
                      <polyline points="9 14 12 11 15 14"/>
                    </svg>`
              }
            </div>
            <p class="dropzone-title">${
              state.loadingMessage ? escapeHtml(state.loadingMessage) : 'Select a document from device'
            }</p>
            <span class="dropzone-cta" aria-hidden="true">Choose Document</span>
            <p class="dropzone-hint">100% offline · Files never leave this device</p>
            <div class="format-chips">
              <span class="format-chip">PDF</span>
              <span class="format-chip">DOCX</span>
              <span class="format-chip">DOC</span>
              <span class="format-chip">HTML</span>
              <span class="format-chip">MD</span>
              <span class="format-chip">ME</span>
              <span class="format-chip">TXT</span>
            </div>
          </div>
        </div>

        <div class="panel-card">
          <h3 class="panel-title">Paste Text</h3>
          <textarea
            id="paste-text-input"
            class="paste-area"
            placeholder="Paste notes, messages, or text here to scan and redact locally…"
          ></textarea>
          <button id="btn-load-pasted" class="btn-secondary" type="button" style="width:100%;">
            Scan Pasted Text
          </button>
        </div>

        <div class="trust-strip">
          <div class="trust-item">
            <strong>Zero Network</strong>
            Runs offline in airplane mode.
          </div>
          <div class="trust-item">
            <strong>Flattened PDF</strong>
            Burns bars so hidden text is gone.
          </div>
          <div class="trust-item">
            <strong>Clean Metadata</strong>
            Strips author, creator &amp; links.
          </div>
        </div>
      </section>
    </main>
  `;
}

function renderTextDocumentBody() {
  const text = state.doc.previewText || '';
  const sorted = state.matches.slice().sort((a, b) => a.start - b.start);
  let html = '';
  let cursor = 0;

  for (const m of sorted) {
    if (m.start < cursor || m.start > text.length) continue;
    if (m.start > cursor) {
      html += escapeHtml(text.slice(cursor, m.start));
    }
    const displayStr =
      m.enabled && state.previewMasked
        ? formatReplacement(m.text, m.category, state.redactionStyle, state.customReplacement)
        : m.text;
    const cls = `pii-span ${m.enabled ? 'enabled' : 'disabled'} ${
      state.previewMasked ? 'preview-masked' : ''
    } ${state.redactionStyle === 'block' ? 'style-block' : ''}`;
    html += `<span class="${cls}" id="inline-${escapeHtml(m.id)}" data-toggle-match="${escapeHtml(
      m.id
    )}" title="${escapeHtml(m.category.toUpperCase())} — tap to ${
      m.enabled ? 'keep visible' : 'redact'
    }">${escapeHtml(displayStr)}</span>`;
    cursor = Math.min(text.length, m.end);
  }
  if (cursor < text.length) {
    html += escapeHtml(text.slice(cursor));
  }

  return `<div id="text-doc-body" class="text-doc-body">${html}</div>`;
}

function renderPdfDocumentBody() {
  const pagesHtml = state.doc.pages
    .map((p) => {
      const pageMatchCount = state.matches.filter(
        (m) => m.pageNumber === p.pageNumber && m.enabled
      ).length;
      const manualCount = state.manualBoxes.filter((b) => b.pageNumber === p.pageNumber).length;
      return `
        <div class="pdf-page-wrapper" id="pdf-page-${p.pageNumber}" data-pdf-wrapper-page="${p.pageNumber}">
          <div class="pdf-page-label">
            <span>Page ${p.pageNumber} of ${state.doc.numPages}</span>
            <span>${pageMatchCount + manualCount} active redaction(s)</span>
          </div>
          <div class="pdf-canvas-stage ${state.drawMode ? 'draw-mode' : ''}" data-stage-page="${
        p.pageNumber
      }">
            <canvas data-pdf-page="${p.pageNumber}"></canvas>
            <div class="pdf-overlay-layer" data-overlay-page="${p.pageNumber}">
              ${buildPdfPageOverlayHtml(p.pageNumber)}
            </div>
          </div>
        </div>
      `;
    })
    .join('');

  return `<div class="pdf-pages-stack">${pagesHtml}</div>`;
}

function renderMatchesPane() {
  if (state.matches.length === 0 && state.manualBoxes.length === 0) {
    return `
      <div class="empty-matches">
        <strong>No sensitive matches detected.</strong><br/>
        Type a word above, adjust categories under <em>Setting</em>, or highlight text in the document to redact it.
      </div>
    `;
  }

  const grouped = new Map();
  for (const m of state.matches) {
    if (!grouped.has(m.category)) grouped.set(m.category, []);
    grouped.get(m.category).push(m);
  }

  const groupsHtml = [];
  for (const cat of PII_CATEGORIES) {
    const items = grouped.get(cat.id);
    if (!items || items.length === 0) continue;
    const enabledCount = items.filter((i) => i.enabled).length;
    const allOn = enabledCount === items.length;

    groupsHtml.push(`
      <div class="category-group">
        <div class="category-group-header">
          <div class="cat-title-wrap">
            <span class="cat-dot" style="background:${cat.color};"></span>
            <span>${escapeHtml(cat.label)}</span>
            <span class="tab-count">${enabledCount}/${items.length}</span>
          </div>
          <button class="chip-btn" style="min-height:32px;padding:4px 10px;font-size:12px;" data-toggle-cat-all="${
            cat.id
          }" data-next-state="${allOn ? '0' : '1'}" type="button">
            ${allOn ? 'Uncheck all' : 'Check all'}
          </button>
        </div>
        <div>
          ${items
            .map(
              (m) => `
            <div class="match-row ${m.enabled ? '' : 'is-off'}">
              <input
                type="checkbox"
                class="match-checkbox"
                data-toggle-match="${escapeHtml(m.id)}"
                ${m.enabled ? 'checked' : ''}
                aria-label="Toggle redaction for ${escapeHtml(m.text)}"
              />
              <div class="match-info" data-jump-match="${escapeHtml(m.id)}">
                <div class="match-value">${escapeHtml(m.text)}</div>
                <div class="match-meta">
                  ${m.pageNumber ? `Page ${m.pageNumber} · ` : ''}Replaced with: <code>${escapeHtml(
                formatReplacement(
                  m.text,
                  m.category,
                  state.redactionStyle,
                  state.customReplacement
                )
              )}</code>
                </div>
              </div>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `);
  }

  if (state.manualBoxes.length > 0) {
    groupsHtml.push(`
      <div class="category-group">
        <div class="category-group-header">
          <div class="cat-title-wrap">
            <span class="cat-dot" style="background:#141518;"></span>
            <span>Manual PDF Boxes</span>
            <span class="tab-count">${state.manualBoxes.length}</span>
          </div>
          <button id="btn-clear-manual-boxes" class="chip-btn" style="min-height:32px;padding:4px 10px;font-size:12px;" type="button">Clear all</button>
        </div>
        <div>
          ${state.manualBoxes
            .map(
              (mb, idx) => `
            <div class="match-row">
              <div class="match-info">
                <div class="match-value">Manual Box #${idx + 1}</div>
                <div class="match-meta">Page ${mb.pageNumber}</div>
              </div>
              <button class="chip-btn" style="min-height:32px;padding:4px 10px;font-size:12px;" data-remove-manual="${escapeHtml(
                mb.id
              )}" type="button">Remove</button>
            </div>
          `
            )
            .join('')}
        </div>
      </div>
    `);
  }

  return `<div class="matches-panel">${groupsHtml.join('')}</div>`;
}

function renderSettingPane() {
  return `
    <div class="settings-panel">
      <div class="panel-card">
        <h3 class="panel-title">Custom Words or /Regex/</h3>
        <form id="custom-rule-form" class="rule-input-row">
          <input
            id="custom-rule-input"
            class="text-input"
            type="text"
            placeholder="e.g. Project Orion or /\\bEMP-\\d{4}\\b/gi"
            autocomplete="off"
          />
          <button class="btn-primary" type="submit" style="min-height:44px;padding:0 14px;">Add</button>
        </form>
        ${
          state.customRules.length > 0
            ? `<div class="custom-rule-chips">
                ${state.customRules
                  .map(
                    (r) => `<span class="rule-chip">
                      <span>${escapeHtml(r.pattern)}</span>
                      <button type="button" data-remove-rule="${escapeHtml(
                        r.id
                      )}" aria-label="Remove rule">×</button>
                    </span>`
                  )
                  .join('')}
              </div>`
            : `<p style="margin:8px 0 0;font-size:12.5px;color:var(--ink-muted);">Tip: Wrap in slashes like <code>/ID-\\d+/gi</code> for regex matching.</p>`
        }
      </div>

      <div class="panel-card">
        <h3 class="panel-title">Auto-Detect PII Categories</h3>
        <div class="category-toggles">
          ${PII_CATEGORIES.filter((c) => c.id !== 'custom')
            .map(
              (c) => `
            <label class="toggle-tile">
              <input
                type="checkbox"
                data-toggle-cat="${c.id}"
                ${state.enabledCategories[c.id] !== false ? 'checked' : ''}
              />
              <span>${escapeHtml(c.label)}</span>
            </label>
          `
            )
            .join('')}
        </div>
      </div>

      <div class="panel-card">
        <h3 class="panel-title">Redaction Mask Style</h3>
        <div class="style-grid">
          ${Object.values(REDACTION_STYLES)
            .map(
              (st) => `
            <button
              type="button"
              class="style-option ${state.redactionStyle === st.id ? 'active' : ''}"
              data-select-style="${st.id}"
            >
              ${escapeHtml(st.label)}
            </button>
          `
            )
            .join('')}
        </div>
        ${
          state.redactionStyle === 'custom'
            ? `<div style="margin-top:10px;">
                <input id="custom-mask-input" class="text-input" style="width:100%;" type="text" value="${escapeHtml(
                  state.customReplacement
                )}" placeholder="Custom replacement text" />
              </div>`
            : ''
        }
      </div>

      <div class="panel-card">
        <h3 class="panel-title">Security &amp; Export Options</h3>
        <div class="switch-row">
          <div class="switch-label">
            <strong>Scrub Metadata</strong>
            <span>Remove author, creator, company, comments &amp; mailto/tel links</span>
          </div>
          <input id="toggle-metadata" class="match-checkbox" type="checkbox" ${
            state.scrubMetadata ? 'checked' : ''
          } />
        </div>
        ${
          state.doc?.type === 'pdf'
            ? `<div class="switch-row">
                <div class="switch-label">
                  <strong>High-Resolution PDF (180 DPI)</strong>
                  <span>Sharper flattened PDF text (uses slightly more phone memory)</span>
                </div>
                <input id="toggle-highres" class="match-checkbox" type="checkbox" ${
                  state.highResPdf ? 'checked' : ''
                } />
              </div>`
            : ''
        }
      </div>
    </div>
  `;
}

function renderWorkspace() {
  const activeCount =
    state.matches.filter((m) => m.enabled).length + state.manualBoxes.length;
  const totalCount = state.matches.length + state.manualBoxes.length;
  const isPdf = state.doc.type === 'pdf';

  return `
    <main class="main-content with-dock">
      ${renderModeSwitcher()}
      <section class="workspace">
        ${
          state.errorMessage
            ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                state.errorMessage
              )}</span><button id="btn-dismiss-error" class="icon-btn" type="button">✕</button></div>`
            : ''
        }

        <div class="doc-header-bar">
          <div class="doc-meta">
            <span class="doc-badge">${escapeHtml(state.doc.ext)}</span>
            <div class="doc-name-wrap">
              <div class="doc-filename" title="${escapeHtml(state.doc.fileName)}">${escapeHtml(
    state.doc.fileName
  )}</div>
              <div class="doc-stats">
                <span>${formatBytes(state.fileSize)}</span>
                <span>·</span>
                <span class="stat-highlight">${activeCount} of ${totalCount} to redact</span>
                ${
                  state.doc.metadataKeys?.length
                    ? `<span>· ${state.doc.metadataKeys.length} metadata item(s)</span>`
                    : ''
                }
              </div>
            </div>
          </div>
        </div>

        ${
          state.doc.type === 'doc'
            ? `<div class="banner-info">Detected ${escapeHtml(
                state.doc.detectedKind || 'legacy .doc'
              )}. Export creates a fresh, clean <strong>.docx</strong> so zero deleted binary sectors remain.</div>`
            : ''
        }

        <!-- Mobile Segmented Navigation -->
        <nav class="mobile-tabs" aria-label="Workspace sections">
          <button type="button" class="tab-btn ${
            state.activeTab === 'document' ? 'active' : ''
          }" data-tab="document">Document</button>
          <button type="button" class="tab-btn ${
            state.activeTab === 'matches' ? 'active' : ''
          }" data-tab="matches">Matches <span class="tab-count">${activeCount}</span></button>
          <button type="button" class="tab-btn ${
            state.activeTab === 'setting' ? 'active' : ''
          }" data-tab="setting">Setting</button>
        </nav>

        <div class="workspace-grid">
          <!-- Primary Document Preview Column -->
          <div class="workspace-pane ${state.activeTab === 'document' ? '' : 'pane-hidden-mobile'}">
            <div class="floating-doc-toolbar" id="floating-doc-toolbar" role="toolbar" aria-label="Document redaction controls">
              <div class="floating-row">
                <div class="toolbar-group">
                  <button
                    id="btn-undo"
                    class="chip-btn icon-compact"
                    type="button"
                    ${history.canUndo() ? '' : 'disabled'}
                    title="Undo last redaction change"
                    aria-label="Undo"
                  >
                    ${ICONS.undo}
                  </button>
                  <button
                    id="btn-redo"
                    class="chip-btn icon-compact"
                    type="button"
                    ${history.canRedo() ? '' : 'disabled'}
                    title="Redo redaction change"
                    aria-label="Redo"
                  >
                    ${ICONS.redo}
                  </button>
                  ${
                    isPdf
                      ? `<button id="btn-draw-mode" class="chip-btn ${
                          state.drawMode ? 'danger-active' : ''
                        }" type="button">
                          ${state.drawMode ? `${ICONS.scroll}<span>Scroll</span>` : `${ICONS.draw}<span>Draw</span>`}
                        </button>`
                      : ''
                  }
                </div>

                <div class="toolbar-group">
                  ${
                    isPdf && state.doc.numPages > 1
                      ? `<div class="page-nav-pill" aria-label="PDF page navigation">
                          <button id="btn-prev-page" class="page-nav-btn" type="button" ${
                            state.currentPage <= 1 ? 'disabled' : ''
                          } aria-label="Previous page">${ICONS.prev}</button>
                          <select id="select-pdf-page" class="page-nav-select" aria-label="Jump to PDF page">
                            ${Array.from({ length: state.doc.numPages }, (_, i) => i + 1)
                              .map(
                                (p) =>
                                  `<option value="${p}" ${
                                    p === state.currentPage ? 'selected' : ''
                                  }>${p}/${state.doc.numPages}</option>`
                              )
                              .join('')}
                          </select>
                          <button id="btn-next-page" class="page-nav-btn" type="button" ${
                            state.currentPage >= state.doc.numPages ? 'disabled' : ''
                          } aria-label="Next page">${ICONS.next}</button>
                        </div>`
                      : ''
                  }
                  <button id="btn-toggle-preview" class="chip-btn ${
                    state.previewMasked ? 'active' : ''
                  }" type="button" title="Toggle masked preview">
                    ${state.previewMasked ? 'Masked' : 'Preview'}
                  </button>
                </div>
              </div>

              <form id="quick-redact-form" class="quick-redact-form">
                <div class="quick-redact-input-wrap">
                  <input
                    id="quick-redact-input"
                    class="quick-redact-input"
                    type="text"
                    value="${escapeHtml(state.quickRedactQuery)}"
                    placeholder="Text or /regex/ to redact…"
                    autocomplete="off"
                    aria-label="Enter text or regex to redact"
                  />
                  <span id="quick-redact-count" class="quick-redact-count ${
                    countMatchesForQuery(state.quickRedactQuery) > 0 ? 'has-hits' : ''
                  }">${
                    state.quickRedactQuery.trim()
                      ? `${countMatchesForQuery(state.quickRedactQuery)} found`
                      : ''
                  }</span>
                </div>
                <button
                  id="btn-quick-redact"
                  class="quick-redact-btn"
                  type="submit"
                  ${state.quickRedactQuery.trim() ? '' : 'disabled'}
                >
                  Redact
                </button>
              </form>

              ${
                state.customRules.length > 0
                  ? `<div class="floating-rules-strip" aria-label="Active custom text redactions">
                      ${state.customRules
                        .map(
                          (r) => `<span class="rule-chip">
                            <span>${escapeHtml(r.pattern)}</span>
                            <button type="button" data-remove-rule="${escapeHtml(
                              r.id
                            )}" aria-label="Remove ${escapeHtml(r.pattern)}">×</button>
                          </span>`
                        )
                        .join('')}
                    </div>`
                  : ''
              }
            </div>

            <div class="doc-viewer-card">
              <div class="viewer-hint-bar">
                <span>${
                  isPdf
                    ? state.drawMode
                      ? 'Drag to blackout · Use page arrows above to navigate.'
                      : 'Tap boxes to toggle · Tap Draw to blackout manually.'
                    : 'Tap highlights to toggle · Type above or select text to redact.'
                }</span>
                <div class="toolbar-group">
                  <button id="btn-select-all" class="chip-btn" style="min-height:30px;padding:3px 9px;font-size:12px;" type="button">All</button>
                  <button id="btn-select-none" class="chip-btn" style="min-height:30px;padding:3px 9px;font-size:12px;" type="button">None</button>
                </div>
              </div>
              ${
                state.selectedSnippet
                  ? `<div class="selection-bar">
                      <span>Redact <code>${escapeHtml(state.selectedSnippet)}</code>?</span>
                      <button id="btn-redact-selection" type="button">Redact</button>
                    </div>`
                  : ''
              }
              ${isPdf ? renderPdfDocumentBody() : renderTextDocumentBody()}
            </div>
          </div>

          <!-- Secondary Inspector Column (Matches + Setting on Desktop, Tabbed on Mobile) -->
          <div class="sidebar-stack">
            <div class="workspace-pane ${state.activeTab === 'matches' ? '' : 'pane-hidden-mobile'}">
              ${renderMatchesPane()}
            </div>
            <div class="workspace-pane ${state.activeTab === 'setting' ? '' : 'pane-hidden-mobile'}">
              ${renderSettingPane()}
            </div>
          </div>
        </div>
      </section>
    </main>

    <!-- Sticky Ergonomic Android Bottom Export Dock -->
    <div class="bottom-dock">
      <div class="bottom-dock-inner">
        <div class="dock-summary">
          <div class="dock-count">${activeCount} redaction${activeCount === 1 ? '' : 's'} ready</div>
          <div class="dock-sub">${
            isPdf
              ? 'Flattened PDF · unrecoverable'
              : state.scrubMetadata
              ? 'Scrubs text & metadata'
              : 'Replaces selected text'
          }</div>
        </div>
        <button id="btn-export-now" class="btn-primary btn-accent" type="button" ${
          state.exporting ? 'disabled' : ''
        }>
          ${state.exporting ? 'Redacting…' : 'Redact & Save'}
        </button>
      </div>
    </div>
  `;
}

function renderExportModal() {
  if (!state.exporting && !state.exportResult) return '';

  if (state.exporting) {
    const pct = Math.round(
      (state.exportProgress.current / Math.max(1, state.exportProgress.total)) * 100
    );
    return `
      <div class="modal-backdrop">
        <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Exporting redacted document">
          <div class="modal-header">
            <h2 class="modal-title">Scrubbing Document Locally…</h2>
          </div>
          <p id="export-progress-label" style="margin:0;color:var(--ink-secondary);font-size:14px;">
            ${
              state.doc?.type === 'pdf'
                ? `Flattening page ${Math.max(1, state.exportProgress.current)} of ${
                    state.exportProgress.total
                  }…`
                : 'Applying permanent redactions…'
            }
          </p>
          <div class="progress-bar-track">
            <div id="export-progress-fill" class="progress-bar-fill" style="width:${Math.max(
              15,
              pct
            )}%;"></div>
          </div>
          <p style="margin:0;font-size:12.5px;color:var(--ink-muted);">All processing stays inside your device memory.</p>
        </div>
      </div>
    `;
  }

  const res = state.exportResult;
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return `
    <div class="modal-backdrop" id="export-modal-backdrop">
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Redaction complete">
        <div class="modal-header">
          <h2 class="modal-title">Redaction Complete</h2>
          <button id="btn-close-modal" class="icon-btn" type="button" aria-label="Close">✕</button>
        </div>

        <div class="audit-card">
          <h3>✓ Verified On-Device Redaction</h3>
          <ul class="audit-list">
            <li><strong>Output file:</strong> <code>${escapeHtml(res.fileName)}</code> (${formatBytes(
    res.blob.size
  )})</li>
            <li><strong>Items permanently scrubbed:</strong> ${res.redactedCount}</li>
            <li><strong>Metadata scrubbed:</strong> ${
              res.metadataScrubbed ? 'Yes (author/creator/links cleared)' : 'Skipped by user'
            }</li>
            ${res.exportNote ? `<li>${escapeHtml(res.exportNote)}</li>` : ''}
          </ul>
        </div>

        ${
          res.previewText
            ? `<div style="margin-bottom:6px;font-size:12px;font-weight:700;color:var(--ink-muted);text-transform:uppercase;letter-spacing:0.04em;">Redacted Text Verification</div>
               <div class="export-preview-box">${escapeHtml(res.previewText.slice(0, 3000))}${
                res.previewText.length > 3000 ? '\n…(truncated preview)' : ''
              }</div>`
            : ''
        }

        <div class="modal-actions">
          <button id="btn-download-file" class="btn-primary btn-accent" type="button">
            Download ${escapeHtml(res.fileName.split('.').pop().toUpperCase())}
          </button>
          ${
            canShare
              ? `<button id="btn-share-file" class="btn-primary" type="button">Share to App…</button>`
              : `<button id="btn-close-modal-2" class="btn-secondary" type="button">Back to Document</button>`
          }
        </div>
      </div>
    </div>
  `;
}

// ============================================================================
// Merge to PDF Actions & Templates
// ============================================================================
async function addFilesToMergeQueue(fileList) {
  const files = Array.from(fileList || []);
  if (files.length === 0) return;
  state.errorMessage = '';
  state.loadingMessage = `Inspecting ${files.length} file${files.length === 1 ? '' : 's'}…`;
  render();

  try {
    for (const f of files) {
      const inspected = await inspectMergeFile(f);
      state.mergeItems.push(inspected);
    }
  } catch (err) {
    state.errorMessage = err?.message || 'Could not inspect one or more selected files.';
  } finally {
    state.loadingMessage = '';
    render();
  }
}

function moveMergeItem(index, delta) {
  const nextIdx = index + delta;
  if (nextIdx < 0 || nextIdx >= state.mergeItems.length) return;
  const copy = state.mergeItems.slice();
  const [moved] = copy.splice(index, 1);
  copy.splice(nextIdx, 0, moved);
  state.mergeItems = copy;
  render();
}

function removeMergeItem(id) {
  state.mergeItems = state.mergeItems.filter((item) => item.id !== id);
  render();
}

async function handleMergeToPdf() {
  if (state.mergeItems.length === 0 || state.merging) return;
  state.merging = true;
  state.errorMessage = '';
  state.mergeProgress = { current: 0, total: state.mergeItems.length, fileName: '' };
  render();

  try {
    const result = await mergeFilesToPdf(
      state.mergeItems,
      {
        outputName: state.mergeOutputName,
        pageSize: state.mergePageSize,
        scrubMetadata: state.mergeScrubMetadata,
      },
      (current, total, fileName) => {
        state.mergeProgress = { current, total, fileName };
        const fill = document.getElementById('merge-progress-fill');
        const label = document.getElementById('merge-progress-label');
        if (fill) fill.style.width = `${Math.round((current / Math.max(1, total)) * 100)}%`;
        if (label) label.textContent = `Merging ${current} of ${total}: ${fileName}`;
      }
    );
    state.mergeResult = result;
  } catch (err) {
    state.errorMessage = `Merge failed: ${err?.message || 'Unknown error'}`;
  } finally {
    state.merging = false;
    render();
  }
}

function downloadMergedPdf() {
  if (!state.mergeResult?.blob) return;
  const url = URL.createObjectURL(state.mergeResult.blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = state.mergeResult.fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

async function shareMergedPdf() {
  if (!state.mergeResult?.blob || !navigator.share) return;
  try {
    const file = new File([state.mergeResult.blob], state.mergeResult.fileName, {
      type: 'application/pdf',
    });
    if (navigator.canShare && !navigator.canShare({ files: [file] })) {
      downloadMergedPdf();
      return;
    }
    await navigator.share({
      title: state.mergeResult.fileName,
      text: `Merged locally (${state.mergeResult.totalPages} pages).`,
      files: [file],
    });
  } catch (err) {
    if (err?.name !== 'AbortError') downloadMergedPdf();
  }
}

async function openMergedPdfInRedact() {
  if (!state.mergeResult?.blob) return;
  const file = new File([state.mergeResult.blob], state.mergeResult.fileName, {
    type: 'application/pdf',
  });
  state.mergeResult = null;
  state.appMode = 'redact';
  window.scrollTo(0, 0);
  await openFile(file);
}

function renderMergeScreen() {
  const hasItems = state.mergeItems.length > 0;
  const knownPages = state.mergeItems.reduce((sum, it) => sum + (it.pageCount || 1), 0);

  return `
    <main class="main-content ${hasItems ? 'with-dock' : ''}">
      ${renderModeSwitcher()}
      <section class="merge-screen">
        ${
          state.errorMessage
            ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                state.errorMessage
              )}</span><button id="btn-dismiss-error" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
            : ''
        }

        <div class="hero-card">
          <h2 class="hero-heading">Merge documents into one PDF</h2>
          <p class="hero-lead">
            Combine PDFs, Word files, HTML, Markdown, text notes, and photos locally into a single clean PDF — then download, share, or open directly in Redact.
          </p>

          <div id="merge-dropzone" class="dropzone">
            <input
              id="merge-file-input"
              class="dropzone-file-input"
              type="file"
              multiple
              aria-label="Choose documents to merge into PDF"
            />
            <div class="dropzone-icon" aria-hidden="true">
              ${
                isJw && ICONS.mergeHero
                  ? ICONS.mergeHero
                  : `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round">
                      <rect x="8" y="2" width="12" height="15" rx="2"/>
                      <path d="M16 17v3a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h2"/>
                    </svg>`
              }
            </div>
            <p class="dropzone-title">${
              state.loadingMessage
                ? escapeHtml(state.loadingMessage)
                : hasItems
                ? 'Add more files to merge'
                : 'Select files from device'
            }</p>
            <span class="dropzone-cta" aria-hidden="true">${
              hasItems ? 'Add Files' : 'Choose Files'
            }</span>
            <p class="dropzone-hint">Select multiple files at once or add in batches</p>
            <div class="format-chips">
              <span class="format-chip">PDF</span>
              <span class="format-chip">DOCX</span>
              <span class="format-chip">DOC</span>
              <span class="format-chip">HTML</span>
              <span class="format-chip">MD</span>
              <span class="format-chip">ME</span>
              <span class="format-chip">TXT</span>
              <span class="format-chip">PNG</span>
              <span class="format-chip">JPG</span>
            </div>
          </div>
        </div>

        ${
          hasItems
            ? `<div class="panel-card">
                <div class="merge-queue-header">
                  <h3 class="panel-title" style="margin:0;">Merge Order (${state.mergeItems.length} file${
                state.mergeItems.length === 1 ? '' : 's'
              })</h3>
                  <button id="btn-clear-merge" class="chip-btn" style="min-height:30px;padding:3px 10px;font-size:12px;" type="button">Clear</button>
                </div>

                <div class="merge-queue-list">
                  ${state.mergeItems
                    .map(
                      (item, idx) => `
                    <div class="merge-item-row">
                      <span class="merge-order-num">${idx + 1}</span>
                      <div class="merge-item-info">
                        <div class="merge-item-name" title="${escapeHtml(item.name)}">${escapeHtml(
                        item.name
                      )}</div>
                        <div class="merge-item-meta">
                          <span>${escapeHtml(item.ext.toUpperCase())}</span>
                          <span>·</span>
                          <span>${formatBytes(item.size)}</span>
                          ${
                            item.pageCount
                              ? `<span>· ${item.pageCount} page${
                                  item.pageCount === 1 ? '' : 's'
                                }</span>`
                              : ''
                          }
                        </div>
                      </div>
                      <div class="merge-item-actions">
                        <button class="merge-mini-btn" type="button" data-merge-up="${idx}" ${
                        idx === 0 ? 'disabled' : ''
                      } aria-label="Move up" title="Move up">${ICONS.up}</button>
                        <button class="merge-mini-btn" type="button" data-merge-down="${idx}" ${
                        idx === state.mergeItems.length - 1 ? 'disabled' : ''
                      } aria-label="Move down" title="Move down">${ICONS.down}</button>
                        <button class="merge-mini-btn remove" type="button" data-merge-remove="${escapeHtml(
                        item.id
                      )}" aria-label="Remove file" title="Remove">${ICONS.close}</button>
                      </div>
                    </div>
                  `
                    )
                    .join('')}
                </div>
              </div>

              <div class="panel-card">
                <h3 class="panel-title">Output Setting</h3>
                <div class="merge-setting-row">
                  <label for="merge-output-name">PDF File Name</label>
                  <input
                    id="merge-output-name"
                    class="text-input"
                    type="text"
                    value="${escapeHtml(state.mergeOutputName)}"
                    placeholder="merged_document"
                  />
                </div>

                <div class="merge-setting-row">
                  <label>Page Size (for Word, Text &amp; Images)</label>
                  <div class="style-grid">
                    ${Object.entries(PAGE_SIZES)
                      .map(
                        ([key, cfg]) => `
                      <button
                        type="button"
                        class="style-option ${state.mergePageSize === key ? 'active' : ''}"
                        data-merge-pagesize="${key}"
                      >${escapeHtml(cfg.label)}</button>
                    `
                      )
                      .join('')}
                  </div>
                </div>

                <div class="switch-row">
                  <div class="switch-label">
                    <strong>Scrub PDF Metadata</strong>
                    <span>Clear author, title, and creator properties</span>
                  </div>
                  <input id="toggle-merge-metadata" class="match-checkbox" type="checkbox" ${
                    state.mergeScrubMetadata ? 'checked' : ''
                  } />
                </div>
              </div>`
            : `<div class="trust-strip">
                <div class="trust-item">
                  <strong>Lossless PDFs</strong>
                  Preserves original PDF vector pages.
                </div>
                <div class="trust-item">
                  <strong>Mix Formats</strong>
                  Combine Word, HTML, Markdown &amp; photos.
                </div>
                <div class="trust-item">
                  <strong>Ready to Redact</strong>
                  Open merged PDF directly in Redact.
                </div>
              </div>`
        }
      </section>
    </main>

    ${
      hasItems
        ? `<div class="bottom-dock">
            <div class="bottom-dock-inner">
              <div class="dock-summary">
                <div class="dock-count">${state.mergeItems.length} file${
            state.mergeItems.length === 1 ? '' : 's'
          } queued</div>
                <div class="dock-sub">~${knownPages}+ page${
            knownPages === 1 ? '' : 's'
          } · merged locally</div>
              </div>
              <button id="btn-merge-now" class="btn-primary btn-accent" type="button" ${
                state.merging ? 'disabled' : ''
              }>
                ${state.merging ? 'Merging…' : 'Merge to PDF'}
              </button>
            </div>
          </div>`
        : ''
    }
  `;
}

function renderMergeModal() {
  if (!state.merging && !state.mergeResult) return '';

  if (state.merging) {
    const pct = Math.round(
      (state.mergeProgress.current / Math.max(1, state.mergeProgress.total)) * 100
    );
    return `
      <div class="modal-backdrop">
        <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Merging files to PDF">
          <div class="modal-header">
            <h2 class="modal-title">Merging Locally…</h2>
          </div>
          <p id="merge-progress-label" style="margin:0;color:var(--ink-secondary);font-size:14px;">
            Merging ${Math.max(1, state.mergeProgress.current)} of ${state.mergeProgress.total}…
          </p>
          <div class="progress-bar-track">
            <div id="merge-progress-fill" class="progress-bar-fill" style="width:${Math.max(
              15,
              pct
            )}%;"></div>
          </div>
          <p style="margin:0;font-size:12.5px;color:var(--ink-muted);">All files stay inside your device memory.</p>
        </div>
      </div>
    `;
  }

  const res = state.mergeResult;
  const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

  return `
    <div class="modal-backdrop" id="merge-modal-backdrop">
      <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="PDF merge complete">
        <div class="modal-header">
          <h2 class="modal-title">PDF Ready</h2>
          <button id="btn-close-merge-modal" class="icon-btn" type="button" aria-label="Close">✕</button>
        </div>

        <div class="audit-card">
          <h3>✓ Merged On-Device</h3>
          <ul class="audit-list">
            <li><strong>Output file:</strong> <code>${escapeHtml(res.fileName)}</code> (${formatBytes(
    res.blob.size
  )})</li>
            <li><strong>Combined:</strong> ${res.fileCount} file${
    res.fileCount === 1 ? '' : 's'
  } → ${res.totalPages} page${res.totalPages === 1 ? '' : 's'}</li>
            <li><strong>Metadata scrubbed:</strong> ${
              res.metadataScrubbed ? 'Yes' : 'Skipped by user'
            }</li>
          </ul>
        </div>

        <div class="modal-actions-3">
          <button id="btn-download-merged" class="btn-primary" type="button">Download PDF</button>
          ${
            canShare
              ? `<button id="btn-share-merged" class="btn-secondary" type="button">Share to App…</button>`
              : `<button id="btn-close-merge-modal-2" class="btn-secondary" type="button">Keep Editing</button>`
          }
          <button id="btn-open-merged-redact" class="btn-secondary" type="button">
            Open in Redact →
          </button>
          <button id="btn-open-merged-sign" class="btn-secondary" type="button">
            Open in Sign →
          </button>
        </div>
      </div>
    </div>
  `;
}

// ============================================================================
// Organize & Sign Controllers (Cross-Mode PDF Handoffs)
// ============================================================================
async function handoffToRedact(file) {
  state.appMode = 'redact';
  window.scrollTo(0, 0);
  await openFile(file);
}

async function handoffToOrganize(file) {
  state.appMode = 'organize';
  window.scrollTo(0, 0);
  await organizeCtrl.openPdf(file);
}

async function handoffToSign(file) {
  state.appMode = 'sign';
  window.scrollTo(0, 0);
  await signCtrl.openPdf(file);
}

function handoffToViewText(text, fileName) {
  state.appMode = 'view';
  window.scrollTo(0, 0);
  viewCtrl.openFromText(text, fileName);
}

const viewCtrl = createViewEditController({
  escapeHtml,
  formatBytes,
  renderModeSwitcher,
  ICONS,
  onRender: () => render(),
  onOpenInRedact: handoffToRedact,
  onOpenInOrganize: handoffToOrganize,
  onOpenInSign: handoffToSign,
});

const ocrCtrl = createOcrController({
  escapeHtml,
  formatBytes,
  renderModeSwitcher,
  ICONS,
  ocrBasePath: isJw ? '../ocr/' : './ocr/',
  onRender: () => render(),
  onOpenInView: handoffToViewText,
  onOpenInRedact: handoffToRedact,
});

const organizeCtrl = createOrganizeController({
  escapeHtml,
  formatBytes,
  renderModeSwitcher,
  ICONS,
  onRender: () => render(),
  onOpenInRedact: handoffToRedact,
  onOpenInSign: handoffToSign,
});

const signCtrl = createSignController({
  escapeHtml,
  formatBytes,
  renderModeSwitcher,
  ICONS,
  onRender: () => render(),
  onOpenInRedact: handoffToRedact,
  onOpenInOrganize: handoffToOrganize,
});

// Global clipboard paste handler for Image OCR mode (Win+Shift+S / Cmd+Shift+4 -> Ctrl+V)
window.addEventListener('paste', (e) => {
  if (state.appMode !== 'ocr') return;
  const activeTag = document.activeElement?.tagName?.toUpperCase();
  if (activeTag === 'TEXTAREA' || activeTag === 'INPUT') {
    // Allow normal text pasting inside the extracted text box unless clipboard contains an image
    const hasImg = Array.from(e.clipboardData?.items || []).some((it) => it.type?.startsWith('image/'));
    if (!hasImg) return;
  }
  ocrCtrl.handleClipboardPasteEvent(e);
});

// ============================================================================
// Main Render & Event Binding
// ============================================================================
function renderJwFooter() {
  const switchLinkHtml = isJw
    ? `<a href="../" title="Switch to Japandi Minimalist Edition">Japandi Edition</a>`
    : '';
  return `
    <footer class="jw-footer">
      <div class="jw-footer-inner">
        <div class="jw-signature" aria-label="JW Brand Signature">
          <span class="jw-signature__logo">${JW_LOGO_MARK_SVG}</span>
          <span class="jw-signature__divider" aria-hidden="true"></span>
          <span class="jw-signature__initial">JW</span>
        </div>
        <div class="jw-footer-meta">
          <span>100% Offline · Zero Uploads</span>
          ${switchLinkHtml}
        </div>
      </div>
    </footer>
  `;
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;

  let bodyHtml = '';
  if (state.appMode === 'view') {
    bodyHtml = viewCtrl.renderMain();
  } else if (state.appMode === 'ocr') {
    bodyHtml = ocrCtrl.renderMain();
  } else if (state.appMode === 'merge') {
    bodyHtml = renderMergeScreen();
  } else if (state.appMode === 'organize') {
    bodyHtml = organizeCtrl.renderScreen();
  } else if (state.appMode === 'sign') {
    bodyHtml = signCtrl.renderScreen();
  } else {
    bodyHtml = state.doc ? renderWorkspace() : renderImportScreen();
  }

  root.innerHTML = `
    <div class="app-shell mode-${state.appMode} ${state.doc && state.appMode === 'redact' ? 'has-doc' : ''}">
      ${renderTopBar()}
      ${bodyHtml}
      ${renderJwFooter()}
      ${renderExportModal()}
      ${renderMergeModal()}
      ${state.appMode === 'organize' ? organizeCtrl.renderModal() : ''}
      ${state.appMode === 'sign' ? signCtrl.renderModal() : ''}
    </div>
  `;

  bindEvents();
}

function bindEvents() {
  // Mode Switcher (View / Redact / Merge / Organize / Sign / OCR)
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const next = btn.getAttribute('data-mode');
      if (!next || next === state.appMode) return;
      const prev = state.appMode;
      state.appMode = next;
      state.errorMessage = '';

      // Carry open document smoothly from View into Redact / Organize / Sign if target module is empty
      if (prev === 'view' && viewCtrl.hasDoc()) {
        if (next === 'redact' && !state.doc) {
          const active = await viewCtrl.getActiveFile();
          if (active?.file) {
            await openFile(active.file);
            return;
          }
        } else if (next === 'organize' && !organizeCtrl.hasDoc()) {
          const active = await viewCtrl.getActiveFile();
          if (active?.isPdf && active.file) {
            await organizeCtrl.openPdf(active.file);
            return;
          }
        } else if (next === 'sign' && !signCtrl.hasDoc()) {
          const active = await viewCtrl.getActiveFile();
          if (active?.isPdf && active.file) {
            await signCtrl.openPdf(active.file);
            return;
          }
        }
      } else if (prev === 'redact' && next === 'view' && !viewCtrl.hasDoc() && state.originalFile) {
        await viewCtrl.openFile(state.originalFile);
        return;
      }

      render();
      if (state.appMode === 'redact' && state.doc?.type === 'pdf') {
        requestAnimationFrame(() => renderAllPdfCanvases());
      } else if (state.appMode === 'view') {
        requestAnimationFrame(() => viewCtrl.renderPdfCanvases());
      } else if (state.appMode === 'organize' && organizeCtrl.hasDoc()) {
        requestAnimationFrame(() => organizeCtrl.renderThumbnails());
      } else if (state.appMode === 'sign' && signCtrl.hasDoc()) {
        requestAnimationFrame(() => signCtrl.renderCanvases());
      }
    });
  });

  if (state.appMode === 'view') {
    viewCtrl.bindEvents();
  } else if (state.appMode === 'ocr') {
    ocrCtrl.bindEvents();
  } else if (state.appMode === 'organize') {
    organizeCtrl.bindEvents();
  } else if (state.appMode === 'sign') {
    signCtrl.bindEvents();
  }

  document.getElementById('btn-open-merged-sign')?.addEventListener('click', async () => {
    if (!state.mergeResult?.blob) return;
    const file = new File([state.mergeResult.blob], state.mergeResult.fileName, {
      type: 'application/pdf',
    });
    state.mergeResult = null;
    await handoffToSign(file);
  });

  // Merge to PDF Events
  const mergeFileInput = document.getElementById('merge-file-input');
  mergeFileInput?.addEventListener('change', (e) => {
    const files = e.target.files;
    if (files && files.length > 0) addFilesToMergeQueue(files);
    e.target.value = '';
  });

  const mergeDropzone = document.getElementById('merge-dropzone');
  if (mergeDropzone) {
    ['dragenter', 'dragover'].forEach((evt) => {
      mergeDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        mergeDropzone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      mergeDropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        mergeDropzone.classList.remove('drag-over');
      });
    });
    mergeDropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.dataTransfer?.files?.length) addFilesToMergeQueue(e.dataTransfer.files);
    });
  }

  document.querySelectorAll('[data-merge-up]').forEach((btn) => {
    btn.addEventListener('click', () => moveMergeItem(Number(btn.getAttribute('data-merge-up')), -1));
  });
  document.querySelectorAll('[data-merge-down]').forEach((btn) => {
    btn.addEventListener('click', () => moveMergeItem(Number(btn.getAttribute('data-merge-down')), 1));
  });
  document.querySelectorAll('[data-merge-remove]').forEach((btn) => {
    btn.addEventListener('click', () => removeMergeItem(btn.getAttribute('data-merge-remove')));
  });
  document.getElementById('btn-clear-merge')?.addEventListener('click', () => {
    state.mergeItems = [];
    render();
  });

  document.getElementById('merge-output-name')?.addEventListener('input', (e) => {
    state.mergeOutputName = e.target.value;
  });

  document.querySelectorAll('[data-merge-pagesize]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mergePageSize = btn.getAttribute('data-merge-pagesize');
      render();
    });
  });

  document.getElementById('toggle-merge-metadata')?.addEventListener('change', (e) => {
    state.mergeScrubMetadata = e.target.checked;
  });

  document.getElementById('btn-merge-now')?.addEventListener('click', handleMergeToPdf);
  document.getElementById('btn-download-merged')?.addEventListener('click', downloadMergedPdf);
  document.getElementById('btn-share-merged')?.addEventListener('click', shareMergedPdf);
  document.getElementById('btn-open-merged-redact')?.addEventListener('click', openMergedPdfInRedact);

  const closeMergeModal = () => {
    state.mergeResult = null;
    render();
  };
  document.getElementById('btn-close-merge-modal')?.addEventListener('click', closeMergeModal);
  document.getElementById('btn-close-merge-modal-2')?.addEventListener('click', closeMergeModal);
  document.getElementById('merge-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'merge-modal-backdrop') closeMergeModal();
  });

  document.getElementById('btn-new-file')?.addEventListener('click', () => {
    state.doc = null;
    state.originalFile = null;
    state.matches = [];
    state.manualBoxes = [];
    state.exportResult = null;
    state.errorMessage = '';
    state.selectedSnippet = '';
    state.drawMode = false;
    state.currentPage = 1;
    state.quickRedactQuery = '';
    history.clear();
    render();
  });

  document.getElementById('btn-dismiss-error')?.addEventListener('click', () => {
    state.errorMessage = '';
    render();
  });

  // File Picker & Drag-Drop
  const fileInput = document.getElementById('file-input');
  fileInput?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) openFile(file);
  });

  const dropzone = document.getElementById('dropzone');
  if (dropzone) {
    ['dragenter', 'dragover'].forEach((evt) => {
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropzone.classList.add('drag-over');
      });
    });
    ['dragleave', 'drop'].forEach((evt) => {
      dropzone.addEventListener(evt, (e) => {
        e.preventDefault();
        dropzone.classList.remove('drag-over');
      });
    });
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const file = e.dataTransfer?.files?.[0];
      if (file) openFile(file);
    });
  }

  // Paste Text Loader
  document.getElementById('btn-load-pasted')?.addEventListener('click', () => {
    const val = document.getElementById('paste-text-input')?.value || '';
    if (!val.trim()) {
      state.errorMessage = 'Please paste some text first.';
      render();
      return;
    }
    const file = new File([val], 'pasted_notes.txt', { type: 'text/plain' });
    openFile(file);
  });

  // Mobile Tab Switcher
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.activeTab = btn.getAttribute('data-tab');
      render();
      if (state.doc?.type === 'pdf' && state.activeTab === 'document') {
        requestAnimationFrame(() => renderAllPdfCanvases());
      }
    });
  });

  // Toolbar Actions (Undo / Redo / Page Navigation / Preview / Draw / Quick Redact)
  document.getElementById('btn-undo')?.addEventListener('click', handleUndo);
  document.getElementById('btn-redo')?.addEventListener('click', handleRedo);

  document.getElementById('btn-prev-page')?.addEventListener('click', () => {
    jumpToPdfPage(state.currentPage - 1);
  });
  document.getElementById('btn-next-page')?.addEventListener('click', () => {
    jumpToPdfPage(state.currentPage + 1);
  });
  document.getElementById('select-pdf-page')?.addEventListener('change', (e) => {
    jumpToPdfPage(Number(e.target.value));
  });

  const quickInput = document.getElementById('quick-redact-input');
  const quickCountEl = document.getElementById('quick-redact-count');
  const quickSubmitBtn = document.getElementById('btn-quick-redact');
  quickInput?.addEventListener('input', (e) => {
    const val = e.target.value;
    state.quickRedactQuery = val;
    const trimmed = val.trim();
    if (quickSubmitBtn) quickSubmitBtn.disabled = !trimmed;
    if (quickCountEl) {
      if (!trimmed) {
        quickCountEl.textContent = '';
        quickCountEl.classList.remove('has-hits');
      } else {
        const hits = countMatchesForQuery(trimmed);
        quickCountEl.textContent = `${hits} found`;
        quickCountEl.classList.toggle('has-hits', hits > 0);
      }
    }
  });

  document.getElementById('quick-redact-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const val = quickInput?.value?.trim() || state.quickRedactQuery.trim();
    if (val) {
      addCustomRule(val, true);
    }
  });

  document.getElementById('btn-toggle-preview')?.addEventListener('click', () => {
    state.previewMasked = !state.previewMasked;
    render();
    if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
  });

  document.getElementById('btn-draw-mode')?.addEventListener('click', () => {
    state.drawMode = !state.drawMode;
    render();
    if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
  });

  document.getElementById('btn-select-all')?.addEventListener('click', () => setAllMatches(true));
  document.getElementById('btn-select-none')?.addEventListener('click', () => setAllMatches(false));

  // Toggle Individual Matches (both inline spans, PDF boxes, and Matches list checkboxes)
  document.querySelectorAll('[data-toggle-match]').forEach((el) => {
    const evt = el.tagName === 'INPUT' ? 'change' : 'click';
    el.addEventListener(evt, (e) => {
      e.stopPropagation();
      toggleMatch(el.getAttribute('data-toggle-match'));
    });
  });

  // Jump from Matches list to inline highlight or PDF page
  document.querySelectorAll('[data-jump-match]').forEach((el) => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-jump-match');
      const targetMatch = state.matches.find((m) => m.id === id);
      state.activeTab = 'document';
      render();
      requestAnimationFrame(() => {
        if (state.doc?.type === 'pdf') {
          renderAllPdfCanvases();
          if (targetMatch?.pageNumber) {
            jumpToPdfPage(targetMatch.pageNumber);
          }
        } else {
          const target = document.getElementById(`inline-${id}`);
          if (target) {
            target.scrollIntoView({ behavior: 'smooth', block: 'center' });
            target.classList.add('flash-focus');
            setTimeout(() => target.classList.remove('flash-focus'), 1200);
          }
        }
      });
    });
  });

  // Toggle Category Group All On/Off
  document.querySelectorAll('[data-toggle-cat-all]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const catId = btn.getAttribute('data-toggle-cat-all');
      const next = btn.getAttribute('data-next-state') === '1';
      setCategoryMatches(catId, next);
    });
  });

  // Manual PDF Boxes removal (history-tracked)
  document.querySelectorAll('[data-remove-manual]').forEach((el) => {
    el.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = el.getAttribute('data-remove-manual');
      pushHistory();
      state.manualBoxes = state.manualBoxes.filter((b) => b.id !== id);
      render();
      if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
    });
  });

  document.getElementById('btn-clear-manual-boxes')?.addEventListener('click', () => {
    if (state.manualBoxes.length === 0) return;
    pushHistory();
    state.manualBoxes = [];
    render();
    if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
  });

  // Text Selection Quick-Redact
  const textBody = document.getElementById('text-doc-body');
  if (textBody) {
    const checkSelection = () => {
      const sel = window.getSelection()?.toString().trim() || '';
      if (sel.length >= 2 && sel.length <= 120 && sel !== state.selectedSnippet) {
        state.selectedSnippet = sel;
        render();
      }
    };
    textBody.addEventListener('mouseup', checkSelection);
    textBody.addEventListener('touchend', () => setTimeout(checkSelection, 120));
  }

  document.getElementById('btn-redact-selection')?.addEventListener('click', () => {
    if (state.selectedSnippet) addCustomRule(state.selectedSnippet, true);
  });

  // Custom Rules Form & Removal
  document.getElementById('custom-rule-form')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('custom-rule-input');
    if (input?.value.trim()) {
      addCustomRule(input.value);
    }
  });

  document.querySelectorAll('[data-remove-rule]').forEach((btn) => {
    btn.addEventListener('click', () => removeCustomRule(btn.getAttribute('data-remove-rule')));
  });

  // Category Detection Toggles
  document.querySelectorAll('[data-toggle-cat]').forEach((cb) => {
    cb.addEventListener('change', () => {
      const catId = cb.getAttribute('data-toggle-cat');
      state.enabledCategories[catId] = cb.checked;
      runScan(true);
      render();
      if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
    });
  });

  // Mask Style Selectors
  document.querySelectorAll('[data-select-style]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.redactionStyle = btn.getAttribute('data-select-style');
      render();
      if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
    });
  });

  document.getElementById('custom-mask-input')?.addEventListener('input', (e) => {
    state.customReplacement = e.target.value;
  });

  // Security Switches
  document.getElementById('toggle-metadata')?.addEventListener('change', (e) => {
    state.scrubMetadata = e.target.checked;
    render();
  });

  document.getElementById('toggle-highres')?.addEventListener('change', (e) => {
    state.highResPdf = e.target.checked;
  });

  // Export & Modal Actions
  document.getElementById('btn-export-now')?.addEventListener('click', handleExport);
  document.getElementById('btn-download-file')?.addEventListener('click', downloadExportedBlob);
  document.getElementById('btn-share-file')?.addEventListener('click', shareExportedFile);

  const closeModal = () => {
    state.exportResult = null;
    render();
    if (state.doc?.type === 'pdf') requestAnimationFrame(() => renderAllPdfCanvases());
  };
  document.getElementById('btn-close-modal')?.addEventListener('click', closeModal);
  document.getElementById('btn-close-modal-2')?.addEventListener('click', closeModal);
  document.getElementById('export-modal-backdrop')?.addEventListener('click', (e) => {
    if (e.target.id === 'export-modal-backdrop') closeModal();
  });

  // PDF Touch/Pointer Draw Mode Handlers
  if (state.doc?.type === 'pdf') {
    attachPdfDrawHandlers();
  }
}

  // Initial mount
  render();
}

