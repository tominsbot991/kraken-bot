// MONI Real-Time Solana Token Hunter
// Watches SPL Token + Token-2022 mint initialization logs, enriches candidates,
// applies transparent safety/liquidity checks, and optionally sends Telegram alerts.
// Signal-only: this module never places trades.

require('dotenv').config();
const WebSocket = require('ws');

const RPC_HTTP = process.env.SOLANA_RPC_HTTP || 'https://api.mainnet-beta.solana.com';
const RPC_WS = process.env.SOLANA_RPC_WS || 'wss://api.mainnet-beta.solana.com';
const TOKEN_PROGRAMS = [
  'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
  'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
];
const MIN_LIQUIDITY_USD = Number(process.env.HUNTER_MIN_LIQUIDITY_USD || 3000);
const MIN_SCORE = Number(process.env.HUNTER_MIN_SCORE || 55);
const ALERT_COOLDOWN_MS = 60 * 60 * 1000;
const seen = new Map();
let nextRpcId = 1;
let socket;
let reconnectTimer;
let stopping = false;

const log = (...args) => console.log(new Date().toISOString(), '[MONI-HUNTER]', ...args);

async function rpc(method, params) {
  const response = await fetch(RPC_HTTP, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextRpcId++, method, params })
  });
  if (!response.ok) throw new Error(`Solana RPC HTTP ${response.status}`);
  const body = await response.json();
  if (body.error) throw new Error(body.error.message || 'Solana RPC error');
  return body.result;
}

async function getMintFromSignature(signature) {
  // Retry briefly because a log notification can arrive before the transaction is indexed.
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const tx = await rpc('getTransaction', [signature, {
        encoding: 'jsonParsed',
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0
      }]);
      if (!tx?.transaction?.message?.instructions) {
        await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
        continue;
      }
      for (const ix of tx.transaction.message.instructions) {
        if (ix.program === 'spl-token' || ix.program === 'spl-token-2022') {
          if (['initializeMint', 'initializeMint2'].includes(ix.parsed?.type)) {
            return ix.parsed.info.mint;
          }
        }
      }
      // Some transactions place the initialize instruction in inner instructions.
      for (const group of tx.meta?.innerInstructions || []) {
        for (const ix of group.instructions || []) {
          if ((ix.program === 'spl-token' || ix.program === 'spl-token-2022') &&
              ['initializeMint', 'initializeMint2'].includes(ix.parsed?.type)) {
            return ix.parsed.info.mint;
          }
        }
      }
      return null;
    } catch (error) {
      if (attempt === 3) throw error;
      await new Promise(r => setTimeout(r, 350 * (attempt + 1)));
    }
  }
  return null;
}

async function getDexPairs(mint) {
  const response = await fetch(`https://api.dexscreener.com/token-pairs/v1/solana/${mint}`);
  if (!response.ok) throw new Error(`DEX Screener HTTP ${response.status}`);
  return response.json();
}

async function getRugcheck(mint) {
  try {
    const response = await fetch(`https://api.rugcheck.xyz/v1/tokens/${mint}/report/summary`);
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function scoreCandidate(pair, rug) {
  const liquidity = Number(pair.liquidity?.usd || 0);
  const volume5m = Number(pair.volume?.m5 || 0);
  const volume1h = Number(pair.volume?.h1 || 0);
  const buys5m = Number(pair.txns?.m5?.buys || 0);
  const sells5m = Number(pair.txns?.m5?.sells || 0);
  const buys1h = Number(pair.txns?.h1?.buys || 0);
  const sells1h = Number(pair.txns?.h1?.sells || 0);
  const ageMinutes = pair.pairCreatedAt ? (Date.now() - pair.pairCreatedAt) / 60000 : null;
  let score = 0;
  const reasons = [];

  if (liquidity >= 25000) { score += 25; reasons.push('strong liquidity'); }
  else if (liquidity >= MIN_LIQUIDITY_USD) { score += 15; reasons.push('minimum liquidity passed'); }
  else reasons.push('low liquidity');

  if (volume5m >= 10000) { score += 20; reasons.push('high 5m volume'); }
  else if (volume5m >= 2000) { score += 12; reasons.push('active 5m volume'); }

  if (buys5m + sells5m > 0) {
    const buyRatio = buys5m / (buys5m + sells5m);
    if (buyRatio >= 0.65) { score += 15; reasons.push('buy pressure'); }
    else if (buyRatio >= 0.52) { score += 8; reasons.push('slight buy pressure'); }
    else if (buyRatio < 0.35) { score -= 12; reasons.push('sell pressure'); }
  }

  if (buys1h + sells1h > 0 && buys1h > sells1h) {
    score += 8; reasons.push('1h buys exceed sells');
  }
  if (ageMinutes !== null && ageMinutes <= 60) {
    score += 10; reasons.push('new pair (under 1h)');
  }
  if (volume1h >= 50000) { score += 8; reasons.push('strong 1h volume'); }

  const risks = [];
  if (liquidity < MIN_LIQUIDITY_USD) risks.push('liquidity below configured minimum');
  if (rug) {
    const risksList = Array.isArray(rug.risks) ? rug.risks : [];
    for (const risk of risksList) {
      const level = String(risk.level || risk.name || '').toLowerCase();
      if (['danger', 'critical', 'high'].some(x => level.includes(x))) {
        risks.push(risk.description || risk.name || 'RugCheck high-risk flag');
        score -= 25;
      }
    }
    if (rug.score !== undefined && Number(rug.score) > 5000) {
      risks.push(`RugCheck risk score: ${rug.score}`);
      score -= 15;
    }
  } else {
    risks.push('RugCheck data unavailable — risk not cleared');
  }
  return { score: Math.max(0, Math.min(100, score)), reasons, risks, liquidity, volume5m, buys5m, sells5m, ageMinutes };
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true })
  });
  if (!response.ok) throw new Error(`Telegram HTTP ${response.status}`);
}

async function inspectMint(mint, signature) {
  if (seen.has(mint)) return;
  seen.set(mint, Date.now());
  log('New mint detected:', mint, 'tx:', signature);

  let pairs;
  try {
    // A pool may be created after the mint. Keep checking briefly instead of
    // discarding a launch just because DEX indexing is not immediate.
    for (let i = 0; i < 12; i++) {
      pairs = await getDexPairs(mint);
      if (Array.isArray(pairs) && pairs.length) break;
      await new Promise(r => setTimeout(r, 5000));
    }
  } catch (error) {
    log('DEX lookup failed:', mint, error.message);
    return;
  }
  if (!Array.isArray(pairs) || !pairs.length) {
    log('No DEX pair indexed yet:', mint);
    return;
  }

  const pair = pairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0))[0];
  const rug = await getRugcheck(mint);
  const result = scoreCandidate(pair, rug);
  const name = pair.baseToken?.name || 'Unknown';
  const symbol = pair.baseToken?.symbol || '???';
  const url = pair.url || `https://dexscreener.com/solana/${mint}`;
  const cap = Number(pair.marketCap || pair.fdv || 0);
  const status = result.score >= MIN_SCORE && result.liquidity >= MIN_LIQUIDITY_USD && result.risks.length === 0
    ? '🟢 WATCHLIST CANDIDATE'
    : '🟡 REVIEW — NOT CLEARED';
  const message = [
    `MONI TOKEN HUNTER — ${status}`,
    `${name} (${symbol})`,
    `Score: ${result.score}/100 (heuristic, not a prediction)`,
    `Market cap/FDV: $${cap.toLocaleString('en-US', { maximumFractionDigits: 0 })}`,
    `Liquidity: $${result.liquidity.toLocaleString('en-US', { maximumFractionDigits: 0 })}`,
    `5m volume: $${result.volume5m.toLocaleString('en-US', { maximumFractionDigits: 0 })}`,
    `5m buys/sells: ${result.buys5m}/${result.sells5m}`,
    `Mint: ${mint}`,
    `Reasons: ${result.reasons.join(', ') || 'none'}`,
    `Risks: ${result.risks.join('; ') || 'none detected by available checks'}`,
    url,
    `TX: https://solscan.io/tx/${signature}`,
    'Signal only. Verify token authorities, liquidity locks, holders and contract risks manually. No auto-buy.'
  ].join('\n');

  log(`${symbol}: score ${result.score}, liquidity $${result.liquidity}`);
  if (result.score >= MIN_SCORE && result.liquidity >= MIN_LIQUIDITY_USD && result.risks.length === 0) {
    await sendTelegram(message).catch(e => log('Telegram alert failed:', e.message));
    console.log('\n' + message + '\n');
  }
}

function connect() {
  if (stopping) return;
  socket = new WebSocket(RPC_WS);
  socket.on('open', () => {
    log('Connected to Solana WebSocket');
    TOKEN_PROGRAMS.forEach((program, index) => {
      socket.send(JSON.stringify({
        jsonrpc: '2.0', id: index + 1, method: 'logsSubscribe',
        params: [{ mentions: [program] }, { commitment: 'confirmed' }]
      }));
    });
  });
  socket.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (msg.method !== 'logsNotification') return;
    const value = msg.params?.result?.value;
    if (!value?.signature || value.err) return;
    const logs = value.logs || [];
    if (!logs.some(line => /Instruction: InitializeMint2?|initializeMint/i.test(line))) return;
    try {
      const mint = await getMintFromSignature(value.signature);
      if (mint) await inspectMint(mint, value.signature);
    } catch (error) {
      log('Transaction inspection failed:', error.message);
    }
  });
  socket.on('error', error => log('WebSocket error:', error.message));
  socket.on('close', () => {
    log('WebSocket disconnected; reconnecting in 3 seconds');
    if (!stopping) reconnectTimer = setTimeout(connect, 3000);
  });
}

function shutdown() {
  stopping = true;
  clearTimeout(reconnectTimer);
  if (socket) socket.close();
  log('Stopped');
}

function start() {
  log('Starting real-time Solana mint scanner');
  log(`Minimum liquidity: $${MIN_LIQUIDITY_USD}; minimum score: ${MIN_SCORE}`);
  log(process.env.TELEGRAM_BOT_TOKEN ? 'Telegram alerts enabled' : 'Telegram alerts disabled (console only)');
  connect();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
start();
