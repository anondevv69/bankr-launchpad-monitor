'use strict';
/*
 * Bankr Launchpad Monitor — unofficial community monitor.
 * Read-only: polls the Bankr Launchpad Registry contracts and the Bankr
 * public API. No wallets, no keys, no transactions, no secrets.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 8080;
const POLL_MS = parseInt(process.env.POLL_MS || '60000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const REGISTRY = '0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80';
const LAUNCHPAD_COUNT_SELECTOR = '0xcbcab787'; // launchpadCount()
const API_BASE = 'https://api.bankr.bot';
const DEX_BASE = 'https://api.dexscreener.com';
const DEX_CHAIN_ID = { base: 'base', robinhood: 'robinhood' }; // robinhood accepted by DexScreener, but no pairs found for RH tokens so far — Bankr value is the fallback there
const UA = { 'User-Agent': 'bankr-launchpad-monitor/1.0 (+https://github.com/anondevv69/bankr-launchpad-monitor)' };

const CHAINS = {
  base: {
    label: 'Base',
    rpc: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
  },
  robinhood: {
    label: 'Robinhood Chain',
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
    explorer: 'https://robinhoodchain.blockscout.com',
  },
};

// ---------- state ----------
let state = {
  updatedAt: null,
  padCounts: { base: 0, robinhood: 0 },
  padStats: {}, // "chain:id" -> { launches, volume24hUsd }
  launches: {}, // "chain:tokenAddress(lowercase)" -> launch record
};

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.launches) state = parsed;
  } catch (_) { /* fresh start */ }
}
let saveTimer = null;
function saveState() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(STATE_FILE, JSON.stringify(state));
    } catch (e) {
      console.error('state save failed:', e.message);
    }
  }, 500);
}

// ---------- SSE ----------
const sseClients = new Set();
function broadcast(event, data) {
  const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(msg); } catch (_) { sseClients.delete(res); }
  }
}

// ---------- upstream helpers ----------
async function fetchJson(url) {
  const res = await fetch(url, { headers: UA });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

async function registryCount(chainKey) {
  const res = await fetch(CHAINS[chainKey].rpc, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...UA },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'eth_call',
      params: [{ to: REGISTRY, data: LAUNCHPAD_COUNT_SELECTOR }, 'latest'],
    }),
  });
  if (!res.ok) throw new Error(`RPC ${chainKey} -> ${res.status}`);
  const body = await res.json();
  if (!body.result) throw new Error(`RPC ${chainKey} bad result`);
  return parseInt(body.result, 16);
}

async function fetchPadLaunches(chainKey, padId) {
  const rows = [];
  let cursor = null;
  for (let page = 0; page < 10; page++) {
    let url = `${API_BASE}/launches?chain=${chainKey}&launchpad=${padId}&visibility=all&limit=100`;
    if (cursor) url += `&cursor=${encodeURIComponent(cursor)}`;
    const body = await fetchJson(url);
    for (const r of body.launches || []) rows.push(r);
    cursor = body.nextCursor;
    if (!cursor) break;
  }
  return rows;
}

async function fetchPadStats(chainKey, padId) {
  const body = await fetchJson(`${API_BASE}/launchpads/${chainKey}/${padId}/stats`);
  return body.stats || { launches: 0, volume24hUsd: 0 };
}

function normalize(chainKey, row, firstSeen) {
  const m = row.market || {};
  return {
    chain: chainKey,
    pad: String(row.launchpadId),
    symbol: row.symbol || '',
    name: row.name || '',
    tokenAddress: (row.tokenAddress || '').toLowerCase(),
    launcher: (row.launcher || '').toLowerCase(),
    feeRecipient: (row.feeRecipient || '').toLowerCase(),
    deployedAt: row.deployedAt || null,
    priceUsd: m.priceUsd ?? null,
    bankrMarketCapUsd: m.marketCapUsd ?? null,
    dexMarketCapUsd: null,
    marketCapUsd: m.marketCapUsd ?? null,
    marketCapSource: m.marketCapUsd != null ? 'bankr' : null,
    volume24hUsd: m.volume24hUsd ?? null,
    firstSeen,
  };
}

// ---------- DexScreener market cap ----------
// Prefer DexScreener mcap (most liquid pair on the token's own chain,
// marketCap falling back to fdv); fall back to the Bankr API value.
async function refreshDexMcaps() {
  const recs = Object.values(state.launches)
    .filter(r => r.tokenAddress)
    .sort((a, b) => new Date(b.deployedAt || 0) - new Date(a.deployedAt || 0));
  for (let i = 0; i < recs.length; i += 30) {
    const batch = recs.slice(i, i + 30);
    try {
      const body = await fetchJson(`${DEX_BASE}/latest/dex/tokens/${batch.map(r => r.tokenAddress).join(',')}`);
      const pairs = body.pairs || [];
      for (const rec of batch) {
        const want = DEX_CHAIN_ID[rec.chain];
        const mine = pairs.filter(p =>
          p.chainId === want &&
          (p.baseToken && (p.baseToken.address || '').toLowerCase() === rec.tokenAddress));
        if (!mine.length) continue; // no pair yet — keep previous/Bankr value
        mine.sort((a, b) => ((b.liquidity || {}).usd || 0) - ((a.liquidity || {}).usd || 0));
        const mc = mine[0].marketCap ?? mine[0].fdv ?? null;
        if (mc != null) rec.dexMarketCapUsd = mc;
      }
    } catch (e) {
      console.error('dexscreener mcap fetch failed:', e.message);
    }
  }
  for (const rec of Object.values(state.launches)) {
    if (rec.dexMarketCapUsd != null) {
      rec.marketCapUsd = rec.dexMarketCapUsd;
      rec.marketCapSource = 'dexscreener';
    } else if (rec.bankrMarketCapUsd != null) {
      rec.marketCapUsd = rec.bankrMarketCapUsd;
      rec.marketCapSource = 'bankr';
    } else {
      rec.marketCapUsd = null;
      rec.marketCapSource = null;
    }
  }
}

// ---------- refresh ----------
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  const newLaunches = [];
  try {
    for (const chainKey of Object.keys(CHAINS)) {
      let count;
      try {
        count = await registryCount(chainKey);
      } catch (e) {
        console.error(`registry count failed (${chainKey}):`, e.message);
        count = state.padCounts[chainKey] || 0;
      }
      state.padCounts[chainKey] = count;
      for (let pad = 0; pad <= count; pad++) {
        try {
          const [rows, stats] = await Promise.all([
            fetchPadLaunches(chainKey, pad),
            fetchPadStats(chainKey, pad).catch(() => null),
          ]);
          if (stats) state.padStats[`${chainKey}:${pad}`] = stats;
          for (const row of rows) {
            const key = `${chainKey}:${(row.tokenAddress || '').toLowerCase()}`;
            const existing = state.launches[key];
            if (!existing) {
              const rec = normalize(chainKey, row, new Date().toISOString());
              state.launches[key] = rec;
              newLaunches.push(rec);
            } else {
              const upd = normalize(chainKey, row, existing.firstSeen);
              upd.dexMarketCapUsd = existing.dexMarketCapUsd ?? null;
              state.launches[key] = upd;
            }
          }
        } catch (e) {
          console.error(`pad fetch failed (${chainKey}/${pad}):`, e.message);
        }
      }
    }
    await refreshDexMcaps();
    state.updatedAt = new Date().toISOString();
    saveState();
    if (newLaunches.length) {
      newLaunches.sort((a, b) => new Date(b.deployedAt || 0) - new Date(a.deployedAt || 0));
      broadcast('launches', newLaunches);
      console.log(`+${newLaunches.length} new launch(es)`);
    }
    broadcast('tick', { updatedAt: state.updatedAt });
  } finally {
    refreshing = false;
  }
}

// ---------- API views ----------
function allLaunches() {
  return Object.values(state.launches)
    .sort((a, b) => new Date(b.deployedAt || 0) - new Date(a.deployedAt || 0));
}

function overview() {
  const chains = {};
  let totalPads = 0, totalLaunches = 0, totalVol = 0;
  for (const chainKey of Object.keys(CHAINS)) {
    const count = state.padCounts[chainKey] || 0;
    const pads = [];
    let chainLaunches = 0, chainVol = 0;
    for (let pad = 0; pad <= count; pad++) {
      const s = state.padStats[`${chainKey}:${pad}`] || { launches: 0, volume24hUsd: 0 };
      pads.push({ pad, launches: s.launches || 0, volume24hUsd: s.volume24hUsd || 0 });
      chainLaunches += s.launches || 0;
      chainVol += s.volume24hUsd || 0;
    }
    chains[chainKey] = {
      label: CHAINS[chainKey].label,
      explorer: CHAINS[chainKey].explorer,
      padCount: count,
      totalLaunches: chainLaunches,
      volume24hUsd: chainVol,
      pads,
    };
    totalPads += count + 1; // pads 0..count inclusive
    totalLaunches += chainLaunches;
    totalVol += chainVol;
  }
  return {
    updatedAt: state.updatedAt,
    totals: { pads: totalPads, launches: totalLaunches, volume24hUsd: totalVol },
    chains,
    latest: allLaunches().slice(0, 25),
  };
}

function searchLaunches(q) {
  const needle = (q || '').trim().toLowerCase();
  const list = allLaunches();
  if (!needle) return list.slice(0, 100);
  return list.filter(l =>
    l.symbol.toLowerCase().includes(needle) ||
    l.name.toLowerCase().includes(needle) ||
    l.tokenAddress === needle ||
    l.launcher === needle ||
    l.feeRecipient === needle ||
    l.launcher.includes(needle) ||
    l.tokenAddress.includes(needle)
  ).slice(0, 200);
}

// ---------- HTTP ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  if (p === '/api/overview') return sendJson(res, 200, overview());
  if (p === '/api/launches') {
    const chain = url.searchParams.get('chain');
    const pad = url.searchParams.get('pad');
    const q = url.searchParams.get('q');
    let list = q !== null ? searchLaunches(q) : allLaunches();
    if (chain) list = list.filter(l => l.chain === chain);
    if (pad !== null && pad !== undefined && pad !== '') list = list.filter(l => l.pad === String(pad));
    return sendJson(res, 200, { launches: list.slice(0, 500), updatedAt: state.updatedAt });
  }
  if (p === '/api/health') return sendJson(res, 200, { ok: true, updatedAt: state.updatedAt });
  if (p === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.write(`event: tick\ndata: ${JSON.stringify({ updatedAt: state.updatedAt })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
    return;
  }

  // static
  let file = p === '/' ? '/index.html' : p;
  const fp = path.join(__dirname, 'public', path.normalize(file).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    res.end(data);
  });
});

// heartbeat so SSE proxies don't time out
setInterval(() => broadcast('ping', {}), 25000);

loadState();
server.listen(PORT, async () => {
  console.log(`bankr-launchpad-monitor listening on :${PORT}`);
  await refresh();
  console.log(`backfill done: ${JSON.stringify(overview().totals)}`);
  setInterval(refresh, POLL_MS);
});
