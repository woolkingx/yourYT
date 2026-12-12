/**
 * Standards-based BCP-47 + `Intl` (ICU/CLDR) locale parser for YouTube view counts
 * and relative publish times. Pure ESM with zero browser/DOM/Node globals.
 *
 * Uses only `'long'` and `'short'` relative time styles (never `'narrow'`, which causes
 * single-letter `'m'`/`'d'` collisions against `"1.2M views"` and `"3D"`), probes
 * `123456.7` for CLDR grouping/decimal rules (`es` compatibility), probes amounts
 * `[-1, -2, -3, -5, -11]` across `'always'` and `'auto'` (Slavic `many` & Arabic duals),
 * normalizes Eastern/Extended Arabic-Indic digits (`٠-٩`, `۰-۹`), and rejects
 * absolute dates and temporal phrases before extracting view counts.
 */

const UNIT_HOURS = {
  second: 1 / 3600,
  minute: 1 / 60,
  hour: 1,
  day: 24,
  week: 24 * 7,
  month: 24 * 30,
  year: 24 * 365,
};

const RELATIVE_UNITS = /** @type {const} */ (['second', 'minute', 'hour', 'day', 'week', 'month', 'year']);
const RELATIVE_PROBES = [-1, -2, -3, -5, -11];
const COMPACT_PROBES = [1e3, 1e4, 1e6, 1e8, 1e9, 1e12];
const LATIN_ONLY_RE = /^[a-z.]+$/i;
const SINGLE_ASCII_LETTER_RE = /^[a-z]\.?$/i;

// Absolute dates & ratios that must never be parsed as view counts or relative ages.
const CJK_FULL_DATE_RE = /\d{4}\s*年\s*\d{1,2}\s*月(?:\s*\d{1,2}\s*日)?|\d{1,2}\s*月\s*\d{1,2}\s*日/;
const ISO_OR_SLASH_DATE_RE = /\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4}/;
const RATIO_OR_EPISODE_RE = /\d+\s*\/\s*\d+/;
const TEMPORAL_NO_VIEWS_RE = /(?:\bago\b|\bvor\b|\bhace\b|\bil y a\b|\bназад\b|\bgeleden\b|\bقبل\b|\bمنذ\b|時間前|小時前|小时前|分鐘前|分钟前|天前|週前|周前|週間前|個月前|个月前|か月前|ヶ月前|年前|시간 전|일 전|주 전|개월 전|년 전)/i;

/** @type {Map<string, ReturnType<typeof buildLocaleTable>>} */
const localeTableCache = new Map();

/**
 * Normalize Eastern Arabic-Indic (`٠-٩`) and Extended Arabic-Indic (`۰-۹`) digits to ASCII `0-9`.
 * @param {string} text
 * @returns {string}
 */
export function normalizeDigits(text) {
  return text
    .replace(/[\u0660-\u0669]/g, (c) => String(c.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (c) => String(c.charCodeAt(0) - 0x06f0))
    .replace(/\u066b/g, '.')
    .replace(/\u066c/g, ',');
}

/**
 * Normalize a BCP-47 locale tag safely; falls back to `'en'`.
 * @param {unknown} raw
 * @returns {string}
 */
export function normalizeLocaleTag(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return 'en';
  const candidate = raw.trim().replace(/_/g, '-');
  try {
    const canonical = Intl.getCanonicalLocales(candidate);
    if (canonical.length > 0) return canonical[0];
  } catch {
    // Fallback below.
  }
  return 'en';
}

/**
 * Normalize a candidate unit string (`NBSP`/period/case folded).
 * @param {string} s
 * @returns {string}
 */
function cleanUnitToken(s) {
  return s.replace(/[\u00a0\u202f]/g, ' ').replace(/\.$/, '').trim().toLowerCase();
}

/**
 * Build CLDR-derived compact unit, relative time, and numberless phrase tables for a BCP-47 locale.
 * @param {string} locale
 */
function buildLocaleTable(locale) {
  let groupSep = ',';
  let decimalSep = '.';
  try {
    // Probe 123456.7 (>= 5 integer digits) so minGroupingDigits=2 locales (e.g. `es`) emit groupSep.
    const numParts = new Intl.NumberFormat(locale).formatToParts(123456.7);
    groupSep = numParts.find((p) => p.type === 'group')?.value || ',';
    decimalSep = numParts.find((p) => p.type === 'decimal')?.value || '.';
  } catch {
    // Keep defaults.
  }

  /** @type {Map<string, number>} */
  const compactMap = new Map();
  for (const compactDisplay of /** @type {const} */ (['short', 'long'])) {
    try {
      const nf = new Intl.NumberFormat(locale, { notation: 'compact', compactDisplay });
      for (const probe of COMPACT_PROBES) {
        const parts = nf.formatToParts(probe);
        const compactToken = parts.find((p) => p.type === 'compact')?.value?.trim();
        if (!compactToken) continue;
        const intText = parts
          .filter((p) => p.type === 'integer')
          .map((p) => p.value)
          .join('');
        const intVal = Number.parseInt(normalizeDigits(intText), 10);
        if (!Number.isFinite(intVal) || intVal <= 0) continue;
        const multiplier = Math.round(probe / intVal);
        if (multiplier >= 1000) {
          const key = compactToken.replace(/[\u00a0\u202f]/g, ' ').trim().toLowerCase();
          if (key) {
            compactMap.set(key, multiplier);
            const noDot = key.replace(/\.$/, '');
            if (noDot && noDot !== key) compactMap.set(noDot, multiplier);
          }
        }
      }
    } catch {
      // Ignore unsupported compactDisplay.
    }
  }

  // Universal K/M/B fallback for mixed-locale YouTube metadata.
  if (!compactMap.has('k')) compactMap.set('k', 1e3);
  if (!compactMap.has('m')) compactMap.set('m', 1e6);
  if (!compactMap.has('b')) compactMap.set('b', 1e9);

  const compactUnits = [...compactMap.entries()].sort((a, b) => b[0].length - a[0].length);

  /** @type {Map<string, number>} */
  const timeTokenMap = new Map();
  /** @type {Map<string, number>} */
  const fixedPhraseMap = new Map();

  // Never use `style: 'narrow'` — its single-letter `'m'`/`'d'` collides with `"1.2M views"` / `"3D"`.
  for (const style of /** @type {const} */ (['long', 'short'])) {
    for (const numeric of /** @type {const} */ (['always', 'auto'])) {
      try {
        const rtf = new Intl.RelativeTimeFormat(locale, { style, numeric });
        /** @type {Array<{ unit: keyof typeof UNIT_HOURS, tail: string }>} */
        const numericSamples = [];

        for (const unit of RELATIVE_UNITS) {
          for (const amount of RELATIVE_PROBES) {
            const parts = rtf.formatToParts(amount, unit);
            let seenNumber = false;
            let afterNumber = '';
            let fullText = '';
            for (const p of parts) {
              fullText += p.value;
              if (p.type === 'integer' || p.type === 'decimal' || p.type === 'fraction') {
                seenNumber = true;
              } else if (seenNumber) {
                afterNumber += p.value;
              }
            }
            if (!seenNumber) {
              // Numberless relative time (e.g., Arabic `"قبل أسبوع واحد"`, `"قبل يومين"`, `"yesterday"`, `"上週"`)
              const phrase = fullText.replace(/[\u00a0\u202f]/g, ' ').trim().toLowerCase();
              if (phrase && phrase.length >= 2) {
                const absHours = Math.abs(amount) * UNIT_HOURS[unit];
                if (!fixedPhraseMap.has(phrase)) {
                  fixedPhraseMap.set(phrase, absHours);
                }
              }
              continue;
            }
            const cleanedTail = afterNumber.replace(/[\u00a0\u202f]/g, ' ').trim();
            if (cleanedTail) numericSamples.push({ unit, tail: cleanedTail });
          }
        }

        // Extract shared trailing suffix (e.g., " ago", "前", " 전", " назад") when all units share it.
        let commonSuffix = '';
        if (numericSamples.length >= 4) {
          const tails = numericSamples.map((s) => s.tail);
          let suf = tails[0];
          for (let i = 1; i < tails.length && suf.length > 0; i += 1) {
            while (suf.length > 0 && !tails[i].endsWith(suf)) {
              suf = suf.slice(1);
            }
          }
          if (
            suf.length > 0 &&
            tails.every((t) => t.length > suf.length) &&
            (!/^[a-z]+$/i.test(suf) || /^\s+/.test(suf))
          ) {
            commonSuffix = suf;
          }
        }

        for (const { unit, tail } of numericSamples) {
          const rawStripped = commonSuffix ? tail.slice(0, tail.length - commonSuffix.length) : tail;
          const stripped = cleanUnitToken(rawStripped);
          if (!stripped || SINGLE_ASCII_LETTER_RE.test(stripped)) continue;
          if (!timeTokenMap.has(stripped)) {
            timeTokenMap.set(stripped, UNIT_HOURS[unit]);
          }
          const collapsed = stripped.replace(/\s+/g, '');
          if (collapsed && collapsed !== stripped && !SINGLE_ASCII_LETTER_RE.test(collapsed)) {
            if (!timeTokenMap.has(collapsed)) timeTokenMap.set(collapsed, UNIT_HOURS[unit]);
          }
        }
      } catch {
        // Ignore unsupported RelativeTimeFormat combination.
      }
    }
  }

  // Standard YouTube orthography variants alongside CLDR output.
  const baseLang = locale.split('-')[0].toLowerCase();
  if (baseLang === 'ja') {
    timeTokenMap.set('ヶ月', UNIT_HOURS.month);
    timeTokenMap.set('カ月', UNIT_HOURS.month);
    timeTokenMap.set('か月', UNIT_HOURS.month);
  }
  if (baseLang === 'zh') {
    for (const [k, v] of [
      ['週', UNIT_HOURS.week],
      ['周', UNIT_HOURS.week],
      ['個月', UNIT_HOURS.month],
      ['个月', UNIT_HOURS.month],
      ['小時', UNIT_HOURS.hour],
      ['小时', UNIT_HOURS.hour],
      ['分鐘', UNIT_HOURS.minute],
      ['分钟', UNIT_HOURS.minute],
    ]) {
      if (!timeTokenMap.has(k)) timeTokenMap.set(k, v);
    }
  }
  if (baseLang === 'en') {
    for (const [k, v] of [
      ['secs', UNIT_HOURS.second],
      ['mins', UNIT_HOURS.minute],
      ['hrs', UNIT_HOURS.hour],
      ['wks', UNIT_HOURS.week],
      ['mos', UNIT_HOURS.month],
      ['yrs', UNIT_HOURS.year],
    ]) {
      if (!timeTokenMap.has(k)) timeTokenMap.set(k, v);
    }
  }

  const timeUnits = [...timeTokenMap.entries()].sort((a, b) => b[0].length - a[0].length);
  const fixedPhrases = [...fixedPhraseMap.entries()].sort((a, b) => b[0].length - a[0].length);

  return Object.freeze({
    locale,
    groupSep: groupSep.replace(/[\u00a0\u202f]/g, ' '),
    decimalSep,
    compactUnits,
    timeUnits,
    fixedPhrases,
  });
}

/**
 * Get (or lazily build and cache) the CLDR table for a BCP-47 locale.
 * @param {string} [locale]
 */
export function getLocaleTable(locale = 'en') {
  const norm = normalizeLocaleTag(locale);
  let table = localeTableCache.get(norm);
  if (!table) {
    table = buildLocaleTable(norm);
    localeTableCache.set(norm, table);
  }
  return table;
}

/**
 * Parse a localized numeric literal using the locale's CLDR group & decimal separators.
 * @param {string} rawNum
 * @param {string} groupSep
 * @param {string} decimalSep
 * @returns {number | null}
 */
function parseLocalizedNumber(rawNum, groupSep, decimalSep) {
  let s = rawNum.replace(/[\u00a0\u202f\s]/g, '');
  if (!s) return null;

  if (groupSep === '.' && /^\d{1,3}(?:\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  } else if (groupSep === ',' && /^\d{1,3}(?:,\d{3})+$/.test(s)) {
    s = s.replace(/,/g, '');
  } else if (/^\d{1,3}(?:,\d{3})+$/.test(s)) {
    s = s.replace(/,/g, '');
  } else if (/^\d{1,3}(?:\.\d{3})+$/.test(s)) {
    s = s.replace(/\./g, '');
  }

  if (decimalSep === ',') {
    s = s.replace(/,/g, '.');
  } else if (/^\d+,\d{1,2}$/.test(s)) {
    // Mixed-locale decimal comma with compact suffix (e.g. "1,5M views")
    s = s.replace(',', '.');
  } else {
    s = s.replace(/,/g, '');
  }

  const val = Number.parseFloat(s);
  return Number.isFinite(val) ? val : null;
}

/**
 * Match a candidate unit token at the start of `tail`, enforcing Latin word boundaries
 * only for Latin-script tokens so CJK units (e.g. `12萬次`) are never blocked by following kanji.
 * @param {string} tail
 * @param {string} unitToken
 * @returns {boolean}
 */
function matchesLeadingUnit(tail, unitToken) {
  if (!tail.startsWith(unitToken)) return false;
  if (LATIN_ONLY_RE.test(unitToken)) {
    const nextChar = tail[unitToken.length];
    if (nextChar && /[a-z]/i.test(nextChar)) return false;
  }
  return true;
}

/**
 * Check if text is an absolute calendar date or ratio (e.g. `2026年5月1日`, `2026-05-01`, `1/12`).
 * @param {string} cleaned
 * @returns {boolean}
 */
function isAbsoluteDateOrRatio(cleaned) {
  return CJK_FULL_DATE_RE.test(cleaned) || ISO_OR_SLASH_DATE_RE.test(cleaned) || RATIO_OR_EPISODE_RE.test(cleaned);
}

/**
 * Parse YouTube localized relative publish time text into hours using BCP-47 `locale` CLDR tables.
 * @param {string} text
 * @param {string} [locale]
 * @returns {number | null}
 */
export function parseRelativeAgeHoursWithLocale(text, locale = 'en') {
  if (typeof text !== 'string' || !text.trim()) return null;
  const cleaned = normalizeDigits(text).replace(/[\u00a0\u202f]/g, ' ').trim();
  if (isAbsoluteDateOrRatio(cleaned)) return null;
  if (/just now|剛剛|刚刚|たった今|방금|gerade eben|à l'instant|ahora mismo|الآن/i.test(cleaned)) return 0;

  const primary = getLocaleTable(locale);
  const tables = primary.locale === 'en' ? [primary] : [primary, getLocaleTable('en')];
  const lowerCleaned = cleaned.toLowerCase();

  // Check numeric units first
  const numRe = /\d+(?:[.,]\d+)?/g;
  let m;
  while ((m = numRe.exec(cleaned)) !== null) {
    const val = Number.parseFloat(m[0].replace(',', '.'));
    if (!Number.isFinite(val)) continue;
    const rawTail = cleaned.slice(m.index + m[0].length).trimStart().toLowerCase();
    const collapsedTail = rawTail.replace(/\s+/g, '');

    for (const table of tables) {
      for (const [unitToken, hoursFactor] of table.timeUnits) {
        if (matchesLeadingUnit(rawTail, unitToken) || matchesLeadingUnit(collapsedTail, unitToken)) {
          return val * hoursFactor;
        }
      }
    }
  }

  // Fallback to numberless CLDR relative phrases (e.g. Arabic duals `"قبل يومين"`, `"قبل أسبوعين"`, `"上週"`).
  for (const table of tables) {
    for (const [phrase, hoursVal] of table.fixedPhrases) {
      if (lowerCleaned.includes(phrase)) {
        return hoursVal;
      }
    }
  }

  return null;
}

const ALLOWED_VIEW_PREFIX_RE = /^(?:views?|watched|watching|觀看次數|观看次数|觀看|观看|再生回数|視聴回数|조회수|조회)\s*[:：]?$/i;
const VIEW_NOUN_TAIL_RE = /^(?:[\s·.,]*(?:(?:de|di|des)\s+)?(?:views?|view|watched|watching|次觀看|觀看次數|次|觀看|观看|次观看|回視聴|視聴回数|視聴|再生回数|再生|회|vistas|vista|vues|vue|aufrufe|visualizzazioni|visualizações|visualizacoes|просмотр[а-я]*|lượt xem|ครั้ง|kali|tonton|tayangan|दर्शक|व्यूज़|مشاهدة|مشاهدات)(?:\b|$|\s|·))/i;

/**
 * Parse YouTube localized view count text into an integer using BCP-47 `locale` CLDR tables.
 * Rejects absolute dates, episode ratios, relative times, channel names ("3Blue1Brown", "Channel 5"),
 * and resolution labels ("4K HDR", "4K") (`[F-06]`).
 * @param {string} text
 * @param {string} [locale]
 * @returns {number | null}
 */
export function parseViewsWithLocale(text, locale = 'en') {
  if (typeof text !== 'string' || !text.trim()) return null;
  const cleaned = normalizeDigits(text).replace(/[\u00a0\u202f]/g, ' ').trim();
  if (isAbsoluteDateOrRatio(cleaned)) return null;
  if (/no views|沒有觀看次數|無觀看次數|没有观看次数|視聴回数なし|조회수 없음/i.test(cleaned)) return 0;
  if (TEMPORAL_NO_VIEWS_RE.test(cleaned) || parseRelativeAgeHoursWithLocale(cleaned, locale) !== null) {
    return null;
  }

  const table = getLocaleTable(locale);
  const numMatch = cleaned.match(/\d+(?:[.,\s]\d{3})*(?:[.,]\d+)?|\d+(?:[.,]\d+)?/);
  if (!numMatch || numMatch.index === undefined) return null;

  const prefix = cleaned.slice(0, numMatch.index).trim();
  if (prefix && !ALLOWED_VIEW_PREFIX_RE.test(prefix)) {
    return null;
  }

  const num = parseLocalizedNumber(numMatch[0], table.groupSep, table.decimalSep);
  if (num === null) return null;

  const rawTail = cleaned.slice(numMatch.index + numMatch[0].length);
  const tail = rawTail.trimStart().toLowerCase();

  for (const [unitToken, multiplier] of table.compactUnits) {
    if (matchesLeadingUnit(tail, unitToken)) {
      const afterUnit = tail.slice(unitToken.length).trimStart();
      if (afterUnit && !VIEW_NOUN_TAIL_RE.test(afterUnit)) {
        return null;
      }
      // Guard bare resolution strings like "4K" / "8K" / "2K" without a view noun
      if (!afterUnit && unitToken === 'k' && (num === 2 || num === 4 || num === 8)) {
        return null;
      }
      return Math.round(num * multiplier);
    }
  }

  // Without compact unit: accept only pure numeric view count (empty tail & prefix) OR explicit view noun
  if (tail === '') {
    return Math.round(num);
  }
  if (VIEW_NOUN_TAIL_RE.test(rawTail)) {
    return Math.round(num);
  }
  return null;
}
