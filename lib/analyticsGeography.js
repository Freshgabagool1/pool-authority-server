const fs = require('node:fs');
const path = require('node:path');
const { gunzipSync } = require('node:zlib');
const normalizePlace = value => String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
let index;
function locationIndex() {
  if (index) return index;
  const rows = JSON.parse(gunzipSync(fs.readFileSync(path.join(__dirname, '../data/analytics-towns.json.gz'))));
  const result = new Map();
  for (const [country, region, names, latitude, longitude] of rows) {
    for (const name of names) {
      const key = [country, normalizePlace(region), normalizePlace(name)].join('|');
      const previous = result.get(key);
      // Ambiguous same-name towns within a state stay unplaced, rather than guessing.
      if (!result.has(key)) result.set(key, { latitude, longitude });
      else if (!previous || Math.abs(previous.latitude - latitude) > 0.03 || Math.abs(previous.longitude - longitude) > 0.03) result.set(key, null);
    }
  }
  index = result;
  return index;
}
function resolveAnalyticsTown(row) {
  const country = String(row.countryId || '').toUpperCase();
  if (!/^[A-Z]{2}$/.test(country) || !row.region || !row.city || /^\((not set|other)\)$/i.test(row.city)) return null;
  const city = country === 'US' && row.region === 'New York' && row.city === 'New York' ? 'New York City' : row.city;
  return locationIndex().get([country, normalizePlace(row.region), normalizePlace(city)].join('|')) || null;
}
module.exports = { resolveAnalyticsTown, normalizePlace };
