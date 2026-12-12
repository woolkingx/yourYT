/**
 * @fileoverview Tab 3: Session-only Debug Diagnostics view (`debug-view.mjs`).
 * Displays independent `Video ID` column and Rule-Table-aligned action/weight/matched columns.
 */

import { t } from '../i18n.mjs';
import { clearChildren, createEl } from '../shared/ui-metadata.mjs';
import { rpc } from '../shared/ui-rpc.mjs';

/**
 * Create Tab 3 Debug view controller.
 * @param {{ showNotice: (msg: string, isError?: boolean) => void }} ctx
 */
export function createDebugView({ showNotice }) {
  const $ = (id) => document.getElementById(id);
  let lastSummary = null;

  function renderSummary(summary) {
    lastSummary = summary;
    const scopeEl = $('debug-scope');
    if (scopeEl) scopeEl.textContent = summary?.scope || 'idle';

    const st = summary?.stats;
    if (!st || st.received === 0) {
      $('debug-retention').textContent = t('idle');
      $('dbg-stat-total').textContent = '0';
      $('dbg-stat-kept').textContent = '0';
      $('dbg-stat-dedup').textContent = '0';
      $('dbg-stat-cooldown').textContent = '0';
      $('dbg-stat-excluded').textContent = '0';
      $('dbg-stat-refill').textContent = '0';
    } else {
      const total = st.received || 0;
      const kept = st.kept || 0;
      const byRule = st.by_rule || {};
      const dedup = byRule.intra_page_dedup || 0;
      const cooldown = (byRule.default_history_max_drop || 0) + (byRule.default_exclude_picked || 0);
      const other = Math.max(0, (st.filtered || 0) - dedup - cooldown);
      $('debug-retention').textContent = t('retention', {
        pct: total > 0 ? `${Math.round((kept / total) * 100)}%` : '0%',
      });
      $('dbg-stat-total').textContent = String(total);
      $('dbg-stat-kept').textContent = String(kept);
      $('dbg-stat-dedup').textContent = String(dedup);
      $('dbg-stat-cooldown').textContent = String(cooldown);
      $('dbg-stat-excluded').textContent = String(other);
      $('dbg-stat-refill').textContent = String(st.ranked || 0);
    }

    const logsEl = $('debug-logs');
    if (logsEl) {
      const logs = Array.isArray(summary?.debug_logs) ? summary.debug_logs : [];
      logsEl.textContent = logs.join('\n') || '—';
    }

    const decisions = Array.isArray(summary?.rpc_decisions) ? summary.rpc_decisions : [];
    const wrap = $('debug-table-wrap');
    const emptyEl = $('debug-empty');
    const tbody = $('debug-list');
    clearChildren(tbody);

    if (decisions.length === 0) {
      if (wrap) wrap.hidden = true;
      if (emptyEl) emptyEl.hidden = false;
      return;
    }

    if (wrap) wrap.hidden = false;
    if (emptyEl) emptyEl.hidden = true;

    for (const d of decisions) {
      const origR = Number(d.original_rank ?? d.index ?? 0) + 1;
      const newR = Number(d.new_rank ?? origR - 1) + 1;
      const delta = origR - newR;
      const deltaText = delta > 0 ? `+${delta}` : delta < 0 ? String(delta) : '0';

      const actBadge = createEl('span', {
        className: `badge act-${d.action || 'kept'}`,
        textContent: String(d.action || 'kept'),
      });

      const scoreText = `${Math.round(d.weight ?? 100)}% · b=${(d.base_score ?? 0).toFixed(1)} → f=${(d.final_score ?? 0).toFixed(1)}`;
      const matched = Array.isArray(d.matched_rules) && d.matched_rules.length > 0
        ? d.matched_rules.join(', ')
        : String(d.reason || '—');

      const tr = createEl('tr', {}, [
        createEl('td', { className: 'cell-mono', textContent: `#${origR} → #${newR} (${deltaText})` }),
        createEl('td', { className: 'cell-mono', textContent: String(d.video_id || '') }),
        createEl('td', { textContent: String(d.title || '') }),
        createEl('td', {}, [actBadge]),
        createEl('td', { className: 'cell-mono', textContent: scoreText }),
        createEl('td', { className: 'cell-mono', textContent: matched }),
      ]);
      tbody.appendChild(tr);
    }
  }

  async function refresh() {
    try {
      const summary = await rpc('yt.ui.getPageSummary', {});
      renderSummary(summary);
    } catch (err) {
      showNotice(err.message, true);
    }
  }

  function bindEvents() {
    $('debug-refresh-btn')?.addEventListener('click', () => void refresh());
    $('debug-clear-btn')?.addEventListener('click', async () => {
      try {
        await rpc('yt.ui.clearDebug', {});
        await refresh();
      } catch (err) {
        showNotice(err.message, true);
      }
    });
    $('debug-copy-btn')?.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(JSON.stringify(lastSummary || {}, null, 2));
        showNotice(t('msg_copied_json'));
      } catch (err) {
        showNotice(err.message, true);
      }
    });
  }

  return {
    bindEvents,
    renderSummary,
    refresh,
  };
}
