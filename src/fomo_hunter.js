// MONI FOMO Hunter — multi-source, multi-chain discovery (signal-only).
// Discovery: DexScreener latest profiles/boosts + GeckoTerminal trending pools.
// Social confirmation: optional official X API v2 recent search (X_BEARER_TOKEN).
require('dotenv').config();

const INTERVAL_MS = Math.max(30000, Number(process.env.FOMO_SCAN_INTERVAL_MS || 60000));
const MIN_LIQUIDITY = Number(process.env.FOMO_MIN_LIQUIDITY_USD || 5000);
const MIN_VOLUME_5M = Number(process.env.FOMO_MIN_VOLUME_5M_USD || 1000);
const MIN_SCORE = Number(process.env.FOMO_MIN_SCORE || 50);
const MAX_ALERTS = Number(process.env.FOMO_MAX_ALERTS_PER_SCAN || 10);
const X_BEARER = process.env.X_BEARER_TOKEN;
const seen = new Map();

const log = (...args) => console.log(new Date().toISOString(), '[MONI-FOMO]', ...args);
async function mapLimit(items, limit, worker) {\n  const output = new Array(items.length);\n  let next = 0;\n  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {\n    while (next < items.length) {\n      const index = next++;\n      try { output[index] = { status: 'fulfilled', value: await worker(items[index]) }; }\n      catch (reason) { output[index] = { status: 'rejected', reason }; }\n    }\n  });\n  await Promise.all(runners);\n  return output;\n}\n\nconst GECKO_TO_DEX_CHAIN = {
  solana: 'solana', eth: 'ethereum', base: 'base', bsc: 'bsc',
  arbitrum: 'arbitrum', polygon_pos: 'polygon', avalanche: 'avalanche'
};

async function getJson(url, headers = {}) {
  const res = await fetch(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(12000)
  });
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
      tokens.set(`${item.chainId}:${item.tokenAddress.toLowerCase()}`, {
        chainId: item.chainId, tokenAddress: item.tokenAddress, source: 'DexScreener'
      });
    }
  }
  return [...tokens.values()];
}

async function geckoTrending() {
  const networks = Object.keys(GECKO_TO_DEX_CHAIN);
  const results = await Promise.allSettled(networks.map(network =>
    getJson(`https://api.geckoterminal.com/api/v2/networks/${network}/trending_pools?page=1`)
  ));
  const tokens = new Map();
  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (result.status !== 'fulfilled') {
      log('GeckoTerminal network unavailable:', networks[i], result.reason?.message || 'request failed');
      continue;
    }
    for (const pool of result.value.data || []) {
      const tokenId = pool.relationships?.base_token?.data?.id;
      if (!tokenId) continue;
      const separator = tokenId.indexOf('_');
      if (separator < 1) continue;
      const address = tokenId.slice(separator + 1);
      const chainId = GECKO_TO_DEX_CHAIN[networks[i]];
      if (!address || !chainId) continue;
      tokens.set(`${chainId}:${address.toLowerCase()}`, {
        chainId, tokenAddress: address, source: 'GeckoTerminal trending'
      });
    }
  }
  return [...tokens.values()];
}

async function xDiscovery(candidates) {
  if (!X_BEARER) {
    log('X social scan disabled: X_BEARER_TOKEN not configured');
    return new Map();
  }
  const query = '(crypto OR memecoin OR "meme coin" OR token launch) (token OR coin OR CA OR ticker) -is:retweet lang:en';
  const url = new URL('https://api.x.com/2/tweets/search/recent');
  url.searchParams.set('query', query);
  url.searchParams.set('max_results', '100');
  url.searchParams.set('tweet.fields', 'created_at,public_metrics');
  const data = await getJson(url, { authorization: `Bearer ${X_BEARER}` });
  const byAddress = new Map();
  const byTicker = new Map();

  for (const candidate of candidates) {
    const address = candidate.tokenAddress.toLowerCase();
    byAddress.set(address, candidate);
  }
  // Fetch token metadata in the main scan first; X matches are attached there by address/ticker.
  const social = new Map();
  for (const tweet of data.data || []) {
    const body = tweet.text || '';
    const addresses = body.match(/\b[1-9A-HJ-NP-Za-km-z]{32,44}\b/g) || [];
    const tickers = body.match(/\$[A-Z0-9]{2,12}\b/g) || [];
    const values = [...addresses.map(x => x.toLowerCase()), ...tickers.map(x => x.slice(1).toLowerCase())];
    for (const value of values) {
      const key = value;
      const old = social.get(key) || { mentions: 0, likes: 0, reposts: 0 };
      old.mentions += 1;
      old.likes += tweet.public_metrics?.like_count || 0;
      old.reposts += tweet.public_metrics?.retweet_count || 0;
      social.set(key, old);
    }
  }
  let matched = 0;
  for (const candidate of candidates) {
    const addressSignal = social.get(candidate.tokenAddress.toLowerCase());
    const ticker = candidate.symbol?.toLowerCase();
    const tickerSignal = ticker ? social.get(ticker) : null;
    const signal = addressSignal || tickerSignal;
    if (signal) {
      const key = `${candidate.chainId}:${candidate.tokenAddress.toLowerCase()}`;
      const existing = byTicker.get(key) || { mentions: 0, likes: 0, reposts: 0 };
      existing.mentions = Math.max(existing.mentions, signal.mentions);
      existing.likes = Math.max(existing.likes, signal.likes);
      existing.reposts = Math.max(existing.reposts, signal.reposts);
      byTicker.set(key, existing);
      matched++;
    }
  }
  log('X recent-search tweets:', (data.data || []).length, 'matched token candidates:', matched);
  return byTicker;
}

async function getPairs(chainId, tokenAddress) {
  const data = await getJson(`https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(chainId)}/${encodeURIComponent(tokenAddress)}`);
  return Array.isArray(data) ? data : [];
}

function evaluate(pair, socialSignal = null) {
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

  if (socialSignal) {
    if (socialSignal.mentions >= 10) { score += 12; signals.push(`X mentions: ${socialSignal.mentions}`); }
    else if (socialSignal.mentions >= 3) { score += 7; signals.push(`X mentions: ${socialSignal.mentions}`); }
    else { score += 3; signals.push('X mention detected'); }
    if (socialSignal.likes + socialSignal.reposts >= 100) signals.push('X engagement elevated');
  }
  return {
    score: Math.max(0, Math.min(100, score)), liquidity, volume5m, volume1h,
    buys, sells, signals, risks, socialSignal
  };
}

async function inspect(candidate, socialSignal) {
  const pairs = await getPairs(candidate.chainId, candidate.tokenAddress);
  if (!pairs.length) return null;
  const pair = pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))[0];
  const metrics = evaluate(pair, socialSignal);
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
    body: JSON.stringify({ chat_id: chatId, text: message, disable_web_page_preview: true }),
    signal: AbortSignal.timeout(12000)
  });
  if (!res.ok) throw new Error(`Telegram HTTP ${res.status}`);
}

async function scan() {
  log('Starting multi-source discovery scan');
  const [dex, gecko] = await Promise.all([
    dexDiscovery().catch(e => { log('DEX discovery error:', e.message); return []; }),
    geckoTrending().catch(e => { log('GeckoTerminal error:', e.message); return []; })
  ]);
  const candidates = new Map();
  for (const item of [...dex, ...gecko]) {
    const key = `${item.chainId}:${item.tokenAddress.toLowerCase()}`;
    if (!candidates.has(key)) candidates.set(key, item);
  }
  log('Discovered candidates:', candidates.size);
  const candidateList = [...candidates.values()];
  // Resolve pair metadata once, then match X mentions against real token symbols and addresses.
  const pairResults = await Promise.allSettled(candidateList.map(async candidate => ({
    candidate,
    pairs: await getPairs(candidate.chainId, candidate.tokenAddress)
  })));
  const enriched = [];
  for (const result of pairResults) {
    if (result.status !== 'fulfilled' || !result.value.pairs.length) continue;
    const pairs = result.value.pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
    enriched.push({ candidate: result.value.candidate, pair: pairs[0] });
  }
  const xSignals = await xDiscovery(enriched.map(x => ({
    ...x.candidate, symbol: x.pair.baseToken?.symbol || ''
  }))).catch(e => { log('X API error:', e.message); return new Map(); });

  const results = await Promise.allSettled(enriched.map(async item => {
    const key = `${item.candidate.chainId}:${item.candidate.tokenAddress.toLowerCase()}`;
    const social = xSignals.get(key) || null;
    const metrics = evaluate(item.pair, social);
    const pairKey = item.pair.pairAddress || key;
    if (seen.has(pairKey)) return null;
    if (metrics.score < MIN_SCORE || metrics.liquidity < MIN_LIQUIDITY || metrics.volume5m < MIN_VOLUME_5M) return null;
    seen.set(pairKey, Date.now());
    const token = item.pair.baseToken || {};
    return {
      name: token.name || 'Unknown', symbol: token.symbol || '???',
      chain: item.candidate.chainId, address: item.candidate.tokenAddress,
      url: item.pair.url || `https://dexscreener.com/${item.candidate.chainId}/${item.pair.pairAddress}`,
      ...metrics
    };
  }));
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
      `X mentions: ${item.socialSignal?.mentions || 0}; likes/reposts: ${(item.socialSignal?.likes || 0)}/${(item.socialSignal?.reposts || 0)}`,
      `Signals: ${item.signals.join(', ') || 'none'}`,
      `Risks: ${item.risks.join('; ') || 'manual checks still required'}`,
      `CA: ${item.address}`,
      item.url,
      'Alert only — no automatic buying. Check holder concentration, authorities, liquidity lock and contract before any trade.'
    ].join('\n');
    await sendTelegram(message).catch(e => log('Telegram error:', e.message));
  }
  log('Scan complete. Alerts:', alerts.length);
  for (const [key, time] of seen) if (Date.now() - time > 86400000) seen.delete(key);
}

async function main() {
  log('FOMO Hunter online; interval:', INTERVAL_MS, 'ms');
  await scan();
  setInterval(() => scan().catch(e => log('Scan failed:', e.message)), INTERVAL_MS);
}
main().catch(e => { log('Fatal:', e.message); process.exitCode = 1; });
