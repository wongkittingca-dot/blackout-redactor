# Folio — Offline Document Studio

A 100% offline, on-device Progressive Web App (PWA) for Android and desktop browsers to **redact, merge, organize, split, sign, fill, and watermark** **PDF, DOCX, DOC, HTML, MD, ME, and TXT** documents. Zero files or text ever leave your device.

**Live App (Installable PWA):**
- **Japandi Edition (Default):** https://wongkittingca-dot.github.io/blackout-redactor/
- **JW Brand Kit Edition (Alternative UI):** https://wongkittingca-dot.github.io/blackout-redactor/jw/

## Install on Android Home Screen

1. Open **https://wongkittingca-dot.github.io/blackout-redactor/** (or the `/jw/` edition) in **Chrome** on your Android phone.
2. Tap the **⋮** menu (top right) → **Add to Home screen** → **Install** (or **Install app**).
3. Launch **Folio** directly from your Home Screen — it runs full-screen and works completely offline in airplane mode.

*(In Samsung Internet: **☰ → Add page to → Home screen**. In Firefox: **⋮ → Add to Home screen → Add**.)*

## Install on iOS (iPhone / iPad)

1. Open **https://wongkittingca-dot.github.io/blackout-redactor/** in **Safari** (must use Safari on iOS for full offline Home Screen apps).
2. Tap the **Share** button (square with upward arrow at the bottom bar).
3. Scroll down and tap **Add to Home Screen**, confirm the name **Folio**, and tap **Add**.
4. Open **Folio** once from your Home Screen while online so iOS caches all offline bundles — after that, it works completely offline in Airplane Mode.

## Features

- **100% On-Device Processing**: All parsing, PII detection, PDF flattening, and metadata scrubbing run locally in the browser with zero network uploads.
- **Supported Formats**:
  - **PDF**: Bundled offline `pdf.js` viewer with proportional bounding-box detection, manual touch-drawn blackout boxes, multi-page navigation (`◀ 1/N ▶`), and **irreversible flattened export** via `pdf-lib` (rasterizes pages with burned-in bars so zero hidden/selectable text remains).
  - **DOCX**: Paragraph-level `<w:t>` XML run coalescing across body, headers, footers, footnotes, endnotes, and comments, plus metadata (`docProps/core.xml`, `docProps/app.xml`) and `mailto:`/`tel:` link scrubbing.
  - **DOC (Legacy Word 97–2003)**: Pure-JS OLE2/CFBF + FIB/Piece-Table and RTF/HTML-in-`.doc` parser, exporting to a clean, metadata-free `.docx`.
  - **HTML / HTM**: Inline-span coalescing, permanent text node replacement, `mailto:`/`tel:` link neutralization, and author `<meta>` / comment removal.
  - **MD, ME, TXT**: Direct UTF-8 text redaction.
- **View & Rich Text Editor**: Read PDF, DOCX, DOC, HTML, Markdown, ME, and TXT files directly in the browser without office software. Switch to **Edit** mode for rich formatting (headings, bold, italic, underline, lists, alignment), or create a blank document and export clean metadata-free `.docx`, `.html`, `.txt`, or Print/PDF.
- **Image OCR (Paste Screenshot)**: Press `Ctrl+V` / `Cmd+V` (or drop/upload any PNG/JPG/WebP) to read text from snipped screen captures 100% locally via bundled WebAssembly OCR, with dark-mode contrast boost and 1-tap handoffs to **Edit as Doc** or **Redact**.
- **Merge to PDF**: Combine multiple PDFs (lossless vector page copy), Word files (`.docx`/`.doc`), HTML, Markdown/text notes, and images (`.png`/`.jpg`/`.webp`) in custom order into a single metadata-scrubbed PDF, then download, share, or open directly in **Redact** or **Sign**.
- **Organize & Split Pages**: Inspect pages in a thumbnail grid to reorder, rotate (90°/180°), duplicate, or delete pages; extract page ranges (e.g., `1-3, 5`) or selected thumbnails; or split every page into individual PDFs bundled into a `.zip`.
- **Sign, Stamp & Fill**: Draw a handwritten signature with your finger or mouse (or upload a PNG), place and resize signatures, text, dates, and checkmarks on any page, apply diagonal watermarks (`CONFIDENTIAL`, `COPY`, `DRAFT`, custom) and page numbers (`1 / N`), with optional permanent flattening.
- **Interactive Review & Controls**:
  - Auto-detects emails, phone numbers, US SSN / Luhn-validated Canadian SIN, Luhn-validated credit cards, IPv4/IPv6, dates/DOBs, street addresses & postal/ZIP codes, financial/API tokens, and contextual names.
  - Sticky floating toolbar with **Undo / Redo**, **Draw / Scroll** mode, multi-page PDF navigation, and inline **text or `/regex/`** quick-redact input with live match counts.

## Local Development

```bash
npm install
npm test
npm run dev
```

To rebuild both GitHub Pages editions (`docs/` and `docs/jw/`) and single-file offline bundles:

```bash
npm run build:all
npm run build:jw:all
rm -rf docs && cp -r dist docs && mkdir -p docs/jw && cp -r dist-jw/* docs/jw/ && touch docs/.nojekyll
```
