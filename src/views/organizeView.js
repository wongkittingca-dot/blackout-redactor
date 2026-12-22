import {
  parsePageRange,
  loadPdfForOrganize,
  renderPdfThumbnail,
  exportOrganizedPdf,
  extractPagesToPdf,
  splitAllPagesToZip,
} from '../handlers/pdfOrganizer.js';

const ORG_ICONS = {
  left: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 18 9 12 15 6"/></svg>`,
  right: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>`,
  rotate: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-3-6.7L21 8"/><polyline points="21 3 21 8 16 8"/></svg>`,
  dup: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>`,
  del: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>`,
};

export function createOrganizeController(ctx) {
  const { escapeHtml, formatBytes, renderModeSwitcher, ICONS, onRender, onOpenInRedact, onOpenInSign } = ctx;
  const orgIcons = {
    left: ICONS.left || ORG_ICONS.left,
    right: ICONS.right || ORG_ICONS.right,
    rotate: ICONS.rotate || ORG_ICONS.rotate,
    dup: ICONS.dup || ORG_ICONS.dup,
    del: ICONS.del || ORG_ICONS.del,
    hero:
      ICONS.organizeHero ||
      `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/></svg>`,
  };

  const org = {
    doc: null, // { fileName, fileSize, arrayBuffer, pdfProxy, originalPageCount }
    pages: [], // { uid, originalPageNumber, rotation, selected }
    undoStack: [],
    redoStack: [],
    rangeInput: '',
    scrubMetadata: true,
    loading: '',
    error: '',
    exporting: false,
    exportStatus: '',
    result: null,
  };

  let cachedDocRef = null;
  const thumbCache = new Map(); // originalPageNumber -> offscreen canvas

  function clonePages(list) {
    return list.map((p) => ({ ...p }));
  }

  function pushUndo() {
    org.undoStack.push(clonePages(org.pages));
    if (org.undoStack.length > 50) org.undoStack.shift();
    org.redoStack = [];
  }

  function handleUndo() {
    if (org.undoStack.length === 0) return;
    org.redoStack.push(clonePages(org.pages));
    org.pages = org.undoStack.pop();
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function handleRedo() {
    if (org.redoStack.length === 0) return;
    org.undoStack.push(clonePages(org.pages));
    org.pages = org.redoStack.pop();
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  async function openPdf(file) {
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.pdf') && file.type !== 'application/pdf') {
      org.error = 'Organize & Split supports PDF files. Use Merge to convert other formats into a PDF first.';
      onRender();
      return;
    }
    org.error = '';
    org.result = null;
    org.loading = `Loading ${file.name}…`;
    onRender();

    try {
      const loaded = await loadPdfForOrganize(file);
      org.doc = loaded;
      org.pages = loaded.pages;
      org.undoStack = [];
      org.redoStack = [];
      org.rangeInput = '';
      thumbCache.clear();
      cachedDocRef = loaded;
    } catch (err) {
      org.error = err?.message || 'Could not load PDF locally.';
      org.doc = null;
      org.pages = [];
    } finally {
      org.loading = '';
      onRender();
      if (org.doc) requestAnimationFrame(() => renderThumbnails());
    }
  }

  async function renderThumbnails() {
    if (!org.doc) return;
    if (cachedDocRef !== org.doc) {
      thumbCache.clear();
      cachedDocRef = org.doc;
    }
    const canvases = document.querySelectorAll('canvas[data-org-orig]');
    for (const canvas of canvases) {
      const origNum = Number(canvas.getAttribute('data-org-orig'));
      const cached = thumbCache.get(origNum);
      if (cached && cached.width > 0) {
        canvas.width = cached.width;
        canvas.height = cached.height;
        canvas.getContext('2d', { alpha: false }).drawImage(cached, 0, 0);
        continue;
      }
      try {
        await renderPdfThumbnail(org.doc.pdfProxy, origNum, canvas, 220);
        const off = document.createElement('canvas');
        off.width = canvas.width;
        off.height = canvas.height;
        off.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
        thumbCache.set(origNum, off);
      } catch (err) {
        console.error('Thumbnail render failed:', origNum, err);
      }
    }
  }

  function movePage(index, delta) {
    const next = index + delta;
    if (next < 0 || next >= org.pages.length) return;
    pushUndo();
    const copy = org.pages.slice();
    const [item] = copy.splice(index, 1);
    copy.splice(next, 0, item);
    org.pages = copy;
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function rotatePage(index, deg = 90) {
    const item = org.pages[index];
    if (!item) return;
    pushUndo();
    item.rotation = (item.rotation + deg + 360) % 360;
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function duplicatePage(index) {
    const item = org.pages[index];
    if (!item) return;
    pushUndo();
    const clone = {
      ...item,
      uid: `pg_dup_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      selected: false,
    };
    org.pages.splice(index + 1, 0, clone);
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function deletePage(index) {
    if (org.pages.length <= 1) return;
    pushUndo();
    org.pages.splice(index, 1);
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function toggleSelect(index) {
    const item = org.pages[index];
    if (!item) return;
    item.selected = !item.selected;
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function rotateSelected(deg = 90) {
    const anySel = org.pages.some((p) => p.selected);
    if (!anySel) return;
    pushUndo();
    for (const p of org.pages) {
      if (p.selected) p.rotation = (p.rotation + deg + 360) % 360;
    }
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  function deleteSelected() {
    const kept = org.pages.filter((p) => !p.selected);
    if (kept.length === 0) {
      org.error = 'At least one page must remain in the PDF.';
      onRender();
      requestAnimationFrame(() => renderThumbnails());
      return;
    }
    if (kept.length === org.pages.length) return;
    pushUndo();
    org.pages = kept;
    org.error = '';
    onRender();
    requestAnimationFrame(() => renderThumbnails());
  }

  async function runExport(kind) {
    if (!org.doc || org.exporting) return;
    org.error = '';
    org.exporting = true;
    org.exportStatus =
      kind === 'zip'
        ? 'Splitting pages into individual PDFs…'
        : kind === 'extract'
        ? 'Extracting selected pages…'
        : 'Saving organized PDF…';
    onRender();

    try {
      if (kind === 'save') {
        org.result = await exportOrganizedPdf(org.doc.arrayBuffer, org.pages, {
          fileName: org.doc.fileName,
          scrubMetadata: org.scrubMetadata,
          suffix: 'organized',
        });
      } else if (kind === 'extract_range') {
        const positions = parsePageRange(org.rangeInput, org.pages.length);
        if (positions.length === 0) {
          throw new Error(`Enter a valid page range between 1 and ${org.pages.length} (e.g. 1-3, 5).`);
        }
        org.result = await extractPagesToPdf(org.doc.arrayBuffer, org.pages, positions, {
          fileName: org.doc.fileName,
          scrubMetadata: org.scrubMetadata,
          suffix: 'extracted',
        });
      } else if (kind === 'extract_selected') {
        const positions = org.pages
          .map((p, idx) => (p.selected ? idx + 1 : null))
          .filter(Boolean);
        if (positions.length === 0) {
          throw new Error('Select one or more page thumbnails to extract.');
        }
        org.result = await extractPagesToPdf(org.doc.arrayBuffer, org.pages, positions, {
          fileName: org.doc.fileName,
          scrubMetadata: org.scrubMetadata,
          suffix: 'extracted',
        });
      } else if (kind === 'zip') {
        org.result = await splitAllPagesToZip(
          org.doc.arrayBuffer,
          org.pages,
          {
            fileName: org.doc.fileName,
            scrubMetadata: org.scrubMetadata,
          },
          (cur, total) => {
            const lbl = document.getElementById('org-progress-label');
            if (lbl) lbl.textContent = `Splitting page ${cur} of ${total}…`;
          }
        );
      }
    } catch (err) {
      org.error = err?.message || 'PDF operation failed.';
    } finally {
      org.exporting = false;
      onRender();
      requestAnimationFrame(() => renderThumbnails());
    }
  }

  function downloadResult() {
    if (!org.result?.blob) return;
    const url = URL.createObjectURL(org.result.blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = org.result.fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function shareResult() {
    if (!org.result?.blob || !navigator.share) return;
    try {
      const file = new File([org.result.blob], org.result.fileName, {
        type: org.result.mimeType || 'application/octet-stream',
      });
      if (navigator.canShare && !navigator.canShare({ files: [file] })) {
        downloadResult();
        return;
      }
      await navigator.share({ title: org.result.fileName, files: [file] });
    } catch (err) {
      if (err?.name !== 'AbortError') downloadResult();
    }
  }

  function renderScreen() {
    if (!org.doc) {
      return `
        <main class="main-content">
          ${renderModeSwitcher()}
          <section class="merge-screen">
            ${
              org.error
                ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                    org.error
                  )}</span><button id="btn-org-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
                : ''
            }
            <div class="hero-card">
              <h2 class="hero-heading">Organize, rotate, or split PDF pages</h2>
              <p class="hero-lead">
                Inspect every page in a thumbnail grid. Reorder, rotate 90°/180°, duplicate, delete, extract page ranges, or split every page into a ZIP — 100% locally.
              </p>
              <div id="org-dropzone" class="dropzone">
                <input id="org-file-input" class="dropzone-file-input" type="file" aria-label="Choose a PDF to organize or split" />
                <div class="dropzone-icon" aria-hidden="true">
                  ${orgIcons.hero}
                </div>
                <p class="dropzone-title">${
                  org.loading ? escapeHtml(org.loading) : 'Select a PDF from device'
                }</p>
                <span class="dropzone-cta" aria-hidden="true">Choose PDF</span>
                <p class="dropzone-hint">Lossless vector edits · Zero uploads</p>
                <div class="format-chips"><span class="format-chip">PDF</span></div>
              </div>
            </div>

            <div class="trust-strip">
              <div class="trust-item">
                <strong>Thumbnail Grid</strong>
                Reorder, rotate, duplicate &amp; delete.
              </div>
              <div class="trust-item">
                <strong>Range Extract</strong>
                Pull pages like 1-3, 7 into a new PDF.
              </div>
              <div class="trust-item">
                <strong>Split to ZIP</strong>
                Burst every page into individual PDFs.
              </div>
            </div>
          </section>
        </main>
      `;
    }

    const selectedCount = org.pages.filter((p) => p.selected).length;

    return `
      <main class="main-content with-dock">
        ${renderModeSwitcher()}
        <section class="workspace">
          ${
            org.error
              ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                  org.error
                )}</span><button id="btn-org-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
              : ''
          }

          <div class="doc-header-bar">
            <div class="doc-meta">
              <span class="doc-badge">PDF</span>
              <div class="doc-name-wrap">
                <div class="doc-filename" title="${escapeHtml(org.doc.fileName)}">${escapeHtml(
      org.doc.fileName
    )}</div>
                <div class="doc-stats">
                  <span>${formatBytes(org.doc.fileSize)}</span>
                  <span>·</span>
                  <span>${org.pages.length} page${org.pages.length === 1 ? '' : 's'}</span>
                  ${
                    selectedCount > 0
                      ? `<span>· <strong class="stat-highlight">${selectedCount} selected</strong></span>`
                      : ''
                  }
                </div>
              </div>
            </div>
            <button id="btn-org-new" class="icon-btn" type="button">Change PDF</button>
          </div>

          <div class="floating-doc-toolbar" role="toolbar" aria-label="Organize page actions">
            <div class="floating-row">
              <div class="toolbar-group">
                <button id="btn-org-undo" class="chip-btn icon-compact" type="button" ${
                  org.undoStack.length ? '' : 'disabled'
                } aria-label="Undo" title="Undo">${ICONS.undo}</button>
                <button id="btn-org-redo" class="chip-btn icon-compact" type="button" ${
                  org.redoStack.length ? '' : 'disabled'
                } aria-label="Redo" title="Redo">${ICONS.redo}</button>
                <button id="btn-org-select-all" class="chip-btn" type="button">${
                  selectedCount === org.pages.length ? 'Clear Sel' : 'Select All'
                }</button>
              </div>
              <div class="toolbar-group">
                <button id="btn-org-rot-sel" class="chip-btn" type="button" ${
                  selectedCount > 0 ? '' : 'disabled'
                }>${orgIcons.rotate}<span>Rotate 90°</span></button>
                <button id="btn-org-del-sel" class="chip-btn" type="button" ${
                  selectedCount > 0 && selectedCount < org.pages.length ? '' : 'disabled'
                }>Delete (${selectedCount})</button>
              </div>
            </div>
          </div>

          <div class="org-grid">
            ${org.pages
              .map(
                (p, idx) => `
              <div class="org-page-card ${p.selected ? 'is-selected' : ''}">
                <div class="org-card-top">
                  <label class="org-card-left" style="cursor:pointer;">
                    <input type="checkbox" class="match-checkbox" style="width:16px;height:16px;" data-org-select="${idx}" ${
                  p.selected ? 'checked' : ''
                } aria-label="Select page ${idx + 1}" />
                    <span class="org-page-num">${idx + 1}</span>
                    ${
                      p.originalPageNumber !== idx + 1
                        ? `<span style="color:var(--ink-muted);font-size:10.5px;">(p.${p.originalPageNumber})</span>`
                        : ''
                    }
                  </label>
                  ${p.rotation ? `<span class="org-rot-badge">${p.rotation}°</span>` : ''}
                </div>
                <div class="org-thumb-box" data-org-toggle-card="${idx}" title="Tap to select page ${idx + 1}">
                  <canvas data-org-orig="${p.originalPageNumber}" style="transform:rotate(${
                  p.rotation
                }deg);"></canvas>
                </div>
                <div class="org-card-actions">
                  <button class="org-action-btn" type="button" data-org-left="${idx}" ${
                  idx === 0 ? 'disabled' : ''
                } title="Move earlier" aria-label="Move page ${idx + 1} earlier">${orgIcons.left}</button>
                  <button class="org-action-btn" type="button" data-org-right="${idx}" ${
                  idx === org.pages.length - 1 ? 'disabled' : ''
                } title="Move later" aria-label="Move page ${idx + 1} later">${orgIcons.right}</button>
                  <button class="org-action-btn" type="button" data-org-rot="${idx}" title="Rotate 90°" aria-label="Rotate page ${idx + 1} 90 degrees">${orgIcons.rotate}</button>
                  <button class="org-action-btn" type="button" data-org-dup="${idx}" title="Duplicate page" aria-label="Duplicate page ${idx + 1}">${orgIcons.dup}</button>
                  <button class="org-action-btn danger" type="button" data-org-del="${idx}" ${
                  org.pages.length <= 1 ? 'disabled' : ''
                } title="Delete page" aria-label="Delete page ${idx + 1}">${orgIcons.del}</button>
                </div>
              </div>
            `
              )
              .join('')}
          </div>

          <div class="split-card-grid">
            <div class="panel-card">
              <h3 class="panel-title">Split &amp; Extract Pages</h3>
              <form id="org-extract-form" class="rule-input-row" style="margin-bottom:10px;">
                <input
                  id="org-range-input"
                  class="text-input"
                  type="text"
                  value="${escapeHtml(org.rangeInput)}"
                  placeholder="Page range e.g. 1-3, 5"
                  aria-label="Page range to extract"
                />
                <button id="btn-org-extract-range" class="btn-primary" style="min-height:42px;padding:0 14px;" type="submit">
                  Extract
                </button>
              </form>
              <div class="toolbar-group" style="gap:8px;">
                <button id="btn-org-extract-sel" class="btn-secondary" style="min-height:38px;font-size:12.5px;flex:1;" type="button" ${
                  selectedCount > 0 ? '' : 'disabled'
                }>
                  Extract Selected (${selectedCount})
                </button>
                <button id="btn-org-split-zip" class="btn-secondary" style="min-height:38px;font-size:12.5px;flex:1;" type="button">
                  Split All to ZIP
                </button>
              </div>
            </div>

            <div class="panel-card">
              <h3 class="panel-title">Export Setting</h3>
              <div class="switch-row" style="padding-top:2px;">
                <div class="switch-label">
                  <strong>Scrub Metadata</strong>
                  <span>Clear author, title &amp; creator</span>
                </div>
                <input id="toggle-org-metadata" class="match-checkbox" type="checkbox" ${
                  org.scrubMetadata ? 'checked' : ''
                } />
              </div>
            </div>
          </div>
        </section>
      </main>

      <div class="bottom-dock">
        <div class="bottom-dock-inner">
          <div class="dock-summary">
            <div class="dock-count">${org.pages.length} page${org.pages.length === 1 ? '' : 's'} ready</div>
            <div class="dock-sub">Lossless vector PDF · on-device</div>
          </div>
          <button id="btn-org-save" class="btn-primary" type="button" ${
            org.exporting ? 'disabled' : ''
          }>
            ${org.exporting ? 'Saving…' : 'Save PDF'}
          </button>
        </div>
      </div>
    `;
  }

  function renderModal() {
    if (!org.exporting && !org.result) return '';
    if (org.exporting) {
      return `
        <div class="modal-backdrop">
          <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Processing PDF">
            <div class="modal-header"><h2 class="modal-title">Processing Locally…</h2></div>
            <p id="org-progress-label" style="margin:0;color:var(--ink-secondary);font-size:14px;">${escapeHtml(
              org.exportStatus
            )}</p>
            <div class="progress-bar-track"><div class="progress-bar-fill" style="width:55%;"></div></div>
          </div>
        </div>
      `;
    }

    const res = org.result;
    const canShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';
    return `
      <div class="modal-backdrop" id="org-modal-backdrop">
        <div class="modal-sheet" role="dialog" aria-modal="true" aria-label="Export complete">
          <div class="modal-header">
            <h2 class="modal-title">${res.isZip ? 'Split ZIP Ready' : 'PDF Ready'}</h2>
            <button id="btn-org-close-modal" class="icon-btn" type="button" aria-label="Close">✕</button>
          </div>
          <div class="audit-card">
            <h3>✓ Processed On-Device</h3>
            <ul class="audit-list">
              <li><strong>Output file:</strong> <code>${escapeHtml(res.fileName)}</code> (${formatBytes(
      res.blob.size
    )})</li>
              <li><strong>Pages:</strong> ${res.pageCount}${
      res.isZip ? ' individual PDFs inside ZIP' : ''
    }</li>
              <li><strong>Metadata scrubbed:</strong> ${res.metadataScrubbed ? 'Yes' : 'Skipped'}</li>
            </ul>
          </div>
          <div class="modal-actions-3">
            <button id="btn-org-download" class="btn-primary" type="button">Download ${
              res.isZip ? 'ZIP' : 'PDF'
            }</button>
            ${
              canShare
                ? `<button id="btn-org-share" class="btn-secondary" type="button">Share to App…</button>`
                : `<button id="btn-org-close-2" class="btn-secondary" type="button">Keep Editing</button>`
            }
            ${
              !res.isZip
                ? `<button id="btn-org-to-redact" class="btn-secondary" type="button">Open in Redact →</button>
                   <button id="btn-org-to-sign" class="btn-secondary" type="button">Open in Sign →</button>`
                : ''
            }
          </div>
        </div>
      </div>
    `;
  }

  function bindEvents() {
    document.getElementById('btn-org-dismiss-err')?.addEventListener('click', () => {
      org.error = '';
      onRender();
      requestAnimationFrame(() => renderThumbnails());
    });

    const input = document.getElementById('org-file-input');
    input?.addEventListener('change', (e) => {
      const f = e.target.files?.[0];
      e.target.value = '';
      if (f) openPdf(f);
    });

    const dz = document.getElementById('org-dropzone');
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

    document.getElementById('btn-org-new')?.addEventListener('click', () => {
      org.doc = null;
      org.pages = [];
      org.undoStack = [];
      org.redoStack = [];
      org.result = null;
      org.error = '';
      onRender();
    });

    document.getElementById('btn-org-undo')?.addEventListener('click', handleUndo);
    document.getElementById('btn-org-redo')?.addEventListener('click', handleRedo);

    document.getElementById('btn-org-select-all')?.addEventListener('click', () => {
      const allSel = org.pages.every((p) => p.selected);
      for (const p of org.pages) p.selected = !allSel;
      onRender();
      requestAnimationFrame(() => renderThumbnails());
    });

    document.getElementById('btn-org-rot-sel')?.addEventListener('click', () => rotateSelected(90));
    document.getElementById('btn-org-del-sel')?.addEventListener('click', deleteSelected);

    document.querySelectorAll('[data-org-select]').forEach((cb) =>
      cb.addEventListener('change', () => toggleSelect(Number(cb.getAttribute('data-org-select'))))
    );
    document.querySelectorAll('[data-org-toggle-card]').forEach((el) =>
      el.addEventListener('click', () => toggleSelect(Number(el.getAttribute('data-org-toggle-card'))))
    );
    document.querySelectorAll('[data-org-left]').forEach((b) =>
      b.addEventListener('click', () => movePage(Number(b.getAttribute('data-org-left')), -1))
    );
    document.querySelectorAll('[data-org-right]').forEach((b) =>
      b.addEventListener('click', () => movePage(Number(b.getAttribute('data-org-right')), 1))
    );
    document.querySelectorAll('[data-org-rot]').forEach((b) =>
      b.addEventListener('click', () => rotatePage(Number(b.getAttribute('data-org-rot')), 90))
    );
    document.querySelectorAll('[data-org-dup]').forEach((b) =>
      b.addEventListener('click', () => duplicatePage(Number(b.getAttribute('data-org-dup'))))
    );
    document.querySelectorAll('[data-org-del]').forEach((b) =>
      b.addEventListener('click', () => deletePage(Number(b.getAttribute('data-org-del'))))
    );

    document.getElementById('org-range-input')?.addEventListener('input', (e) => {
      org.rangeInput = e.target.value;
    });
    document.getElementById('org-extract-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      runExport('extract_range');
    });
    document.getElementById('btn-org-extract-sel')?.addEventListener('click', () => runExport('extract_selected'));
    document.getElementById('btn-org-split-zip')?.addEventListener('click', () => runExport('zip'));
    document.getElementById('btn-org-save')?.addEventListener('click', () => runExport('save'));

    document.getElementById('toggle-org-metadata')?.addEventListener('change', (e) => {
      org.scrubMetadata = e.target.checked;
    });

    document.getElementById('btn-org-download')?.addEventListener('click', downloadResult);
    document.getElementById('btn-org-share')?.addEventListener('click', shareResult);

    const closeModal = () => {
      org.result = null;
      onRender();
      requestAnimationFrame(() => renderThumbnails());
    };
    document.getElementById('btn-org-close-modal')?.addEventListener('click', closeModal);
    document.getElementById('btn-org-close-2')?.addEventListener('click', closeModal);
    document.getElementById('org-modal-backdrop')?.addEventListener('click', (e) => {
      if (e.target.id === 'org-modal-backdrop') closeModal();
    });

    document.getElementById('btn-org-to-redact')?.addEventListener('click', () => {
      if (!org.result?.blob || org.result.isZip) return;
      const f = new File([org.result.blob], org.result.fileName, { type: 'application/pdf' });
      org.result = null;
      onOpenInRedact(f);
    });
    document.getElementById('btn-org-to-sign')?.addEventListener('click', () => {
      if (!org.result?.blob || org.result.isZip) return;
      const f = new File([org.result.blob], org.result.fileName, { type: 'application/pdf' });
      org.result = null;
      onOpenInSign(f);
    });
  }

  return {
    openPdf,
    renderScreen,
    renderModal,
    bindEvents,
    renderThumbnails,
    hasDoc: () => Boolean(org.doc),
  };
}
