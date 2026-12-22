import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import { loadTextDocument, scanTextDocument, exportTextDocument } from './textHandler.js';
import { loadHtmlDocument, scanHtmlDocument, exportHtmlDocument } from './htmlHandler.js';
import { loadDocxDocument, scanDocxDocument, exportDocxDocument, buildCleanDocxBlob } from './docxHandler.js';
import { loadDocDocument, scanDocDocument, exportDocDocument } from './docHandler.js';
import { loadPdfDocument, scanPdfDocument, exportPdfDocument, renderPdfPageToCanvas } from './pdfHandler.js';

export const SUPPORTED_EXTENSIONS = ['pdf', 'html', 'htm', 'doc', 'docx', 'md', 'markdown', 'me', 'txt'];

export function getFileExtension(fileName) {
  const parts = (fileName || '').toLowerCase().split('.');
  return parts.length > 1 ? parts.pop() : '';
}

export async function loadDocument(file) {
  const ext = getFileExtension(file.name);
  switch (ext) {
    case 'pdf':
      return loadPdfDocument(file);
    case 'html':
    case 'htm':
      return loadHtmlDocument(file);
    case 'docx':
      return loadDocxDocument(file);
    case 'doc':
      return loadDocDocument(file);
    case 'md':
    case 'markdown':
    case 'me':
    case 'txt':
      return loadTextDocument(file, ext);
    default:
      // Fallback: if MIME starts with text/, treat as txt
      if (file.type && file.type.startsWith('text/')) {
        return loadTextDocument(file, ext || 'txt');
      }
      throw new Error(
        `Unsupported file type ".${ext || 'unknown'}". Supported formats: PDF, HTML, DOC, DOCX, MD, ME, TXT.`
      );
  }
}

export function scanDocument(doc, options) {
  switch (doc.type) {
    case 'pdf':
      return scanPdfDocument(doc, options);
    case 'html':
      return scanHtmlDocument(doc, options);
    case 'docx':
      return scanDocxDocument(doc, options);
    case 'doc':
      return scanDocDocument(doc, options);
    case 'txt':
    case 'md':
    case 'me':
    default:
      return scanTextDocument(doc, options);
  }
}

export async function exportDocument(doc, matches, options, manualBoxes = [], onProgress) {
  switch (doc.type) {
    case 'pdf':
      return exportPdfDocument(doc, matches, options, manualBoxes, onProgress);
    case 'html':
      return exportHtmlDocument(doc, matches, options);
    case 'docx':
      return exportDocxDocument(doc, matches, options);
    case 'doc':
      return exportDocDocument(doc, matches, options);
    case 'txt':
    case 'md':
    case 'me':
    default:
      return exportTextDocument(doc, matches, options);
  }
}

export { renderPdfPageToCanvas };

/**
 * Sample realistic (100% fictional) documents generated entirely in-memory
 * so the user can test PDF, DOCX, HTML, MD/ME, DOC, and TXT redaction instantly on Android.
 */
const SAMPLE_LINES = [
  'CONFIDENTIAL CLIENT INTAKE & BILLING SUMMARY',
  'Date: 2026-11-18',
  'Full Name: Dr. Elena Vasquez',
  'Patient: Marcus Holloway',
  'Email: marcus.holloway@northstar-health.example',
  'Phone: (604) 555-0194 / +1-416-555-0148',
  'Address: 742 Evergreen Terrace, Apt 4B, Vancouver, BC V6B 1A1',
  'Canadian SIN: 046-454-286   |   US SSN: 123-45-6789',
  'Card on File: 4532-0151-1283-0366',
  'Account #: ACCT-9948210   |   Server IP: 192.168.42.18',
  'Notes: Signed by Elena Vasquez on November 18, 2026. Do not distribute externally.',
];

const SAMPLE_PAGE2_LINES = [
  'PAGE 2 — EMERGENCY CONTACT & AUTHORIZATION',
  'Emergency Contact: Priya Nair',
  'Contact Phone: (778) 555-0162',
  'Contact Email: priya.nair@westcoast-mail.example',
  'Backup Address: 1840 Robson Street, Suite 1200, Vancouver, BC V6G 1E4',
  'Authorization Code: Project Atlas   |   Internal Ref: CLINIC-8842',
  'Authorized by Dr. Elena Vasquez on December 1, 2026.',
  'Patient Signature: ___________________________   Date: 2026-12-01',
];

export async function createSampleFile(kind = 'pdf') {
  if (kind === 'pdf') {
    const pdfDoc = await PDFDocument.create();
    pdfDoc.setTitle('Confidential Intake - Marcus Holloway');
    pdfDoc.setAuthor('Dr. Elena Vasquez');
    pdfDoc.setSubject('Patient Billing Record');

    const fontBold = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
    const fontReg = await pdfDoc.embedFont(StandardFonts.Helvetica);

    const drawPageLines = (lines) => {
      const page = pdfDoc.addPage([612, 792]);
      page.drawText(lines[0], {
        x: 50,
        y: 726,
        size: 15,
        font: fontBold,
        color: rgb(0.08, 0.09, 0.11),
      });

      page.drawLine({
        start: { x: 50, y: 716 },
        end: { x: 562, y: 716 },
        thickness: 1,
        color: rgb(0.75, 0.75, 0.72),
      });

      let y = 688;
      for (let i = 1; i < lines.length; i++) {
        page.drawText(lines[i], {
          x: 50,
          y,
          size: 11.5,
          font: fontReg,
          color: rgb(0.12, 0.13, 0.16),
        });
        y -= 30;
      }
    };

    drawPageLines(SAMPLE_LINES);
    drawPageLines(SAMPLE_PAGE2_LINES);

    const bytes = await pdfDoc.save();
    return new File([bytes], 'sample_intake_record.pdf', { type: 'application/pdf' });
  }

  if (kind === 'docx') {
    const blob = await buildCleanDocxBlob(SAMPLE_LINES, 'Client Intake - Marcus Holloway');
    return new File([blob], 'sample_intake_record.docx', {
      type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    });
  }

  if (kind === 'html') {
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="author" content="Dr. Elena Vasquez" />
  <title>Client Intake Record</title>
</head>
<body>
  <!-- Internal note: verify Marcus Holloway identity -->
  <h1>${SAMPLE_LINES[0]}</h1>
  <p><strong>${SAMPLE_LINES[1]}</strong></p>
  <ul>
    <li>${SAMPLE_LINES[2]}</li>
    <li>${SAMPLE_LINES[3]}</li>
    <li>Email: <a href="mailto:marcus.holloway@northstar-health.example">marcus.holloway@northstar-health.example</a></li>
    <li>Phone: <a href="tel:+16045550194">(604) 555-0194</a></li>
    <li>${SAMPLE_LINES[6]}</li>
    <li>${SAMPLE_LINES[7]}</li>
    <li>${SAMPLE_LINES[8]}</li>
    <li>${SAMPLE_LINES[9]}</li>
  </ul>
  <p>${SAMPLE_LINES[10]}</p>
</body>
</html>`;
    return new File([html], 'sample_intake_record.html', { type: 'text/html' });
  }

  const md = `# ${SAMPLE_LINES[0]}\n\n${SAMPLE_LINES.slice(1)
    .map((l) => `- ${l}`)
    .join('\n')}\n`;
  return new File([md], 'sample_intake_record.md', { type: 'text/markdown' });
}
