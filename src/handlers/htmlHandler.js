import { detectPII, formatReplacement } from '../pii/engine.js';

const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);
const SENSITIVE_META_NAMES = new Set([
  'author',
  'creator',
  'publisher',
  'owner',
  'reply-to',
  'contact',
  'copyright',
]);

/**
 * Walk text nodes in an HTML DOM tree, skipping script/style tags.
 */
function collectTextNodes(root) {
  const nodes = [];
  const doc = root.ownerDocument || root;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      let el = parent;
      while (el) {
        if (SKIP_TAGS.has(el.tagName)) return NodeFilter.FILTER_REJECT;
        el = el.parentElement;
      }
      if (!node.nodeValue || !node.nodeValue.trim()) {
        return NodeFilter.FILTER_SKIP;
      }
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let current;
  while ((current = walker.nextNode())) {
    nodes.push(current);
  }
  return nodes;
}

/**
 * Group adjacent text nodes inside the same block element so PII split across
 * inline spans (e.g. <span>john</span>@<span>acme.com</span>) is still detected!
 */
const BLOCK_TAGS = new Set([
  'P', 'DIV', 'LI', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE', 'HEADER', 'FOOTER',
  'MAIN', 'ASIDE', 'DT', 'DD', 'FIGCAPTION', 'CAPTION', 'LABEL', 'BODY',
]);

function findBlockAncestor(node) {
  let el = node.parentElement;
  while (el && !BLOCK_TAGS.has(el.tagName)) {
    el = el.parentElement;
  }
  return el || node.parentElement;
}

function buildHtmlBlocks(htmlString) {
  const parser = new DOMParser();
  const parsed = parser.parseFromString(htmlString, 'text/html');
  const textNodes = collectTextNodes(parsed.body || parsed.documentElement);

  const blockMap = new Map();
  const blocks = [];

  for (const node of textNodes) {
    const ancestor = findBlockAncestor(node);
    let block = blockMap.get(ancestor);
    if (!block) {
      block = { nodes: [], text: '', slices: [] };
      blockMap.set(ancestor, block);
      blocks.push(block);
    }
    const start = block.text.length;
    const val = node.nodeValue;
    block.nodes.push(node);
    block.slices.push({ node, start, end: start + val.length });
    block.text += val;
  }

  // Also capture visible metadata names for audit info
  const metaKeys = [];
  parsed.querySelectorAll('meta[name]').forEach((m) => {
    const name = (m.getAttribute('name') || '').toLowerCase();
    if (SENSITIVE_META_NAMES.has(name) && m.getAttribute('content')) {
      metaKeys.push(`meta:${name}`);
    }
  });

  // Check mailto: and tel: links
  const linkCount = parsed.querySelectorAll('a[href^="mailto:"], a[href^="tel:"]').length;
  if (linkCount > 0) metaKeys.push(`${linkCount} mailto/tel link(s)`);

  return { parsed, blocks, metaKeys };
}

export async function loadHtmlDocument(file) {
  const rawHtml = await file.text();
  const { blocks, metaKeys } = buildHtmlBlocks(rawHtml);
  const previewText = blocks.map((b) => b.text.trim()).filter(Boolean).join('\n\n');

  return {
    type: 'html',
    ext: file.name.toLowerCase().endsWith('.htm') ? 'htm' : 'html',
    fileName: file.name,
    mimeType: 'text/html;charset=utf-8',
    rawHtml,
    previewText,
    metadataKeys: metaKeys,
  };
}

export function scanHtmlDocument(doc, options) {
  // Scan the assembled previewText (matches correspond to blocks)
  const { blocks } = buildHtmlBlocks(doc.rawHtml);
  const allMatches = [];
  let globalOffset = 0;

  blocks.forEach((block, blockIndex) => {
    const trimmed = block.text.trim();
    if (!trimmed) return;
    const blockMatches = detectPII(block.text, options);
    const leadingWs = block.text.length - block.text.trimStart().length;

    for (const m of blockMatches) {
      const previewStart = globalOffset + Math.max(0, m.start - leadingWs);
      const previewEnd = previewStart + (m.end - m.start);
      allMatches.push({
        ...m,
        id: `h_${blockIndex}_${m.start}_${m.end}`,
        blockIndex,
        localStart: m.start,
        localEnd: m.end,
        start: previewStart,
        end: previewEnd,
      });
    }
    globalOffset += trimmed.length + 2; // matches '\n\n' joiner
  });

  return { matches: allMatches };
}

/**
 * Permanently replace matched character ranges across coalesced DOM text nodes,
 * scrub sensitive mailto/tel hrefs, and strip author meta tags + HTML comments.
 */
export async function exportHtmlDocument(doc, matches, options = {}) {
  const style = options.style || 'block';
  const customText = options.customText || '[REDACTED]';
  const scrubMetadata = options.scrubMetadata !== false;

  const { parsed, blocks } = buildHtmlBlocks(doc.rawHtml);
  const activeMatches = matches.filter((m) => m.enabled);

  // Group enabled matches by blockIndex
  const byBlock = new Map();
  for (const m of activeMatches) {
    if (!byBlock.has(m.blockIndex)) byBlock.set(m.blockIndex, []);
    byBlock.get(m.blockIndex).push(m);
  }

  // Apply replacements per block without destroying inline tags
  for (const [blockIndex, blockMatches] of byBlock.entries()) {
    const block = blocks[blockIndex];
    if (!block) continue;

    // Sort descending so edits don't shift earlier offsets
    const sorted = blockMatches.slice().sort((a, b) => b.localStart - a.localStart);

    // Work on mutable copy of each slice's string
    const nodeStrings = block.slices.map((s) => s.node.nodeValue);

    for (const m of sorted) {
      const replacement = formatReplacement(m.text, m.category, style, customText);
      let placedReplacement = false;

      for (let i = 0; i < block.slices.length; i++) {
        const slice = block.slices[i];
        const overlapStart = Math.max(m.localStart, slice.start);
        const overlapEnd = Math.min(m.localEnd, slice.end);
        if (overlapStart >= overlapEnd) continue;

        const relStart = overlapStart - slice.start;
        const relEnd = overlapEnd - slice.start;
        const cur = nodeStrings[i];

        if (!placedReplacement) {
          nodeStrings[i] = cur.slice(0, relStart) + replacement + cur.slice(relEnd);
          placedReplacement = true;
        } else {
          // Delete remaining fragment in subsequent inline spans
          nodeStrings[i] = cur.slice(0, relStart) + cur.slice(relEnd);
        }
      }
    }

    block.slices.forEach((s, i) => {
      s.node.nodeValue = nodeStrings[i];
    });
  }

  // Scrub mailto: and tel: attributes if matching active redacted strings
  const redactedSet = new Set(activeMatches.map((m) => m.text.toLowerCase()));
  parsed.querySelectorAll('a[href]').forEach((a) => {
    const href = a.getAttribute('href') || '';
    const lower = href.toLowerCase();
    if (lower.startsWith('mailto:') || lower.startsWith('tel:')) {
      const target = decodeURIComponent(href.slice(href.indexOf(':') + 1)).toLowerCase();
      const shouldScrub =
        scrubMetadata ||
        Array.from(redactedSet).some((r) => target.includes(r) || r.includes(target));
      if (shouldScrub) {
        a.setAttribute('href', '#redacted');
      }
    }
  });

  // Scrub metadata tags & HTML comments if enabled
  if (scrubMetadata) {
    parsed.querySelectorAll('meta[name]').forEach((m) => {
      const name = (m.getAttribute('name') || '').toLowerCase();
      if (SENSITIVE_META_NAMES.has(name)) {
        m.remove();
      }
    });
    // Remove HTML comments which often contain author notes or internal info
    const commentWalker = parsed.createTreeWalker(parsed, NodeFilter.SHOW_COMMENT);
    const comments = [];
    let c;
    while ((c = commentWalker.nextNode())) comments.push(c);
    comments.forEach((node) => node.parentNode?.removeChild(node));
  }

  // Serialize cleanly preserving doctype if present
  const hasDoctype = /^\s*<!doctype\s/i.test(doc.rawHtml);
  const serialized = (hasDoctype ? '<!DOCTYPE html>\n' : '') + parsed.documentElement.outerHTML;

  // Build updated preview text from redacted DOM
  const previewText = blocks
    .map((b) => b.slices.map((s) => s.node.nodeValue).join('').trim())
    .filter(Boolean)
    .join('\n\n');

  const blob = new Blob([serialized], { type: doc.mimeType });
  const baseName = doc.fileName.replace(/\.[^.]+$/, '');
  const outName = `${baseName}_redacted.${doc.ext}`;

  return {
    blob,
    fileName: outName,
    mimeType: doc.mimeType,
    redactedCount: activeMatches.length,
    metadataScrubbed: scrubMetadata,
    previewText,
    redactedHtml: serialized,
  };
}
