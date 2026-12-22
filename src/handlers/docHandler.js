import { detectPII, applyRedactionsToText } from '../pii/engine.js';
import { buildCleanDocxBlob } from './docxHandler.js';

const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;

/**
 * Pure-JS Microsoft Compound File Binary Format (CFBF / OLE2) reader
 * for extracting WordDocument + Table streams from legacy Word 97-2003 (.doc) files.
 */
function parseOle2Streams(buffer) {
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  if (bytes.length < 512) return null;
  for (let i = 0; i < 8; i++) {
    if (bytes[i] !== OLE2_MAGIC[i]) return null;
  }

  const sectorShift = view.getUint16(30, true);
  const miniSectorShift = view.getUint16(32, true);
  const sectorSize = 1 << sectorShift;
  const miniSectorSize = 1 << miniSectorShift;

  const firstDirSector = view.getUint32(48, true);
  const miniStreamCutoff = view.getUint32(56, true);
  const firstMiniFatSector = view.getUint32(60, true);
  const firstDifatSector = view.getUint32(68, true);
  const numDifatSectors = view.getUint32(72, true);

  const sectorOffset = (secId) => (secId + 1) * sectorSize;

  // 1. Collect FAT sector IDs from header DIFAT (109 entries at offset 76) + extra DIFAT sectors
  const fatSectors = [];
  for (let i = 0; i < 109; i++) {
    const sid = view.getUint32(76 + i * 4, true);
    if (sid !== FREESECT && sid !== ENDOFCHAIN) fatSectors.push(sid);
  }
  let difatSec = firstDifatSector;
  for (let d = 0; d < numDifatSectors && difatSec !== ENDOFCHAIN && difatSec !== FREESECT; d++) {
    const off = sectorOffset(difatSec);
    if (off + sectorSize > bytes.length) break;
    const entries = sectorSize / 4 - 1;
    for (let i = 0; i < entries; i++) {
      const sid = view.getUint32(off + i * 4, true);
      if (sid !== FREESECT && sid !== ENDOFCHAIN) fatSectors.push(sid);
    }
    difatSec = view.getUint32(off + entries * 4, true);
  }

  // 2. Build FAT array
  const fat = [];
  for (const fsec of fatSectors) {
    const off = sectorOffset(fsec);
    if (off + sectorSize > bytes.length) continue;
    for (let i = 0; i < sectorSize / 4; i++) {
      fat.push(view.getUint32(off + i * 4, true));
    }
  }

  function readChain(startSec, maxBytes) {
    const chunks = [];
    let total = 0;
    let cur = startSec;
    const seen = new Set();
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < fat.length && !seen.has(cur)) {
      seen.add(cur);
      const off = sectorOffset(cur);
      if (off + sectorSize > bytes.length) break;
      chunks.push(bytes.subarray(off, off + sectorSize));
      total += sectorSize;
      if (maxBytes && total >= maxBytes) break;
      cur = fat[cur];
    }
    const out = new Uint8Array(maxBytes ? Math.min(total, maxBytes) : total);
    let pos = 0;
    for (const c of chunks) {
      const take = Math.min(c.length, out.length - pos);
      out.set(c.subarray(0, take), pos);
      pos += take;
      if (pos >= out.length) break;
    }
    return out;
  }

  // 3. Read Directory entries
  const dirBytes = readChain(firstDirSector);
  const dirView = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
  const entries = [];
  for (let off = 0; off + 128 <= dirBytes.length; off += 128) {
    const nameLen = dirView.getUint16(off + 64, true);
    const objType = dirBytes[off + 66];
    if (objType === 0 || nameLen < 2 || nameLen > 64) continue;
    let name = '';
    for (let i = 0; i < nameLen - 2; i += 2) {
      name += String.fromCharCode(dirView.getUint16(off + i, true));
    }
    const startSec = dirView.getUint32(off + 116, true);
    const size = dirView.getUint32(off + 120, true);
    entries.push({ name, objType, startSec, size });
  }

  const rootEntry = entries.find((e) => e.objType === 5);
  const miniStream = rootEntry ? readChain(rootEntry.startSec, rootEntry.size) : new Uint8Array(0);
  const miniFatBytes =
    firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT
      ? readChain(firstMiniFatSector)
      : new Uint8Array(0);
  const miniFat = [];
  if (miniFatBytes.length >= 4) {
    const mfView = new DataView(miniFatBytes.buffer, miniFatBytes.byteOffset, miniFatBytes.byteLength);
    for (let i = 0; i < miniFatBytes.length / 4; i++) {
      miniFat.push(mfView.getUint32(i * 4, true));
    }
  }

  function readMiniChain(startSec, size) {
    const out = new Uint8Array(size);
    let pos = 0;
    let cur = startSec;
    const seen = new Set();
    while (cur !== ENDOFCHAIN && cur !== FREESECT && cur < miniFat.length && !seen.has(cur) && pos < size) {
      seen.add(cur);
      const off = cur * miniSectorSize;
      if (off >= miniStream.length) break;
      const take = Math.min(miniSectorSize, size - pos, miniStream.length - off);
      out.set(miniStream.subarray(off, off + take), pos);
      pos += take;
      cur = miniFat[cur];
    }
    return out;
  }

  const streams = new Map();
  for (const e of entries) {
    if (e.objType !== 2) continue; // stream object
    const data =
      e.size < miniStreamCutoff && miniStream.length > 0
        ? readMiniChain(e.startSec, e.size)
        : readChain(e.startSec, e.size);
    streams.set(e.name, data);
  }
  return streams;
}

/**
 * Extract clean text from Word 97-2003 FIB + CLX Piece Table.
 */
function extractWordBinaryText(streams) {
  const wordDoc = streams.get('WordDocument');
  if (!wordDoc || wordDoc.length < 512) return null;

  const wView = new DataView(wordDoc.buffer, wordDoc.byteOffset, wordDoc.byteLength);
  const wIdent = wView.getUint16(0, true);
  if (wIdent !== 0xa5ec && wIdent !== 0xa5dc) return null;

  const flags = wView.getUint16(10, true);
  const isEncrypted = (flags & 0x0100) !== 0;
  if (isEncrypted) {
    throw new Error('This legacy .doc file is password-encrypted and cannot be read locally without decryption.');
  }

  const whichTable = (flags & 0x0200) !== 0 ? '1Table' : '0Table';
  const tableStream = streams.get(whichTable);

  // FibRgLw97: ccpText at offset 0x004C (76)
  const ccpText = wView.getUint32(76, true);

  // FibRgFcLcb97: fcClx at offset 0x01A2 (418), lcbClx at offset 0x01A6 (422)
  if (tableStream && wordDoc.length >= 426) {
    const fcClx = wView.getUint32(418, true);
    const lcbClx = wView.getUint32(422, true);

    if (lcbClx > 0 && fcClx + lcbClx <= tableStream.length) {
      const clx = tableStream.subarray(fcClx, fcClx + lcbClx);
      let pos = 0;
      // Skip optional Prc blocks (clxt === 0x01)
      while (pos < clx.length && clx[pos] === 0x01) {
        if (pos + 3 > clx.length) break;
        const cbGrpprl = clx[pos + 1] | (clx[pos + 2] << 8);
        pos += 3 + cbGrpprl;
      }
      // Pcdt block (clxt === 0x02)
      if (pos + 5 <= clx.length && clx[pos] === 0x02) {
        const lcb =
          clx[pos + 1] |
          (clx[pos + 2] << 8) |
          (clx[pos + 3] << 16) |
          (clx[pos + 4] << 24);
        const plcStart = pos + 5;
        if (plcStart + lcb <= clx.length && lcb >= 12) {
          // n pieces: 4*(n+1) bytes of CPs + 8*n bytes of PCDs = lcb => 12*n + 4 = lcb
          const n = Math.floor((lcb - 4) / 12);
          const clxView = new DataView(clx.buffer, clx.byteOffset, clx.byteLength);
          const parts = [];
          const decoder1252 = new TextDecoder('windows-1252');

          for (let i = 0; i < n; i++) {
            const cpStart = clxView.getUint32(plcStart + i * 4, true);
            const cpEnd = clxView.getUint32(plcStart + (i + 1) * 4, true);
            const charCount = cpEnd - cpStart;
            const pcdOff = plcStart + (n + 1) * 4 + i * 8;
            const fcRaw = clxView.getUint32(pcdOff + 2, true);
            const isCompressed = (fcRaw & 0x40000000) !== 0;

            if (isCompressed) {
              const byteOff = (fcRaw & 0x3fffffff) >> 1;
              if (byteOff + charCount <= wordDoc.length) {
                parts.push(decoder1252.decode(wordDoc.subarray(byteOff, byteOff + charCount)));
              }
            } else {
              const byteOff = fcRaw & 0x3fffffff;
              const byteLen = charCount * 2;
              if (byteOff + byteLen <= wordDoc.length) {
                let s = '';
                for (let j = 0; j < byteLen; j += 2) {
                  s += String.fromCharCode(wView.getUint16(byteOff + j, true));
                }
                parts.push(s);
              }
            }
          }

          let full = parts.join('');
          if (ccpText > 0 && full.length > ccpText) {
            full = full.slice(0, ccpText);
          }
          return cleanWordControlChars(full);
        }
      }
    }
  }

  // Fallback for older Word 6/95 or malformed tables: scan printable runs in WordDocument
  const fallback = extractPrintableFallback(wordDoc);
  return fallback;
}

function cleanWordControlChars(raw) {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\x07/g, '\t') // Word table cell delimiter
    .replace(/\x0b/g, '\n') // Vertical tab / line break
    .replace(/\x0c/g, '\n\n') // Page break
    .replace(/\x13[^\x15]*\x14([^\x15]*)\x15/g, '$1') // Word field codes -> display text
    .replace(/[\x00-\x08\x0e-\x1f]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractPrintableFallback(bytes) {
  // Try UTF-16LE runs first, then ASCII/Windows-1252
  const chunks = [];
  let run = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if ((b >= 32 && b <= 126) || b === 9 || b === 10 || b === 13) {
      run += String.fromCharCode(b);
    } else {
      if (run.trim().length >= 6) chunks.push(run.trim());
      run = '';
    }
  }
  if (run.trim().length >= 6) chunks.push(run.trim());
  return chunks.join('\n').replace(/\r\n?/g, '\n').trim();
}

/**
 * Strip RTF control words when a .doc file is actually an RTF document.
 */
function stripRtfToText(rtf) {
  let out = rtf
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\tab/g, '\t')
    .replace(/\\line/g, '\n')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, code) => {
      let n = parseInt(code, 10);
      if (n < 0) n += 65536;
      return String.fromCharCode(n);
    })
    .replace(/\{\\\*[^}]*\}/g, '')
    .replace(/\{\\(?:fonttbl|colortbl|stylesheet|info|pict|header|footer)[^}]*\}/gi, '')
    .replace(/\\[a-zA-Z]+-?\d*\s?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return out;
}

export async function loadDocDocument(file) {
  const arrayBuffer = await file.arrayBuffer();
  const bytes = new Uint8Array(arrayBuffer);

  let text = '';
  let detectedKind = 'OLE2 Binary Word 97-2003 (.doc)';
  const metadataKeys = ['Legacy binary container (exported as clean .docx to eliminate residual binary sectors)'];

  // 1. Check if OLE2 compound binary (.doc)
  const streams = parseOle2Streams(arrayBuffer);
  if (streams) {
    text = extractWordBinaryText(streams) || '';
  } else {
    // 2. Check if RTF or HTML or plain text saved with .doc extension
    const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256)).trimStart();
    if (head.startsWith('{\\rtf')) {
      detectedKind = 'RTF saved as .doc';
      const fullStr = new TextDecoder('windows-1252').decode(bytes);
      text = stripRtfToText(fullStr);
    } else if (/^<(?:!doctype|html|xml|body|p|div)/i.test(head)) {
      detectedKind = 'HTML saved as .doc';
      const fullStr = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
      const parsed = new DOMParser().parseFromString(fullStr, 'text/html');
      text = (parsed.body?.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    } else {
      detectedKind = 'Plain text saved as .doc';
      text = new TextDecoder('utf-8', { fatal: false }).decode(bytes).trim();
    }
  }

  if (!text) {
    throw new Error('Could not extract readable text from this .doc file.');
  }

  return {
    type: 'doc',
    ext: 'doc',
    fileName: file.name,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    rawText: text,
    previewText: text,
    detectedKind,
    metadataKeys,
  };
}

export function scanDocDocument(doc, options) {
  const matches = detectPII(doc.rawText, options);
  return { matches };
}

/**
 * Export legacy .doc securely as a brand-new, zero-metadata .docx (or .txt).
 * Why: Editing binary OLE2 .doc in-place can leave deleted text in slack sectors.
 */
export async function exportDocDocument(doc, matches, options = {}) {
  const style = options.style || 'block';
  const customText = options.customText || '[REDACTED]';
  const redactedText = applyRedactionsToText(doc.rawText, matches, style, customText);
  const paragraphs = redactedText.split(/\n+/);

  const blob = await buildCleanDocxBlob(paragraphs, '');
  const baseName = doc.fileName.replace(/\.[^.]+$/, '');
  const outName = `${baseName}_redacted.docx`;

  return {
    blob,
    fileName: outName,
    mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    redactedCount: matches.filter((m) => m.enabled).length,
    metadataScrubbed: true,
    previewText: redactedText,
    exportNote: 'Converted from legacy .doc to a fresh .docx so no deleted binary sectors remain.',
  };
}
