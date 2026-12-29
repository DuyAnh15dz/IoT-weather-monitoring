const FEEDS = [
  'https://nchmf.gov.vn/kttvsite/rss/severe-weather-2007.rss',
  'https://nchmf.gov.vn/kttvsite/rss/mua-lon-mua-lon-dien-rong-2053.rss',
  'https://nchmf.gov.vn/kttvsite/rss/lu-ngap-lut-16.rss',
  'https://nchmf.gov.vn/kttvsite/rss/bao-ap-thap-nhiet-doi-2049.rss',
];

function decode(value) {
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<[^>]*>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_match, code) => String.fromCodePoint(Number(code)))
    .replace(/\s+/g, ' ').trim();
}

function parseRss(xml, feedUrl) {
  const items = [];
  for (const match of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const body = match[1];
    const field = name => decode(body.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, 'i'))?.[1] || '');
    const title = field('title');
    const link = field('link');
    const guid = field('guid') || link || `${feedUrl}#${title}`;
    const published = new Date(field('pubDate'));
    const description = field('description');
    if (title) items.push({ title, link, guid, publishedAt: Number.isNaN(published.getTime()) ? null : published, description, feedUrl });
  }
  return items;
}

async function fetchRecentWarnings({ timeoutMs = 8000, maxAgeMs = 24 * 60 * 60 * 1000 } = {}) {
  const settled = await Promise.allSettled(FEEDS.map(async url => {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': 'IoTWeatherStation/1.0 (official NCHMF RSS consumer)' } });
    if (!response.ok) throw new Error(`NCHMF RSS returned HTTP ${response.status}`);
    return parseRss(await response.text(), url);
  }));
  const results = settled.filter(result => result.status === 'fulfilled').map(result => result.value);
  if (!results.length) throw new Error('All NCHMF RSS feeds are unavailable');
  const now = Date.now();
  const region = /NAM BỘ|TP\.?\s*HỒ CHÍ MINH|THÀNH PHỐ HỒ CHÍ MINH|SÀI GÒN|SÔNG ĐỒNG NAI/i;
  const warning = /CẢNH BÁO|BÃO|LŨ|MƯA LỚN|DÔNG|TRIỀU CƯỜNG/i;
  return results.flat().filter(item => item.publishedAt && now - item.publishedAt.getTime() >= -5 * 60_000 &&
    now - item.publishedAt.getTime() <= maxAgeMs && /^https:\/\/nchmf\.gov\.vn\//i.test(item.link) &&
    region.test(`${item.title} ${item.description}`) && warning.test(item.title));
}

module.exports = { fetchRecentWarnings, parseRss };
