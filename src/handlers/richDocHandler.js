import JSZip from 'jszip';
import { loadPdfDocument } from './pdfHandler.js';
import { loadDocDocument } from './docHandler.js';

const ALLOWED_TAGS = new Set([
  'P', 'BR', 'DIV', 'SPAN',
  'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'STRONG', 'B', 'EM', 'I', 'U', 'S', 'DEL', 'SUB', 'SUP',
  'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'HR',
  'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A',
]);

const DROP_SUBTREE_TAGS = new Set([
  'SCRIPT', 'STYLE', 'IFRAME', 'OBJECT', 'EMBED', 'APPLET',
  'LINK', 'META', 'TITLE', 'HEAD', 'FORM', 'INPUT', 'BUTTON',
  'TEXTAREA', 'SELECT', 'SVG', 'MATH', 'TEMPLATE', 'NOSCRIPT',
]);

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Strictly sanitize HTML so viewing or editing untrusted HTML documents
 * cannot execute scripts, load remote resources, or inject unsafe attributes.
 */
export function sanitizeRichHtml(rawHtml) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${String(rawHtml || '')}</div>`, 'text/html');
  const root = doc.body.firstElementChild || doc.body;

  function cleanNode(node) {
    if (node.nodeType === 3) {
      return document.createTextNode(node.nodeValue || '');
    }
    if (node.nodeType !== 1) return null;

    const tag = node.tagName.toUpperCase();
    if (DROP_SUBTREE_TAGS.has(tag)) return null;

    if (!ALLOWED_TAGS.has(tag)) {
      const frag = document.createDocumentFragment();
      for (const child of Array.from(node.childNodes)) {
        const cleaned = cleanNode(child);
        if (cleaned) frag.appendChild(cleaned);
      }
      return frag;
    }

    const out = document.createElement(tag.toLowerCase());

    // Preserve only safe alignment style
    const align = node.style?.textAlign;
    if (align && ['left', 'center', 'right', 'justify'].includes(align)) {
      out.style.textAlign = align;
    }

    // Preserve safe http/https/mailto links only
    if (tag === 'A') {
      const href = (node.getAttribute('href') || '').trim();
      if (/^(https?:|mailto:)/i.test(href)) {
        out.setAttribute('href', href);
        out.setAttribute('rel', 'noopener noreferrer');
        out.setAttribute('target', '_blank');
      }
    }

    if (tag === 'TD' || tag === 'TH') {
      const cs = parseInt(node.getAttribute('colspan') || '', 10);
      const rs = parseInt(node.getAttribute('rowspan') || '', 10);
      if (cs > 1 && cs <= 20) out.setAttribute('colspan', String(cs));
      if (rs > 1 && rs <= 50) out.setAttribute('rowspan', String(rs));
    }

    for (const child of Array.from(node.childNodes)) {
      const cleaned = cleanNode(child);
      if (cleaned) out.appendChild(cleaned);
    }
    return out;
  }

  const container = document.createElement('div');
  for (const child of Array.from(root.childNodes)) {
    const cleaned = cleanNode(child);
    if (cleaned) container.appendChild(cleaned);
  }
  const html = container.innerHTML.trim();
  return html || '<p><br></p>';
}

/**
 * Convert plain text lines into clean HTML paragraphs.
 */
export function plainTextToRichHtml(text) {
  const normalized = String(text || '').replace(/\r\n?/g, '\n').trim();
  if (!normalized) return '<p><br></p>';
  const blocks = normalized.split(/\n{2,}/);
  return blocks
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('\n');
}

/**
 * Lightweight offline Markdown -> sanitized HTML renderer.
 */
export function markdownToRichHtml(md) {
  const lines = String(md || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let inList = null; // 'ul' | 'ol'
  let inCode = false;
  let codeBuf = [];

  const closeList = () => {
    if (inList) {
      out.push(`</${inList}>`);
      inList = null;
    }
  };

  const inlineFmt = (s) => {
    let h = escapeHtml(s);
    h = h.replace(/`([^`]+)`/g, '<code>$1</code>');
    h = h.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    h = h.replace(/__([^_]+)__/g, '<strong>$1</strong>');
    h = h.replace(/(?<!\*)\*([^*]+)\*(?!\*)/g, '<em>$1</em>');
    h = h.replace(/~~([^~]+)~~/g, '<s>$1</s>');
    return h;
  };

  for (const rawLine of lines) {
    if (/^```/.test(rawLine.trim())) {
      if (inCode) {
        out.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
        codeBuf = [];
        inCode = false;
      } else {
        closeList();
        inCode = true;
      }
      continue;
    }
    if (inCode) {
      codeBuf.push(rawLine);
      continue;
    }

    const line = rawLine.trim();
    if (!line) {
      closeList();
      continue;
    }

    if (/^([-*_]){3,}$/.test(line)) {
      closeList();
      out.push('<hr>');
      continue;
    }

    const heading = /^(#{1,4})\s+(.+)$/.exec(line);
    if (heading) {
      closeList();
      const lvl = heading[1].length;
      out.push(`<h${lvl}>${inlineFmt(heading[2])}</h${lvl}>`);
      continue;
    }

    const bq = /^>\s?(.*)$/.exec(line);
    if (bq) {
      closeList();
      out.push(`<blockquote>${inlineFmt(bq[1])}</blockquote>`);
      continue;
    }

    const ul = /^[-*+]\s+(.+)$/.exec(line);
    if (ul) {
      if (inList !== 'ul') {
        closeList();
        inList = 'ul';
        out.push('<ul>');
      }
      out.push(`<li>${inlineFmt(ul[1])}</li>`);
      continue;
    }

    const ol = /^\d+[.)]\s+(.+)$/.exec(line);
    if (ol) {
      if (inList !== 'ol') {
        closeList();
        inList = 'ol';
        out.push('<ol>');
      }
      out.push(`<li>${inlineFmt(ol[1])}</li>`);
      continue;
    }

    closeList();
    out.push(`<p>${inlineFmt(line)}</p>`);
  }
  closeList();
  if (inCode && codeBuf.length) {
    out.push(`<pre><code>${escapeHtml(codeBuf.join('\n'))}</code></pre>`);
  }
  return sanitizeRichHtml(out.join('\n'));
}

function getChildByLocalName(parent, localName) {
  for (const child of Array.from(parent.childNodes || [])) {
    if (child.nodeType === 1 && (child.localName === localName || child.nodeName.endsWith(`:${localName}`))) {
      return child;
    }
  }
  return null;
}

function getChildrenByLocalName(parent, localName) {
  const res = [];
  for (const child of Array.from(parent.childNodes || [])) {
    if (child.nodeType === 1 && (child.localName === localName || child.nodeName.endsWith(`:${localName}`))) {
      res.push(child);
    }
  }
  return res;
}

function getAttr(el, name) {
  if (!el) return '';
  return el.getAttribute(`w:${name}`) || el.getAttribute(name) || '';
}

function renderDocxParagraph(pEl) {
  const pPr = getChildByLocalName(pEl, 'pPr');
  const pStyle = pPr ? getAttr(getChildByLocalName(pPr, 'pStyle'), 'val') : '';
  const jc = pPr ? getAttr(getChildByLocalName(pPr, 'jc'), 'val') : '';
  const numPr = pPr ? getChildByLocalName(pPr, 'numPr') : null;

  let inner = '';
  for (const child of Array.from(pEl.childNodes || [])) {
    if (child.nodeType !== 1) continue;
    const lname = child.localName || child.nodeName.split(':').pop();

    const processRun = (rEl) => {
      const rPr = getChildByLocalName(rEl, 'rPr');
      let txt = '';
      for (const rc of Array.from(rEl.childNodes || [])) {
        if (rc.nodeType !== 1) continue;
        const rl = rc.localName || rc.nodeName.split(':').pop();
        if (rl === 't') txt += escapeHtml(rc.textContent || '');
        else if (rl === 'tab') txt += '&emsp;';
        else if (rl === 'br' || rl === 'cr') txt += '<br>';
      }
      if (!txt) return '';
      if (rPr) {
        const isOff = (el) => el && getAttr(el, 'val') === '0' || getAttr(el, 'val') === 'false';
        const b = getChildByLocalName(rPr, 'b');
        const i = getChildByLocalName(rPr, 'i');
        const u = getChildByLocalName(rPr, 'u');
        const s = getChildByLocalName(rPr, 'strike');
        if (b && !isOff(b)) txt = `<strong>${txt}</strong>`;
        if (i && !isOff(i)) txt = `<em>${txt}</em>`;
        if (u && getAttr(u, 'val') !== 'none') txt = `<u>${txt}</u>`;
        if (s && !isOff(s)) txt = `<s>${txt}</s>`;
      }
      return txt;
    };

    if (lname === 'r') {
      inner += processRun(child);
    } else if (lname === 'hyperlink') {
      let linkInner = '';
      for (const hr of getChildrenByLocalName(child, 'r')) {
        linkInner += processRun(hr);
      }
      inner += linkInner;
    }
  }

  const alignStyle =
    jc === 'center'
      ? ' style="text-align:center"'
      : jc === 'right'
        ? ' style="text-align:right"'
        : jc === 'both'
          ? ' style="text-align:justify"'
          : '';

  if (numPr) {
    return { isList: true, html: `<li${alignStyle}>${inner || '<br>'}</li>` };
  }

  let tag = 'p';
  if (/heading\s*1|^title$/i.test(pStyle)) tag = 'h1';
  else if (/heading\s*2|^subtitle$/i.test(pStyle)) tag = 'h2';
  else if (/heading\s*[3-6]/i.test(pStyle)) tag = 'h3';

  return { isList: false, html: `<${tag}${alignStyle}>${inner || '<br>'}</${tag}>` };
}

/**
 * Parse a .docx file into rich structured HTML (headings, bold, italic, underline, lists, tables).
 */
export async function docxToRichHtml(file) {
  const arrayBuffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(arrayBuffer);
  const docEntry = zip.file('word/document.xml');
  if (!docEntry) {
    throw new Error('Could not find word/document.xml inside this DOCX file.');
  }
  const xmlStr = await docEntry.async('string');
  const parser = new DOMParser();
  const xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
  const body =
    getChildByLocalName(xmlDoc.documentElement, 'body') ||
    xmlDoc.getElementsByTagName('w:body')[0] ||
    xmlDoc.documentElement;

  const out = [];
  let inList = false;

  const flushList = () => {
    if (inList) {
      out.push('</ul>');
      inList = false;
    }
  };

  for (const child of Array.from(body.childNodes || [])) {
    if (child.nodeType !== 1) continue;
    const lname = child.localName || child.nodeName.split(':').pop();

    if (lname === 'p') {
      const rendered = renderDocxParagraph(child);
      if (rendered.isList) {
        if (!inList) {
          out.push('<ul>');
          inList = true;
        }
        out.push(rendered.html);
      } else {
        flushList();
        out.push(rendered.html);
      }
    } else if (lname === 'tbl') {
      flushList();
      const rows = getChildrenByLocalName(child, 'tr');
      const tableRows = rows.map((tr, rIdx) => {
        const cells = getChildrenByLocalName(tr, 'tc');
        const cellTag = rIdx === 0 ? 'th' : 'td';
        const tds = cells.map((tc) => {
          const ps = getChildrenByLocalName(tc, 'p')
            .map((p) => renderDocxParagraph(p).html)
            .join('');
          return `<${cellTag}>${ps || '<br>'}</${cellTag}>`;
        });
        return `<tr>${tds.join('')}</tr>`;
      });
      if (tableRows.length > 0) {
        out.push(`<table><tbody>${tableRows.join('')}</tbody></table>`);
      }
    }
  }
  flushList();

  return sanitizeRichHtml(out.join('\n'));
}

/**
 * Load any supported document into the View & Edit tab without triggering PII scan.
 */
export async function loadViewableDocument(file) {
  const name = file.name || 'document.txt';
  const ext = name.toLowerCase().split('.').pop();

  if (ext === 'pdf' || file.type === 'application/pdf') {
    const pdfDoc = await loadPdfDocument(file);
    return {
      kind: 'pdf',
      ext: 'pdf',
      fileName: name,
      fileSize: file.size || pdfDoc.arrayBuffer.byteLength,
      pdfDoc,
      html: '',
      plainText: pdfDoc.fullText || '',
      originalFile: file,
    };
  }

  let html = '';
  if (ext === 'docx') {
    html = await docxToRichHtml(file);
  } else if (ext === 'doc') {
    const loaded = await loadDocDocument(file);
    html = plainTextToRichHtml(loaded.previewText || loaded.rawText || '');
  } else if (ext === 'html' || ext === 'htm') {
    const raw = await file.text();
    const parser = new DOMParser();
    const parsed = parser.parseFromString(raw, 'text/html');
    html = sanitizeRichHtml(parsed.body ? parsed.body.innerHTML : raw);
  } else if (ext === 'md' || ext === 'markdown') {
    const raw = await file.text();
    html = markdownToRichHtml(raw);
  } else {
    const raw = await file.text();
    html = plainTextToRichHtml(raw);
  }

  return {
    kind: 'rich',
    ext: ext || 'txt',
    fileName: name,
    fileSize: file.size || html.length,
    pdfDoc: null,
    html,
    plainText: richHtmlToPlainText(html),
    originalFile: file,
  };
}

/**
 * Extract clean readable plain text from rich HTML.
 */
export function richHtmlToPlainText(html) {
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${String(html || '')}</div>`, 'text/html');
  const root = doc.body.firstElementChild || doc.body;
  const lines = [];

  const walk = (node) => {
    if (node.nodeType === 3) return node.nodeValue || '';
    if (node.nodeType !== 1) return '';
    const tag = node.tagName.toUpperCase();
    if (tag === 'BR') return '\n';
    const content = Array.from(node.childNodes).map(walk).join('');
    if (['P', 'DIV', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'BLOCKQUOTE', 'PRE', 'TR'].includes(tag)) {
      lines.push(content.replace(/\s+\n/g, '\n').trim());
      return '';
    }
    if (tag === 'LI') {
      lines.push(`• ${content.trim()}`);
      return '';
    }
    if (tag === 'TD' || tag === 'TH') {
      return `${content.trim()}\t`;
    }
    return content;
  };

  const leftover = walk(root).trim();
  if (leftover) lines.push(leftover);
  return lines.filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== '')).join('\n\n').trim();
}

/**
 * Convert rich HTML from the editor into a clean, metadata-free OOXML .docx Blob.
 */
export async function exportRichHtmlToDocx(rawHtml, baseName = 'document') {
  const safeHtml = sanitizeRichHtml(rawHtml);
  const parser = new DOMParser();
  const doc = parser.parseFromString(`<div>${safeHtml}</div>`, 'text/html');
  const root = doc.body.firstElementChild || doc.body;

  const paragraphsXml = [];

  function collectRuns(node, fmt = { b: false, i: false, u: false, s: false }) {
    const runs = [];
    for (const child of Array.from(node.childNodes)) {
      if (child.nodeType === 3) {
        const val = child.nodeValue || '';
        if (!val) continue;
        const rPrParts = [];
        if (fmt.b) rPrParts.push('<w:b/>');
        if (fmt.i) rPrParts.push('<w:i/>');
        if (fmt.u) rPrParts.push('<w:u w:val="single"/>');
        if (fmt.s) rPrParts.push('<w:strike/>');
        const rPr = rPrParts.length ? `<w:rPr>${rPrParts.join('')}</w:rPr>` : '';
        runs.push(`<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(val)}</w:t></w:r>`);
      } else if (child.nodeType === 1) {
        const tag = child.tagName.toUpperCase();
        if (tag === 'BR') {
          runs.push('<w:r><w:br/></w:r>');
        } else {
          const nextFmt = {
            b: fmt.b || tag === 'STRONG' || tag === 'B',
            i: fmt.i || tag === 'EM' || tag === 'I',
            u: fmt.u || tag === 'U',
            s: fmt.s || tag === 'S' || tag === 'DEL',
          };
          runs.push(...collectRuns(child, nextFmt));
        }
      }
    }
    return runs;
  }

  function makeParagraphXml(el, styleId = '', prefixText = '') {
    const pPrParts = [];
    if (styleId) pPrParts.push(`<w:pStyle w:val="${styleId}"/>`);
    const align = el.style?.textAlign;
    if (align === 'center') pPrParts.push('<w:jc w:val="center"/>');
    else if (align === 'right') pPrParts.push('<w:jc w:val="right"/>');
    else if (align === 'justify') pPrParts.push('<w:jc w:val="both"/>');

    const pPr = pPrParts.length ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';
    const runs = [];
    if (prefixText) {
      runs.push(`<w:r><w:t xml:space="preserve">${escapeXml(prefixText)}</w:t></w:r>`);
    }
    runs.push(...collectRuns(el));
    return `<w:p>${pPr}${runs.join('')}</w:p>`;
  }

  function walkBlocks(container) {
    for (const child of Array.from(container.childNodes)) {
      if (child.nodeType === 3) {
        const txt = (child.nodeValue || '').trim();
        if (txt) {
          paragraphsXml.push(`<w:p><w:r><w:t xml:space="preserve">${escapeXml(txt)}</w:t></w:r></w:p>`);
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      const tag = child.tagName.toUpperCase();

      if (tag === 'H1') {
        paragraphsXml.push(makeParagraphXml(child, 'Heading1'));
      } else if (tag === 'H2') {
        paragraphsXml.push(makeParagraphXml(child, 'Heading2'));
      } else if (tag === 'H3' || tag === 'H4') {
        paragraphsXml.push(makeParagraphXml(child, 'Heading3'));
      } else if (tag === 'UL') {
        for (const li of Array.from(child.children)) {
          if (li.tagName.toUpperCase() === 'LI') {
            paragraphsXml.push(makeParagraphXml(li, '', '• '));
          }
        }
      } else if (tag === 'OL') {
        let idx = 1;
        for (const li of Array.from(child.children)) {
          if (li.tagName.toUpperCase() === 'LI') {
            paragraphsXml.push(makeParagraphXml(li, '', `${idx}. `));
            idx++;
          }
        }
      } else if (tag === 'TABLE') {
        const rows = Array.from(child.querySelectorAll('tr'));
        const rowXml = rows.map((tr) => {
          const cells = Array.from(tr.children).map((cell) => {
            const pXml = makeParagraphXml(cell);
            return `<w:tc><w:tcPr><w:tcBorders><w:top w:val="single" w:sz="4" w:color="CCCCCC"/><w:bottom w:val="single" w:sz="4" w:color="CCCCCC"/><w:left w:val="single" w:sz="4" w:color="CCCCCC"/><w:right w:val="single" w:sz="4" w:color="CCCCCC"/></w:tcBorders></w:tcPr>${pXml}</w:tc>`;
          });
          return `<w:tr>${cells.join('')}</w:tr>`;
        });
        if (rowXml.length) {
          paragraphsXml.push(`<w:tbl>${rowXml.join('')}</w:tbl>`);
        }
      } else if (tag === 'HR') {
        paragraphsXml.push('<w:p><w:pPr><w:pBdr><w:bottom w:val="single" w:sz="6" w:color="BBBBBB"/></w:pBdr></w:pPr></w:p>');
      } else if (tag === 'DIV' && Array.from(child.children).some((c) => ['P', 'DIV', 'H1', 'H2', 'H3', 'UL', 'OL', 'TABLE'].includes(c.tagName.toUpperCase()))) {
        walkBlocks(child);
      } else {
        paragraphsXml.push(makeParagraphXml(child));
      }
    }
  }

  walkBlocks(root);
  if (paragraphsXml.length === 0) {
    paragraphsXml.push('<w:p/>');
  }

  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  <Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/>
</Types>`
  );
  zip.file(
    '_rels/.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/>
</Relationships>`
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`
  );
  zip.file(
    'word/styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:pPr><w:spacing w:before="240" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="36"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:pPr><w:spacing w:before="200" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="28"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:pPr><w:spacing w:before="160" w:after="60"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="24"/></w:rPr>
  </w:style>
</w:styles>`
  );
  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title></dc:title>
  <dc:creator></dc:creator>
</cp:coreProperties>`
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${paragraphsXml.join('\n    ')}
    <w:sectPr/>
  </w:body>
</w:document>`
  );

  const blob = await zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  });
  const stem = String(baseName || 'document').replace(/\.[^.]+$/, '');
  return { blob, fileName: `${stem}.docx` };
}

/**
 * Wrap edited rich HTML into a clean standalone printable HTML document.
 */
export function exportRichHtmlToStandalone(rawHtml, title = 'Document') {
  const safeHtml = sanitizeRichHtml(rawHtml);
  const fullHtml = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { max-width: 780px; margin: 40px auto; padding: 0 24px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; line-height: 1.68; color: #1a1a1a; }
    h1, h2, h3 { line-height: 1.25; margin-top: 1.4em; }
    table { border-collapse: collapse; width: 100%; margin: 16px 0; }
    th, td { border: 1px solid #ccc; padding: 8px 10px; text-align: left; }
    th { background: #f4f4f4; }
    blockquote { border-left: 3px solid #999; margin: 12px 0; padding: 4px 14px; color: #444; }
    pre, code { background: #f3f3f3; padding: 2px 5px; border-radius: 3px; }
    pre { padding: 12px; overflow-x: auto; }
  </style>
</head>
<body>
${safeHtml}
</body>
</html>`;
  const stem = String(title || 'document').replace(/\.[^.]+$/, '');
  return {
    blob: new Blob([fullHtml], { type: 'text/html;charset=utf-8' }),
    fileName: `${stem}.html`,
  };
}
