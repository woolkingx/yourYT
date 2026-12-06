/**
 * Lightweight bilingual i18n helper (`zh_TW` / `en`) for popup & options UI.
 */

const STORAGE_KEY_LANG = 'youryt_ui_lang';

export const LANG_OPTIONS = Object.freeze([
  { id: 'auto', label: '🌐 Auto' },
  { id: 'zh_TW', label: '繁體中文' },
  { id: 'en', label: 'English' },
]);

const DICT = {
  zh_TW: {
    loading_panel: '正在載入設定與本頁狀態...',
    loading_options: '正在載入設定...',
    load_failed: '載入失敗：{msg}',
    retry: '重試',
    perm_missing: '尚未授權 YouTube 網站權限',
    perm_grant: '立即授權',
    perm_granted_hint: '已授權 YouTube 權限，請重新整理頁面',
    perm_denied_hint: '未取得 YouTube 權限',
    perm_failed_hint: '授權失敗：{msg}',
    enabled: '啟用中',
    paused: '已暫停',
    current_profile: '目前規則組',
    page_stats: '本頁過濾統計',
    idle: '待機中',
    retention: '保留率 {pct}',
    stat_total: '總計',
    stat_kept: '保留',
    stat_dedup: '去重',
    stat_cooldown: '冷卻',
    stat_excluded: '排除',
    stat_refill: '批數',
    stats_empty_hint: '尚未攔截到本頁清單（請開啟或重新整理 YouTube 頁面）。',
    stats_applied_hint: '目前套用 {name}（{scope}）',
    saved_instant_hint: '已即時儲存（重新整理頁面生效）',
    save_failed: '儲存失敗：{msg}',
    switch_failed: '切換失敗：{msg}',
    profile_switch_failed: '切換規則組失敗：{msg}',
    scopes_title: '作用範圍',
    scope_home: '首頁',
    scope_watch: '右側推薦',
    scope_search: '搜尋',
    scope_subs: '訂閱頁',
    quick_filters: '快速過濾開關',
    hide_shorts: '隱藏 Shorts',
    hide_ads: '隱藏廣告',
    hide_mix: '隱藏合輯 Mix',
    hide_live: '隱藏直播',
    hide_members: '隱藏會員專屬',
    more_settings: '更多設定',
    more_settings_hint: '規則與進階選項 ›',
    options_page_title: 'yourYT — 完整管理與長名單設定',
    options_header: 'yourYT 管理中心',
    tab_overview: '規則與 Profile',
    tab_filters: '關鍵字 / Regex 長名單',
    tab_debug: 'Debug 診斷',
    profile_mgmt: 'Profile 管理',
    new_profile: '新增 Profile',
    export_json: '匯出 JSON',
    import_json: '匯入 JSON',
    history_scroll_title: '冷卻快取與原生滾動保底',
    history_enabled: '啟用滑動視窗快取',
    history_picked: '排除已中鍵開啟',
    history_ttl: 'TTL (小時)',
    history_max_imp: '最大曝光次數',
    scroll_floor_enabled: '啟用原生滾動畫面保底',
    scroll_floor_min: '單屏最少卡片數',
    scroll_floor_max: '最多連續自動觸發',
    rules_thresholds_title: '類型與數值門檻',
    max_watched: '已看進度上限(%)',
    min_views: '最少觀看數',
    min_views_ph: '例如 10000，不限留空',
    min_dur: '最短片長(秒)',
    max_dur: '最長片長(秒)',
    max_age: '最舊發布距離',
    unlimited_ph: '不限',
    unit_hour: '小時',
    unit_day: '天',
    unit_week: '週',
    unit_month: '月',
    unit_year: '年',
    feedback_title: '良性雙向回饋（yt.feedback）',
    fb_enabled: '啟用低頻負回饋',
    fb_block: '封鎖頻道時回傳',
    fb_rules: '命中內容規則時回傳',
    rule_list_title: '過濾規則清單（{count} 筆）',
    mode_keyword: '關鍵字',
    mode_regex: 'Regex',
    target_any: '全域',
    target_title: '標題',
    target_channel: '頻道',
    add_rule_ph: '輸入關鍵字或 Regex（例：劇透、\\bclickbait\\b）',
    btn_apply: '套用',
    btn_regex_calc: 'Regex 計算器',
    btn_bulk: '批次',
    bulk_ph: '每行一筆，依上方模式與目標批次套用（支援 # 註解行）',
    btn_bulk_apply: '批次套用',
    btn_collapse: '收起',
    search_rules_ph: '搜尋清單內容...',
    filter_all: '全部規則',
    filter_keyword: '僅關鍵字',
    filter_regex: '僅 Regex',
    col_type: '類型',
    col_target: '目標',
    col_pattern: '規則內容',
    col_actions: '操作',
    rules_empty: '目前清單為空。',
    btn_edit: '編輯',
    btn_delete: '刪除',
    btn_cancel: '取消',
    debug_stats_title: '本頁過濾統計（來源分頁：{scope}）',
    debug_logs_title: '系統 Logger 訊息（[yourYT]）',
    btn_refresh: '重新整理',
    btn_clear: '清空',
    btn_copy_json: '複製 JSON',
    debug_entries_title: '本次工作階段攔截明細（關閉 Firefox 自動清空）',
    debug_empty: '目前尚無攔截記錄。',
    no_logs: '(尚無系統日誌)',
    rx_title: 'Regex 計算器',
    btn_close: '關閉',
    rx_samples_lbl: '想過濾的原文（可多行，每行一筆範例）',
    rx_samples_ph: '例：\n【劇透】鬼滅之刃 第12集\n【劇透】進擊的巨人 第34集',
    rx_neg_lbl: '不想誤殺的對照原文（選填，可多行）',
    rx_neg_ph: '例：\n動畫推薦 心得分享',
    rx_mode_any: '多詞任一命中 (A|B)',
    rx_mode_digits: '數字轉萬用 (\\d+)',
    rx_mode_affix: '共同前後綴 (.*)',
    rx_mode_exact: '整句完全符合 (^...$)',
    rx_anchor_start: '開頭 (^)',
    rx_anchor_end: '結尾 ($)',
    rx_ignore_case: '不分大小寫 (i)',
    rx_output_lbl: '生成的 Regex（可直接微調）',
    btn_ok_fill: 'OK（填入輸入框）',
    theme_auto: '主題：系統',
    theme_dark: '主題：深色',
    theme_light: '主題：淺色',
    theme_youtube: '主題：YouTube',
    msg_saved: '✓ 已套用儲存',
    msg_imported: '✓ 已匯入設定檔',
    msg_exported: '已匯出 Profile 設定檔',
    msg_cleared_debug: '✓ 已清空本次工作階段 Debug 記錄',
    msg_copied_json: '已複製 Debug JSON 至剪貼簿',
    msg_rule_added: '✓ 已新增並套用規則',
    msg_rule_updated: '✓ 已更新並套用',
    msg_rule_deleted: '✓ 已刪除並套用',
    msg_rule_exists: '已存在相同規則',
    msg_rule_empty: '規則內容不可為空',
    msg_bulk_added: '✓ 已批次套用 {count} 筆規則',
    msg_bulk_none: '沒有新增規則（可能皆已存在）',
    msg_keyword_slash_err: '關鍵字模式不可輸入 /.../ 格式，請切換為 Regex 模式',
    msg_regex_filled: '已將生成的 Regex 填入輸入框（按「套用」或 Enter 即可加入）',
    msg_regex_empty_err: '請先產生有效的 Regex',
    msg_regex_flags_err: 'Regex flags 僅支援 d/g/i/m/s/u/v/y',
    msg_regex_syntax_err: '語法錯誤：{msg}',
    rx_preview_empty: '請輸入範例原文以產生並預覽 Regex。',
    rx_pos_hit: '✓ 應過濾/命中',
    rx_pos_miss: '✕ 應過濾/未中',
    rx_neg_hit: '⚠ 對照/誤中',
    rx_neg_safe: '✓ 對照/安全放行',
    msg_profile_switched: '已切換 Profile',
    msg_profile_created: '已建立並切換至 {name}',
    msg_resumed: '已恢復過濾（重新整理頁面生效）',
    msg_paused: '已暫停過濾',
  },
  en: {
    loading_panel: 'Loading settings & page summary...',
    loading_options: 'Loading settings...',
    load_failed: 'Failed to load: {msg}',
    retry: 'Retry',
    perm_missing: 'YouTube site permission required',
    perm_grant: 'Grant Access',
    perm_granted_hint: 'Permission granted. Reload YouTube tab to apply.',
    perm_denied_hint: 'YouTube permission not granted',
    perm_failed_hint: 'Permission failed: {msg}',
    enabled: 'Active',
    paused: 'Paused',
    current_profile: 'Active Profile',
    page_stats: 'Page Filter Stats',
    idle: 'Idle',
    retention: 'Kept {pct}',
    stat_total: 'Total',
    stat_kept: 'Kept',
    stat_dedup: 'Dedup',
    stat_cooldown: 'Cooled',
    stat_excluded: 'Rules',
    stat_refill: 'Batches',
    stats_empty_hint: 'No feed intercepted yet (open or reload a YouTube page).',
    stats_applied_hint: 'Profile: {name} ({scope})',
    saved_instant_hint: 'Saved automatically (reload YouTube to apply)',
    save_failed: 'Save failed: {msg}',
    switch_failed: 'Toggle failed: {msg}',
    profile_switch_failed: 'Switch profile failed: {msg}',
    scopes_title: 'Scopes',
    scope_home: 'Home',
    scope_watch: 'Watch Next',
    scope_search: 'Search',
    scope_subs: 'Subscriptions',
    quick_filters: 'Quick Filters',
    hide_shorts: 'Hide Shorts',
    hide_ads: 'Hide Ads',
    hide_mix: 'Hide Mixes',
    hide_live: 'Hide Live',
    hide_members: 'Members-Only',
    more_settings: 'More Settings',
    more_settings_hint: 'Rules & Advanced ›',
    options_page_title: 'yourYT — Rules & Advanced Settings',
    options_header: 'yourYT Settings',
    tab_overview: 'Rules & Profiles',
    tab_filters: 'Keywords & Regex List',
    tab_debug: 'Debug',
    profile_mgmt: 'Profile Management',
    new_profile: 'New Profile',
    export_json: 'Export JSON',
    import_json: 'Import JSON',
    history_scroll_title: 'History Cooling & Native Scroll Floor',
    history_enabled: 'Enable sliding-window cache',
    history_picked: 'Exclude middle-clicked videos',
    history_ttl: 'TTL (hours)',
    history_max_imp: 'Max impressions',
    scroll_floor_enabled: 'Enable native-scroll floor',
    scroll_floor_min: 'Min visible cards',
    scroll_floor_max: 'Max auto-loads',
    rules_thresholds_title: 'Types & Thresholds',
    max_watched: 'Max watched (%)',
    min_views: 'Min views',
    min_views_ph: 'e.g. 10000, blank = any',
    min_dur: 'Min duration (sec)',
    max_dur: 'Max duration (sec)',
    max_age: 'Max publish age',
    unlimited_ph: 'Any',
    unit_hour: 'Hours',
    unit_day: 'Days',
    unit_week: 'Weeks',
    unit_month: 'Months',
    unit_year: 'Years',
    feedback_title: 'Negative Feedback (yt.feedback)',
    fb_enabled: 'Enable rate-limited feedback',
    fb_block: 'Send on channel match',
    fb_rules: 'Send on content rule match',
    rule_list_title: 'Filter Rules ({count})',
    mode_keyword: 'Keyword',
    mode_regex: 'Regex',
    target_any: 'Any',
    target_title: 'Title',
    target_channel: 'Channel',
    add_rule_ph: 'Enter keyword or Regex (e.g. spoiler, \\bclickbait\\b)',
    btn_apply: 'Apply',
    btn_regex_calc: 'Regex Helper',
    btn_bulk: 'Bulk',
    bulk_ph: 'One rule per line using mode/target above (# comments supported)',
    btn_bulk_apply: 'Apply Bulk',
    btn_collapse: 'Close',
    search_rules_ph: 'Search rules...',
    filter_all: 'All Rules',
    filter_keyword: 'Keywords Only',
    filter_regex: 'Regex Only',
    col_type: 'Type',
    col_target: 'Target',
    col_pattern: 'Pattern',
    col_actions: 'Actions',
    rules_empty: 'No rules configured.',
    btn_edit: 'Edit',
    btn_delete: 'Delete',
    btn_cancel: 'Cancel',
    debug_stats_title: 'Page Filter Stats (tab scope: {scope})',
    debug_logs_title: 'System Logs ([yourYT])',
    btn_refresh: 'Refresh',
    btn_clear: 'Clear',
    btn_copy_json: 'Copy JSON',
    debug_entries_title: 'Session Intercepted Items (cleared when Firefox closes)',
    debug_empty: 'No intercepted items yet.',
    no_logs: '(no logs yet)',
    rx_title: 'Regex Calculator',
    btn_close: 'Close',
    rx_samples_lbl: 'Text to match (one example per line)',
    rx_samples_ph: 'e.g.\n[Spoiler] Episode 12\n[Spoiler] Episode 34',
    rx_neg_lbl: 'Text that must NOT match (optional)',
    rx_neg_ph: 'e.g.\nAnime Review & Thoughts',
    rx_mode_any: 'Match any (A|B)',
    rx_mode_digits: 'Wildcard digits (\\d+)',
    rx_mode_affix: 'Common prefix/suffix (.*)',
    rx_mode_exact: 'Exact full match (^...$)',
    rx_anchor_start: 'Start (^)',
    rx_anchor_end: 'End ($)',
    rx_ignore_case: 'Ignore case (i)',
    rx_output_lbl: 'Generated Regex (editable)',
    btn_ok_fill: 'OK (Fill Input)',
    theme_auto: 'Theme: System',
    theme_dark: 'Theme: Dark',
    theme_light: 'Theme: Light',
    theme_youtube: 'Theme: YouTube',
    msg_saved: '✓ Saved',
    msg_imported: '✓ Settings imported',
    msg_exported: 'Exported profiles JSON',
    msg_cleared_debug: '✓ Session debug cleared',
    msg_copied_json: 'Copied Debug JSON to clipboard',
    msg_rule_added: '✓ Rule added & saved',
    msg_rule_updated: '✓ Rule updated & saved',
    msg_rule_deleted: '✓ Rule deleted & saved',
    msg_rule_exists: 'Rule already exists',
    msg_rule_empty: 'Rule cannot be empty',
    msg_bulk_added: '✓ Added {count} rules',
    msg_bulk_none: 'No new rules added (duplicates skipped)',
    msg_keyword_slash_err: 'Keywords cannot use /.../ syntax; switch to Regex mode',
    msg_regex_filled: 'Regex filled into input (press Apply or Enter to add)',
    msg_regex_empty_err: 'Generate a valid Regex first',
    msg_regex_flags_err: 'Regex flags only allow d/g/i/m/s/u/v/y',
    msg_regex_syntax_err: 'Syntax error: {msg}',
    rx_preview_empty: 'Enter sample text to generate & preview Regex.',
    rx_pos_hit: '✓ Matched',
    rx_pos_miss: '✕ Missed',
    rx_neg_hit: '⚠ False Positive',
    rx_neg_safe: '✓ Safe Pass',
    msg_profile_switched: 'Switched profile',
    msg_profile_created: 'Created & switched to {name}',
    msg_resumed: 'Filtering resumed (reload YouTube to apply)',
    msg_paused: 'Filtering paused',
  },
};

let currentLang = 'en';

export function resolveEffectiveLang(pref) {
  if (pref === 'zh_TW' || pref === 'en') return pref;
  try {
    const uiLang = (browser?.i18n?.getUILanguage?.() || navigator.language || 'en').toLowerCase();
    return uiLang.startsWith('zh') ? 'zh_TW' : 'en';
  } catch {
    return 'en';
  }
}

export function getLang() {
  return currentLang;
}

/**
 * Translate key with optional `{var}` interpolation.
 * @param {string} key
 * @param {Record<string, string | number>} [vars]
 * @returns {string}
 */
export function t(key, vars) {
  const table = DICT[currentLang] || DICT.en;
  let str = table[key] ?? DICT.en[key] ?? key;
  if (vars) {
    for (const [k, v] of Object.entries(vars)) {
      str = str.replaceAll(`{${k}}`, String(v));
    }
  }
  return str;
}

/**
 * Apply `data-i18n`, `data-i18n-placeholder`, `data-i18n-title` attributes inside `root`.
 * @param {ParentNode} [root]
 */
export function applyI18nToDom(root = document) {
  for (const el of root.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  }
  for (const el of root.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  }
  for (const el of root.querySelectorAll('[data-i18n-title]')) {
    const key = el.getAttribute('data-i18n-title');
    if (key) el.setAttribute('title', t(key));
  }
  document.documentElement.lang = currentLang === 'zh_TW' ? 'zh-Hant' : 'en';
}

/**
 * Initialize i18n from `browser.storage.local`, bind optional `<select>`, and notify on language change.
 * @param {HTMLSelectElement | null} selectEl
 * @param {() => void} [onChange]
 */
export async function initI18n(selectEl, onChange) {
  if (selectEl) {
    while (selectEl.firstChild) selectEl.removeChild(selectEl.firstChild);
    for (const opt of LANG_OPTIONS) {
      const el = document.createElement('option');
      el.value = opt.id;
      el.textContent = opt.label;
      selectEl.appendChild(el);
    }
  }

  let pref = 'auto';
  try {
    const stored = await browser.storage.local.get(STORAGE_KEY_LANG);
    if (typeof stored?.[STORAGE_KEY_LANG] === 'string') {
      pref = stored[STORAGE_KEY_LANG];
    }
  } catch {
    // Ignore storage read failure.
  }

  currentLang = resolveEffectiveLang(pref);
  applyI18nToDom();
  if (selectEl) {
    selectEl.value = pref;
    selectEl.addEventListener('change', async (e) => {
      const nextPref = /** @type {HTMLSelectElement} */ (e.target).value;
      currentLang = resolveEffectiveLang(nextPref);
      applyI18nToDom();
      onChange?.();
      try {
        await browser.storage.local.set({ [STORAGE_KEY_LANG]: nextPref });
      } catch {
        // Ignore storage write failure.
      }
    });
  }

  if (browser?.storage?.onChanged) {
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY_LANG]) return;
      const nextPref = changes[STORAGE_KEY_LANG].newValue || 'auto';
      currentLang = resolveEffectiveLang(nextPref);
      applyI18nToDom();
      if (selectEl && selectEl.value !== nextPref) selectEl.value = nextPref;
      onChange?.();
    });
  }
}
