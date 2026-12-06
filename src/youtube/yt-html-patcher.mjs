/**
 * Pure YouTube HTML5 AST & inline JS Lexer (zero browser/DOM/Node globals, zero regex tag slicing).
 *
 * 1. Parses HTML with a WHATWG §13.2.5 offset-preserving tokenizer to produce exact `<script>` spans
 *    (handling HTML comments, quoted attributes containing `>`, `data-src` immunity, and WHATWG
 *    `ScriptData` / `ScriptDataEscaped` / `ScriptDataDoubleEscaped` states).
 * 2. Scans inline JavaScript with a full JS Lexer (comments, strings, nested `${...}` template literals,
 *    and context-tracked `/` division vs `RegExpLiteral` disambiguation including `[...]` char classes).
 * 3. Locates/rewrites `ytInitialData` (`{...}` and `JSON.parse('...')` variants) and extracts
 *    `ytcfg.set({...})` / `ytcfg.set('KEY', val)` + `<html lang>` BCP-47 fallback without `eval`.
 */

/**
 * Check if ASCII letter.
 * @param {number} code
 */
function isAsciiAlpha(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

/**
 * Check HTML whitespace.
 * @param {string} ch
 */
function isHtmlSpace(ch) {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f';
}

/**
 * Case-insensitive prefix check at `idx`.
 * @param {string} str
 * @param {number} idx
 * @param {string} lowerPrefix
 */
function startsWithIgnoreCase(str, idx, lowerPrefix) {
  if (idx + lowerPrefix.length > str.length) return false;
  for (let i = 0; i < lowerPrefix.length; i += 1) {
    if (str[idx + i].toLowerCase() !== lowerPrefix[i]) return false;
  }
  return true;
}

/**
 * Scan `<script>` content from `startIdx` following WHATWG §13.2.5.17–35
 * (`ScriptData`, `ScriptDataEscaped`, `ScriptDataDoubleEscaped`, `ScriptDataDoubleEscapeEnd`)
 * and return `{ contentEnd, nextIdx }` where `contentEnd` is the start of the closing `</script>`
 * (or `html.length` if unclosed).
 *
 * @param {string} html
 * @param {number} startIdx
 * @returns {{ contentEnd: number, nextIdx: number }}
 */
function scanWhatwgScriptData(html, startIdx) {
  const len = html.length;
  let i = startIdx;
  /** @type {'data' | 'escaped' | 'double_escaped'} */
  let mode = 'data';

  /**
   * Check whether `idx` points to `<script` or `</script` followed by whitespace, `/`, or `>`.
   * @param {number} idx
   * @param {string} literalLower
   * @returns {number} index after tag name (`script`), or `-1`
   */
  function matchScriptKeyword(idx, literalLower) {
    if (!startsWithIgnoreCase(html, idx, literalLower)) return -1;
    const after = idx + literalLower.length;
    const nextCh = html[after] || '';
    if (nextCh === '>' || nextCh === '/' || isHtmlSpace(nextCh)) return after;
    return -1;
  }

  /**
   * Skip tag attributes until `>` starting from `afterTagName`.
   * @param {number} idx
   */
  function skipEndTagUntilGt(idx) {
    let j = idx;
    let quote = '';
    while (j < len) {
      const c = html[j];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        return j + 1;
      }
      j += 1;
    }
    return len;
  }

  while (i < len) {
    if (mode === 'data') {
      if (html[i] === '<') {
        if (html.startsWith('<!--', i)) {
          mode = 'escaped';
          i += 4;
          continue;
        }
        const endAfter = matchScriptKeyword(i + 1, '/script');
        if (endAfter >= 0) {
          return { contentEnd: i, nextIdx: skipEndTagUntilGt(endAfter) };
        }
      }
      i += 1;
      continue;
    }

    if (mode === 'escaped') {
      if (html[i] === '-' && html.startsWith('-->', i)) {
        mode = 'data';
        i += 3;
        continue;
      }
      if (html[i] === '<') {
        const endAfter = matchScriptKeyword(i + 1, '/script');
        if (endAfter >= 0) {
          return { contentEnd: i, nextIdx: skipEndTagUntilGt(endAfter) };
        }
        if (matchScriptKeyword(i + 1, 'script') >= 0) {
          mode = 'double_escaped';
          i += 7;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // mode === 'double_escaped'
    if (html[i] === '-' && html.startsWith('-->', i)) {
      mode = 'data';
      i += 3;
      continue;
    }
    if (html[i] === '<' && matchScriptKeyword(i + 1, '/script') >= 0) {
      mode = 'escaped';
      i += 8;
      continue;
    }
    i += 1;
  }

  return { contentEnd: len, nextIdx: len };
}

/**
 * Parse an HTML document with a WHATWG offset-preserving tokenizer to extract:
 * - `htmlLang`: the `<html lang="...">` attribute value if present
 * - `inlineScripts`: `{ attrs: Map<string, string>, contentStart: number, contentEnd: number }[]`
 *
 * @param {string} html
 * @returns {{ htmlLang: string | null, inlineScripts: Array<{ attrs: Map<string, string>, contentStart: number, contentEnd: number }> }}
 */
export function parseHtmlDocumentAst(html) {
  const len = html.length;
  let i = 0;
  /** @type {string | null} */
  let htmlLang = null;
  /** @type {Array<{ attrs: Map<string, string>, contentStart: number, contentEnd: number }>} */
  const inlineScripts = [];

  while (i < len) {
    const ltIdx = html.indexOf('<', i);
    if (ltIdx < 0) break;
    i = ltIdx + 1;
    if (i >= len) break;

    // HTML comment <!-- ... -->
    if (html.startsWith('!--', i)) {
      const closeComment = html.indexOf('-->', i + 3);
      i = closeComment >= 0 ? closeComment + 3 : len;
      continue;
    }

    // DOCTYPE / bogus comment <!...> or processing instruction <?...>
    if (html[i] === '!' || html[i] === '?') {
      const closeDecl = html.indexOf('>', i + 1);
      i = closeDecl >= 0 ? closeDecl + 1 : len;
      continue;
    }

    // Closing tag </...>
    if (html[i] === '/') {
      const closeEnd = html.indexOf('>', i + 1);
      i = closeEnd >= 0 ? closeEnd + 1 : len;
      continue;
    }

    const code = html.charCodeAt(i);
    if (!isAsciiAlpha(code)) {
      continue;
    }

    // Read TagName
    const nameStart = i;
    while (i < len && !isHtmlSpace(html[i]) && html[i] !== '>' && html[i] !== '/') {
      i += 1;
    }
    const tagName = html.slice(nameStart, i).toLowerCase();

    // Parse Tag Attributes into Map (double-quoted / single-quoted / unquoted / boolean)
    /** @type {Map<string, string>} */
    const attrs = new Map();
    let selfClosing = false;

    while (i < len) {
      while (i < len && (isHtmlSpace(html[i]) || html[i] === '/')) {
        if (html[i] === '/') selfClosing = true;
        i += 1;
      }
      if (i >= len || html[i] === '>') {
        if (i < len && html[i] === '>') i += 1;
        break;
      }
      selfClosing = false;

      const attrStart = i;
      while (i < len && !isHtmlSpace(html[i]) && html[i] !== '=' && html[i] !== '>' && html[i] !== '/') {
        i += 1;
      }
      const attrName = html.slice(attrStart, i).toLowerCase();

      while (i < len && isHtmlSpace(html[i])) i += 1;

      let attrVal = '';
      if (i < len && html[i] === '=') {
        i += 1;
        while (i < len && isHtmlSpace(html[i])) i += 1;
        if (i < len && (html[i] === '"' || html[i] === "'")) {
          const quote = html[i];
          i += 1;
          const valStart = i;
          while (i < len && html[i] !== quote) i += 1;
          attrVal = html.slice(valStart, i);
          if (i < len && html[i] === quote) i += 1;
        } else {
          const valStart = i;
          while (i < len && !isHtmlSpace(html[i]) && html[i] !== '>') i += 1;
          attrVal = html.slice(valStart, i);
        }
      }

      if (attrName && !attrs.has(attrName)) {
        attrs.set(attrName, attrVal);
      }
    }

    if (tagName === 'html' && !htmlLang) {
      const langVal = attrs.get('lang');
      if (typeof langVal === 'string' && langVal.trim()) {
        htmlLang = langVal.trim();
      }
    }

    if (tagName === 'script') {
      const { contentEnd, nextIdx } = scanWhatwgScriptData(html, i);
      const hasSrc = attrs.has('src');
      const scriptType = (attrs.get('type') || '').trim().toLowerCase();
      const isJsType =
        !scriptType ||
        scriptType === 'text/javascript' ||
        scriptType === 'application/javascript' ||
        scriptType === 'application/ecmascript' ||
        scriptType === 'module';
      if (!hasSrc && isJsType) {
        inlineScripts.push({ attrs, contentStart: i, contentEnd });
      }
      i = nextIdx;
    }
  }

  return { htmlLang, inlineScripts };
}

/**
 * Find the exact `[start, end)` span of a balanced JSON object starting at `openBraceIdx`
 * within `[minBound, maxBound)`.
 * @param {string} text
 * @param {number} openBraceIdx
 * @param {number} [maxBound]
 * @returns {{ start: number, end: number } | null}
 */
export function findJsonObjectSpan(text, openBraceIdx, maxBound = text.length) {
  if (openBraceIdx < 0 || openBraceIdx >= maxBound || text[openBraceIdx] !== '{') return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = openBraceIdx; i < maxBound; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return { start: openBraceIdx, end: i + 1 };
      }
    }
  }
  return null;
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'in',
  'of',
  'instanceof',
  'typeof',
  'void',
  'delete',
  'yield',
  'await',
  'new',
  'else',
  'do',
]);

const CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Tokenize an inline JS block with full context-aware `/` (division vs RegExpLiteral)
 * and nested `${...}` Template Literal handling.
 *
 * @param {string} code
 * @returns {Array<{ type: 'id' | 'num' | 'str' | 'tmpl' | 'regex' | 'punct', value: string, start: number, end: number }>}
 */
export function tokenizeJavaScript(code) {
  const len = code.length;
  /** @type {Array<{ type: 'id' | 'num' | 'str' | 'tmpl' | 'regex' | 'punct', value: string, start: number, end: number }>} */
  const tokens = [];
  let i = 0;

  /** @type {Array<{ kind: 'control' | 'expr' }>} */
  const parenStack = [];
  /** @type {Array<{ kind: 'block' | 'expr' | 'template', parenMark: number }>} */
  const braceStack = [];
  /** @type {{ type: string, value: string, controlClose?: boolean, blockClose?: boolean } | null} */
  let prevToken = null;

  function canStartRegex() {
    if (!prevToken) return true;
    if (prevToken.controlClose) return true;
    if (prevToken.type === 'num' || prevToken.type === 'str' || prevToken.type === 'regex') return false;
    if (prevToken.type === 'id') return REGEX_PREFIX_KEYWORDS.has(prevToken.value);
    if (prevToken.type === 'tmpl') return false;
    // punct
    if (prevToken.value === ')' || prevToken.value === ']' || prevToken.value === '++' || prevToken.value === '--') {
      return false;
    }
    if (prevToken.value === '}') {
      return Boolean(prevToken.blockClose);
    }
    return true;
  }

  function isIdentStart(ch) {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
  }

  function isIdentPart(ch) {
    return isIdentStart(ch) || (ch >= '0' && ch <= '9');
  }

  function scanTemplateContinuation(startPos) {
    let k = startPos;
    while (k < len) {
      const ch = code[k];
      if (ch === '\\') {
        k += 2;
        continue;
      }
      if (ch === '`') {
        k += 1;
        const tok = { type: /** @type {const} */ ('tmpl'), value: code.slice(startPos - 1, k), start: startPos - 1, end: k };
        tokens.push(tok);
        prevToken = tok;
        return k;
      }
      if (ch === '$' && code[k + 1] === '{') {
        const tok = { type: /** @type {const} */ ('punct'), value: '${', start: k, end: k + 2 };
        tokens.push(tok);
        braceStack.push({ kind: 'template', parenMark: parenStack.length });
        prevToken = tok;
        return k + 2;
      }
      k += 1;
    }
    return len;
  }

  while (i < len) {
    const ch = code[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v') {
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n' && code[i] !== '\r') i += 1;
      continue;
    }

    // Block comment
    if (ch === '/' && code[i + 1] === '*') {
      const endComment = code.indexOf('*/', i + 2);
      i = endComment >= 0 ? endComment + 2 : len;
      continue;
    }

    // RegExpLiteral vs `/` or `/=`
    if (ch === '/') {
      if (canStartRegex()) {
        const start = i;
        i += 1;
        let inClass = false;
        while (i < len) {
          const rc = code[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') {
            inClass = true;
          } else if (rc === ']' && inClass) {
            inClass = false;
          } else if (rc === '/' && !inClass) {
            i += 1;
            break;
          } else if (rc === '\n' || rc === '\r') {
            break;
          }
          i += 1;
        }
        while (i < len && isIdentStart(code[i])) i += 1;
        const tok = { type: /** @type {const} */ ('regex'), value: code.slice(start, i), start, end: i };
        tokens.push(tok);
        prevToken = tok;
        continue;
      }
      const isDivEq = code[i + 1] === '=';
      const start = i;
      i += isDivEq ? 2 : 1;
      const tok = { type: /** @type {const} */ ('punct'), value: code.slice(start, i), start, end: i };
      tokens.push(tok);
      prevToken = tok;
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      const tok = { type: /** @type {const} */ ('str'), value: code.slice(start, i), start, end: i };
      tokens.push(tok);
      prevToken = tok;
      continue;
    }

    // Template literal start
    if (ch === '`') {
      i = scanTemplateContinuation(i + 1);
      continue;
    }

    // Number literal
    if ((ch >= '0' && ch <= '9') || (ch === '.' && code[i + 1] >= '0' && code[i + 1] <= '9')) {
      const start = i;
      while (i < len && (isIdentPart(code[i]) || code[i] === '.')) i += 1;
      const tok = { type: /** @type {const} */ ('num'), value: code.slice(start, i), start, end: i };
      tokens.push(tok);
      prevToken = tok;
      continue;
    }

    // Identifier / Keyword
    if (isIdentStart(ch)) {
      const start = i;
      while (i < len && isIdentPart(code[i])) i += 1;
      const tok = { type: /** @type {const} */ ('id'), value: code.slice(start, i), start, end: i };
      tokens.push(tok);
      prevToken = tok;
      continue;
    }

    // Parentheses & Braces context tracking
    if (ch === '(') {
      const isCtrl = prevToken?.type === 'id' && CONTROL_PAREN_KEYWORDS.has(prevToken.value);
      parenStack.push({ kind: isCtrl ? 'control' : 'expr' });
      const tok = { type: /** @type {const} */ ('punct'), value: '(', start: i, end: i + 1 };
      tokens.push(tok);
      prevToken = tok;
      i += 1;
      continue;
    }
    if (ch === ')') {
      const popped = parenStack.pop();
      const tok = {
        type: /** @type {const} */ ('punct'),
        value: ')',
        start: i,
        end: i + 1,
        controlClose: popped?.kind === 'control',
      };
      tokens.push(tok);
      prevToken = tok;
      i += 1;
      continue;
    }
    if (ch === '{') {
      const isBlock =
        !prevToken ||
        prevToken.controlClose ||
        prevToken.value === ';' ||
        prevToken.value === '{' ||
        prevToken.value === '}' ||
        (prevToken.type === 'id' && (prevToken.value === 'else' || prevToken.value === 'do'));
      braceStack.push({ kind: isBlock ? 'block' : 'expr', parenMark: parenStack.length });
      const tok = { type: /** @type {const} */ ('punct'), value: '{', start: i, end: i + 1 };
      tokens.push(tok);
      prevToken = tok;
      i += 1;
      continue;
    }
    if (ch === '}') {
      const topBrace = braceStack[braceStack.length - 1];
      if (topBrace && topBrace.kind === 'template' && parenStack.length === topBrace.parenMark) {
        braceStack.pop();
        i = scanTemplateContinuation(i + 1);
        continue;
      }
      const popped = braceStack.pop();
      const tok = {
        type: /** @type {const} */ ('punct'),
        value: '}',
        start: i,
        end: i + 1,
        blockClose: popped?.kind !== 'expr',
      };
      tokens.push(tok);
      prevToken = tok;
      i += 1;
      continue;
    }

    // Two-character punctuators relevant for `/` disambiguation (`++`, `--`, `=>`, etc.)
    const two = code.slice(i, i + 2);
    if (two === '++' || two === '--' || two === '=>') {
      const tok = { type: /** @type {const} */ ('punct'), value: two, start: i, end: i + 2 };
      tokens.push(tok);
      prevToken = tok;
      i += 2;
      continue;
    }

    const tok = { type: /** @type {const} */ ('punct'), value: ch, start: i, end: i + 1 };
    tokens.push(tok);
    prevToken = tok;
    i += 1;
  }

  return tokens;
}

/**
 * Decode a JavaScript single- or double-quoted string literal token safely (no `eval`).
 * @param {string} literal
 * @returns {string}
 */
function decodeJsStringLiteral(literal) {
  const quote = literal[0];
  const body = literal.slice(1, -1);
  if (quote === '"') {
    try {
      return JSON.parse(literal);
    } catch {
      // Fall through to char decoder.
    }
  }
  let out = '';
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') {
      out += ch;
      continue;
    }
    i += 1;
    if (i >= body.length) break;
    const esc = body[i];
    if (esc === 'n') out += '\n';
    else if (esc === 'r') out += '\r';
    else if (esc === 't') out += '\t';
    else if (esc === 'b') out += '\b';
    else if (esc === 'f') out += '\f';
    else if (esc === '\\' || esc === "'" || esc === '"' || esc === '/') out += esc;
    else if (esc === 'x' && /^[0-9a-fA-F]{2}/.test(body.slice(i + 1, i + 3))) {
      out += String.fromCharCode(Number.parseInt(body.slice(i + 1, i + 3), 16));
      i += 2;
    } else if (esc === 'u') {
      if (body[i + 1] === '{') {
        const close = body.indexOf('}', i + 2);
        if (close > i + 2) {
          out += String.fromCodePoint(Number.parseInt(body.slice(i + 2, close), 16));
          i = close;
          continue;
        }
      } else if (/^[0-9a-fA-F]{4}/.test(body.slice(i + 1, i + 5))) {
        out += String.fromCharCode(Number.parseInt(body.slice(i + 1, i + 5), 16));
        i += 4;
        continue;
      }
      out += esc;
    } else {
      out += esc;
    }
  }
  return out;
}

/**
 * Find matching closing delimiter index in `tokens` starting at `openIdx` (`{` or `(`).
 * @param {ReturnType<typeof tokenizeJavaScript>} tokens
 * @param {number} openIdx
 * @param {'{' | '('} openChar
 * @param {'}' | ')'} closeChar
 * @returns {number}
 */
function findMatchingToken(tokens, openIdx, openChar, closeChar) {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openChar) depth += 1;
    else if (t.type === 'punct' && t.value === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Parse a JS object literal token span `[openIdx .. closeIdx]` tolerantly (supports strict JSON
 * as well as JS single-quoted strings, unquoted keys, and trailing commas). Zero `eval`.
 * @param {ReturnType<typeof tokenizeJavaScript>} tokens
 * @param {number} openIdx
 * @param {number} closeIdx
 * @param {string} scriptText
 * @returns {Record<string, any> | null}
 */
function parseJsObjectLiteralTokens(tokens, openIdx, closeIdx, scriptText) {
  const raw = scriptText.slice(tokens[openIdx].start, tokens[closeIdx].end);
  try {
    const strict = JSON.parse(raw);
    if (strict && typeof strict === 'object' && !Array.isArray(strict)) return strict;
  } catch {
    // Fall through to recursive JS-literal reader.
  }

  let cursor = openIdx;

  function parseValue() {
    if (cursor > closeIdx) return undefined;
    const t = tokens[cursor];
    if (t.type === 'str') {
      cursor += 1;
      return decodeJsStringLiteral(t.value);
    }
    if (t.type === 'num') {
      cursor += 1;
      const n = Number(t.value);
      return Number.isFinite(n) ? n : undefined;
    }
    if (t.type === 'id') {
      cursor += 1;
      if (t.value === 'true') return true;
      if (t.value === 'false') return false;
      if (t.value === 'null') return null;
      return undefined;
    }
    if (t.type === 'punct' && t.value === '{') {
      const endTok = findMatchingToken(tokens, cursor, '{', '}');
      if (endTok < 0) return undefined;
      /** @type {Record<string, any>} */
      const obj = {};
      cursor += 1;

      const skipToNextProperty = () => {
        let dParen = 0;
        let dBrace = 0;
        let dBrack = 0;
        while (cursor < endTok) {
          const tk = tokens[cursor];
          if (tk.type === 'punct') {
            if (tk.value === '(') dParen += 1;
            else if (tk.value === ')' && dParen > 0) dParen -= 1;
            else if (tk.value === '{') dBrace += 1;
            else if (tk.value === '}' && dBrace > 0) dBrace -= 1;
            else if (tk.value === '[') dBrack += 1;
            else if (tk.value === ']' && dBrack > 0) dBrack -= 1;
            else if (tk.value === ',' && dParen === 0 && dBrace === 0 && dBrack === 0) break;
          }
          cursor += 1;
        }
      };

      while (cursor < endTok) {
        const keyTok = tokens[cursor];
        if (keyTok.type === 'punct' && keyTok.value === ',') {
          cursor += 1;
          continue;
        }
        let key = null;
        if (keyTok.type === 'str') key = decodeJsStringLiteral(keyTok.value);
        else if (keyTok.type === 'id' || keyTok.type === 'num') key = keyTok.value;
        else {
          skipToNextProperty();
          continue;
        }
        cursor += 1;
        if (cursor < endTok && tokens[cursor].type === 'punct' && tokens[cursor].value === ':') {
          cursor += 1;
          const val = parseValue();
          if (cursor < endTok && !(tokens[cursor].type === 'punct' && tokens[cursor].value === ',')) {
            skipToNextProperty();
          } else if (val !== undefined) {
            obj[key] = val;
          }
        } else {
          skipToNextProperty();
        }
      }
      cursor = endTok + 1;
      return obj;
    }
    if (t.type === 'punct' && t.value === '[') {
      const endTok = findMatchingToken(tokens, cursor, '[', ']');
      if (endTok < 0) return undefined;
      const arr = [];
      cursor += 1;
      while (cursor < endTok) {
        if (tokens[cursor].type === 'punct' && tokens[cursor].value === ',') {
          cursor += 1;
          continue;
        }
        const val = parseValue();
        arr.push(val);
      }
      cursor = endTok + 1;
      return arr;
    }
    cursor += 1;
    return undefined;
  }

  const parsed = parseValue();
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
}

/**
 * Check if token slice at `idx` matches an assignment target for `ytInitialData`,
 * returning the index of the `=` token or `-1`.
 * Supports:
 * - `(var|let|const)? ytInitialData =`
 * - `(window|globalThis|self).ytInitialData =`
 * - `(window|globalThis|self)['ytInitialData'] =`
 *
 * @param {ReturnType<typeof tokenizeJavaScript>} tokens
 * @param {number} idx
 * @returns {number}
 */
function matchInitialDataTarget(tokens, idx) {
  const t0 = tokens[idx];
  if (!t0) return -1;

  if (t0.type === 'id' && t0.value === 'ytInitialData') {
    const prev = tokens[idx - 1];
    // Skip `foo.ytInitialData` unless `window`/`globalThis`/`self`, skip property keys (`ytInitialData:`)
    if (prev && prev.type === 'punct' && prev.value === '.') return -1;
    const tNext = tokens[idx + 1];
    if (tNext?.type === 'punct' && tNext.value === '=') return idx + 1;
    return -1;
  }

  if (t0.type === 'id' && (t0.value === 'window' || t0.value === 'globalThis' || t0.value === 'self')) {
    const t1 = tokens[idx + 1];
    const t2 = tokens[idx + 2];
    const t3 = tokens[idx + 3];
    const t4 = tokens[idx + 4];
    if (
      t1?.type === 'punct' &&
      t1.value === '.' &&
      t2?.type === 'id' &&
      t2.value === 'ytInitialData' &&
      t3?.type === 'punct' &&
      t3.value === '='
    ) {
      return idx + 3;
    }
    if (
      t1?.type === 'punct' &&
      t1.value === '[' &&
      t2?.type === 'str' &&
      decodeJsStringLiteral(t2.value) === 'ytInitialData' &&
      t3?.type === 'punct' &&
      t3.value === ']' &&
      t4?.type === 'punct' &&
      t4.value === '='
    ) {
      return idx + 4;
    }
  }

  return -1;
}

/**
 * Serialize JSON safely for embedding inside an inline HTML `<script>` tag.
 * Escapes `<`, `\u2028`, and `\u2029` so `</script>` sequences cannot terminate the tag early.
 * @param {unknown} value
 * @returns {string}
 */
export function serializeJsonForInlineScript(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Locate and parse embedded `ytInitialData` inside YouTube HTML using WHATWG HTML5 AST + JS Lexer.
 * Supports object literal assignments and `JSON.parse('...')` expressions, bounded within `<script>`.
 * @param {string} htmlText
 * @returns {{ start: number, end: number, data: Record<string, any> } | null}
 */
export function locateInitialData(htmlText) {
  if (typeof htmlText !== 'string' || !htmlText.includes('ytInitialData')) return null;

  const doc = parseHtmlDocumentAst(htmlText);
  for (const block of doc.inlineScripts) {
    const scriptText = htmlText.slice(block.contentStart, block.contentEnd);
    if (!scriptText.includes('ytInitialData')) continue;

    const tokens = tokenizeJavaScript(scriptText);
    for (let i = 0; i < tokens.length; i += 1) {
      const eqIdx = matchInitialDataTarget(tokens, i);
      if (eqIdx < 0) continue;

      const rhsTok = tokens[eqIdx + 1];
      if (!rhsTok) continue;

      // Form 1: `= { ... }`
      if (rhsTok.type === 'punct' && rhsTok.value === '{') {
        const endTok = findMatchingToken(tokens, eqIdx + 1, '{', '}');
        if (endTok < 0) continue;
        const relStart = rhsTok.start;
        const relEnd = tokens[endTok].end;
        try {
          const parsed = JSON.parse(scriptText.slice(relStart, relEnd));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return {
              start: block.contentStart + relStart,
              end: block.contentStart + relEnd,
              data: parsed,
            };
          }
        } catch {
          // Try next candidate in this or subsequent <script>.
        }
      }

      // Form 2: `= JSON.parse('...')`
      if (
        rhsTok.type === 'id' &&
        rhsTok.value === 'JSON' &&
        tokens[eqIdx + 2]?.value === '.' &&
        tokens[eqIdx + 3]?.value === 'parse' &&
        tokens[eqIdx + 4]?.value === '(' &&
        tokens[eqIdx + 5]?.type === 'str' &&
        tokens[eqIdx + 6]?.value === ')'
      ) {
        try {
          const jsonStr = decodeJsStringLiteral(tokens[eqIdx + 5].value);
          const parsed = JSON.parse(jsonStr);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            return {
              start: block.contentStart + rhsTok.start,
              end: block.contentStart + tokens[eqIdx + 6].end,
              data: parsed,
            };
          }
        } catch {
          // Try next candidate.
        }
      }
    }
  }
  return null;
}

/**
 * Asynchronously locate, transform, and splice embedded `ytInitialData` inside HTML.
 * Never throws on malformed or non-matching HTML; returns original HTML on any fallback.
 *
 * @param {string} htmlText
 * @param {(initialData: Record<string, any>) => Promise<Record<string, any> | null>} transformFn
 * @returns {Promise<{ matched: boolean, patched: boolean, html: string }>}
 */
export async function patchInitialDataInHtml(htmlText, transformFn) {
  const located = locateInitialData(htmlText);
  if (!located) {
    return { matched: false, patched: false, html: htmlText };
  }

  const nextData = await transformFn(located.data);
  if (!nextData || nextData === located.data) {
    return { matched: true, patched: false, html: htmlText };
  }

  const serialized = serializeJsonForInlineScript(nextData);
  const patchedHtml = htmlText.slice(0, located.start) + serialized + htmlText.slice(located.end);
  return { matched: true, patched: true, html: patchedHtml };
}

/**
 * Extract `INNERTUBE_CONTEXT`, `INNERTUBE_API_KEY`, and BCP-47 `hl` from inline `ytcfg.set(...)`
 * calls (both object-literal and 2-argument forms), falling back to `<html lang="...">`.
 * @param {string} htmlText
 * @returns {{ context: Record<string, any> | null, api_key: string | null, hl: string | null }}
 */
export function extractYtcfgApiContext(htmlText) {
  if (typeof htmlText !== 'string') {
    return { context: null, api_key: null, hl: null };
  }

  const doc = parseHtmlDocumentAst(htmlText);
  let context = null;
  let apiKey = null;
  let hl = null;

  for (const block of doc.inlineScripts) {
    const scriptText = htmlText.slice(block.contentStart, block.contentEnd);
    if (!scriptText.includes('ytcfg')) continue;

    const tokens = tokenizeJavaScript(scriptText);
    for (let i = 0; i + 4 < tokens.length; i += 1) {
      if (
        tokens[i].type === 'id' &&
        tokens[i].value === 'ytcfg' &&
        tokens[i + 1].type === 'punct' &&
        tokens[i + 1].value === '.' &&
        tokens[i + 2].type === 'id' &&
        tokens[i + 2].value === 'set' &&
        tokens[i + 3].type === 'punct' &&
        tokens[i + 3].value === '('
      ) {
        const arg0 = tokens[i + 4];
        if (arg0.type === 'punct' && arg0.value === '{') {
          const objEnd = findMatchingToken(tokens, i + 4, '{', '}');
          if (objEnd > i + 4) {
            const obj = parseJsObjectLiteralTokens(tokens, i + 4, objEnd, scriptText);
            if (obj) {
              if (!context && obj.INNERTUBE_CONTEXT && typeof obj.INNERTUBE_CONTEXT === 'object') {
                context = obj.INNERTUBE_CONTEXT;
              }
              if (!apiKey && typeof obj.INNERTUBE_API_KEY === 'string' && obj.INNERTUBE_API_KEY) {
                apiKey = obj.INNERTUBE_API_KEY;
              }
              if (!hl) {
                const candidate = obj.HL || obj.INNERTUBE_CONTEXT?.client?.hl;
                if (typeof candidate === 'string' && candidate) hl = candidate;
              }
            }
          }
        } else if (
          arg0.type === 'str' &&
          tokens[i + 5]?.type === 'punct' &&
          tokens[i + 5].value === ',' &&
          tokens[i + 6]?.type === 'str'
        ) {
          const key = decodeJsStringLiteral(arg0.value);
          const val = decodeJsStringLiteral(tokens[i + 6].value);
          if (key === 'HL' && !hl && val) hl = val;
          else if (key === 'INNERTUBE_API_KEY' && !apiKey && val) apiKey = val;
        }
        if (context && apiKey && hl) break;
      }
    }
    if (context && apiKey && hl) break;
  }

  if (!hl && doc.htmlLang) {
    hl = doc.htmlLang;
  }

  return { context, api_key: apiKey, hl };
}
