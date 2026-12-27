import { renderPdfPageToCanvas } from '../handlers/pdfHandler.js';
import {
  loadViewableDocument,
  plainTextToRichHtml,
  richHtmlToPlainText,
  sanitizeRichHtml,
  exportRichHtmlToDocx,
  exportRichHtmlToStandalone,
} from '../handlers/richDocHandler.js';

export function createViewEditController(ctx) {
  const {
    escapeHtml,
    formatBytes,
    renderModeSwitcher,
    ICONS,
    onRender,
    onOpenInRedact,
    onOpenInOrganize,
    onOpenInSign,
  } = ctx;

  const view = {
    doc: null, // { kind: 'pdf'|'rich', ext, fileName, fileSize, pdfDoc, html, plainText, originalFile }
    editMode: false,
    docTitle: '',
    currentPage: 1,
    pdfZoom: 1,
    fontScale: 1,
    loading: '',
    error: '',
    toast: '',
    dirty: false,
  };

  let toastTimer = null;
  let cachedPdfRef = null;
  const pageCanvasCache = new Map();

  function showToast(msg) {
    view.toast = msg;
    clearTimeout(toastTimer);
    onRender();
    if (view.doc?.kind === 'pdf') requestAnimationFrame(() => renderPdfCanvases());
    toastTimer = setTimeout(() => {
      view.toast = '';
      const el = document.getElementById('view-toast');
      if (el) el.remove();
    }, 2400);
  }

  function syncEditorHtml() {
    const editor = document.getElementById('rich-editor-canvas');
    if (editor && view.doc?.kind === 'rich') {
      view.doc.html = editor.innerHTML;
      view.doc.plainText = richHtmlToPlainText(view.doc.html);
    }
  }

  function updateWordCountBadge() {
    const el = document.getElementById('view-word-count');
    if (!el || !view.doc) return;
    const text =
      view.doc.kind === 'rich'
        ? document.getElementById('rich-editor-canvas')?.innerText || view.doc.plainText || ''
        : view.doc.plainText || '';
    const words = text.trim() ? text.trim().split(/\s+/).length : 0;
    const chars = text.length;
    el.textContent = `${words.toLocaleString()} word${words === 1 ? '' : 's'} · ${chars.toLocaleString()} chars`;
  }

  function triggerDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  async function openFile(file) {
    if (!file) return;
    view.error = '';
    view.toast = '';
    view.loading = `Opening ${file.name} locally…`;
    onRender();

    try {
      const loaded = await loadViewableDocument(file);
      view.doc = loaded;
      view.docTitle = loaded.fileName;
      view.editMode = false;
      view.dirty = false;
      view.currentPage = 1;
      view.pdfZoom = 1;
      pageCanvasCache.clear();
      cachedPdfRef = loaded.pdfDoc || null;
    } catch (err) {
      view.error = err?.message || 'Could not open document locally.';
      view.doc = null;
    } finally {
      view.loading = '';
      onRender();
      if (view.doc?.kind === 'pdf') {
        requestAnimationFrame(() => renderPdfCanvases());
      }
    }
  }

  function openNewBlankDocument() {
    view.error = '';
    view.toast = '';
    view.doc = {
      kind: 'rich',
      ext: 'docx',
      fileName: 'untitled_document.docx',
      fileSize: 0,
      pdfDoc: null,
      html: '<h1>Untitled Document</h1><p>Start typing here…</p>',
      plainText: 'Untitled Document\n\nStart typing here…',
      originalFile: null,
    };
    view.docTitle = 'untitled_document.docx';
    view.editMode = true;
    view.dirty = false;
    onRender();
    requestAnimationFrame(() => {
      const ed = document.getElementById('rich-editor-canvas');
      if (ed) ed.focus();
    });
  }

  function openFromText(text, fileName = 'extracted_document.docx') {
    view.error = '';
    view.toast = '';
    const html = plainTextToRichHtml(text);
    view.doc = {
      kind: 'rich',
      ext: 'docx',
      fileName,
      fileSize: text.length,
      pdfDoc: null,
      html,
      plainText: text,
      originalFile: null,
    };
    view.docTitle = fileName;
    view.editMode = false;
    view.dirty = true;
    onRender();
  }

  async function renderPdfCanvases() {
    if (view.doc?.kind !== 'pdf' || !view.doc.pdfDoc) return;
    if (cachedPdfRef !== view.doc.pdfDoc) {
      pageCanvasCache.clear();
      cachedPdfRef = view.doc.pdfDoc;
    }
    const canvases = document.querySelectorAll('canvas[data-view-pdf-page]');
    for (const canvas of canvases) {
      const pageNum = Number(canvas.getAttribute('data-view-pdf-page'));
      const parentWidth = canvas.parentElement?.clientWidth || 720;
      const targetWidth = Math.round(Math.min(1200, parentWidth * view.pdfZoom));
      const cacheKey = `${pageNum}_${targetWidth}`;
      const cached = pageCanvasCache.get(cacheKey);
      if (cached && cached.width > 0) {
        canvas.width = cached.width;
        canvas.height = cached.height;
        canvas.style.width = `${Math.round(view.pdfZoom * 100)}%`;
        canvas.style.height = 'auto';
        canvas.getContext('2d', { alpha: false }).drawImage(cached, 0, 0);
        continue;
      }
      try {
        await renderPdfPageToCanvas(view.doc.pdfDoc, pageNum, canvas, targetWidth);
        canvas.style.width = `${Math.round(view.pdfZoom * 100)}%`;
        canvas.style.height = 'auto';
        const off = document.createElement('canvas');
        off.width = canvas.width;
        off.height = canvas.height;
        off.getContext('2d', { alpha: false }).drawImage(canvas, 0, 0);
        pageCanvasCache.set(cacheKey, off);
      } catch (err) {
        console.error('View PDF render error:', pageNum, err);
      }
    }
  }

  function jumpToPdfPage(pageNum) {
    if (view.doc?.kind !== 'pdf' || !view.doc.pdfDoc) return;
    const clamped = Math.max(1, Math.min(view.doc.pdfDoc.numPages, Number(pageNum) || 1));
    view.currentPage = clamped;
    const sel = document.getElementById('select-view-pdf-page');
    if (sel) sel.value = String(clamped);
    const prev = document.getElementById('btn-view-pdf-prev');
    const next = document.getElementById('btn-view-pdf-next');
    if (prev) prev.disabled = clamped <= 1;
    if (next) next.disabled = clamped >= view.doc.pdfDoc.numPages;

    const el = document.getElementById(`view-pdf-page-${clamped}`);
    if (el) {
      const tb = document.getElementById('view-floating-toolbar');
      const clearance = tb ? tb.getBoundingClientRect().bottom + 10 : 72;
      window.scrollTo({
        top: Math.max(0, window.scrollY + el.getBoundingClientRect().top - clearance),
        behavior: 'smooth',
      });
    }
  }

  function execFormat(cmd, value = null) {
    const ed = document.getElementById('rich-editor-canvas');
    if (!ed || !view.editMode) return;
    ed.focus();
    try {
      document.execCommand(cmd, false, value);
    } catch {}
    view.dirty = true;
    syncEditorHtml();
    updateWordCountBadge();
  }

  function renderViewHeroIcon() {
    if (ICONS.viewHero) return ICONS.viewHero;
    return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/>
      <polyline points="14 2 14 8 20 8"/>
      <line x1="8" y1="13" x2="16" y2="13"/>
      <line x1="8" y1="17" x2="14" y2="17"/>
      <line x1="8" y1="9" x2="10" y2="9"/>
    </svg>`;
  }

  function renderMain() {
    if (view.loading) {
      return `
        <main class="main-content">
          ${renderModeSwitcher()}
          <div class="panel-card" style="max-width:460px;margin:48px auto;text-align:center;padding:28px;">
            <div style="font-size:15px;font-weight:500;margin-bottom:8px;">${escapeHtml(view.loading)}</div>
            <div style="font-size:13px;color:var(--ink-muted);">Opening 100% locally in your browser</div>
            <div class="progress-bar-track"><div class="progress-bar-fill" style="width:65%;"></div></div>
          </div>
        </main>
      `;
    }

    if (!view.doc) {
      return `
        <main class="main-content">
          ${renderModeSwitcher()}
          <section class="home-shell">
            ${
              view.error
                ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                    view.error
                  )}</span><button id="btn-view-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
                : ''
            }
            <div class="hero-card">
              <h2 class="hero-heading">View &amp; Edit Documents</h2>
              <p class="hero-subtitle">
                Read Word, PDF, HTML, Markdown, and text documents right in your browser — no office suite required. Switch to Edit mode for rich text formatting and export clean <code>.docx</code> or <code>.html</code> files.
              </p>

              <div class="dropzone" id="view-dropzone">
                <div class="dropzone-icon">${renderViewHeroIcon()}</div>
                <div class="dropzone-title">Open a document to view or edit</div>
                <span class="dropzone-cta">Choose Document</span>
                <div class="dropzone-sub">100% offline · Never alters your original file</div>
                <div class="format-chips">
                  <span class="format-chip">PDF</span>
                  <span class="format-chip">DOCX</span>
                  <span class="format-chip">DOC</span>
                  <span class="format-chip">HTML</span>
                  <span class="format-chip">MD</span>
                  <span class="format-chip">ME</span>
                  <span class="format-chip">TXT</span>
                </div>
                <input id="view-file-input" class="dropzone-file-input" type="file" aria-label="Choose document to view or edit" />
              </div>

              <div class="view-home-or">
                <button id="btn-view-new-blank" class="btn-secondary" style="width:100%;" type="button">
                  ${ICONS.noteAdd || '+'} <span>Create Blank Rich Document</span>
                </button>
              </div>
            </div>

            <div class="trust-strip">
              <div class="trust-item">
                <strong>No Word Needed</strong>
                View formatted DOCX, PDF &amp; Markdown offline.
              </div>
              <div class="trust-item">
                <strong>Rich Text Editing</strong>
                Headings, bold, lists, alignment &amp; tables.
              </div>
              <div class="trust-item">
                <strong>Clean Export</strong>
                Save metadata-free DOCX, HTML, TXT or Print.
              </div>
            </div>
          </section>
        </main>
      `;
    }

    const isPdf = view.doc.kind === 'pdf';
    const textForCount = view.doc.plainText || '';
    const words = textForCount.trim() ? textForCount.trim().split(/\s+/).length : 0;
    const chars = textForCount.length;

    return `
      <main class="main-content with-dock">
        ${renderModeSwitcher()}
        <section class="workspace view-workspace">
          ${
            view.error
              ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                  view.error
                )}</span><button id="btn-view-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
              : ''
          }
          ${
            view.toast
              ? `<div id="view-toast" class="banner-info" role="status">${escapeHtml(view.toast)}</div>`
              : ''
          }

          <div class="doc-header-bar">
            <div class="doc-meta">
              <span class="doc-badge">${escapeHtml(view.doc.ext.toUpperCase())}</span>
              <div class="doc-name-wrap">
                ${
                  !isPdf && view.editMode
                    ? `<input id="view-title-input" class="view-title-input" type="text" value="${escapeHtml(
                        view.docTitle
                      )}" aria-label="Document filename" />`
                    : `<div class="doc-filename" title="${escapeHtml(view.docTitle)}">${escapeHtml(
                        view.docTitle
                      )}</div>`
                }
                <div class="doc-stats">
                  ${
                    isPdf
                      ? `<span>${formatBytes(view.doc.fileSize)}</span><span>·</span><span>${view.doc.pdfDoc.numPages} page${
                          view.doc.pdfDoc.numPages === 1 ? '' : 's'
                        }</span>`
                      : `<span id="view-word-count">${words.toLocaleString()} word${
                          words === 1 ? '' : 's'
                        } · ${chars.toLocaleString()} chars</span>${
                          view.dirty ? '<span>·</span><span class="stat-highlight">Edited</span>' : ''
                        }`
                  }
                </div>
              </div>
            </div>
            <div class="toolbar-group">
              ${
                !isPdf
                  ? `<div class="view-mode-toggle" role="group" aria-label="View or Edit mode">
                      <button id="btn-mode-read" class="chip-btn ${!view.editMode ? 'active' : ''}" type="button">Read</button>
                      <button id="btn-mode-edit" class="chip-btn ${view.editMode ? 'active' : ''}" type="button">Edit</button>
                    </div>`
                  : ''
              }
              <button id="btn-view-change" class="icon-btn" type="button">Change File</button>
            </div>
          </div>

          <div class="floating-doc-toolbar" id="view-floating-toolbar" role="toolbar" aria-label="Document viewer and editor controls">
            ${
              isPdf
                ? `<div class="floating-row">
                    <div class="toolbar-group">
                      <button id="btn-view-zoom-out" class="chip-btn icon-compact" type="button" aria-label="Zoom out" title="Zoom out">−</button>
                      <span class="view-zoom-label">${Math.round(view.pdfZoom * 100)}%</span>
                      <button id="btn-view-zoom-in" class="chip-btn icon-compact" type="button" aria-label="Zoom in" title="Zoom in">+</button>
                      <button id="btn-view-copy" class="chip-btn" type="button">${ICONS.copy || ''}<span>Copy Text</span></button>
                      <button id="btn-view-print" class="chip-btn" type="button">${ICONS.print || ''}<span>Print</span></button>
                    </div>
                    ${
                      view.doc.pdfDoc.numPages > 1
                        ? `<div class="page-nav-pill" aria-label="PDF page navigation">
                            <button id="btn-view-pdf-prev" class="page-nav-btn" type="button" ${
                              view.currentPage <= 1 ? 'disabled' : ''
                            } aria-label="Previous page">${ICONS.prev}</button>
                            <select id="select-view-pdf-page" class="page-nav-select" aria-label="Jump to page">
                              ${Array.from({ length: view.doc.pdfDoc.numPages }, (_, i) => i + 1)
                                .map(
                                  (p) =>
                                    `<option value="${p}" ${
                                      p === view.currentPage ? 'selected' : ''
                                    }>${p}/${view.doc.pdfDoc.numPages}</option>`
                                )
                                .join('')}
                            </select>
                            <button id="btn-view-pdf-next" class="page-nav-btn" type="button" ${
                              view.currentPage >= view.doc.pdfDoc.numPages ? 'disabled' : ''
                            } aria-label="Next page">${ICONS.next}</button>
                          </div>`
                        : ''
                    }
                  </div>`
                : view.editMode
                  ? `<div class="floating-row rich-fmt-row">
                      <div class="toolbar-group">
                        <button class="chip-btn icon-compact" type="button" data-fmt="undo" title="Undo" aria-label="Undo">${ICONS.undo}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="redo" title="Redo" aria-label="Redo">${ICONS.redo}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="formatBlock" data-fmt-val="H1" title="Heading 1"><strong>H1</strong></button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="formatBlock" data-fmt-val="H2" title="Heading 2"><strong>H2</strong></button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="formatBlock" data-fmt-val="P" title="Paragraph">P</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="bold" title="Bold (Ctrl+B)" aria-label="Bold">${ICONS.bold || '<strong>B</strong>'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="italic" title="Italic (Ctrl+I)" aria-label="Italic">${ICONS.italic || '<em>I</em>'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="underline" title="Underline (Ctrl+U)" aria-label="Underline">${ICONS.underline || '<u>U</u>'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="strikeThrough" title="Strikethrough" aria-label="Strikethrough">${ICONS.strike || '<s>S</s>'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="insertUnorderedList" title="Bullet list" aria-label="Bullet list">${ICONS.listUl || '•'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="insertOrderedList" title="Numbered list" aria-label="Numbered list">${ICONS.listOl || '1.'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="justifyLeft" title="Align left" aria-label="Align left">${ICONS.alignLeft || '⇤'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="justifyCenter" title="Align center" aria-label="Align center">${ICONS.alignCenter || '⇔'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="justifyRight" title="Align right" aria-label="Align right">${ICONS.alignRight || '⇥'}</button>
                        <button class="chip-btn icon-compact" type="button" data-fmt="removeFormat" title="Clear formatting" aria-label="Clear formatting">${ICONS.clearFmt || 'Tx'}</button>
                      </div>
                    </div>`
                  : `<div class="floating-row">
                      <div class="toolbar-group">
                        <button id="btn-view-font-sm" class="chip-btn icon-compact" type="button" title="Smaller text" aria-label="Smaller text">A−</button>
                        <button id="btn-view-font-lg" class="chip-btn icon-compact" type="button" title="Larger text" aria-label="Larger text">A+</button>
                        <button id="btn-view-copy" class="chip-btn" type="button">${ICONS.copy || ''}<span>Copy Text</span></button>
                        <button id="btn-view-print" class="chip-btn" type="button">${ICONS.print || ''}<span>Print</span></button>
                      </div>
                      <div class="toolbar-group">
                        <button id="btn-view-to-edit" class="chip-btn active" type="button">${ICONS.draw}<span>Edit Rich Text</span></button>
                      </div>
                    </div>`
            }
          </div>

          ${
            isPdf
              ? `<div class="pdf-pages-stack view-pdf-stack">
                  ${Array.from({ length: view.doc.pdfDoc.numPages }, (_, i) => i + 1)
                    .map(
                      (p) => `
                        <div class="pdf-page-card" id="view-pdf-page-${p}">
                          <div class="pdf-page-label">Page ${p} of ${view.doc.pdfDoc.numPages}</div>
                          <div class="pdf-canvas-wrap view-pdf-canvas-wrap">
                            <canvas data-view-pdf-page="${p}"></canvas>
                          </div>
                        </div>`
                    )
                    .join('')}
                </div>`
              : `<div class="doc-surface view-paper-surface">
                  <div
                    id="rich-editor-canvas"
                    class="rich-doc-canvas ${view.editMode ? 'is-editing' : ''}"
                    contenteditable="${view.editMode ? 'true' : 'false'}"
                    spellcheck="${view.editMode ? 'true' : 'false'}"
                    style="font-size:${(15.5 * view.fontScale).toFixed(1)}px;"
                    role="${view.editMode ? 'textbox' : 'document'}"
                    aria-multiline="true"
                    aria-label="${view.editMode ? 'Rich text document editor' : 'Document viewer'}"
                  >${sanitizeRichHtml(view.doc.html)}</div>
                </div>`
          }
        </section>
      </main>

      <div class="bottom-dock">
        <div class="bottom-dock-inner view-dock-inner">
          ${
            isPdf
              ? `<div class="dock-summary">
                  <div class="dock-count">PDF Reader</div>
                  <div class="dock-sub">Send directly to studio tools</div>
                </div>
                <div class="toolbar-group">
                  <button id="btn-view-handoff-redact" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button">Redact →</button>
                  <button id="btn-view-handoff-org" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button">Organize →</button>
                  <button id="btn-view-handoff-sign" class="btn-primary" style="min-height:40px;padding:0 14px;font-size:13px;" type="button">Sign →</button>
                </div>`
              : `<div class="toolbar-group" style="flex-wrap:wrap;gap:8px;width:100%;justify-content:space-between;">
                  <div class="toolbar-group" style="flex-wrap:wrap;gap:6px;">
                    <button id="btn-save-docx" class="btn-primary" style="min-height:40px;padding:0 14px;font-size:13px;" type="button">Save .docx</button>
                    <button id="btn-save-html" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button">Save .html</button>
                    <button id="btn-save-txt" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button">Save .txt</button>
                    <button id="btn-view-print-dock" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button">Print / PDF</button>
                  </div>
                  <button id="btn-view-handoff-redact" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button">Open in Redact →</button>
                </div>`
          }
        </div>
      </div>
    `;
  }

  function bindEvents() {
    document.getElementById('btn-view-dismiss-err')?.addEventListener('click', () => {
      view.error = '';
      onRender();
    });

    const fileInput = document.getElementById('view-file-input');
    const dz = document.getElementById('view-dropzone');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (f) openFile(f);
      });
    }
    if (dz) {
      dz.addEventListener('dragover', (e) => {
        e.preventDefault();
        dz.classList.add('drag-over');
      });
      dz.addEventListener('dragleave', () => dz.classList.remove('drag-over'));
      dz.addEventListener('drop', (e) => {
        e.preventDefault();
        dz.classList.remove('drag-over');
        const f = e.dataTransfer?.files?.[0];
        if (f) openFile(f);
      });
    }

    document.getElementById('btn-view-new-blank')?.addEventListener('click', openNewBlankDocument);

    document.getElementById('btn-view-change')?.addEventListener('click', () => {
      view.doc = null;
      view.editMode = false;
      view.dirty = false;
      view.error = '';
      view.toast = '';
      onRender();
    });

    document.getElementById('view-title-input')?.addEventListener('input', (e) => {
      view.docTitle = e.target.value;
    });

    document.getElementById('btn-mode-read')?.addEventListener('click', () => {
      if (!view.editMode) return;
      syncEditorHtml();
      view.editMode = false;
      onRender();
    });
    const enterEdit = () => {
      if (view.editMode) return;
      view.editMode = true;
      onRender();
      requestAnimationFrame(() => {
        document.getElementById('rich-editor-canvas')?.focus();
      });
    };
    document.getElementById('btn-mode-edit')?.addEventListener('click', enterEdit);
    document.getElementById('btn-view-to-edit')?.addEventListener('click', enterEdit);

    // Rich editor input & formatting buttons
    const editor = document.getElementById('rich-editor-canvas');
    if (editor && view.editMode) {
      editor.addEventListener('input', () => {
        view.dirty = true;
        view.doc.html = editor.innerHTML;
        view.doc.plainText = richHtmlToPlainText(view.doc.html);
        updateWordCountBadge();
      });
    }
    document.querySelectorAll('[data-fmt]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => {
        // Keep text selection in contenteditable when clicking toolbar buttons
        e.preventDefault();
      });
      btn.addEventListener('click', () => {
        const cmd = btn.getAttribute('data-fmt');
        const val = btn.getAttribute('data-fmt-val') || null;
        execFormat(cmd, val);
      });
    });

    // Reader controls
    document.getElementById('btn-view-font-sm')?.addEventListener('click', () => {
      view.fontScale = Math.max(0.75, +(view.fontScale - 0.1).toFixed(2));
      const ed = document.getElementById('rich-editor-canvas');
      if (ed) ed.style.fontSize = `${(15.5 * view.fontScale).toFixed(1)}px`;
    });
    document.getElementById('btn-view-font-lg')?.addEventListener('click', () => {
      view.fontScale = Math.min(1.5, +(view.fontScale + 0.1).toFixed(2));
      const ed = document.getElementById('rich-editor-canvas');
      if (ed) ed.style.fontSize = `${(15.5 * view.fontScale).toFixed(1)}px`;
    });

    // PDF reader controls
    document.getElementById('btn-view-zoom-out')?.addEventListener('click', () => {
      view.pdfZoom = Math.max(0.6, +(view.pdfZoom - 0.15).toFixed(2));
      onRender();
      requestAnimationFrame(() => renderPdfCanvases());
    });
    document.getElementById('btn-view-zoom-in')?.addEventListener('click', () => {
      view.pdfZoom = Math.min(1.75, +(view.pdfZoom + 0.15).toFixed(2));
      onRender();
      requestAnimationFrame(() => renderPdfCanvases());
    });
    document.getElementById('btn-view-pdf-prev')?.addEventListener('click', () => jumpToPdfPage(view.currentPage - 1));
    document.getElementById('btn-view-pdf-next')?.addEventListener('click', () => jumpToPdfPage(view.currentPage + 1));
    document.getElementById('select-view-pdf-page')?.addEventListener('change', (e) => jumpToPdfPage(Number(e.target.value)));

    // Copy & Print
    document.getElementById('btn-view-copy')?.addEventListener('click', async () => {
      syncEditorHtml();
      const text = view.doc?.plainText || '';
      try {
        await navigator.clipboard.writeText(text);
        showToast('Copied document text to clipboard.');
      } catch {
        view.error = 'Clipboard copy blocked by browser permission. Select text manually and press Ctrl+C.';
        onRender();
      }
    });

    const handlePrint = () => {
      syncEditorHtml();
      window.print();
    };
    document.getElementById('btn-view-print')?.addEventListener('click', handlePrint);
    document.getElementById('btn-view-print-dock')?.addEventListener('click', handlePrint);

    // Exporters
    document.getElementById('btn-save-docx')?.addEventListener('click', async () => {
      if (!view.doc || view.doc.kind !== 'rich') return;
      syncEditorHtml();
      try {
        const res = await exportRichHtmlToDocx(view.doc.html, view.docTitle || 'document');
        triggerDownload(res.blob, res.fileName);
        showToast(`Saved ${res.fileName} locally.`);
      } catch (err) {
        view.error = err?.message || 'Could not export DOCX.';
        onRender();
      }
    });

    document.getElementById('btn-save-html')?.addEventListener('click', () => {
      if (!view.doc || view.doc.kind !== 'rich') return;
      syncEditorHtml();
      const res = exportRichHtmlToStandalone(view.doc.html, view.docTitle || 'document');
      triggerDownload(res.blob, res.fileName);
      showToast(`Saved ${res.fileName} locally.`);
    });

    document.getElementById('btn-save-txt')?.addEventListener('click', () => {
      if (!view.doc || view.doc.kind !== 'rich') return;
      syncEditorHtml();
      const stem = (view.docTitle || 'document').replace(/\.[^.]+$/, '');
      const blob = new Blob([view.doc.plainText || ''], { type: 'text/plain;charset=utf-8' });
      triggerDownload(blob, `${stem}.txt`);
      showToast(`Saved ${stem}.txt locally.`);
    });

    // Cross-mode handoffs
    document.getElementById('btn-view-handoff-redact')?.addEventListener('click', async () => {
      if (!view.doc) return;
      if (view.doc.kind === 'pdf' && view.doc.originalFile) {
        onOpenInRedact(view.doc.originalFile);
      } else {
        syncEditorHtml();
        const res = await exportRichHtmlToDocx(view.doc.html, view.docTitle || 'document');
        const f = new File([res.blob], res.fileName, {
          type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        });
        onOpenInRedact(f);
      }
    });
    document.getElementById('btn-view-handoff-org')?.addEventListener('click', () => {
      if (view.doc?.kind === 'pdf' && view.doc.originalFile) onOpenInOrganize(view.doc.originalFile);
    });
    document.getElementById('btn-view-handoff-sign')?.addEventListener('click', () => {
      if (view.doc?.kind === 'pdf' && view.doc.originalFile) onOpenInSign(view.doc.originalFile);
    });
  }

  async function getActiveFile() {
    if (!view.doc) return null;
    if (view.doc.kind === 'pdf' && view.doc.originalFile) {
      return { file: view.doc.originalFile, isPdf: true };
    }
    if (!view.dirty && view.doc.originalFile) {
      return { file: view.doc.originalFile, isPdf: false };
    }
    syncEditorHtml();
    const res = await exportRichHtmlToDocx(view.doc.html, view.docTitle || 'document');
    const file = new File([res.blob], res.fileName, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    return { file, isPdf: false };
  }

  return {
    hasDoc: () => Boolean(view.doc),
    getActiveFile,
    openFile,
    openNewBlankDocument,
    openFromText,
    renderMain,
    renderModal: () => '',
    bindEvents,
    renderPdfCanvases,
  };
}
