const { createSign } = require('node:crypto');
const { resolveAnalyticsTown } = require('./analyticsGeography');
const reportRows = (report = {}) => (report.rows || []).map(row => Object.fromEntries([
  ...(report.dimensionHeaders || []).map((h, i) => [h.name, row.dimensionValues?.[i]?.value || '']),
  ...(report.metricHeaders || []).map((h, i) => [h.name, Number(row.metricValues?.[i]?.value) || 0]),
]));
function reportDateRange(days, timestamp, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(timestamp));
  const value = type => parts.find(p => p.type === type).value;
  const endDate = `${value('year')}-${value('month')}-${value('day')}`;
  const start = new Date(endDate + 'T12:00:00Z'); start.setUTCDate(start.getUTCDate() - days + 1);
  return { startDate: start.toISOString().slice(0, 10), endDate };
}
function dataQuality(report = {}) {
  const m = report.metadata || {};
  return { thresholded: !!m.subjectToThresholding, grouped: !!m.dataLossFromOtherRow,
    sampled: !!m.samplingMetadatas?.length, truncated: !!m.dataTruncationReasons?.length, emptyReason: m.emptyReason || null };
}
function dailyTraffic(report, range) {
  const rows = new Map(reportRows(report).map(row => [row.date, row]));
  const quality = dataQuality(report);
  const incomplete = quality.thresholded || quality.grouped || quality.sampled || quality.truncated || !!quality.emptyReason;
  const output = [];
  for (let day = new Date(range.startDate + 'T12:00:00Z'); day.toISOString().slice(0, 10) <= range.endDate; day.setUTCDate(day.getUTCDate() + 1)) {
    const date = day.toISOString().slice(0, 10), row = rows.get(date.replace(/-/g, ''));
    const missing = !row && incomplete;
    output.push({ date, sessions: row?.sessions ?? (missing ? null : 0), activeUsers: row?.activeUsers ?? (missing ? null : 0), screenPageViews: row?.screenPageViews ?? (missing ? null : 0), partial: date === range.endDate, missing });
  }
  return output;
}
// Only aggregate reports leave Google; town coordinates are resolved locally.
function createWebsiteAnalytics({ env = process.env, fetcher = fetch, now = Date.now, locateTown = resolveAnalyticsTown } = {}) {
  let token, tokenUntil = 0, tokenPending;
  const cache = new Map(), pending = new Map();
  const property = env.GA4_PROPERTY_ID || '566296739';
  async function accessToken() {
    if (token && now() < tokenUntil) return token;
    if (tokenPending) return tokenPending;
    tokenPending = (async () => {
      const credentials = JSON.parse(env.GA4_SERVICE_ACCOUNT_JSON);
      if (!credentials.client_email || !credentials.private_key) throw Error('Analytics credentials incomplete');
      const encode = v => Buffer.from(JSON.stringify(v)).toString('base64url');
      const at = Math.floor(now() / 1000);
      const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({ iss: credentials.client_email,
        scope: 'https://www.googleapis.com/auth/analytics.readonly', aud: 'https://oauth2.googleapis.com/token', iat: at, exp: at + 3600 });
      const signature = createSign('RSA-SHA256').update(unsigned).sign(credentials.private_key, 'base64url');
      const response = await fetcher('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature }), signal: AbortSignal.timeout(15000) });
      const data = await response.json();
      if (!response.ok || !data.access_token) throw Error('Google Analytics authorization failed');
      token = data.access_token; tokenUntil = now() + 50 * 60 * 1000;
      return token;
    })();
    try { return await tokenPending; } finally { tokenPending = null; }
  }
  async function load(days) {
    const shared = { dateRanges: [{ startDate: `${days - 1}daysAgo`, endDate: 'today' }],
      dimensionFilter: { filter: { fieldName: 'hostName', inListFilter: { values: ['www.poolauthoritycny.com', 'poolauthoritycny.com'] } } } };
    const spec = (dimensions, metrics, limit = 20) => ({ ...shared, dimensions: dimensions.map(name => ({ name })), metrics: metrics.map(name => ({ name })),
      limit: String(limit), orderBys: [{ metric: { metricName: metrics[0] }, desc: true }] });
    const headers = { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' };
    const request = async (method, payload) => {
      const response = await fetcher(`https://analyticsdata.googleapis.com/v1beta/properties/${property}:${method}`, { method: 'POST', headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
      const result = await response.json();
      if (!response.ok) throw Error('Google Analytics report unavailable');
      return result;
    };
    // Optional reports fail independently; the core batch stays below Google's five-report limit.
    const [base, trend, geography] = await Promise.allSettled([
      request('batchRunReports', { requests: [spec([], ['sessions', 'activeUsers', 'screenPageViews', 'engagementRate'], 1),
        spec(['pagePath'], ['screenPageViews', 'activeUsers']),
        // A low-volume search engine can be outside the first twenty referral rows.
        // Preserve Google's session channel to keep Display and Cross-network separate.
        spec(['sessionSource', 'sessionMedium', 'sessionDefaultChannelGroup'], ['sessions', 'activeUsers'], 1000),
        spec(['eventName'], ['eventCount'], 50)] }),
      request('runReport', { ...spec(['date'], ['sessions', 'activeUsers', 'screenPageViews'], days), keepEmptyRows: true, orderBys: [{ dimension: { dimensionName: 'date' } }] }),
      request('runReport', spec(['city', 'region', 'country', 'countryId'], ['sessions', 'activeUsers', 'screenPageViews'], 500)),
    ]);
    if (base.status !== 'fulfilled' || base.value.reports?.length !== 4) throw Error('Google Analytics report unavailable. Check property Viewer access and the Analytics Data API.');
    const reports = base.value.reports;
    const timeZone = (trend.status === 'fulfilled' && trend.value.metadata?.timeZone) || reports[0].metadata?.timeZone || 'America/New_York';
    const range = reportDateRange(days, now(), timeZone);
    const value = { connected: true, property, days, timeZone, ...range, fetchedAt: new Date(now()).toISOString(),
      totals: reportRows(reports[0])[0] || {}, pages: reportRows(reports[1]), acquisition: reportRows(reports[2]),
      events: reportRows(reports[3]).filter(r => ['generate_lead', 'click_to_call'].includes(r.eventName)),
      daily: null, dailyStatus: 'unavailable', locations: null, locationsStatus: 'unavailable' };
    value.acquisitionRowCount = Number(reports[2].rowCount) || value.acquisition.length;
    value.acquisitionTruncated = value.acquisitionRowCount > value.acquisition.length;
    value.acquisitionQuality = dataQuality(reports[2]);
    if (trend.status === 'fulfilled') {
      value.dailyStatus = 'ready'; value.dailyQuality = dataQuality(trend.value); value.daily = dailyTraffic(trend.value, range);
    }
    if (geography.status === 'fulfilled') {
      value.locationsStatus = 'ready'; value.locationQuality = dataQuality(geography.value);
      value.locationRowCount = Number(geography.value.rowCount) || 0;
      value.locations = reportRows(geography.value).map(row => {
        let point = null;
        try { point = locateTown(row); } catch { /* Keep counts when coordinates are unavailable. */ }
        return { ...row, latitude: point?.latitude ?? null, longitude: point?.longitude ?? null };
      });
      value.locationsTruncated = value.locationRowCount > value.locations.length;
    }
    cache.set(days, { until: now() + (trend.status === 'fulfilled' && geography.status === 'fulfilled' ? 5 * 60 : 30) * 1000, value });
    return value;
  }
  return async function report(days = 30) {
    if (![7, 30, 90].includes(days)) throw Error('Choose 7, 30, or 90 days');
    if (!env.GA4_SERVICE_ACCOUNT_JSON) return { connected: false, property, reason: 'Google Analytics read access has not been connected.' };
    if (!/^\d+$/.test(property)) throw Error('Invalid Analytics property');
    if (cache.get(days)?.until > now()) return cache.get(days).value;
    if (pending.has(days)) return pending.get(days);
    const task = load(days); pending.set(days, task);
    try { return await task; } finally { pending.delete(days); }
  };
}
module.exports = { createWebsiteAnalytics, reportRows, reportDateRange, dailyTraffic, dataQuality };
