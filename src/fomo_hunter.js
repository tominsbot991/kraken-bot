// MONI FOMO Hunter — multi-source, multi-chain discovery (signal-only).
// Sources: DexScreener latest profiles/boosts, GeckoTerminal trending pools,
// and optional official X API v2 recent search (requires X_BEARER_TOKEN).
require('dotenv').config();

const INTERVAL_MS = Number(process.env.FOMO_SCAN_INTERVAL_MS || 60000);
const MIN_LIQUIDITY = Number(process.env.FOMO_MIN_LIQUIDITY_USD || 5000);
const MIN_VOLUME_5M = Number(process.env.FOMO_MIN_VOLUME_5M_USD || 1000);
const MIN_SCORE = Number(process.env.FOMO_MIN_SCORE || 50);
const MAX_ALERTS = Number(process.env.FOMO_MAX_ALERTS_PER_SCAN || 10);
const X_BEARER = process.env.X_BEARER_TOKEN;
const seen = new Map();

const log = (...args) => console.log(new Date().toISOString(), '[MONI-FOMO]', ...args);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers } });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}

async function dexDiscovery() {
  const urls = [
    'https://api.dexscreener.com/token-profiles/latest/v1',
    'https://api.dexscreener.com/token-boosts/latest/v1',
    'https://api.dexscreener.com/token-boosts/top/v1'
  ];
  const results = await Promise.allSettled(urls.map(url => getJson(url)));
  const tokens = new Map();
  for (const result of results) {
    if (result.status !== 'fulfilled' || !Array.isArray(result.value)) continue;
    for (const item of result.value) {
      if (!item.chainId || !item.tokenAddress) continue;
      tokens.set(`${item.chainId}:${item.tokenAddress}`, item);
    }
  }
  return [...tokens.values()];
}

async function geckoTrending() {
  const networks = ['solana', 'eth', 'base', 'bsc', 'arbitrum', 'polygon_pos', 'avalanche'];
  const results = await Promise.allSettled(networks.map(network =>
    getJson(`https://api.geckoterminal.com/api/v2/networks/${network}/trending_pools?page=1`)
  ));
  const tokens = new Map();
  for (const result of results) {
    if (result.status !== 'fulfilled') continue;
    for (const pool of result.value.data || []) {
      const rel = pool.relationships || {};
      const tokenId = rel.base_token?.data?.id || rel.quote_token?.data?.id;
      if (!tokenId) continue;
      const [chainId, address] = tokenId.split('_');
      if (!chainId || !address) continue;
      tokens.set(`${chainId}:${address}`, { chainId, tokenAddress: address, source: 'GeckoTerminal trending' });
    }
  }
  return [...tokens.values()];
}

async function xDiscovery() {
  if (!X_BEARER) return [];
  const query = '(crypto OR memecoin OR meme coin OR launch) (token OR coin OR CA OR ticker) -is:retweet lang:en';
  const url = new URL('https://api.x.com/2/tweets/search/recent');
  url.searchParams.set('query', query);
  url.searchParams.set('max_results', '100');
  url.searchParams.set('tweet.fields', 'created_at,public_metrics,author_id');
  const data = await getJson(url, { authorization: `Bearer ${X_BEARER}` });
  const counts = new Map();
  for (const tweet of data.data || []) {
    const text = tweet.text || '';
    const addresses = text.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g) || [];
    const tickers = text.match(/\$[A-Z0-9]{2,12}\b/g) || [];
    for (const value of [...addresses, ...tickers]) {
      const key = value.toLowerCase();
      const old = counts.get(key) || { value, mentions: 0, likes: 0, reposts: 0 };
      old.mentions += 1;
      old.likes += tweet.public_metrics?.like_count || 0;
      old.reposts += tweet.public_metrics?.retweet_count || 0;
      counts.set(key, old);
    }
  }
  for (const item of counts.values()) {
    log('X trend signal:', item.value, 'mentions:', item.mentions, 'likes:', item.likes, 'reposts:', item.reposts);
  }
  return [];
}

async function getPairs(chainId, tokenAddress) {
  const data = await getJson(`https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(tokenAddress)}`);
  return Array.isArray(data) ? data : [];
}

function evaluate(pair) {
  const liquidity = Number(pair.liquidity?.usd || 0);
  const volume5m = Number(pair.volume?.m5 || 0);
  const volume1h = Number(pair.volume?.h1 || 0);
  const buys = Number(pair.txns?.m5?.buys || 0);
  const sells = Number(pair.txns?.m5?.sells || 0);
  const txns = buys + sells;
  const buyRatio = txns ? buys / txns : 0;
  const ageMin = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 60000 : null;
  let score = 0;
  const signals = [];
  const risks = [];

  if (liquidity >= 50000) { score += 25; signals.push('liquidity > $50k'); }
  else if (liquidity >= MIN_LIQUIDITY) { score += 15; signals.push('liquidity threshold passed'); }
  else risks.push('low liquidity');

  if (volume5m >= 10000) { score += 25; signals.push('5m volume surge'); }
  else if (volume5m >= MIN_VOLUME_5M) { score += 15; signals.push('5m volume active'); }

  if (buyRatio >= 0.65 && txns >= 5) { score += 15; signals.push('buy pressure'); }
  else if (txns >= 5 && buyRatio < 0.35) { score -= 10; risks.push('sell pressure'); }

  if (volume1h >= 50000) { score += 10; signals.push('1h volume strong'); }
  if (ageMin !== null && ageMin <= 180) { score += 10; signals.push('new pool'); }
  if (Number(pair.priceChange?.m5 || 0) > 10) { score += 5; signals.push('rapid 5m price move'); }
  if (Number(pair.priceChange?.h1 || 0) > 30) { score += 5; signals.push('strong 1h momentum'); }
  if (liquidity > 0 && volume5m / liquidity > 5) risks.push('extreme volume/liquidity ratio — verify wash trading');
  return { score: Math.max(0, Math.min(100, score)), liquidity, volume5m, volume1h, buys, sells, signals, risks };
}

async function inspect(candidate) {
  const pairs = await getPairs(candidate.chainId, candidate.tokenAddress);
  if (!pairs.length) return null;
  const pair = pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))[0];
  const metrics = evaluate(pair);
  const key = pair.pairAddress || `${candidate.chainId}:${candidate.tokenAddress}`;
  if (seen.has(key)) return null;
  if (metrics.score < MIN_SCORE || metrics.liquidity < MIN_LIQUIDITY || metrics.volume5m < MIN_VOLUME_5M) return null;
  seen.set(key, Date.now());
  const token = pair.baseToken || {};
  return {
    key, name: token.name || 'Unknown', symbol: token.symbol || '???',
    chain: candidate.chainId, address: candidate.tokenAddress,
    url: pair.url || `https://dexscreener.com/${candidate.chainId}/${pair.pairAddress}`,
    ...metrics
  };
}

async function sendTelegram(message) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) { console.log(message); return; }
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text: message, disable_web_page_preview: true })
  });
  if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
}

async function scan() {
  log('Starting multi-source discovery scan');
  const [dex, gecko] = await Promise.all([
    dexDiscovery().catch(e => { log('DEX discovery error:', e.message); return []; }),
    geckoTrending().catch(e => { log('GeckoTerminal error:', e.message); return []; })
  ]);
  await xDiscovery().catch(e => log('X API error:', e.message));
  const candidates = new Map();
  for (const item of [...dex, ...gecko]) candidates.set(`${item.chainId}:${item.tokenAddress}`, item);
  log('Candidates:', candidates.size, '(DEX + GeckoTerminal); X trend text signals are logged separately');
  const results = await Promise.allSettled([...candidates.values()].map(inspect));
  const alerts = results.filter(r => r.status === 'fulfilled' && r.value).map(r => r.value)
    .sort((a, b) => b.score - a.score).slice(0, MAX_ALERTS);
  for (const item of alerts) {
    const message = [
      `MONI FOMO WATCH — ${item.name} (${item.symbol})`,
      `Score: ${item.score}/100 (heuristic, not prediction)`,
      `Chain: ${item.chain}`,
      `Liquidity: $${Math.round(item.liquidity).toLocaleString('en-US')}`,
      `5m volume: $${Math.round(item.volume5m).toLocaleString('en-US')}`,
      `5m buys/sells: ${item.buys}/${item.sells}`,
      `Signals: ${item.signals.join(', ') || 'none'}`,
      `Risks: ${item.risks.join('; ') || 'manual checks still required'}`,
      `CA: ${item.address}`,
      item.url,
      'Alert only — no automatic buying. Check holder concentration, authorities, liquidity lock and contract before any trade.'
    ].join('\n');
    await sendTelegram(message).catch(e => log('Telegram error:', e.message));
  }
  log('Scan complete. Alerts:', alerts.length);
  // Expire deduplication entries after 24 hours.
  for (const [key, time] of seen) if (Date.now() - time > 86400000) seen.delete(key);
}

async function main() {
  log('FOMO Hunter online; interval:', INTERVAL_MS, 'ms');
  await scan();
  setInterval(() => scan().catch(e => log('Scan failed:', e.message)), INTERVAL_MS);
}
main().catch(e => { log('Fatal:', e.message); process.exitCode = 1; });
