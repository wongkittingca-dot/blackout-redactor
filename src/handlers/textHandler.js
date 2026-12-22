import { detectPII, applyRedactionsToText } from '../pii/engine.js';

/**
 * Handler for plain text, Markdown (.md, .markdown), and .me files.
 */
export async function loadTextDocument(file, ext) {
  const text = await file.text();
  return {
    type: ext === 'md' || ext === 'markdown' ? 'md' : ext === 'me' ? 'me' : 'txt',
    ext,
    fileName: file.name,
    mimeType:
      ext === 'md' || ext === 'markdown'
        ? 'text/markdown;charset=utf-8'
        : 'text/plain;charset=utf-8',
    rawText: text,
    previewText: text,
    metadataKeys: [],
  };
}

export function scanTextDocument(doc, options) {
  const matches = detectPII(doc.rawText, options);
  return {
    matches,
    previewSegments: buildTextPreviewSegments(doc.rawText, matches),
  };
}

export function buildTextPreviewSegments(text, matches) {
  const segments = [];
  let cursor = 0;
  for (const m of matches) {
    if (m.start > cursor) {
      segments.push({ type: 'text', text: text.slice(cursor, m.start) });
    }
    segments.push({ type: 'match', match: m });
    cursor = m.end;
  }
  if (cursor < text.length) {
    segments.push({ type: 'text', text: text.slice(cursor) });
  }
  return segments;
}

export async function exportTextDocument(doc, matches, options = {}) {
  const style = options.style || 'block';
  const customText = options.customText || '[REDACTED]';
  const redacted = applyRedactionsToText(doc.rawText, matches, style, customText);
  const blob = new Blob([redacted], { type: doc.mimeType });
  const baseName = doc.fileName.replace(/\.[^.]+$/, '');
  const outName = `${baseName}_redacted.${doc.ext}`;

  return {
    blob,
    fileName: outName,
    mimeType: doc.mimeType,
    redactedCount: matches.filter((m) => m.enabled).length,
    metadataScrubbed: false,
    previewText: redacted,
  };
}
