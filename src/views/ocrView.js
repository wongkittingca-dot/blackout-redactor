import { recognizeImageText } from '../handlers/ocrHandler.js';

export function createOcrController(ctx) {
  const {
    escapeHtml,
    formatBytes,
    renderModeSwitcher,
    ICONS,
    ocrBasePath,
    onRender,
    onOpenInView,
    onOpenInRedact,
  } = ctx;

  const ocr = {
    imageBlob: null,
    imageUrl: '',
    imageName: '',
    imageSize: 0,
    enhanceContrast: true,
    running: false,
    progressLabel: '',
    progressPct: 0,
    text: '',
    confidence: null,
    error: '',
    toast: '',
  };

  let toastTimer = null;

  function showToast(msg) {
    ocr.toast = msg;
    clearTimeout(toastTimer);
    onRender();
    toastTimer = setTimeout(() => {
      ocr.toast = '';
      const el = document.getElementById('ocr-toast');
      if (el) el.remove();
    }, 2400);
  }

  function clearImage() {
    if (ocr.imageUrl) {
      URL.revokeObjectURL(ocr.imageUrl);
      ocr.imageUrl = '';
    }
    ocr.imageBlob = null;
    ocr.imageName = '';
    ocr.imageSize = 0;
    ocr.text = '';
    ocr.confidence = null;
    ocr.error = '';
    ocr.running = false;
    ocr.progressLabel = '';
    ocr.progressPct = 0;
    onRender();
  }

  async function runOcr() {
    if (!ocr.imageBlob || ocr.running) return;
    ocr.running = true;
    ocr.error = '';
    ocr.progressLabel = 'Preparing image…';
    ocr.progressPct = 5;
    onRender();

    try {
      const res = await recognizeImageText(ocr.imageBlob, {
        ocrBasePath,
        enhanceContrast: ocr.enhanceContrast,
        onProgress: ({ label, pct }) => {
          ocr.progressLabel = label;
          ocr.progressPct = pct;
          const lblEl = document.getElementById('ocr-progress-label');
          const fillEl = document.getElementById('ocr-progress-fill');
          if (lblEl) lblEl.textContent = `${label} ${pct > 0 ? `(${pct}%)` : ''}`;
          if (fillEl) fillEl.style.width = `${Math.max(8, pct)}%`;
        },
      });
      ocr.text = res.text;
      ocr.confidence = res.confidence;
      if (!res.text) {
        ocr.error = 'No readable text was detected in this image. Try toggling contrast enhancement or using a sharper crop.';
      }
    } catch (err) {
      ocr.error =
        (err && typeof err.message === 'string' && err.message) ||
        (typeof err === 'string' ? err : '') ||
        'OCR recognition failed locally.';
    } finally {
      ocr.running = false;
      onRender();
    }
  }

  async function loadImage(blobOrFile, fallbackName = 'pasted_screenshot.png') {
    if (!blobOrFile) return;
    if (blobOrFile.type && !blobOrFile.type.startsWith('image/')) {
      ocr.error = 'Please paste or select an image (PNG, JPG, WebP, BMP, or GIF).';
      onRender();
      return;
    }
    if (ocr.imageUrl) URL.revokeObjectURL(ocr.imageUrl);
    ocr.imageBlob = blobOrFile;
    ocr.imageUrl = URL.createObjectURL(blobOrFile);
    ocr.imageName = blobOrFile.name || fallbackName;
    ocr.imageSize = blobOrFile.size || 0;
    ocr.text = '';
    ocr.confidence = null;
    ocr.error = '';
    await runOcr();
  }

  async function handleClipboardPasteEvent(event) {
    const items = event.clipboardData?.items;
    if (!items) return false;
    for (const item of Array.from(items)) {
      if (item.type && item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          event.preventDefault();
          await loadImage(blob, `screenshot_${Date.now()}.png`);
          return true;
        }
      }
    }
    return false;
  }

  async function readFromClipboardApi() {
    if (!navigator.clipboard || typeof navigator.clipboard.read !== 'function') {
      ocr.error = 'Direct clipboard button is not supported in this browser — press Ctrl+V (or Cmd+V) anywhere on this tab to paste your screenshot.';
      onRender();
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith('image/'));
        if (imgType) {
          const blob = await item.getType(imgType);
          await loadImage(blob, `screenshot_${Date.now()}.png`);
          return;
        }
      }
      ocr.error = 'No image found on your clipboard. Copy or snip a screenshot first (Win+Shift+S / Cmd+Shift+4), then paste.';
      onRender();
    } catch {
      ocr.error = 'Clipboard permission was declined — press Ctrl+V (or Cmd+V) anywhere on this tab to paste directly.';
      onRender();
    }
  }

  function renderOcrHeroIcon() {
    if (ICONS.ocrHero) return ICONS.ocrHero;
    return `<svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 7V5a2 2 0 0 1 2-2h2"/>
      <path d="M17 3h2a2 2 0 0 1 2 2v2"/>
      <path d="M21 17v2a2 2 0 0 1-2 2h-2"/>
      <path d="M7 21H5a2 2 0 0 1-2-2v-2"/>
      <line x1="7" y1="10" x2="17" y2="10"/>
      <line x1="7" y1="14" x2="13" y2="14"/>
    </svg>`;
  }

  function renderMain() {
    if (!ocr.imageBlob) {
      return `
        <main class="main-content">
          ${renderModeSwitcher()}
          <section class="home-shell">
            ${
              ocr.error
                ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                    ocr.error
                  )}</span><button id="btn-ocr-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
                : ''
            }
            <div class="hero-card">
              <h2 class="hero-heading">Read Text from Screenshot</h2>
              <p class="hero-subtitle">
                Extract text from screenshots, snipped screen caps, or photos completely offline. Just press <code>Ctrl+V</code> / <code>Cmd+V</code> anywhere on this tab, paste from clipboard, or drop an image.
              </p>

              <div class="dropzone" id="ocr-dropzone">
                <div class="dropzone-icon">${renderOcrHeroIcon()}</div>
                <div class="dropzone-title">Press Ctrl+V to paste a snipped screenshot</div>
                <span class="dropzone-cta">Or Choose Image</span>
                <div class="dropzone-sub">100% on-device OCR · Zero cloud uploads</div>
                <div class="format-chips">
                  <span class="format-chip">Ctrl+V</span>
                  <span class="format-chip">PNG</span>
                  <span class="format-chip">JPG</span>
                  <span class="format-chip">WEBP</span>
                  <span class="format-chip">BMP</span>
                </div>
                <input id="ocr-file-input" class="dropzone-file-input" type="file" accept="image/*" aria-label="Choose screenshot or image for OCR" />
              </div>

              <div class="view-home-or">
                <button id="btn-ocr-paste-clip" class="btn-secondary" style="width:100%;" type="button">
                  ${ICONS.paste || ''} <span>Paste Screenshot from Clipboard</span>
                </button>
              </div>
            </div>

            <div class="trust-strip">
              <div class="trust-item">
                <strong>Instant Paste</strong>
                Works with Win+Shift+S &amp; Cmd+Shift+4 snips.
              </div>
              <div class="trust-item">
                <strong>Dark-Mode Aware</strong>
                Auto-enhances dark or small screen captures.
              </div>
              <div class="trust-item">
                <strong>1-Tap Handoff</strong>
                Copy text, edit as DOCX, or scan in Redact.
              </div>
            </div>
          </section>
        </main>
      `;
    }

    const words = ocr.text.trim() ? ocr.text.trim().split(/\s+/).length : 0;

    return `
      <main class="main-content with-dock">
        ${renderModeSwitcher()}
        <section class="workspace">
          ${
            ocr.error
              ? `<div class="banner-error" role="alert"><span>${escapeHtml(
                  ocr.error
                )}</span><button id="btn-ocr-dismiss-err" class="icon-btn" type="button" aria-label="Dismiss">✕</button></div>`
              : ''
          }
          ${
            ocr.toast
              ? `<div id="ocr-toast" class="banner-info" role="status">${escapeHtml(ocr.toast)}</div>`
              : ''
          }

          <div class="doc-header-bar">
            <div class="doc-meta">
              <span class="doc-badge">OCR</span>
              <div class="doc-name-wrap">
                <div class="doc-filename" title="${escapeHtml(ocr.imageName)}">${escapeHtml(ocr.imageName)}</div>
                <div class="doc-stats">
                  <span>${formatBytes(ocr.imageSize)}</span>
                  ${
                    ocr.confidence !== null
                      ? `<span>·</span><span>${words} word${words === 1 ? '' : 's'}</span><span>·</span><span class="stat-highlight">${ocr.confidence}% confidence</span>`
                      : ''
                  }
                </div>
              </div>
            </div>
            <div class="toolbar-group">
              <button id="btn-ocr-paste-another" class="chip-btn" type="button">${ICONS.paste || ''}<span>Paste New</span></button>
              <button id="btn-ocr-clear" class="icon-btn" type="button">Clear</button>
            </div>
          </div>

          <div class="ocr-workspace-grid">
            <div class="panel-card ocr-image-card">
              <div class="ocr-card-head">
                <h3 class="panel-title" style="margin:0;">Source Image</h3>
                <span style="font-size:12px;color:var(--ink-muted);">Tip: Press Ctrl+V anytime to replace</span>
              </div>
              <div class="ocr-image-preview">
                <img src="${ocr.imageUrl}" alt="Pasted screenshot for OCR" />
              </div>
              <div class="switch-row" style="margin-top:10px;padding-bottom:0;">
                <div class="switch-label">
                  <strong>Enhance screenshot contrast</strong>
                  <span>Upscales small snips &amp; handles dark mode</span>
                </div>
                <input id="toggle-ocr-enhance" class="match-checkbox" type="checkbox" ${
                  ocr.enhanceContrast ? 'checked' : ''
                } ${ocr.running ? 'disabled' : ''} />
              </div>
              <div style="margin-top:10px;display:flex;gap:8px;">
                <button id="btn-ocr-rescan" class="btn-secondary" style="min-height:38px;font-size:13px;flex:1;" type="button" ${
                  ocr.running ? 'disabled' : ''
                }>Re-read Image</button>
              </div>
            </div>

            <div class="panel-card ocr-result-card">
              <div class="ocr-card-head">
                <h3 class="panel-title" style="margin:0;">Extracted Text</h3>
                ${
                  ocr.text && !ocr.running
                    ? `<button id="btn-ocr-copy-top" class="chip-btn" type="button">${ICONS.copy || ''}<span>Copy</span></button>`
                    : ''
                }
              </div>

              ${
                ocr.running
                  ? `<div class="ocr-progress-box">
                      <div id="ocr-progress-label" style="font-size:13.5px;font-weight:500;">${escapeHtml(
                        ocr.progressLabel
                      )} ${ocr.progressPct > 0 ? `(${ocr.progressPct}%)` : ''}</div>
                      <div class="progress-bar-track"><div id="ocr-progress-fill" class="progress-bar-fill" style="width:${Math.max(
                        8,
                        ocr.progressPct
                      )}%;"></div></div>
                      <div style="font-size:12px;color:var(--ink-muted);margin-top:6px;">Running local WebAssembly OCR on your device…</div>
                    </div>`
                  : `<textarea id="ocr-text-output" class="paste-textarea ocr-textarea" placeholder="Recognized text will appear here. You can edit it freely before copying or exporting…">${escapeHtml(
                      ocr.text
                    )}</textarea>`
              }
            </div>
          </div>
        </section>
      </main>

      <div class="bottom-dock">
        <div class="bottom-dock-inner view-dock-inner">
          <div class="toolbar-group" style="flex-wrap:wrap;gap:8px;width:100%;justify-content:space-between;">
            <div class="toolbar-group" style="flex-wrap:wrap;gap:6px;">
              <button id="btn-ocr-copy" class="btn-primary" style="min-height:40px;padding:0 14px;font-size:13px;" type="button" ${
                !ocr.text || ocr.running ? 'disabled' : ''
              }>Copy Text</button>
              <button id="btn-ocr-download" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button" ${
                !ocr.text || ocr.running ? 'disabled' : ''
              }>Save .txt</button>
            </div>
            <div class="toolbar-group" style="flex-wrap:wrap;gap:6px;">
              <button id="btn-ocr-to-view" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button" ${
                !ocr.text || ocr.running ? 'disabled' : ''
              }>Edit as Doc →</button>
              <button id="btn-ocr-to-redact" class="btn-secondary" style="min-height:40px;padding:0 12px;font-size:13px;" type="button" ${
                !ocr.text || ocr.running ? 'disabled' : ''
              }>Open in Redact →</button>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  function bindEvents() {
    document.getElementById('btn-ocr-dismiss-err')?.addEventListener('click', () => {
      ocr.error = '';
      onRender();
    });

    const fileInput = document.getElementById('ocr-file-input');
    const dz = document.getElementById('ocr-dropzone');
    if (fileInput) {
      fileInput.addEventListener('change', (e) => {
        const f = e.target.files?.[0];
        e.target.value = '';
        if (f) loadImage(f, f.name);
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
        if (f) loadImage(f, f.name);
      });
    }

    document.getElementById('btn-ocr-paste-clip')?.addEventListener('click', readFromClipboardApi);
    document.getElementById('btn-ocr-paste-another')?.addEventListener('click', readFromClipboardApi);
    document.getElementById('btn-ocr-clear')?.addEventListener('click', clearImage);

    document.getElementById('toggle-ocr-enhance')?.addEventListener('change', (e) => {
      ocr.enhanceContrast = e.target.checked;
    });
    document.getElementById('btn-ocr-rescan')?.addEventListener('click', runOcr);

    document.getElementById('ocr-text-output')?.addEventListener('input', (e) => {
      ocr.text = e.target.value;
    });

    const copyText = async () => {
      if (!ocr.text) return;
      try {
        await navigator.clipboard.writeText(ocr.text);
        showToast('Copied extracted text to clipboard.');
      } catch {
        ocr.error = 'Clipboard copy blocked — select text in the box and press Ctrl+C.';
        onRender();
      }
    };
    document.getElementById('btn-ocr-copy')?.addEventListener('click', copyText);
    document.getElementById('btn-ocr-copy-top')?.addEventListener('click', copyText);

    document.getElementById('btn-ocr-download')?.addEventListener('click', () => {
      if (!ocr.text) return;
      const stem = (ocr.imageName || 'screenshot_ocr').replace(/\.[^.]+$/, '');
      const blob = new Blob([ocr.text], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${stem}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      showToast(`Saved ${stem}.txt locally.`);
    });

    document.getElementById('btn-ocr-to-view')?.addEventListener('click', () => {
      if (!ocr.text) return;
      const stem = (ocr.imageName || 'screenshot_ocr').replace(/\.[^.]+$/, '');
      onOpenInView(ocr.text, `${stem}.docx`);
    });

    document.getElementById('btn-ocr-to-redact')?.addEventListener('click', () => {
      if (!ocr.text) return;
      const stem = (ocr.imageName || 'screenshot_ocr').replace(/\.[^.]+$/, '');
      const f = new File([ocr.text], `${stem}.txt`, { type: 'text/plain;charset=utf-8' });
      onOpenInRedact(f);
    });
  }

  return {
    loadImage,
    handleClipboardPasteEvent,
    renderMain,
    renderModal: () => '',
    bindEvents,
  };
}
