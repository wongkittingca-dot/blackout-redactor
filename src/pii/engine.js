/**
 * Local PII Detection & Redaction Engine
 * Runs 100% client-side with zero external API calls.
 */

export const PII_CATEGORIES = [
  { id: 'email', label: 'Emails', tag: 'EMAIL', color: '#B34836', enabled: true },
  { id: 'phone', label: 'Phone Numbers', tag: 'PHONE', color: '#9A6B36', enabled: true },
  { id: 'ssn_sin', label: 'SSN / SIN', tag: 'ID-NUM', color: '#8E3B2E', enabled: true },
  { id: 'credit_card', label: 'Credit Cards', tag: 'CARD', color: '#8C4A52', enabled: true },
  { id: 'ip_address', label: 'IP Addresses', tag: 'IP', color: '#47657A', enabled: true },
  { id: 'date', label: 'Dates / DOB', tag: 'DATE', color: '#3E6B58', enabled: true },
  { id: 'address', label: 'Addresses & Postal', tag: 'ADDRESS', color: '#617048', enabled: true },
  { id: 'gov_fin', label: 'Financial & Tokens', tag: 'SECRET', color: '#7A5438', enabled: true },
  { id: 'name', label: 'Contextual Names', tag: 'NAME', color: '#5B564D', enabled: true },
  { id: 'custom', label: 'Custom Terms', tag: 'CUSTOM', color: '#1F1E1B', enabled: true },
];

export const REDACTION_STYLES = {
  block: { id: 'block', label: 'Solid Bars (████)' },
  category: { id: 'category', label: 'Category Tag ([EMAIL])' },
  uniform: { id: 'uniform', label: 'Uniform ([REDACTED])' },
  custom: { id: 'custom', label: 'Custom Text' },
};

/**
 * Luhn checksum validation for credit cards and Canadian SINs.
 */
export function luhnCheck(digitsOnly) {
  if (!/^\d+$/.test(digitsOnly)) return false;
  let sum = 0;
  let shouldDouble = false;
  for (let i = digitsOnly.length - 1; i >= 0; i--) {
    let digit = digitsOnly.charCodeAt(i) - 48;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

/**
 * Validate US SSN format (excludes invalid area numbers 000, 666, 900-999 and 00/0000 groups).
 */
function isValidUsSsn(raw) {
  const digits = raw.replace(/\D/g, '');
  if (digits.length !== 9) return false;
  const area = parseInt(digits.slice(0, 3), 10);
  const group = parseInt(digits.slice(3, 5), 10);
  const serial = parseInt(digits.slice(5, 9), 10);
  if (area === 0 || area === 666 || area >= 900) return false;
  if (group === 0 || serial === 0) return false;
  return true;
}

/**
 * Validate Canadian SIN format (9 digits, starts with 1-7 or 9, passes Luhn).
 */
function isValidCanadianSin(raw) {
  const digits = raw.replace(/\D/g, '');
  if (digits.length !== 9) return false;
  if (digits[0] === '0' || digits[0] === '8') return false;
  return luhnCheck(digits);
}

/**
 * Validate IPv4 octets are 0-255.
 */
function isValidIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return false;
  return parts.every((p) => {
    if (p.length > 1 && p.startsWith('0')) return false;
    const n = Number(p);
    return Number.isInteger(n) && n >= 0 && n <= 255;
  });
}

/**
 * Built-in rule definitions ordered by specificity (higher priority wins on overlap).
 */
const BUILTIN_RULES = [
  {
    category: 'email',
    priority: 100,
    regex: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}\b/g,
  },
  {
    category: 'credit_card',
    priority: 95,
    regex: /(?<!\d)\d(?:[ -]?\d){12,18}(?!\d)/g,
    validate: (match) => {
      const digits = match.replace(/\D/g, '');
      if (digits.length < 13 || digits.length > 19) return false;
      // Known major IIN prefixes (Visa, MC, Amex, Discover, JCB, Diners, UnionPay)
      if (!/^(?:4|5[1-5]|2[2-7]|3[47]|6(?:011|5|4[4-9])|3(?:0[0-5]|[68])|35|62)/.test(digits)) {
        return false;
      }
      return luhnCheck(digits);
    },
  },
  {
    category: 'gov_fin',
    priority: 92,
    // API keys, AWS keys, GitHub tokens, JWTs, Stripe keys
    regex: /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9_]{20,}|sk_(?:live|test)_[A-Za-z0-9]{16,}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}|[A-Z]{2}\d{2}[A-Z0-9]{11,30})\b/g,
    validate: (match) => {
      // If IBAN-like, require realistic country code length >= 15
      if (/^[A-Z]{2}\d{2}/.test(match) && !match.startsWith('AKIA')) {
        return match.length >= 15 && match.length <= 34;
      }
      return true;
    },
  },
  {
    category: 'gov_fin',
    priority: 90,
    // Labeled account, routing, passport, driver license, tax ID numbers
    regex: /(?:(?:Account|Acct|Routing|Passport|Driver'?s?\s*Licen[sc]e|DL|Tax\s*ID|EIN|TIN|Health\s*Card|Policy|Member\s*ID|Customer\s*ID)\s*(?:#|No\.?|Number|ID)?\s*[:=-]\s*)([A-Z0-9][A-Z0-9-]{4,22})/gi,
    groupIndex: 1,
  },
  {
    category: 'ssn_sin',
    priority: 88,
    // US SSN: 123-45-6789
    regex: /\b\d{3}-\d{2}-\d{4}\b/g,
    validate: isValidUsSsn,
  },
  {
    category: 'ssn_sin',
    priority: 87,
    // Canadian SIN: 123-456-789 or 123 456 789
    regex: /\b\d{3}[-\s]\d{3}[-\s]\d{3}\b/g,
    validate: isValidCanadianSin,
  },
  {
    category: 'ssn_sin',
    priority: 86,
    // Labeled SSN/SIN even without separators
    regex: /(?:(?:SSN|SIN|Social\s+Security(?:\s+Number)?|Social\s+Insurance(?:\s+Number)?)\s*(?:#|No\.?)?\s*[:=-]?\s*)(\d{3}[-\s]?\d{2,3}[-\s]?\d{3,4})/gi,
    groupIndex: 1,
  },
  {
    category: 'phone',
    priority: 80,
    // North American & International phone formats
    regex: /(?<!\d)(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}(?:\s*(?:ext\.?|x)\s*\d{1,5})?(?!\d)/gi,
    validate: (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 10 && digits.length <= 15;
    },
  },
  {
    category: 'phone',
    priority: 79,
    // International E.164 style (+44 20 7946 0958, +61 412 345 678)
    regex: /(?<!\d)\+[1-9]\d{1,2}[\s.-]?\d{2,4}[\s.-]\d{3,4}[\s.-]\d{3,4}(?!\d)/g,
    validate: (match) => {
      const digits = match.replace(/\D/g, '');
      return digits.length >= 9 && digits.length <= 15;
    },
  },
  {
    category: 'ip_address',
    priority: 75,
    regex: /\b(?:\d{1,3}\.){3}\d{1,3}\b/g,
    validate: isValidIpv4,
  },
  {
    category: 'ip_address',
    priority: 74,
    // IPv6 (full or compressed with at least two colons)
    regex: /\b(?:[0-9a-fA-F]{1,4}:){2,7}[0-9a-fA-F]{1,4}\b/g,
  },
  {
    category: 'address',
    priority: 70,
    // Street addresses: 123 Main St, 4500 Oakwood Boulevard, Apt 4B
    regex: /\b\d{1,6}[ \t]+(?:[NSEW]\.?[ \t]+)?[A-Z][A-Za-z0-9.'-]+(?:[ \t]+[A-Z][A-Za-z0-9.'-]+){0,3}[ \t]+(?:Street|St\.?|Avenue|Ave\.?|Boulevard|Blvd\.?|Road|Rd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Way|Place|Pl\.?|Parkway|Pkwy\.?|Crescent|Cres\.?|Circle|Cir\.?|Terrace|Ter\.?|Trail|Trl\.?|Highway|Hwy\.?)(?:,?[ \t]*(?:Apt\.?|Suite|Ste\.?|Unit|#)[ \t]*[A-Za-z0-9-]+)?\b/g,
  },
  {
    category: 'address',
    priority: 68,
    // Canadian Postal Code (e.g. V6B 1A1, M5V-3L9)
    regex: /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTV-Z][ -]?\d[ABCEGHJ-NPRSTV-Z]\d\b/g,
  },
  {
    category: 'address',
    priority: 67,
    // US/CA City, ST/PROV Postal/ZIP (e.g. Seattle, WA 98101-1234 or Vancouver, BC V6B 1A1)
    regex: /\b[A-Z][a-z]+(?:[ \t]+[A-Z][a-z]+)?,[ \t]*(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY|DC|AB|BC|MB|NB|NL|NS|NT|NU|ON|PE|QC|SK|YT)[ \t]+(?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z][ -]?\d[A-Z]\d)\b/g,
  },
  {
    category: 'date',
    priority: 60,
    // ISO YYYY-MM-DD or YYYY/MM/DD
    regex: /\b(?:19|20)\d{2}[-/](?:0[1-9]|1[0-2])[-/](?:0[1-9]|[12]\d|3[01])\b/g,
  },
  {
    category: 'date',
    priority: 59,
    // MM/DD/YYYY or DD/MM/YYYY
    regex: /\b(?:0?[1-9]|1[0-2])[-/](?:0?[1-9]|[12]\d|3[01])[-/](?:19|20)\d{2}\b/g,
  },
  {
    category: 'date',
    priority: 58,
    // Written Month DD, YYYY or DD Month YYYY
    regex: /\b(?:(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?[ \t]+\d{1,2}(?:st|nd|rd|th)?,?[ \t]+(?:19|20)\d{2}|\d{1,2}(?:st|nd|rd|th)?[ \t]+(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?,?[ \t]+(?:19|20)\d{2})\b/gi,
  },
  {
    category: 'name',
    priority: 50,
    // Labeled names (Name: Jane Doe, Patient: John Smith)
    regex: /(?:(?:Full[ \t]+Name|Name|Patient|Client|Employee|Applicant|Recipient|Contact|Attorney|Doctor|Physician|Tenant|Landlord|Beneficiary|Customer)[ \t]*[:=-][ \t]*)((?:(?:Mr|Mrs|Ms|Miss|Dr|Prof|Hon)\.[ \t]+)?[A-Z][a-zA-Z'-]+(?:[ \t]+[A-Z]\.?)?(?:[ \t]+[A-Z][a-zA-Z'-]+){1,2})/g,
    groupIndex: 1,
  },
  {
    category: 'name',
    priority: 50,
    // Natural-prose prepositional name attribution (Signed by Elena Vasquez, Prepared for Marcus Holloway)
    regex: /(?:(?:Prepared[ \t]+for|Prepared[ \t]+by|Signed[ \t]+by|Authorized[ \t]+by|Submitted[ \t]+by|Approved[ \t]+by|Attn\.?)[ \t]*[:=-]?[ \t]+)((?:(?:Mr|Mrs|Ms|Miss|Dr|Prof|Hon)\.[ \t]+)?[A-Z][a-zA-Z'-]+(?:[ \t]+[A-Z]\.?)?(?:[ \t]+[A-Z][a-zA-Z'-]+){1,2})/g,
    groupIndex: 1,
  },
  {
    category: 'name',
    priority: 49,
    // Honorific + Name (Dr. Sarah Chen, Mr. Robert Vance)
    regex: /\b(?:Mr|Mrs|Ms|Miss|Dr|Prof|Hon)\.[ \t]+[A-Z][a-zA-Z'-]+(?:[ \t]+[A-Z][a-zA-Z'-]+){1,2}\b/g,
  },
];

/**
 * Compile a custom user rule into a RegExp.
 * Supports plain text keywords OR /pattern/flags regex syntax.
 */
export function compileCustomRule(rule) {
  const raw = (rule.pattern || '').trim();
  if (!raw) return null;
  try {
    if (rule.isRegex || (raw.startsWith('/') && raw.lastIndexOf('/') > 0)) {
      let body = raw;
      let flags = rule.caseSensitive ? 'g' : 'gi';
      if (raw.startsWith('/') && raw.lastIndexOf('/') > 0) {
        const lastSlash = raw.lastIndexOf('/');
        body = raw.slice(1, lastSlash);
        const userFlags = raw.slice(lastSlash + 1).replace(/[^gimsuy]/g, '');
        flags = userFlags.includes('g') ? userFlags : `${userFlags}g`;
      }
      if (!body) return null;
      return new RegExp(body, flags);
    }
    const escaped = raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const flags = rule.caseSensitive ? 'g' : 'gi';
    return new RegExp(escaped, flags);
  } catch {
    return null;
  }
}

/**
 * Detect PII matches in a plain text string.
 *
 * @param {string} text
 * @param {Object} options
 * @param {Record<string, boolean>} options.enabledCategories
 * @param {Array<{id: string, pattern: string, isRegex?: boolean, caseSensitive?: boolean, enabled?: boolean}>} options.customRules
 * @returns {Array<{id: string, start: number, end: number, text: string, category: string, priority: number, enabled: boolean, ruleId?: string}>}
 */
export function detectPII(text, options = {}) {
  if (!text || typeof text !== 'string') return [];

  const enabledCategories = options.enabledCategories || {};
  const isEnabled = (cat) => enabledCategories[cat] !== false;
  const customRules = Array.isArray(options.customRules) ? options.customRules : [];

  const rawMatches = [];

  // 1. Run built-in PII rules
  for (const rule of BUILTIN_RULES) {
    if (!isEnabled(rule.category)) continue;
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    let m;
    while ((m = regex.exec(text)) !== null) {
      let matchText = m[0];
      let start = m.index;
      if (rule.groupIndex && m[rule.groupIndex]) {
        const groupText = m[rule.groupIndex];
        const relOffset = m[0].lastIndexOf(groupText);
        if (relOffset >= 0) {
          start = m.index + relOffset;
          matchText = groupText;
        }
      }
      const end = start + matchText.length;
      if (matchText.length === 0) {
        regex.lastIndex++;
        continue;
      }
      if (rule.validate && !rule.validate(matchText)) continue;
      rawMatches.push({
        start,
        end,
        text: matchText,
        category: rule.category,
        priority: rule.priority,
      });
    }
  }

  // 2. Run custom rules (highest priority so user rules always win)
  if (isEnabled('custom')) {
    for (const rule of customRules) {
      if (rule.enabled === false) continue;
      const regex = compileCustomRule(rule);
      if (!regex) continue;
      let m;
      let safety = 0;
      while ((m = regex.exec(text)) !== null && safety++ < 5000) {
        const matchText = m[0];
        if (!matchText) {
          regex.lastIndex++;
          continue;
        }
        rawMatches.push({
          start: m.index,
          end: m.index + matchText.length,
          text: matchText,
          category: 'custom',
          priority: 120,
          ruleId: rule.id,
        });
      }
    }
  }

  // 3. Resolve overlaps: sort by priority desc, then length desc, then start asc
  rawMatches.sort((a, b) => {
    if (b.priority !== a.priority) return b.priority - a.priority;
    const lenDiff = (b.end - b.start) - (a.end - a.start);
    if (lenDiff !== 0) return lenDiff;
    return a.start - b.start;
  });

  const resolved = [];
  for (const cand of rawMatches) {
    const overlaps = resolved.some(
      (kept) => cand.start < kept.end && cand.end > kept.start
    );
    if (!overlaps) {
      resolved.push(cand);
    }
  }

  // 4. Sort in reading order and assign stable IDs
  resolved.sort((a, b) => a.start - b.start);
  return resolved.map((m, idx) => ({
    id: `m_${idx}_${m.start}_${m.end}`,
    ...m,
    enabled: true,
  }));
}

/**
 * Format replacement text for a redacted span.
 */
export function formatReplacement(matchText, category, style = 'block', customText = '[REDACTED]') {
  const catMeta = PII_CATEGORIES.find((c) => c.id === category);
  const tag = catMeta ? catMeta.tag : 'REDACTED';

  switch (style) {
    case 'block': {
      // Preserve approximate visual length (capped so blocks stay tidy)
      const len = Math.max(4, Math.min(matchText.length, 24));
      return '█'.repeat(len);
    }
    case 'category':
      return `[${tag}]`;
    case 'uniform':
      return '[REDACTED]';
    case 'custom':
      return (customText && customText.trim()) ? customText : '[REDACTED]';
    default:
      return '[REDACTED]';
  }
}

/**
 * Apply enabled match redactions to a plain string.
 */
export function applyRedactionsToText(text, matches, style = 'block', customText = '[REDACTED]') {
  const active = matches
    .filter((m) => m.enabled)
    .slice()
    .sort((a, b) => b.start - a.start);

  let result = text;
  for (const m of active) {
    const replacement = formatReplacement(m.text, m.category, style, customText);
    result = result.slice(0, m.start) + replacement + result.slice(m.end);
  }
  return result;
}
