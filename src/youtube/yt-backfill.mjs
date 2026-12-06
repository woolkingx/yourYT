/**
 * `yt.backfill` node: bounded continuation page fetching under identical filter rules.
 * Never fabricates InnerTube headers from scratch; delegates actual HTTP fetch to an
 * injected Main World template cloner.
 */

/**
 * @param {{
 *   fetchContinuation: (token: string) => Promise<Record<string, any> | null>,
 *   extractCardsWithRaw: (payload: { scope: any, raw_json: Record<string, any> }) => { cards: any[], continuation_token: string | null, raw_nodes_by_id: Record<string, any> },
 *   queryHistoryState: (ids: string[]) => Promise<Record<string, any>>,
 *   evaluateBatch: (payload: any) => { kept_video_ids: string[], excluded_video_ids: string[], stats: any }
 * }} deps
 */
export function createYtBackfill(deps) {
  /**
   * @param {{
   *   scope: 'home' | 'watch_next' | 'search' | 'subscriptions',
   *   kept_count: number,
   *   continuation_token: string | null,
   *   pages_fetched?: number,
   *   profile: Record<string, any>
   * }} payload
   */
  async function fillIfNeeded(payload) {
    const { scope, profile } = payload;
    const backfillCfg = profile?.backfill || {};
    const keptVideoIds = [];
    const collectedRawJsonPages = [];

    if (!backfillCfg.enabled || !profile?.scopes?.[scope]) {
      return { kept_video_ids: keptVideoIds, pages_fetched: payload.pages_fetched || 0, stopped_reason: 'disabled', pages: collectedRawJsonPages };
    }

    const minCards = typeof backfillCfg.min_cards === 'number' ? backfillCfg.min_cards : 16;
    const maxPages = typeof backfillCfg.max_pages === 'number' ? backfillCfg.max_pages : 5;
    let totalKept = payload.kept_count;
    let pagesFetched = typeof payload.pages_fetched === 'number' ? payload.pages_fetched : 0;
    let token = payload.continuation_token;

    if (totalKept >= minCards) {
      return { kept_video_ids: keptVideoIds, pages_fetched: pagesFetched, stopped_reason: 'enough_cards', pages: collectedRawJsonPages };
    }
    if (!token) {
      return { kept_video_ids: keptVideoIds, pages_fetched: pagesFetched, stopped_reason: 'no_continuation', pages: collectedRawJsonPages };
    }
    if (pagesFetched >= maxPages) {
      return { kept_video_ids: keptVideoIds, pages_fetched: pagesFetched, stopped_reason: 'max_pages_reached', pages: collectedRawJsonPages };
    }

    while (totalKept < minCards && pagesFetched < maxPages && token) {
      const rawPage = await deps.fetchContinuation(token);
      pagesFetched += 1;
      if (!rawPage) {
        token = null;
        break;
      }

      const extracted = deps.extractCardsWithRaw({ scope, raw_json: rawPage });
      const ids = extracted.cards.map((c) => c.video_id);
      const historyEntries = ids.length > 0 ? await deps.queryHistoryState(ids) : {};
      const evalResult = deps.evaluateBatch({
        scope,
        cards: extracted.cards,
        history_entries: historyEntries,
        profile,
        raw_nodes_by_id: extracted.raw_nodes_by_id,
      });

      keptVideoIds.push(...evalResult.kept_video_ids);
      totalKept += evalResult.kept_video_ids.length;
      collectedRawJsonPages.push({
        raw_json: rawPage,
        excluded_video_ids: evalResult.excluded_video_ids,
        stats: evalResult.stats,
      });
      token = extracted.continuation_token;
    }

    let stoppedReason = 'enough_cards';
    if (totalKept < minCards) {
      stoppedReason = !token ? 'no_continuation' : 'max_pages_reached';
    }

    return {
      kept_video_ids: keptVideoIds,
      pages_fetched: pagesFetched,
      stopped_reason: stoppedReason,
      pages: collectedRawJsonPages,
    };
  }

  return Object.freeze({
    fillIfNeeded,
  });
}
