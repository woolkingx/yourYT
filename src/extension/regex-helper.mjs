/**
 * Pure deterministic Regex calculator for generating and testing `/pattern/flags`
 * rules from user-provided sample lines.
 */

/**
 * @param {string} text
 * @returns {string}
 */
export function escapeRegexChars(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Longest common prefix & suffix across non-empty strings.
 * @param {string[]} lines
 * @returns {{ prefix: string, suffix: string }}
 */
function findCommonAffixes(lines) {
  if (lines.length === 0) return { prefix: '', suffix: '' };
  let prefix = lines[0];
  for (let i = 1; i < lines.length; i += 1) {
    const s = lines[i];
    let j = 0;
    while (j < prefix.length && j < s.length && prefix[j] === s[j]) j += 1;
    prefix = prefix.slice(0, j);
  }
  let suffix = lines[0].slice(prefix.length);
  for (let i = 1; i < lines.length; i += 1) {
    const rem = lines[i].slice(prefix.length);
    let k = 0;
    while (
      k < suffix.length &&
      k < rem.length &&
      suffix[suffix.length - 1 - k] === rem[rem.length - 1 - k]
    ) {
      k += 1;
    }
    suffix = suffix.slice(suffix.length - k);
  }
  return { prefix, suffix };
}

/**
 * Convert a line into a regex body where digit runs become `\d+` and whitespace becomes `\s+`.
 * @param {string} line
 * @returns {string}
 */
function generalizeDigits(line) {
  return line
    .split(/(\d+|\s+)/)
    .map((part) => {
      if (!part) return '';
      if (/^\d+$/.test(part)) return '\\d+';
      if (/^\s+$/.test(part)) return '\\s+';
      return escapeRegexChars(part);
    })
    .join('');
}

/**
 * Generate a `/pattern/flags` string from positive sample lines and options.
 * @param {{
 *   samples: string[],
 *   mode: 'any_of' | 'digits' | 'affix' | 'exact',
 *   anchorStart?: boolean,
 *   anchorEnd?: boolean,
 *   ignoreCase?: boolean
 * }} opts
 * @returns {string}
 */
export function generateRegexFromSamples(opts) {
  const lines = (opts.samples || []).map((s) => s.trim()).filter(Boolean);
  if (lines.length === 0) return '';

  let body = '';
  if (opts.mode === 'exact') {
    body = lines.length === 1 ? escapeRegexChars(lines[0]) : `(?:${lines.map(escapeRegexChars).join('|')})`;
    return `/${`^${body}$`}/${opts.ignoreCase === false ? '' : 'i'}`;
  }

  if (opts.mode === 'digits') {
    const converted = [...new Set(lines.map(generalizeDigits))];
    body = converted.length === 1 ? converted[0] : `(?:${converted.join('|')})`;
  } else if (opts.mode === 'affix') {
    if (lines.length === 1) {
      body = escapeRegexChars(lines[0]);
    } else {
      const { prefix, suffix } = findCommonAffixes(lines);
      if (prefix || suffix) {
        body = `${escapeRegexChars(prefix)}.*${escapeRegexChars(suffix)}`;
      } else {
        body = `(?:${lines.map(escapeRegexChars).join('|')})`;
      }
    }
  } else {
    const escaped = [...new Set(lines.map(escapeRegexChars))];
    body = escaped.length === 1 ? escaped[0] : `(?:${escaped.join('|')})`;
  }

  if (opts.anchorStart) body = `^${body}`;
  if (opts.anchorEnd) body = `${body}$`;
  const flags = opts.ignoreCase === false ? '' : 'i';
  return `/${body}/${flags}`;
}

/**
 * Evaluate a `/pattern/flags` (or raw regex body) against sample lines.
 * @param {string} rawRegex
 * @param {string[]} lines
 * @returns {{ valid: boolean, error?: string, results: Array<{ line: string, matched: boolean }> }}
 */
export function testRegexSamples(rawRegex, lines) {
  const trimmed = String(rawRegex || '').trim();
  if (!trimmed) {
    return { valid: false, error: '尚未產生 Regex', results: [] };
  }
  const slashMatch = /^\/(.+)\/([dgimsuvy]*)$/.exec(trimmed);
  if (!slashMatch && trimmed.startsWith('/') && trimmed.lastIndexOf('/') > 0) {
    return { valid: false, error: 'Regex flags 僅支援 d/g/i/m/s/u/v/y', results: [] };
  }
  const body = slashMatch ? slashMatch[1] : trimmed;
  const flags = slashMatch ? (slashMatch[2] || 'i') : 'i';

  let re;
  try {
    re = new RegExp(body, flags.replace(/[gy]/g, ''));
  } catch (err) {
    return { valid: false, error: err?.message || 'Regex 語法錯誤', results: [] };
  }

  const results = (lines || [])
    .map((s) => s.trim())
    .filter(Boolean)
    .map((line) => ({
      line,
      matched: re.test(line),
    }));
  return { valid: true, results };
}
