// Clarity's project export accepts one to three rolling days. Request one
// private, undimensioned summary for all admins. Never proxy the raw response.
const EXPORT_URL = 'https://www.clarity.ms/export-data/api/v1/project-live-insights?numOfDays=3';
const HOUR = 60 * 60 * 1000;
function decimal(value, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(\.\d+)?$/.test(value))) return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n <= max ? n : null;
}
function count(n) {
  const value = decimal(n);
  return Number.isSafeInteger(value) ? value : null;
}
function clarityMetrics(data) {
  if (!Array.isArray(data)) return null;
  // A breakdown by page/device cannot be averaged to get a project total.
  function single(metric) {
    const groups = data.filter(r => r?.metricName === metric);
    const rows = groups.length === 1 && groups[0].information;
    return Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  }
  const traffic = single('Traffic');
  const sessions = count(traffic?.totalSessionCount);
  if (sessions == null) return null;
  function affected(metric) {
    const item = single(metric);
    // sessionsCount is the denominator. subTotal counts events, including
    // repeated clicks in one session. Neither is the affected-session rate.
    if (!sessions || count(item?.sessionsCount) === 0) return null;
    return decimal(item?.sessionsWithMetricPercentage, 100);
  }
  return {
    // Microsoft's published example uses two older spellings.
    sessions, users: count(traffic.distinctUserCount ?? traffic.distantUserCount),
    pagesPerSession: sessions ? decimal(traffic.pagesPerSessionPercentage ?? traffic.PagesPerSessionPercentage) : null,
    scrollDepth: sessions ? decimal(single('ScrollDepth')?.averageScrollDepth, 100) : null,
    deadClicks: affected('DeadClickCount'), quickReturns: affected('QuickbackClick'),
    rageClicks: affected('RageClickCount'), scriptErrors: affected('ScriptErrorCount'),
  };
}

function createClarityReport({ env = process.env, fetcher = fetch, now = Date.now } = {}) {
  const token = env.CLARITY_API_TOKEN?.trim();
  let inFlight, lastGood, cached, nextRead = 0;
  function unavailable(reason) {
    if (reason === 'authorization') lastGood = null;
    if (lastGood && now() - Date.parse(lastGood.fetchedAt) < 24 * HOUR) {
      return { ...lastGood, stale: true, reason };
    }
    return { available: false, reason };
  }
  async function refresh() {
    // Ten exports per project per day. Share successes, retries and cooldowns.
    nextRead = now() + 3 * HOUR;
    try {
      const response = await fetcher(EXPORT_URL, {
        method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        signal: AbortSignal.timeout(12000),
      });
      if (response.status === 429) {
        nextRead = now() + 24 * HOUR;
        return unavailable('quota');
      }
      if (response.status === 401 || response.status === 403) return unavailable('authorization');
      if (!response.ok) return unavailable('unavailable');
      const metrics = clarityMetrics(await response.json());
      if (!metrics) return unavailable('incomplete');
      nextRead = now() + 6 * HOUR;
      lastGood = { available: true, hours: 72, fetchedAt: new Date(now()).toISOString(), stale: false, metrics };
      return lastGood;
    } catch {
      return unavailable('unavailable');
    }
  }
  return async function report() {
    if (!token) return { available: false, reason: 'disconnected' };
    if (inFlight) return inFlight;
    if (cached && now() < nextRead) {
      if (cached.stale && now() - Date.parse(cached.fetchedAt) >= 24 * HOUR) cached = unavailable(cached.reason);
      return cached;
    }
    inFlight = refresh();
    try { cached = await inFlight; return cached; } finally { inFlight = null; }
  };
}
module.exports = { createClarityReport, clarityMetrics };
