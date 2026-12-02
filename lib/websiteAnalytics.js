const { createSign } = require('node:crypto');

// Only aggregate reports leave Google. No visitor IDs or customer data are requested.
function createWebsiteAnalytics({ env = process.env, fetcher = fetch, now = Date.now } = {}) {
  let token, tokenUntil = 0;
  const cache = new Map();
  const property = env.GA4_PROPERTY_ID || '566296739';
  async function accessToken() {
    if (token && now() < tokenUntil) return token;
    const credentials = JSON.parse(env.GA4_SERVICE_ACCOUNT_JSON);
    if (!credentials.client_email || !credentials.private_key) throw Error('Analytics credentials incomplete');
    const encode = (v) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const at = Math.floor(now() / 1000);
    const unsigned = encode({ alg: 'RS256', typ: 'JWT' }) + '.' + encode({
      iss: credentials.client_email, scope: 'https://www.googleapis.com/auth/analytics.readonly',
      aud: 'https://oauth2.googleapis.com/token', iat: at, exp: at + 3600,
    });
    const signature = createSign('RSA-SHA256').update(unsigned).sign(credentials.private_key, 'base64url');
    const response = await fetcher('https://oauth2.googleapis.com/token', {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: unsigned + '.' + signature }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await response.json();
    if (!response.ok || !data.access_token) throw Error('Google Analytics authorization failed');
    token = data.access_token; tokenUntil = now() + 50 * 60 * 1000;
    return token;
  }
  return async function report(days = 30) {
    if (![7, 30, 90].includes(days)) throw Error('Choose 7, 30, or 90 days');
    if (!env.GA4_SERVICE_ACCOUNT_JSON) return { connected: false, property, reason: 'Google Analytics read access has not been connected.' };
    if (!/^\d+$/.test(property)) throw Error('Invalid Analytics property');
    if (cache.get(days)?.until > now()) return cache.get(days).value;
    const shared = {
      dateRanges: [{ startDate: `${days - 1}daysAgo`, endDate: 'today' }],
      dimensionFilter: { filter: { fieldName: 'hostName', inListFilter: { values: ['www.poolauthoritycny.com', 'poolauthoritycny.com'] } } },
    };
    const spec = (dimensions, metrics, limit = 20) => ({ ...shared,
      dimensions: dimensions.map(name => ({ name })), metrics: metrics.map(name => ({ name })),
      limit, orderBys: [{ metric: { metricName: metrics[0] }, desc: true }],
    });
    const response = await fetcher(`https://analyticsdata.googleapis.com/v1beta/properties/${property}:batchRunReports`, {
      method: 'POST', headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ requests: [
        spec([], ['sessions', 'activeUsers', 'screenPageViews', 'engagementRate'], 1),
        spec(['pagePath'], ['screenPageViews', 'activeUsers']),
        spec(['sessionSource', 'sessionMedium'], ['sessions', 'activeUsers']),
        spec(['eventName'], ['eventCount'], 50),
      ] }), signal: AbortSignal.timeout(20000),
    });
    const data = await response.json();
    if (!response.ok || !data.reports) throw Error('Google Analytics report unavailable. Check property Viewer access and the Analytics Data API.');
    const rows = (r) => (r.rows || []).map(row => Object.fromEntries([
      ...(r.dimensionHeaders || []).map((h, i) => [h.name, row.dimensionValues[i].value]),
      ...(r.metricHeaders || []).map((h, i) => [h.name, Number(row.metricValues[i].value)]),
    ]));
    const value = { connected: true, property, days, fetchedAt: new Date(now()).toISOString(),
      totals: rows(data.reports[0])[0] || {}, pages: rows(data.reports[1]), acquisition: rows(data.reports[2]),
      events: rows(data.reports[3]).filter(r => ['generate_lead', 'click_to_call'].includes(r.eventName)),
    };
    cache.set(days, { until: now() + 5 * 60 * 1000, value });
    return value;
  };
}
module.exports = { createWebsiteAnalytics };
