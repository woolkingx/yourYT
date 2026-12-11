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
    unknown_error: '未知錯誤',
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
    ranking_quick_toggle: '100 分智慧重排',
    more_settings: '更多設定',
    more_settings_hint: '規則與進階選項 ›',
    options_page_title: 'yourYT — 統一規則表與 100 分重排設定',
    options_header: 'yourYT 管理中心',
    tab_overview: '統一規則表',
    tab_filters: '基礎與環境設定',
    tab_debug: 'Debug 診斷',
    profile_mgmt: 'Profile 管理',
    new_profile: '新增 Profile',
    export_json: '匯出 JSON',
    import_json: '匯入 JSON',
    default_rules_title: '預設動態規則（{count} 條）',
    custom_rules_title: '自訂規則（{count} 條）',
    custom_rules_empty: '尚未新增自訂規則，可直接在第一列新增。',
    btn_add_rule: '新增規則',
    btn_reset_defaults: '還原預設規則',
    btn_apply: '應用',
    btn_edit: '編輯',
    btn_delete: '刪除',
    btn_cancel: '取消',
    btn_reset_one: '還原',
    search_rules_ph: '搜尋自訂規則...',
    filter_action_all: '全部動作',
    col_switch: '啟用',
    col_field: '欄位',
    col_op: '邏輯',
    col_value: '數值 / 條件',
    col_action: '動作',
    col_weight: '加權 %',
    col_ctrl: '控制',
    f_is_short: 'Shorts 短片',
    f_is_ad: '廣告',
    f_is_mix: '合輯 Mix',
    f_is_live: '直播',
    f_is_members_only: '會員專屬',
    f_watched_percent: '已看進度 (%)',
    f_views: '觀看數',
    f_duration_sec: '片長 (秒)',
    f_age_hours: '發布距今 (小時)',
    f_history_loaded: '曝光次數 (loaded)',
    f_history_picked: '已中鍵開啟',
    f_base_score: '基礎分 (0-100)',
    f_spam_risk: '風控總分 (0-100)',
    f_spam_cluster_size: '協同洗版頻道數',
    f_spam_tag_stuffing: '標籤堆砌 (0-100)',
    f_spam_comment_skew: '互動偏態 (0-100)',
    f_title: '標題',
    f_channel: '頻道',
    f_any: '任意文字',
    f_tag: '標籤',
    f_video_id: '影片 ID',
    op_is: '是 (=)',
    op_is_not: '不是 (≠)',
    op_contains: '包含',
    op_not_contains: '不包含',
    op_gte: '≥',
    op_gt: '>',
    op_lte: '≤',
    op_lt: '<',
    op_progressive: '遞減 (每多1次)',
    op_regex: '正則 (進階)',
    act_drop: '移除 (Drop)',
    act_pin: '置頂護盾 (Pin)',
    act_boost: '加權 (Boost)',
    act_demote: '降權 (Demote)',
    bool_true: '是 (true)',
    bool_false: '否 (false)',
    add_val_ph: '輸入條件值（多詞可用 | 分隔）',
    ranking_title: '100 分加權重排引擎（100 分 = 100%）',
    ranking_enabled: '啟用 100 分加權重排',
    ranking_scopes: '重排作用範圍',
    weights_title: '5 維客觀基礎權重（合計自動歸一至 100%）',
    weights_total: '目前總和：{total}%',
    btn_normalize_100: '配平為 100%',
    w_views: '累積觀看',
    w_velocity: '年齡校正增速',
    w_engagement: '互動品質（有讚數時啟用）',
    w_recency: '新鮮度半衰期',
    w_duration: '時長甜區效用',
    param_half_life: '新鮮度半衰期 (小時)',
    param_mmr: 'MMR 相關性比重 (%)',
    param_max_ch: '同頻道連續上限',
    param_dur_min: '甜區最短 (秒)',
    param_dur_max: '甜區最長 (秒)',
    history_scroll_title: '冷卻快取、滾動保底與回饋',
    history_enabled: '啟用滑動視窗快取',
    history_ttl: 'TTL (小時)',
    scroll_floor_enabled: '啟用原生滾動畫面保底',
    scroll_floor_min: '單屏最少卡片數',
    scroll_floor_max: '最多連續自動觸發',
    fb_enabled: '啟用低頻負回饋',
    fb_block: '封鎖頻道時回傳',
    fb_rules: '命中內容規則時回傳',
    debug_stats_title: '本頁過濾統計（來源分頁：{scope}）',
    debug_logs_title: '系統 Logger 訊息（[yourYT]）',
    btn_refresh: '重新整理',
    btn_clear: '清空',
    btn_copy_json: '複製 JSON',
    debug_entries_title: '本次工作階段攔截明細（關閉 Firefox 自動清空）',
    col_dbg_rank: '順位',
    col_dbg_id: '影片 ID',
    col_dbg_title: '標題',
    col_dbg_weight_score: '加權 / 分數',
    col_dbg_rules: '命中規則',
    dbg_act_keep: '保留',
    dbg_act_dedup: '去重',
    dbg_reason_dedup: '同頁重複',
    debug_empty: '目前尚無攔截記錄。',
    no_logs: '(尚無系統日誌)',
    theme_auto: '主題：系統',
    theme_dark: '主題：深色',
    theme_light: '主題：淺色',
    theme_youtube: '主題：YouTube',
    conflict_count: '⚠ {count} 條衝突',
    conflict_duplicate: '重複規則（加權會重複疊乘）',
    conflict_conflict: '動作衝突（同條件互斥）',
    conflict_contradiction: '邏輯矛盾（可能全數過濾）',
    conflict_shadowed: '已被硬移除規則遮蔽（不會生效）',
    rule_note_hint: '備註：文字條件可用 | 分隔多詞（免寫正則）；加權 100% 為基準（加權 101–300%、降權 10–99%）。',
    err_empty_value: '數值／條件不可為空',
    err_text_too_long: '輸入文字過長（上限 {max} 字元）',
    err_empty_pipe_term: '多詞分隔符 | 不可留空（請避免開頭／結尾或連續 ||）',
    err_invalid_video_id: '影片 ID 不可包含空白字元',
    err_invalid_number: '請輸入有效數字',
    err_must_be_integer: '此欄位必須為整數（範圍 {min} ～ {max}）',
    err_out_of_range: '數值超出允許範圍（需介於 {min} ～ {max}）',
    err_invalid_bool: '此欄位僅支援布林值（是／否）',
    err_invalid_op: '邏輯運算子與此欄位型別不相容',
    err_progressive_action_invalid: '「遞減」邏輯僅適用於加權（Boost）或降權（Demote）動作',
    err_invalid_weight: '請輸入有效的加權百分比',
    err_boost_weight_range: '加權（Boost）必須介於 {min}% ～ {max}%',
    err_demote_weight_range: '降權（Demote）必須介於 {min}% ～ {max}%',
    err_duplicate_rule: '已存在完全相同的規則，請勿重複加入',
    err_weights_zero_sum: '5 維基礎權重不可全部為 0%',
    err_dur_sweet_order: '甜區最短片長必須小於最長片長',
    err_sys_range: '「{label}」超出範圍（需介於 {min} ～ {max}）',
    msg_saved: '✓ 已套用儲存',
    msg_imported: '✓ 已匯入設定檔',
    msg_exported: '已匯出 Profile 設定檔',
    msg_cleared_debug: '✓ 已清空本次工作階段 Debug 記錄',
    msg_copied_json: '已複製 Debug JSON 至剪貼簿',
    msg_rule_added: '✓ 已新增並套用規則',
    msg_rule_updated: '✓ 已更新並套用',
    msg_rule_deleted: '✓ 已刪除並套用',
    msg_defaults_restored: '✓ 已還原預設動態規則',
    msg_draft_reset: '已載入出廠預設值（按「應用」儲存）',
    msg_weights_normalized: '✓ 5 維權重已配平為 100%',
    msg_regex_syntax_err: '語法錯誤：{msg}',
    msg_profile_switched: '已切換 Profile',
    msg_profile_created: '已建立並切換至 {name}',
    msg_resumed: '已恢復過濾（重新整理頁面生效）',
    msg_paused: '已暫停過濾',
  },
  en: {
    loading_panel: 'Loading settings & page summary...',
    loading_options: 'Loading settings...',
    load_failed: 'Failed to load: {msg}',
    unknown_error: 'Unknown error',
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
    ranking_quick_toggle: '100-Pt Re-ranking',
    more_settings: 'More Settings',
    more_settings_hint: 'Rules & Advanced ›',
    options_page_title: 'yourYT — Unified Rule Base & 100-Pt Re-ranking',
    options_header: 'yourYT Settings',
    tab_overview: 'Rule Base',
    tab_filters: 'Base & Environment',
    tab_debug: 'Debug',
    profile_mgmt: 'Profile Management',
    new_profile: 'New Profile',
    export_json: 'Export JSON',
    import_json: 'Import JSON',
    default_rules_title: 'Default Dynamic Rules ({count})',
    custom_rules_title: 'Custom Rules ({count})',
    custom_rules_empty: 'No custom rules yet. Add one in the first row above.',
    btn_add_rule: 'Add Rule',
    btn_reset_defaults: 'Reset Defaults',
    btn_apply: 'Apply',
    btn_edit: 'Edit',
    btn_delete: 'Delete',
    btn_cancel: 'Cancel',
    btn_reset_one: 'Reset',
    search_rules_ph: 'Search custom rules...',
    filter_action_all: 'All Actions',
    col_switch: 'On',
    col_field: 'Field',
    col_op: 'Logic',
    col_value: 'Value',
    col_action: 'Action',
    col_weight: 'Weight %',
    col_ctrl: 'Control',
    f_is_short: 'Shorts',
    f_is_ad: 'Ads',
    f_is_mix: 'Mix',
    f_is_live: 'Live',
    f_is_members_only: 'Members-Only',
    f_watched_percent: 'Watched (%)',
    f_views: 'Views',
    f_duration_sec: 'Duration (sec)',
    f_age_hours: 'Age (hours)',
    f_history_loaded: 'Impressions (loaded)',
    f_history_picked: 'Picked (middle-click)',
    f_base_score: 'Base Score (0-100)',
    f_spam_risk: 'Spam Risk (0-100)',
    f_spam_cluster_size: 'Coord. Cluster Size',
    f_spam_tag_stuffing: 'Tag Stuffing (0-100)',
    f_spam_comment_skew: 'Comment Skew (0-100)',
    f_title: 'Title',
    f_channel: 'Channel',
    f_any: 'Any Text',
    f_tag: 'Tag',
    f_video_id: 'Video ID',
    op_is: 'is (=)',
    op_is_not: 'is not (≠)',
    op_contains: 'contains',
    op_not_contains: 'not contains',
    op_gte: '≥',
    op_gt: '>',
    op_lte: '≤',
    op_lt: '<',
    op_progressive: 'progressive',
    op_regex: 'regex (adv)',
    act_drop: 'Drop',
    act_pin: 'Pin (Shield)',
    act_boost: 'Boost',
    act_demote: 'Demote',
    bool_true: 'Yes (true)',
    bool_false: 'No (false)',
    add_val_ph: 'Value (separate multiple words with |)',
    ranking_title: '100-Point Re-ranking Engine (100 pts = 100%)',
    ranking_enabled: 'Enable 100-point weighted re-ranking',
    ranking_scopes: 'Re-ranking Scopes',
    weights_title: '5-Feature Objective Base Weights (100%)',
    weights_total: 'Current sum: {total}%',
    btn_normalize_100: 'Normalize to 100%',
    w_views: 'Views',
    w_velocity: 'Age-Adjusted Velocity',
    w_engagement: 'Engagement (when likes exist)',
    w_recency: 'Recency Half-Life',
    w_duration: 'Duration Sweet Spot',
    param_half_life: 'Recency half-life (hours)',
    param_mmr: 'MMR relevance share (%)',
    param_max_ch: 'Max consecutive channel',
    param_dur_min: 'Sweet-spot min (sec)',
    param_dur_max: 'Sweet-spot max (sec)',
    history_scroll_title: 'History Cooling, Scroll Floor & Feedback',
    history_enabled: 'Enable sliding-window cache',
    history_ttl: 'TTL (hours)',
    scroll_floor_enabled: 'Enable native-scroll floor',
    scroll_floor_min: 'Min visible cards',
    scroll_floor_max: 'Max auto-loads',
    fb_enabled: 'Enable rate-limited feedback',
    fb_block: 'Send on channel match',
    fb_rules: 'Send on content rule match',
    debug_stats_title: 'Page Filter Stats (tab scope: {scope})',
    debug_logs_title: 'System Logs ([yourYT])',
    btn_refresh: 'Refresh',
    btn_clear: 'Clear',
    btn_copy_json: 'Copy JSON',
    debug_entries_title: 'Session Intercepted Items (cleared when Firefox closes)',
    col_dbg_rank: 'Rank',
    col_dbg_id: 'Video ID',
    col_dbg_title: 'Title',
    col_dbg_weight_score: 'Weight / Score',
    col_dbg_rules: 'Matched Rules',
    dbg_act_keep: 'Keep',
    dbg_act_dedup: 'Dedup',
    dbg_reason_dedup: 'Duplicate in page',
    debug_empty: 'No intercepted items yet.',
    no_logs: '(no logs yet)',
    theme_auto: 'Theme: System',
    theme_dark: 'Theme: Dark',
    theme_light: 'Theme: Light',
    theme_youtube: 'Theme: YouTube',
    conflict_count: '⚠ {count} conflicts',
    conflict_duplicate: 'Duplicate rule (would double-multiply weight)',
    conflict_conflict: 'Action conflict on same condition',
    conflict_contradiction: 'Contradictory logic (drops all items)',
    conflict_shadowed: 'Shadowed by active hard drop',
    rule_note_hint: 'Note: Separate multiple text terms with | (no regex needed); 100% is neutral (Boost 101–300%, Demote 10–99%).',
    err_empty_value: 'Value cannot be empty',
    err_text_too_long: 'Text is too long (max {max} chars)',
    err_empty_pipe_term: 'Empty term around | separator (remove leading/trailing or consecutive ||)',
    err_invalid_video_id: 'Video ID cannot contain whitespace',
    err_invalid_number: 'Please enter a valid number',
    err_must_be_integer: 'Value must be an integer ({min} to {max})',
    err_out_of_range: 'Value out of allowed range ({min} to {max})',
    err_invalid_bool: 'Field requires a boolean value (Yes / No)',
    err_invalid_op: 'Logic operator is incompatible with this field type',
    err_progressive_action_invalid: 'Progressive logic is only allowed with Boost or Demote actions',
    err_invalid_weight: 'Please enter a valid weight percentage',
    err_boost_weight_range: 'Boost weight must be between {min}% and {max}%',
    err_demote_weight_range: 'Demote weight must be between {min}% and {max}%',
    err_duplicate_rule: 'An identical rule already exists',
    err_weights_zero_sum: '5-feature weights cannot all be 0%',
    err_dur_sweet_order: 'Sweet-spot min duration must be less than max duration',
    err_sys_range: '"{label}" is out of range ({min} to {max})',
    msg_saved: '✓ Saved',
    msg_imported: '✓ Settings imported',
    msg_exported: 'Exported profiles JSON',
    msg_cleared_debug: '✓ Session debug cleared',
    msg_copied_json: 'Copied Debug JSON to clipboard',
    msg_rule_added: '✓ Rule added & saved',
    msg_rule_updated: '✓ Rule updated & saved',
    msg_rule_deleted: '✓ Rule deleted & saved',
    msg_defaults_restored: '✓ Default dynamic rules restored',
    msg_draft_reset: 'Factory defaults loaded into row (click Apply to save)',
    msg_weights_normalized: '✓ Weights normalized to 100%',
    msg_regex_syntax_err: 'Syntax error: {msg}',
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
 * Apply `data-i18n` and `data-i18n-placeholder` across the document.
 */
export function applyDomI18n() {
  document.documentElement.lang = currentLang === 'zh_TW' ? 'zh-Hant' : 'en';
  for (const el of document.querySelectorAll('[data-i18n]')) {
    const key = el.getAttribute('data-i18n');
    if (key) el.textContent = t(key);
  }
  for (const el of document.querySelectorAll('[data-i18n-placeholder]')) {
    const key = el.getAttribute('data-i18n-placeholder');
    if (key) el.setAttribute('placeholder', t(key));
  }
}

/**
 * Initialize i18n from `browser.storage.local`, bind optional `<select>`, and notify on language change.
 * @param {HTMLSelectElement | null} selectEl
 * @param {(() => void) | null} [onChange]
 */
export async function initI18n(selectEl, onChange = null) {
  let pref = 'auto';
  try {
    const stored = await browser.storage.local.get(STORAGE_KEY_LANG);
    if (LANG_OPTIONS.some((o) => o.id === stored[STORAGE_KEY_LANG])) {
      pref = stored[STORAGE_KEY_LANG];
    }
  } catch {
    // Non-fatal fallback.
  }

  currentLang = resolveEffectiveLang(pref);
  applyDomI18n();

  if (selectEl) {
    while (selectEl.firstChild) selectEl.removeChild(selectEl.firstChild);
    for (const optDef of LANG_OPTIONS) {
      const opt = document.createElement('option');
      opt.value = optDef.id;
      opt.textContent = optDef.label;
      opt.selected = optDef.id === pref;
      selectEl.appendChild(opt);
    }
    selectEl.addEventListener('change', async () => {
      const nextPref = selectEl.value;
      currentLang = resolveEffectiveLang(nextPref);
      applyDomI18n();
      onChange?.();
      try {
        await browser.storage.local.set({ [STORAGE_KEY_LANG]: nextPref });
      } catch {
        // Non-fatal.
      }
    });
  }

  if (typeof browser !== 'undefined' && browser.storage?.onChanged) {
    browser.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[STORAGE_KEY_LANG]) return;
      const nextPref = changes[STORAGE_KEY_LANG].newValue || 'auto';
      currentLang = resolveEffectiveLang(nextPref);
      if (selectEl) selectEl.value = nextPref;
      applyDomI18n();
      onChange?.();
    });
  }
}
