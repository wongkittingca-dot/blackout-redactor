import JSZip from 'jszip';
import { detectPII, formatReplacement } from '../pii/engine.js';

const W_NS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const WORD_TEXT_PART_REGEX = /^word\/(?:document|header\d+|footer\d+|footnotes|endnotes|comments)\.xml$/i;

/**
 * Helper: get all elements with localName inside an XML DOM.
 */
function getElementsByLocalName(root, localName) {
  const byNs = root.getElementsByTagNameNS(W_NS, localName);
  if (byNs && byNs.length > 0) return Array.from(byNs);
  const byTag = root.getElementsByTagName(`w:${localName}`);
  return Array.from(byTag);
}

/**
 * Extract paragraphs from a WordprocessingML XML document.
 * Each paragraph coalesces all <w:t> runs so PII split across runs is still matched!
 */
function extractXmlParagraphs(xmlDoc, partName) {
  const pNodes = getElementsByLocalName(xmlDoc, 'p');
  const paragraphs = [];

  for (let pIdx = 0; pIdx < pNodes.length; pIdx++) {
    const pNode = pNodes[pIdx];
    const tNodes = getElementsByLocalName(pNode, 't');
    if (tNodes.length === 0) continue;

    let text = '';
    const runs = [];
    for (const tNode of tNodes) {
      const val = tNode.textContent || '';
      const start = text.length;
      runs.push({ node: tNode, start, end: start + val.length });
      text += val;
    }

    if (text.trim().length === 0) continue;
    paragraphs.push({
      partName,
      pIdx,
      text,
      runs,
    });
  }

  return paragraphs;
}

function findXmlElementsByName(xmlDoc, targetLocalName) {
  const lower = targetLocalName.toLowerCase();
  const suffix = `:${lower}`;
  const all = xmlDoc.getElementsByTagName('*');
  const matched = [];
  for (let i = 0; i < all.length; i++) {
    const el = all[i];
    const local = (el.localName || '').toLowerCase();
    const tag = (el.tagName || '').toLowerCase();
    if (local === lower || tag === lower || tag.endsWith(suffix)) {
      matched.push(el);
    }
  }
  return matched;
}

/**
 * Inspect docProps/core.xml and docProps/app.xml for metadata keys present.
 */
async function inspectDocxMetadata(zip) {
  const keys = [];
  const coreFile = zip.file('docProps/core.xml');
  if (coreFile) {
    const xmlStr = await coreFile.async('string');
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlStr, 'application/xml');
    const tags = ['creator', 'lastModifiedBy', 'title', 'subject', 'description', 'keywords'];
    for (const t of tags) {
      const nodes = findXmlElementsByName(doc, t);
      if (nodes.length > 0 && nodes[0].textContent?.trim()) {
        keys.push(`${t}: ${nodes[0].textContent.trim().slice(0, 32)}`);
      }
    }
  }
  const appFile = zip.file('docProps/app.xml');
  if (appFile) {
    const xmlStr = await appFile.async('string');
    const parser = new DOMParser();
    const doc = parser.parseFromString(xmlStr, 'application/xml');
    for (const t of ['Company', 'Manager']) {
      const nodes = findXmlElementsByName(doc, t);
      if (nodes.length > 0 && nodes[0].textContent?.trim()) {
        keys.push(`${t}: ${nodes[0].textContent.trim().slice(0, 32)}`);
      }
    }
  }
  return keys;
}

/**
 * Scrub author, creator, company, comments metadata from a DOCX zip archive.
 */
async function scrubDocxMetadata(zip) {
  const serializer = new XMLSerializer();
  const parser = new DOMParser();

  const coreFile = zip.file('docProps/core.xml');
  if (coreFile) {
    const xmlStr = await coreFile.async('string');
    const doc = parser.parseFromString(xmlStr, 'application/xml');
    const tags = ['creator', 'lastModifiedBy', 'title', 'subject', 'description', 'keywords', 'category'];
    for (const t of tags) {
      const nodes = findXmlElementsByName(doc, t);
      for (const n of nodes) {
        n.textContent = '';
      }
    }
    zip.file('docProps/core.xml', serializer.serializeToString(doc));
  }

  const appFile = zip.file('docProps/app.xml');
  if (appFile) {
    const xmlStr = await appFile.async('string');
    const doc = parser.parseFromString(xmlStr, 'application/xml');
    for (const t of ['Company', 'Manager', 'HyperlinkBase']) {
      const nodes = findXmlElementsByName(doc, t);
      for (const n of nodes) {
        n.textContent = '';
      }
    }
    zip.file('docProps/app.xml', serializer.serializeToString(doc));
  }
}

export async function loadDocxDocument(file) {
  const arrayBuffer = await file.arrayBuffer();
  const zip = await JSZip.loadAsync(arrayBuffer);

  const partNames = Object.keys(zip.files)
    .filter((name) => WORD_TEXT_PART_REGEX.test(name))
    .sort((a, b) => {
      if (a === 'word/document.xml') return -1;
      if (b === 'word/document.xml') return 1;
      return a.localeCompare(b);
    });

  if (partNames.length === 0) {
    throw new Error('This file does not appear to be a valid Word (.docx) document.');
  }

  const parser = new DOMParser();
  const paragraphs = [];

  for (const partName of partNames) {
    const xmlStr = await zip.file(partName).async('string');
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
    const partParas = extractXmlParagraphs(xmlDoc, partName);
    paragraphs.push(...partParas);
  }

  const metadataKeys = await inspectDocxMetadata(zip);
  const previewText = paragraphs.map((p) => p.text).join('\n\n');

  return {
    type: 'docx',
    ext: 'docx',
    fileName: file.name,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    arrayBuffer,
    partNames,
    paragraphs: paragraphs.map((p) => ({ partName: p.partName, pIdx: p.pIdx, text: p.text })),
    previewText,
    metadataKeys,
  };
}

export function scanDocxDocument(doc, options) {
  const allMatches = [];
  let globalOffset = 0;

  doc.paragraphs.forEach((para, paraIndex) => {
    const localMatches = detectPII(para.text, options);
    for (const m of localMatches) {
      allMatches.push({
        ...m,
        id: `d_${paraIndex}_${m.start}_${m.end}`,
        paraIndex,
        partName: para.partName,
        pIdx: para.pIdx,
        localStart: m.start,
        localEnd: m.end,
        start: globalOffset + m.start,
        end: globalOffset + m.end,
      });
    }
    globalOffset += para.text.length + 2; // matches '\n\n' joiner
  });

  return { matches: allMatches };
}

/**
 * Permanently rewrite coalesced <w:t> XML runs in the DOCX archive and scrub metadata.
 */
export async function exportDocxDocument(doc, matches, options = {}) {
  const style = options.style || 'block';
  const customText = options.customText || '[REDACTED]';
  const scrubMetadata = options.scrubMetadata !== false;

  const zip = await JSZip.loadAsync(doc.arrayBuffer);
  const parser = new DOMParser();
  const serializer = new XMLSerializer();

  const activeMatches = matches.filter((m) => m.enabled);

  // Group enabled matches by partName -> pIdx
  const byPart = new Map();
  for (const m of activeMatches) {
    if (!byPart.has(m.partName)) byPart.set(m.partName, new Map());
    const partMap = byPart.get(m.partName);
    if (!partMap.has(m.pIdx)) partMap.set(m.pIdx, []);
    partMap.get(m.pIdx).push(m);
  }

  const redactedPreviewParas = [];

  for (const partName of doc.partNames) {
    const xmlStr = await zip.file(partName).async('string');
    const xmlDoc = parser.parseFromString(xmlStr, 'application/xml');
    const partParas = extractXmlParagraphs(xmlDoc, partName);
    const partMap = byPart.get(partName);

    let partModified = false;

    for (const para of partParas) {
      const pMatches = partMap?.get(para.pIdx);
      if (!pMatches || pMatches.length === 0) {
        redactedPreviewParas.push(para.text);
        continue;
      }

      partModified = true;
      const runStrings = para.runs.map((r) => r.node.textContent || '');
      const sorted = pMatches.slice().sort((a, b) => b.localStart - a.localStart);

      for (const m of sorted) {
        const replacement = formatReplacement(m.text, m.category, style, customText);
        let placed = false;

        for (let i = 0; i < para.runs.length; i++) {
          const run = para.runs[i];
          const overlapStart = Math.max(m.localStart, run.start);
          const overlapEnd = Math.min(m.localEnd, run.end);
          if (overlapStart >= overlapEnd) continue;

          const relStart = overlapStart - run.start;
          const relEnd = overlapEnd - run.start;
          const cur = runStrings[i];

          if (!placed) {
            runStrings[i] = cur.slice(0, relStart) + replacement + cur.slice(relEnd);
            placed = true;
          } else {
            runStrings[i] = cur.slice(0, relStart) + cur.slice(relEnd);
          }
        }
      }

      para.runs.forEach((r, i) => {
        r.node.textContent = runStrings[i];
        if (/^\s|\s$/.test(runStrings[i])) {
          r.node.setAttributeNS(XML_NS, 'xml:space', 'preserve');
        }
      });

      redactedPreviewParas.push(runStrings.join(''));
    }

    if (partModified) {
      zip.file(partName, serializer.serializeToString(xmlDoc));
    }
  }

  // Also scrub mailto: / tel: hyperlink targets in word/_rels/*.rels
  const relFiles = Object.keys(zip.files).filter((n) => /^word\/_rels\/.*\.rels$/i.test(n));
  const redactedValues = activeMatches.map((m) => m.text.toLowerCase());
  for (const relName of relFiles) {
    const relXml = await zip.file(relName).async('string');
    const relDoc = parser.parseFromString(relXml, 'application/xml');
    let relChanged = false;
    const relNodes = relDoc.getElementsByTagName('Relationship');
    for (const rel of Array.from(relNodes)) {
      const target = rel.getAttribute('Target') || '';
      const lower = target.toLowerCase();
      if (lower.startsWith('mailto:') || lower.startsWith('tel:')) {
        if (scrubMetadata || redactedValues.some((v) => lower.includes(v))) {
          rel.setAttribute('Target', 'https://redacted.invalid');
          relChanged = true;
        }
      }
    }
    if (relChanged) {
      zip.file(relName, serializer.serializeToString(relDoc));
    }
  }

  if (scrubMetadata) {
    await scrubDocxMetadata(zip);
  }

  const blob = await zip.generateAsync({
    type: 'blob',
    mimeType: doc.mimeType,
    compression: 'DEFLATE',
  });

  const baseName = doc.fileName.replace(/\.[^.]+$/, '');
  const outName = `${baseName}_redacted.docx`;

  return {
    blob,
    fileName: outName,
    mimeType: doc.mimeType,
    redactedCount: activeMatches.length,
    metadataScrubbed: scrubMetadata,
    previewText: redactedPreviewParas.join('\n\n'),
  };
}

/**
 * Build a brand-new, clean DOCX Blob from plain paragraphs (used for legacy .doc
 * safe export and sample document generation).
 */
export async function buildCleanDocxBlob(paragraphs, title = '') {
  const zip = new JSZip();

  const escapeXml = (str) =>
    str
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');

  const bodyXml = paragraphs
    .map((line) => {
      const safe = escapeXml(line);
      return `<w:p><w:r><w:t xml:space="preserve">${safe}</w:t></w:r></w:p>`;
    })
    .join('');

  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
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
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>`
  );

  zip.file(
    'docProps/core.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <dc:title>${escapeXml(title)}</dc:title>
  <dc:creator></dc:creator>
</cp:coreProperties>`
  );

  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${bodyXml}<w:sectPr/></w:body>
</w:document>`
  );

  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    compression: 'DEFLATE',
  });
}
