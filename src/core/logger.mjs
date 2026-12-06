/**
 * Lightweight structured logger with bounded ring buffer.
 * Pure ESM with zero browser/Node globals.
 */

const MAX_LOGS = 80;

/**
 * Create a bounded logger for a specific layer/component.
 * @param {string} scope
 * @param {(line: string) => void} [onLog]
 */
export function createLogger(scope, onLog) {
  /** @type {string[]} */
  const buffer = [];

  /**
   * @param {'INFO' | 'WARN' | 'ERROR'} level
   * @param {string} message
   * @param {unknown} [detail]
   */
  function emit(level, message, detail) {
    const ts = new Date().toISOString().slice(11, 19);
    const suffix = detail !== undefined ? ` ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : '';
    const line = `[${ts}] [${scope}] [${level}] ${message}${suffix}`;
    buffer.push(line);
    if (buffer.length > MAX_LOGS) {
      buffer.shift();
    }
    if (onLog) {
      onLog(line);
    }
    if (level === 'ERROR') {
      console.error(`[yourYT] ${line}`);
    } else if (level === 'WARN') {
      console.warn(`[yourYT] ${line}`);
    } else {
      console.log(`[yourYT] ${line}`);
    }
    return line;
  }

  return Object.freeze({
    info: (msg, detail) => emit('INFO', msg, detail),
    warn: (msg, detail) => emit('WARN', msg, detail),
    error: (msg, detail) => emit('ERROR', msg, detail),
    getLogs: () => [...buffer],
    clear: () => {
      buffer.length = 0;
    },
  });
}
