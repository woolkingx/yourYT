/**
 * @fileoverview Tab 4: Persistent VideoRecord History Inspector (`history-view.mjs`).
 * Supports search, state filters (`shown`, `api_loaded`, `picked`, `watched`, `blocked`, `dropped`),
 * single/all deletion, expired pruning, and JSON export/import (`[INV-03]`).
 */

import { t } from '../i18n.mjs';
import { clearChildren, createEl, formatLocalTime } from '../shared/ui-metadata.mjs';
import { rpc } from '../shared/ui-rpc.mjs';

/**
 * Create Tab 4 Persistent History controller.
 * @param {{ showNotice: (msg: string, isError?: boolean) => void }} ctx
 */
export function createHistoryView({ showNotice }) {
  const $ = (id) => document.getElementById(id);

  function renderRecords(total, records) {
    const badge = $('hist-total-badge');
    if (badge) badge.textContent = t('hist_total_count', { count: total });

    const wrap = $('hist-table-wrap');
    const emptyEl = $('hist-empty');
    const tbody = $('hist-list');
    clearChildren(tbody);

    if (!records || records.length === 0) {
      if (wrap) wrap.hidden = true;
      if (emptyEl) emptyEl.hidden = false;
      return;
    }

    if (wrap) wrap.hidden = false;
    if (emptyEl) emptyEl.hidden = true;

    for (const r of records) {
      const titleBlock = createEl('div', {}, [
        createEl('div', { textContent: r.title || t('hist_no_title') }),
        createEl('div', { className: 'meta', textContent: r.channel_name || '' }),
      ]);

      const countsText = `shown:${r.shown_count ?? 0} / api:${r.api_count ?? 0} / drop:${r.dropped_count ?? 0}`;

      const flags = [];
      if (r.picked) flags.push(createEl('span', { className: 'badge act-boost', textContent: t('hist_badge_picked') }));
      if ((r.watched_percent ?? 0) > 0) {
        flags.push(createEl('span', { className: 'badge', textContent: t('hist_badge_watched', { pct: r.watched_percent }) }));
      }
      if (r.blocked) flags.push(createEl('span', { className: 'badge act-drop', textContent: t('hist_badge_blocked') }));
      if (flags.length === 0) flags.push(createEl('span', { className: 'meta', textContent: '—' }));

      const lastDesc = `${r.last_action || 'kept'} (${Math.round(r.last_weight ?? 100)}%) · ${formatLocalTime(r.last_seen_at)}`;

      const delBtn = createEl('button', {
        type: 'button',
        className: 'btn danger',
        textContent: t('btn_delete'),
      });
      delBtn.addEventListener('click', async () => {
        try {
          await rpc('yt.history.clearRecords', { mode: 'single', video_id: r.video_id });
          await refresh();
        } catch (err) {
          showNotice(err.message, true);
        }
      });

      const tr = createEl('tr', {}, [
        createEl('td', { className: 'cell-mono', textContent: r.video_id }),
        createEl('td', {}, [titleBlock]),
        createEl('td', { className: 'cell-mono', textContent: countsText }),
        createEl('td', { className: 'row' }, flags),
        createEl('td', { className: 'meta', textContent: lastDesc }),
        createEl('td', {}, [delBtn]),
      ]);
      tbody.appendChild(tr);
    }
  }

  async function refresh() {
    try {
      const search = $('hist-search')?.value || '';
      const filter = $('hist-filter')?.value || 'all';
      const res = await rpc('yt.history.listRecords', {
        search,
        filter,
        sort: 'last_seen_desc',
        limit: 200,
        offset: 0,
      });
      renderRecords(res.total || 0, res.records || []);
    } catch (err) {
      showNotice(err.message, true);
    }
  }

  function bindEvents() {
    let searchTimer = null;
    $('hist-search')?.addEventListener('input', () => {
      if (searchTimer !== null) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        searchTimer = null;
        void refresh();
      }, 220);
    });
    $('hist-filter')?.addEventListener('change', () => void refresh());
    $('hist-refresh-btn')?.addEventListener('click', () => void refresh());

    $('hist-prune-btn')?.addEventListener('click', async () => {
      try {
        const res = await rpc('yt.history.clearRecords', { mode: 'expired' });
        showNotice(t('msg_hist_pruned', { count: res.removed || 0 }));
        await refresh();
      } catch (err) {
        showNotice(err.message, true);
      }
    });

    $('hist-clear-btn')?.addEventListener('click', async () => {
      if (!window.confirm(t('hist_confirm_clear'))) return;
      try {
        const res = await rpc('yt.history.clearRecords', { mode: 'all' });
        showNotice(t('msg_hist_cleared', { count: res.removed || 0 }));
        await refresh();
      } catch (err) {
        showNotice(err.message, true);
      }
    });

    $('hist-export-btn')?.addEventListener('click', async () => {
      try {
        const res = await rpc('yt.history.exportImport', { op: 'export' });
        const blob = new Blob(
          [JSON.stringify({ version: 1, exported_at: Date.now(), records: res.records || [] }, null, 2)],
          { type: 'application/json' },
        );
        const url = URL.createObjectURL(blob);
        const a = createEl('a', { href: url, download: 'yourYT-history.json' });
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
      } catch (err) {
        showNotice(err.message, true);
      }
    });

    $('hist-import-btn')?.addEventListener('click', () => {
      $('hist-import-file')?.click();
    });

    $('hist-import-file')?.addEventListener('change', async (e) => {
      const file = /** @type {HTMLInputElement} */ (e.target).files?.[0];
      if (!file) return;
      try {
        const parsed = JSON.parse(await file.text());
        const records = Array.isArray(parsed?.records) ? parsed.records : Array.isArray(parsed) ? parsed : [];
        const res = await rpc('yt.history.exportImport', {
          op: 'import',
          merge: true,
          data: { version: 1, records },
        });
        showNotice(t('msg_hist_imported', { count: res.imported || 0 }));
        await refresh();
      } catch (err) {
        showNotice(err.message, true);
      } finally {
        /** @type {HTMLInputElement} */ (e.target).value = '';
      }
    });
  }

  return {
    bindEvents,
    refresh,
  };
}
