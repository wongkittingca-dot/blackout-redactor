import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { detectPII, luhnCheck, applyRedactionsToText } from '../src/pii/engine.js';
import { loadDocument, scanDocument, exportDocument, createSampleFile } from '../src/handlers/index.js';

describe('PII Detection Engine', () => {
  it('detects all built-in PII categories accurately and rejects invalid checksums', () => {
    const sample = [
      'Full Name: Marcus Holloway',
      'Email: marcus.holloway@example.org',
      'Phone: (604) 555-0194 and +44 20 7946 0958',
      'US SSN: 123-45-6789 | Ref: 000-12-3456',
      'Canadian SIN: 046-454-286 | Code: 811-111-111',
      'Valid Visa: 4532-0151-1283-0366 | Fake Card: 4532-0151-1283-0365',
      'Server IP: 192.168.10.25 | Invalid IP: 999.168.10.25',
      'Address: 742 Evergreen Terrace, Vancouver, BC V6B 1A1',
      'Date: 2026-11-18 and January 5, 1992',
      'Token: ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456',
    ].join('\n');

    const matches = detectPII(sample);
    const texts = matches.map((m) => m.text);

    expect(luhnCheck('4532015112830366')).toBe(true);
    expect(luhnCheck('4532015112830365')).toBe(false);

    expect(texts).toContain('Marcus Holloway');
    expect(texts).toContain('marcus.holloway@example.org');
    expect(texts).toContain('(604) 555-0194');
    expect(texts).toContain('+44 20 7946 0958');
    expect(texts).toContain('123-45-6789');
    expect(texts).not.toContain('000-12-3456');
    expect(texts).toContain('046-454-286');
    expect(texts).not.toContain('811-111-111');
    expect(texts).toContain('4532-0151-1283-0366');
    expect(texts).not.toContain('4532-0151-1283-0365');
    expect(texts).toContain('192.168.10.25');
    expect(texts).not.toContain('999.168.10.25');
    expect(texts).toContain('2026-11-18');
    expect(texts).toContain('ghp_AbCdEfGhIjKlMnOpQrStUvWxYz123456');
  });

  it('supports custom exact keywords and /regex/ rules', () => {
    const text = 'Secret codename Project Aurora with badge EMP-48291.';
    const matches = detectPII(text, {
      customRules: [
        { id: 'r1', pattern: 'Project Aurora' },
        { id: 'r2', pattern: '/\\bEMP-\\d{5}\\b/g' },
      ],
    });
    expect(matches.map((m) => m.text)).toEqual(['Project Aurora', 'EMP-48291']);
    const redacted = applyRedactionsToText(text, matches, 'uniform');
    expect(redacted).toBe('Secret codename [REDACTED] with badge [REDACTED].');
  });
});

describe('Document Format Handlers', () => {
  it('redacts TXT, MD, and ME files cleanly', async () => {
    for (const ext of ['txt', 'md', 'me']) {
      const file = new File(
        ['# Notes\nContact: alice@domain.test\nPhone: 416-555-0123\n'],
        `notes.${ext}`,
        { type: 'text/plain' }
      );
      const doc = await loadDocument(file);
      expect(doc.type).toBe(ext);
      const { matches } = scanDocument(doc, {});
      expect(matches.length).toBeGreaterThanOrEqual(2);

      const exported = await exportDocument(doc, matches, { style: 'category' });
      const outText = await exported.blob.text();
      expect(outText).not.toContain('alice@domain.test');
      expect(outText).not.toContain('416-555-0123');
      expect(outText).toContain('[EMAIL]');
      expect(outText).toContain('[PHONE]');
      expect(exported.fileName).toBe(`notes_redacted.${ext}`);
    }
  });

  it('redacts HTML including split inline spans, mailto links, meta author, and comments', async () => {
    const html = `<!DOCTYPE html>
<html>
<head><meta name="author" content="Secret Author" /><title>Test</title></head>
<body>
  <!-- private note -->
  <p>Email: <span>jane.</span><strong>doe@corp.example</strong></p>
  <p><a href="mailto:jane.doe@corp.example">Mail Jane</a></p>
</body>
</html>`;
    const file = new File([html], 'report.html', { type: 'text/html' });
    const doc = await loadDocument(file);
    const { matches } = scanDocument(doc, {});
    expect(matches.some((m) => m.text === 'jane.doe@corp.example')).toBe(true);

    const exported = await exportDocument(doc, matches, {
      style: 'uniform',
      scrubMetadata: true,
    });
    const outHtml = await exported.blob.text();
    expect(outHtml).not.toContain('jane.doe@corp.example');
    expect(outHtml).not.toContain('Secret Author');
    expect(outHtml).not.toContain('private note');
    expect(outHtml).toContain('[REDACTED]');
    expect(outHtml).toContain('href="#redacted"');
  });

  it('redacts DOCX with split <w:t> runs and scrubs docProps/core.xml metadata', async () => {
    // Construct a DOCX where an email is intentionally split across two <w:t> runs!
    const zip = new JSZip();
    zip.file(
      '[Content_Types].xml',
      '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'
    );
    zip.file(
      'docProps/core.xml',
      '<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Hidden Author</dc:creator></cp:coreProperties>'
    );
    zip.file(
      'word/document.xml',
      `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>Contact: </w:t></w:r>
      <w:r><w:t>split.email</w:t></w:r>
      <w:r><w:t>@secret-org.com</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>SSN: 123-45-6789</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`
    );
    const docxBlob = await zip.generateAsync({ type: 'blob' });
    const file = new File([docxBlob], 'split_runs.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });

    const doc = await loadDocument(file);
    const { matches } = scanDocument(doc, {});
    expect(matches.map((m) => m.text)).toContain('split.email@secret-org.com');
    expect(matches.map((m) => m.text)).toContain('123-45-6789');

    const exported = await exportDocument(doc, matches, {
      style: 'category',
      scrubMetadata: true,
    });
    const outZip = await JSZip.loadAsync(await exported.blob.arrayBuffer());
    const outDocXml = await outZip.file('word/document.xml').async('string');
    const outCoreXml = await outZip.file('docProps/core.xml').async('string');

    expect(outDocXml).not.toContain('split.email');
    expect(outDocXml).not.toContain('@secret-org.com');
    expect(outDocXml).not.toContain('123-45-6789');
    expect(outDocXml).toContain('[EMAIL]');
    expect(outDocXml).toContain('[ID-NUM]');
    expect(outCoreXml).not.toContain('Hidden Author');
  });

  it('parses legacy .doc (RTF-wrapped .doc) and exports a clean redacted .docx', async () => {
    const rtfDoc = `{\\rtf1\\ansi Client: Sarah Connor\\par Email: sarah.connor@cyberdyne.example\\par Phone: (206) 555-0199}`;
    const file = new File([rtfDoc], 'legacy_memo.doc', { type: 'application/msword' });
    const doc = await loadDocument(file);
    expect(doc.type).toBe('doc');
    const { matches } = scanDocument(doc, {});
    expect(matches.map((m) => m.text)).toContain('sarah.connor@cyberdyne.example');
    expect(matches.map((m) => m.text)).toContain('(206) 555-0199');

    const exported = await exportDocument(doc, matches, { style: 'uniform' });
    expect(exported.fileName).toBe('legacy_memo_redacted.docx');
    const outZip = await JSZip.loadAsync(await exported.blob.arrayBuffer());
    const outDocXml = await outZip.file('word/document.xml').async('string');
    expect(outDocXml).not.toContain('sarah.connor@cyberdyne.example');
    expect(outDocXml).not.toContain('(206) 555-0199');
    expect(outDocXml).toContain('[REDACTED]');
  });

  it('loads and scans a multi-page PDF with bounding boxes and custom text rules', async () => {
    const samplePdf = await createSampleFile('pdf');
    const doc = await loadDocument(samplePdf);
    expect(doc.type).toBe('pdf');
    expect(doc.numPages).toBe(2);

    const { matches } = scanDocument(doc, {
      customRules: [{ id: 'c1', pattern: 'Project Atlas' }],
    });
    const emailMatch = matches.find((m) => m.category === 'email' && m.pageNumber === 1);
    expect(emailMatch).toBeDefined();
    expect(emailMatch.text).toBe('marcus.holloway@northstar-health.example');
    expect(emailMatch.boxes.length).toBeGreaterThan(0);

    const page2Custom = matches.find((m) => m.text === 'Project Atlas' && m.pageNumber === 2);
    expect(page2Custom).toBeDefined();
    expect(page2Custom.boxes.length).toBeGreaterThan(0);
    expect(page2Custom.boxes[0].w).toBeGreaterThan(0);
  });
});

import { createHistoryManager } from '../src/state/history.js';

describe('Undo / Redo History Manager', () => {
  it('supports undo, redo, immutable snapshots, and clears redo stack on new action', () => {
    const history = createHistoryManager(20);
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);

    const s0 = { manualBoxes: [], customRules: [], matchToggles: { a: true } };
    const s1 = { manualBoxes: [{ id: 'b1', pageNumber: 1 }], customRules: [], matchToggles: { a: true } };
    const s2 = {
      manualBoxes: [{ id: 'b1', pageNumber: 1 }],
      customRules: [{ id: 'r1', pattern: 'Project Atlas' }],
      matchToggles: { a: false },
    };

    history.push(s0);
    history.push(s1);
    expect(history.canUndo()).toBe(true);

    const afterUndo1 = history.undo(s2);
    expect(afterUndo1).toEqual(s1);
    expect(history.canRedo()).toBe(true);

    const afterUndo2 = history.undo(afterUndo1);
    expect(afterUndo2).toEqual(s0);
    expect(history.canUndo()).toBe(false);

    const afterRedo1 = history.redo(afterUndo2);
    expect(afterRedo1).toEqual(s1);

    // Pushing a new action clears the redo branch
    history.push(afterRedo1);
    expect(history.canRedo()).toBe(false);
  });
});

import { PDFDocument } from 'pdf-lib';
import { inspectMergeFile, mergeFilesToPdf } from '../src/handlers/pdfMerger.js';

describe('Offline Multi-Format Merge to PDF', () => {
  it('merges PDF + DOCX + HTML + Markdown into a single metadata-scrubbed PDF readable by Blackout Redact', async () => {
    const pdfFile = await createSampleFile('pdf'); // 2 pages
    const docxFile = await createSampleFile('docx'); // 1 page
    const htmlFile = await createSampleFile('html'); // 1 page
    const mdFile = new File(['# Summary\nContact: merge.test@example.org\n'], 'summary.md', {
      type: 'text/markdown',
    });

    const items = [];
    for (const f of [pdfFile, docxFile, htmlFile, mdFile]) {
      items.push(await inspectMergeFile(f));
    }
    expect(items[0].pageCount).toBe(2);

    const merged = await mergeFilesToPdf(items, {
      outputName: 'combined_packet',
      pageSize: 'letter',
      scrubMetadata: true,
    });

    expect(merged.fileName).toBe('combined_packet.pdf');
    expect(merged.fileCount).toBe(4);
    expect(merged.totalPages).toBe(5);
    expect(merged.metadataScrubbed).toBe(true);

    // Verify valid PDF structure & scrubbed metadata
    const reloadedPdf = await PDFDocument.load(await merged.blob.arrayBuffer());
    expect(reloadedPdf.getPageCount()).toBe(5);
    expect(reloadedPdf.getAuthor() || '').toBe('');
    expect(reloadedPdf.getTitle() || '').toBe('');

    // Verify seamless handoff back into Redact scanner
    const mergedFile = new File([merged.blob], merged.fileName, { type: 'application/pdf' });
    const loadedForRedact = await loadDocument(mergedFile);
    expect(loadedForRedact.numPages).toBe(5);
    const { matches } = scanDocument(loadedForRedact, {});
    expect(matches.some((m) => m.text === 'merge.test@example.org')).toBe(true);
  });
});

import {
  parsePageRange,
  loadPdfForOrganize,
  exportOrganizedPdf,
  extractPagesToPdf,
  splitAllPagesToZip,
} from '../src/handlers/pdfOrganizer.js';
import { exportSignedPdf, formatPageNumberLabel } from '../src/handlers/pdfSigner.js';

describe('Offline PDF Organize, Split & ZIP', () => {
  it('parses page range strings cleanly and rejects invalid tokens', () => {
    expect(parsePageRange('1-3, 5, 7-8', 10)).toEqual([1, 2, 3, 5, 7, 8]);
    expect(parsePageRange('3-1, 2', 5)).toEqual([3, 2, 1]);
    expect(parsePageRange('1-99', 3)).toEqual([1, 2, 3]);
    expect(() => parsePageRange('1-3, abc', 5)).toThrow();
  });

  it('reorders, rotates, duplicates, extracts ranges, and splits all pages into a ZIP', async () => {
    const pdfFile = await createSampleFile('pdf'); // 2 pages
    const loaded = await loadPdfForOrganize(pdfFile);
    expect(loaded.originalPageCount).toBe(2);

    // Reorder [2, 1], rotate page 2 by 90°, duplicate page 1
    const pageOps = [
      { uid: 'a', originalPageNumber: 2, rotation: 90 },
      { uid: 'b', originalPageNumber: 1, rotation: 0 },
      { uid: 'c', originalPageNumber: 1, rotation: 180 },
    ];

    const organized = await exportOrganizedPdf(loaded.arrayBuffer, pageOps, {
      fileName: 'intake.pdf',
      scrubMetadata: true,
    });
    expect(organized.pageCount).toBe(3);
    const outPdf = await PDFDocument.load(await organized.blob.arrayBuffer());
    expect(outPdf.getPageCount()).toBe(3);
    expect(outPdf.getPage(0).getRotation().angle).toBe(90);
    expect(outPdf.getPage(2).getRotation().angle).toBe(180);

    // Extract range "1, 3" from organized order
    const extracted = await extractPagesToPdf(loaded.arrayBuffer, pageOps, [1, 3], {
      fileName: 'intake.pdf',
    });
    expect(extracted.pageCount).toBe(2);
    const extPdf = await PDFDocument.load(await extracted.blob.arrayBuffer());
    expect(extPdf.getPageCount()).toBe(2);

    // Split all 3 pages into individual PDFs in a ZIP
    const splitZip = await splitAllPagesToZip(loaded.arrayBuffer, pageOps, {
      fileName: 'intake.pdf',
    });
    expect(splitZip.isZip).toBe(true);
    const zip = await JSZip.loadAsync(await splitZip.blob.arrayBuffer());
    const entries = Object.keys(zip.files).sort();
    expect(entries).toEqual([
      'intake_page_01.pdf',
      'intake_page_02.pdf',
      'intake_page_03.pdf',
    ]);
    const page1Bytes = await zip.file('intake_page_01.pdf').async('arraybuffer');
    const p1Doc = await PDFDocument.load(page1Bytes);
    expect(p1Doc.getPageCount()).toBe(1);
    expect(p1Doc.getPage(0).getRotation().angle).toBe(90);
  });
});

describe('Offline PDF Sign, Stamp, Fill, Watermark & Page Numbers', () => {
  it('embeds PNG signature, text, date, checkmark, diagonal watermark, and page numbers', async () => {
    expect(formatPageNumberLabel(2, 5, 'slash')).toBe('2 / 5');
    expect(formatPageNumberLabel(2, 5, 'page_of')).toBe('Page 2 of 5');

    const pdfFile = await createSampleFile('pdf'); // 2 pages
    const loaded = await loadDocument(pdfFile);

    // 1x1 transparent PNG data URL as minimal valid signature image
    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

    const signed = await exportSignedPdf(
      loaded.arrayBuffer,
      loaded.pdfProxy,
      [
        { id: 's1', pageNumber: 2, kind: 'signature', x: 0.2, y: 0.75, w: 0.25, h: 0.08, dataUrl: tinyPngDataUrl, color: '#1F1E1B' },
        { id: 't1', pageNumber: 2, kind: 'text', x: 0.2, y: 0.65, w: 0.3, h: 0.032, text: 'Approved Locally', color: '#1E3A5F' },
        { id: 'd1', pageNumber: 2, kind: 'date', x: 0.6, y: 0.75, w: 0.18, h: 0.03, text: '2026-12-22', color: '#1F1E1B' },
        { id: 'c1', pageNumber: 1, kind: 'check', x: 0.1, y: 0.2, w: 0.04, h: 0.03, color: '#1F1E1B' },
      ],
      {
        fileName: 'contract.pdf',
        watermark: { enabled: true, text: 'CONFIDENTIAL', opacity: 0.18, color: '#B34836' },
        pageNumbers: { enabled: true, format: 'slash', position: 'bottom-center' },
        flatten: false,
        scrubMetadata: true,
      }
    );

    expect(signed.fileName).toBe('contract_signed.pdf');
    expect(signed.annotationCount).toBe(4);
    expect(signed.watermarkApplied).toBe(true);
    expect(signed.pageNumbersApplied).toBe(true);

    // Verify signed PDF opens cleanly in pdf.js and contains our stamped text, watermark & page numbers!
    const signedFile = new File([signed.blob], signed.fileName, { type: 'application/pdf' });
    const reloaded = await loadDocument(signedFile);
    expect(reloaded.numPages).toBe(2);
    expect(reloaded.previewText).toContain('CONFIDENTIAL');
    expect(reloaded.previewText).toContain('Approved Locally');
    expect(reloaded.previewText).toContain('2026-12-22');
    expect(reloaded.previewText).toContain('1 / 2');
    expect(reloaded.previewText).toContain('2 / 2');
  });
});

describe('View & Rich Text Editor Handler', () => {
  it('sanitizes untrusted HTML by stripping scripts, event handlers, and javascript: links', async () => {
    const { sanitizeRichHtml, markdownToRichHtml } = await import('../src/handlers/richDocHandler.js');
    const dirty =
      '<h1>Report</h1><script>alert(1)</script><p onclick="evil()">Hello <a href="javascript:alert(2)">bad</a> and <a href="https://example.com">safe</a></p><iframe src="https://evil.test"></iframe>';
    const clean = sanitizeRichHtml(dirty);

    expect(clean).toContain('<h1>Report</h1>');
    expect(clean).not.toContain('<script');
    expect(clean).not.toContain('<iframe');
    expect(clean).not.toContain('onclick');
    expect(clean).not.toContain('javascript:');
    expect(clean).toContain('href="https://example.com"');

    const mdHtml = markdownToRichHtml('# Title\n\n**Bold** and *italic*\n\n- Item A\n- Item B');
    expect(mdHtml).toContain('<h1>Title</h1>');
    expect(mdHtml).toContain('<strong>Bold</strong>');
    expect(mdHtml).toContain('<em>italic</em>');
    expect(mdHtml).toContain('<ul>');
    expect(mdHtml).toContain('<li>Item A</li>');
  });

  it('exports edited rich HTML to a valid metadata-free DOCX and reloads its formatting', async () => {
    const { exportRichHtmlToDocx, docxToRichHtml, richHtmlToPlainText } = await import(
      '../src/handlers/richDocHandler.js'
    );
    const html =
      '<h1>Quarterly Summary</h1><p>Status is <strong>Approved</strong> with <em>no blockers</em>.</p><ul><li>First milestone</li><li>Second milestone</li></ul>';
    const exported = await exportRichHtmlToDocx(html, 'summary_notes');
    expect(exported.fileName).toBe('summary_notes.docx');

    const file = new File([exported.blob], exported.fileName, {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
    const reloadedHtml = await docxToRichHtml(file);
    expect(reloadedHtml).toContain('<h1>Quarterly Summary</h1>');
    expect(reloadedHtml).toContain('<strong>Approved</strong>');
    expect(reloadedHtml).toContain('<em>no blockers</em>');
    expect(richHtmlToPlainText(reloadedHtml)).toContain('First milestone');
  });
});
