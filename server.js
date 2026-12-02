'use strict';
/*
 * Bankr Launchpad Monitor — unofficial community monitor.
 * Read-only: polls the Bankr Launchpad Registry contracts, the Bankr
 * public API and DexScreener. No wallets, no keys, no transactions, no secrets.
 *
 * V2: launchpads are indexed directly from the registry contract —
 * LaunchpadRegistered event logs give the on-chain registration block,
 * timestamp and transaction; the registration transaction's calldata is
 * decoded with the registry's verified ABI (register(address,address[],
 * uint256[],string)) to recover signer, payees and steadySharesWad.
 * Current signer / metadataUri are re-read each poll via getLaunchpad(id)
 * and metadataUriOf(id), so later configuration changes are tracked.
 * Selectors/topics below were computed from the verified ABI
 * (BankrLaunchpadRegistry, verified on Blockscout) and cross-checked
 * against live chain data.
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
const GET_LAUNCHPAD_SELECTOR = '0x06d07125'; // getLaunchpad(uint64)
const METADATA_URI_OF_SELECTOR = '0x88553fcb'; // metadataUriOf(uint64)
const REGISTER_SELECTOR = '0xeac8e5d9'; // register(address,address[],uint256[],string)
const TOPIC_REGISTERED = '0x120eb13fc27ded771e4114295d6c2aeeaa8796a5e22dd9f6faff463f03a3ee52'; // LaunchpadRegistered(uint64,address,address,string)
const API_BASE = 'https://api.bankr.bot';
const DEX_BASE = 'https://api.dexscreener.com';
const DEX_CHAIN_ID = { base: 'base', robinhood: 'robinhood' }; // robinhood accepted by DexScreener, but no pairs found for RH tokens so far — Bankr value is the fallback there
const UA = { 'User-Agent': 'bankr-launchpad-monitor/2.0 (+https://github.com/anondevv69/bankr-launchpad-monitor)' };
const BROWSER_UA = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36' };

const CHAINS = {
  base: {
    label: 'Base',
    // publicnode first: it allows 50k-block eth_getLogs ranges and archive
    // eth_call; mainnet.base.org is the fallback (smaller log ranges).
    rpcs: ['https://base-rpc.publicnode.com', 'https://mainnet.base.org'],
    logChunk: 45000,
    explorer: 'https://basescan.org',
    blockscout: 'https://base.blockscout.com',
  },
  robinhood: {
    label: 'Robinhood Chain',
    rpcs: ['https://rpc.mainnet.chain.robinhood.com'],
    logChunk: 10000000, // this RPC allows 10M-block eth_getLogs ranges
    explorer: 'https://robinhoodchain.blockscout.com',
    blockscout: 'https://robinhoodchain.blockscout.com',
  },
};

// ---------- state ----------
let state = {
  updatedAt: null,
  padCounts: { base: 0, robinhood: 0 },
  padStats: {}, // "chain:id" -> { launches, volume24hUsd }
  launches: {}, // "chain:tokenAddress(lowercase)" -> launch record
  pads: {}, // "chain:id" -> indexed launchpad record (V2)
  scan: {}, // chain -> { fromBlock, deployBlock, createdTx }
  blockTs: {}, // "chain:blockNumber" -> ISO timestamp
  metaCache: {}, // metadataUri -> { name|null, triedAt }
};

function loadState() {
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && parsed.launches) state = Object.assign(state, parsed);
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
const sleep = ms => new Promise(s => setTimeout(s, ms));

async function fetchJson(url, headers) {
  const res = await fetch(url, { headers: headers || UA });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.json();
}

// JSON-RPC with per-chain endpoint fallback and backoff on 429/5xx.
async function rpc(chainKey, method, params, tries = 6) {
  const urls = CHAINS[chainKey].rpcs;
  let lastErr;
  for (let i = 0; i < tries; i++) {
    const url = urls[i % urls.length];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...UA },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      if (res.status === 429 || res.status >= 500) {
        lastErr = new Error(`RPC ${chainKey} ${method} -> HTTP ${res.status} (${url})`);
        await sleep(Math.min(1500 * (i + 1), 8000));
        continue;
      }
      if (!res.ok) throw new Error(`RPC ${chainKey} ${method} -> HTTP ${res.status} (${url})`);
      const body = await res.json();
      if (body.error) throw new Error(`RPC ${chainKey} ${method} -> ${JSON.stringify(body.error).slice(0, 160)}`);
      return body.result;
    } catch (e) {
      lastErr = e;
      await sleep(Math.min(1200 * (i + 1), 8000));
    }
  }
  throw lastErr;
}

async function ethCall(chainKey, data, blockTag) {
  return rpc(chainKey, 'eth_call', [{ to: REGISTRY, data }, blockTag || 'latest']);
}

async function registryCount(chainKey) {
  const result = await ethCall(chainKey, LAUNCHPAD_COUNT_SELECTOR);
  return parseInt(result, 16);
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
    dexUrl: null,
    dexVolume24hUsd: null,
    marketCapUsd: m.marketCapUsd ?? null,
    marketCapSource: m.marketCapUsd != null ? 'bankr' : null,
    volume24hUsd: m.volume24hUsd ?? null,
    firstSeen,
  };
}

// ---------- DexScreener market data ----------
// Prefer DexScreener (most liquid pair on the token's own chain): market cap
// (falling back to fdv), the actual pair URL and 24h volume. Fall back to
// the Bankr API values when DexScreener has no pair.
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
        const best = mine[0];
        const mc = best.marketCap ?? best.fdv ?? null;
        if (mc != null) rec.dexMarketCapUsd = mc;
        if (best.url) rec.dexUrl = best.url;
        if (best.volume && best.volume.h24 != null) rec.dexVolume24hUsd = best.volume.h24;
      }
    } catch (e) {
      console.error('dexscreener fetch failed:', e.message);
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

// ---------- minimal ABI decoding (verified BankrLaunchpadRegistry ABI) ----------
const wordAt = (hexNoPrefix, i) => hexNoPrefix.slice(i * 64, (i + 1) * 64);
const wordToAddr = w => '0x' + w.slice(24).toLowerCase();
const wordToBig = w => BigInt('0x' + w);

function decStringAt(argsHex, offsetWordIdx) {
  const off = Number(wordToBig(wordAt(argsHex, offsetWordIdx))) * 2;
  const len = Number(wordToBig(argsHex.slice(off, off + 64)));
  if (len > 100000) throw new Error('string too long');
  return Buffer.from(argsHex.slice(off + 64, off + 64 + len * 2), 'hex').toString('utf8');
}
function decAddrArrayAt(argsHex, offsetWordIdx) {
  const off = Number(wordToBig(wordAt(argsHex, offsetWordIdx))) * 2;
  const len = Number(wordToBig(argsHex.slice(off, off + 64)));
  if (len > 1000) throw new Error('array too long');
  const out = [];
  for (let i = 0; i < len; i++) out.push(wordToAddr(argsHex.slice(off + 64 + i * 64, off + 128 + i * 64)));
  return out;
}
function decUintArrayAt(argsHex, offsetWordIdx) {
  const off = Number(wordToBig(wordAt(argsHex, offsetWordIdx))) * 2;
  const len = Number(wordToBig(argsHex.slice(off, off + 64)));
  if (len > 1000) throw new Error('array too long');
  const out = [];
  for (let i = 0; i < len; i++) out.push(wordToBig(argsHex.slice(off + 64 + i * 64, off + 128 + i * 64)).toString());
  return out;
}

// Decode register(address signer, address[] payees, uint256[] steadySharesWad,
// string metadataUri) calldata (args hex without 0x and without the selector).
function decodeRegisterArgs(argsHex) {
  return {
    signer: wordToAddr(wordAt(argsHex, 0)),
    payees: decAddrArrayAt(argsHex, 1),
    steadySharesWad: decUintArrayAt(argsHex, 2),
    metadataUri: decStringAt(argsHex, 3),
  };
}

// A registration may be a direct register() call or wrapped (smart-wallet
// execute / multicall) with the register calldata embedded verbatim. Find a
// candidate whose decoded metadataUri matches the event's, when known.
function decodeRegistrationTx(input, expectMetadataUri) {
  if (!input || input.length < 10) return null;
  const hex = input.toLowerCase();
  const candidates = [];
  if (hex.slice(0, 10) === REGISTER_SELECTOR) candidates.push(10);
  let idx = hex.indexOf(REGISTER_SELECTOR.slice(2), 10);
  while (idx !== -1) {
    if (idx % 2 === 0) candidates.push(idx + 8);
    idx = hex.indexOf(REGISTER_SELECTOR.slice(2), idx + 2);
  }
  let fallback = null;
  for (const start of candidates) {
    try {
      const dec = decodeRegisterArgs(hex.slice(start));
      if (dec.payees.length !== dec.steadySharesWad.length) continue;
      if (expectMetadataUri != null && dec.metadataUri === expectMetadataUri) return dec;
      if (!fallback) fallback = dec;
    } catch (_) { /* not a real embedded call */ }
  }
  return fallback;
}

// LaunchpadRegistered(uint64 indexed id, address indexed operator,
//   address signer, string metadataUri) — data holds signer + metadataUri.
function decodeRegisteredEvent(log) {
  const dataHex = (log.data || '0x').slice(2);
  return {
    id: parseInt(log.topics[1], 16),
    operator: wordToAddr(log.topics[2].slice(2)),
    signer: wordToAddr(wordAt(dataHex, 0)),
    metadataUri: decStringAt(dataHex, 1),
  };
}

const encUint = n => n.toString(16).padStart(64, '0');

async function getPadCurrent(chainKey, id) {
  const metaRes = await ethCall(chainKey, METADATA_URI_OF_SELECTOR + encUint(id));
  let metadataUri = '';
  try { metadataUri = metaRes && metaRes !== '0x' ? decStringAt(metaRes.slice(2), 0) : ''; } catch (_) { metadataUri = ''; }
  const gp = await ethCall(chainKey, GET_LAUNCHPAD_SELECTOR + encUint(id));
  // getLaunchpad returns (operator, pendingOperator, signer, paused, verified, vanity)
  const signer = gp && gp !== '0x' ? wordToAddr(wordAt(gp.slice(2), 2)) : null;
  return { metadataUri, signer };
}

async function blockTimestamp(chainKey, blockNumber) {
  const key = `${chainKey}:${blockNumber}`;
  if (state.blockTs[key]) return state.blockTs[key];
  const blk = await rpc(chainKey, 'eth_getBlockByNumber', ['0x' + blockNumber.toString(16), false]);
  if (!blk) return null;
  const iso = new Date(parseInt(blk.timestamp, 16) * 1000).toISOString();
  state.blockTs[key] = iso;
  return iso;
}

// ---------- launchpad name resolution ----------
// Precedence (per spec): structured metadata name > bankr.bot /apps/<slug>
// fallback (Title Case) > `Launchpad ${id}`. Original metadataUri preserved.
function slugName(metadataUri) {
  try {
    const url = new URL(metadataUri);
    if (url.hostname === 'bankr.bot' && url.pathname.includes('/apps/')) {
      const slug = url.pathname.split('/apps/')[1].split('/')[0];
      if (slug) {
        return slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      }
    }
  } catch (_) { /* not a URL */ }
  return null;
}

function nameFromJson(json) {
  if (!json || typeof json !== 'object') return null;
  const n = json.name || json.title || (json.app && (json.app.name || json.app.title));
  return typeof n === 'string' && n.trim() ? n.trim() : null;
}

async function resolveMetadataName(metadataUri) {
  if (!metadataUri) return null;
  if (metadataUri.startsWith('data:')) {
    try {
      const m = metadataUri.match(/^data:application\/json(;base64)?,(.*)$/s);
      if (m) {
        const raw = m[1] ? Buffer.from(m[2], 'base64').toString('utf8') : decodeURIComponent(m[2]);
        return nameFromJson(JSON.parse(raw));
      }
    } catch (_) { /* fall through */ }
    return null;
  }
  let url = metadataUri;
  if (url.startsWith('ipfs://')) url = 'https://ipfs.io/ipfs/' + url.slice(7);
  if (!/^https?:\/\//.test(url)) return null;
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(url, { headers: BROWSER_UA, signal: ctrl.signal });
    clearTimeout(t);
    if (!res.ok) return null;
    const text = await res.text();
    try { return nameFromJson(JSON.parse(text)); } catch (_) { return null; }
  } catch (_) {
    return null;
  }
}

async function resolvePadName(chainKey, pad) {
  if (!pad.metadataUri) {
    pad.name = pad.id === 0 ? 'Bankr' : `Launchpad ${pad.id}`;
    return;
  }
  const cached = state.metaCache[pad.metadataUri];
  if (cached && cached.name) { pad.name = cached.name; return; }
  if (cached && Date.now() - cached.triedAt < 3600000) {
    pad.name = slugName(pad.metadataUri) || (pad.id === 0 ? 'Bankr' : `Launchpad ${pad.id}`);
    return;
  }
  const name = await resolveMetadataName(pad.metadataUri);
  state.metaCache[pad.metadataUri] = { name: name || null, triedAt: Date.now() };
  pad.name = name || slugName(pad.metadataUri) || (pad.id === 0 ? 'Bankr' : `Launchpad ${pad.id}`);
}

// ---------- launchpad indexing ----------
async function blockscoutJson(chainKey, pathPart, tries = 3) {
  const base = CHAINS[chainKey].blockscout;
  const headers = {
    'User-Agent': BROWSER_UA['User-Agent'],
    Origin: base,
    Referer: base + '/',
  };
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(base + pathPart, { headers });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } catch (e) {
      lastErr = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw lastErr;
}

async function findDeployBlock(chainKey) {
  const scan = state.scan[chainKey] || (state.scan[chainKey] = {});
  if (scan.deployBlock != null) return scan.deployBlock;
  // Try Blockscout for the registry's creation transaction first.
  try {
    const info = await blockscoutJson(chainKey, `/api/v2/addresses/${REGISTRY}`);
    if (info && info.creation_transaction_hash) {
      scan.createdTx = info.creation_transaction_hash;
      const tx = await rpc(chainKey, 'eth_getTransactionByHash', [info.creation_transaction_hash]);
      if (tx && tx.blockNumber) {
        scan.deployBlock = parseInt(tx.blockNumber, 16);
        return scan.deployBlock;
      }
    }
  } catch (e) {
    console.error(`blockscout creation lookup failed (${chainKey}):`, e.message);
  }
  // Fallback: binary search for the first block with registry code.
  try {
    const latest = parseInt(await rpc(chainKey, 'eth_blockNumber', []), 16);
    let lo = 0, hi = latest;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const code = await rpc(chainKey, 'eth_getCode', [REGISTRY, '0x' + mid.toString(16)]);
      if (code === '0x') lo = mid + 1; else hi = mid;
      await sleep(100);
    }
    // Find the creation tx inside the deployment block: check every
    // transaction's receipt for the registry as the created contract
    // (covers both direct creates and factory/CREATE2 deployments).
    const blk = await rpc(chainKey, 'eth_getBlockByNumber', ['0x' + lo.toString(16), true]);
    if (blk && blk.transactions) {
      for (const tx of blk.transactions) {
        try {
          const receipt = await rpc(chainKey, 'eth_getTransactionReceipt', [tx.hash]);
          if (receipt && (receipt.contractAddress || '').toLowerCase() === REGISTRY.toLowerCase()) {
            scan.createdTx = tx.hash;
            break;
          }
        } catch (_) { /* keep looking */ }
      }
    }
    scan.deployBlock = lo;
    return lo;
  } catch (e) {
    // Not cached: retried on a later poll. Caller scans from block 0
    // meanwhile, which is always correct, just slower on first backfill.
    console.error(`deploy block search failed (${chainKey}):`, e.message);
    return null;
  }
}

async function indexNewRegistrations(chainKey) {
  const chain = CHAINS[chainKey];
  const scan = state.scan[chainKey] || (state.scan[chainKey] = {});
  const latest = parseInt(await rpc(chainKey, 'eth_blockNumber', []), 16);
  if (scan.fromBlock == null) scan.fromBlock = (await findDeployBlock(chainKey)) ?? 0;
  let from = scan.fromBlock;
  while (from <= latest) {
    const to = Math.min(from + chain.logChunk - 1, latest);
    let logs;
    try {
      logs = await rpc(chainKey, 'eth_getLogs', [{
        address: REGISTRY,
        topics: [TOPIC_REGISTERED],
        fromBlock: '0x' + from.toString(16),
        toBlock: '0x' + to.toString(16),
      }]);
    } catch (e) {
      console.error(`registration log scan failed (${chainKey} ${from}-${to}):`, e.message);
      break; // keep fromBlock at the last fully scanned block; retry next poll
    }
    for (const log of logs || []) {
      try {
        const ev = decodeRegisteredEvent(log);
        const key = `${chainKey}:${ev.id}`;
        const existing = state.pads[key];
        if (existing && existing.blockNumber != null) continue; // dedupe (also covers reorg replays)
        const blockNumber = parseInt(log.blockNumber, 16);
        const registeredAt = await blockTimestamp(chainKey, blockNumber);
        const tx = await rpc(chainKey, 'eth_getTransactionByHash', [log.transactionHash]);
        const dec = tx ? decodeRegistrationTx(tx.input, ev.metadataUri) : null;
        // A shell record (created by the current-state sync when a scan was
        // interrupted) is enriched in place; a fresh record is created.
        const pad = existing || {
          id: ev.id, chain: chainKey, name: null, metadataUri: '', payees: [],
        };
        pad.registeredAt = registeredAt;
        pad.blockNumber = blockNumber;
        pad.metadataUri = ev.metadataUri || pad.metadataUri || '';
        pad.registrationTx = log.transactionHash;
        pad.signer = ev.signer;
        pad.operator = ev.operator;
        pad.payees = dec ? dec.payees.map((address, i) => ({ address, shareWad: dec.steadySharesWad[i] })) : (pad.payees || []);
        state.pads[key] = pad;
        console.log(`indexed launchpad ${key} (block ${blockNumber})`);
      } catch (e) {
        console.error(`registration decode failed (${chainKey}, tx ${log.transactionHash}):`, e.message);
      }
      await sleep(120);
    }
    scan.fromBlock = to + 1;
    from = to + 1;
  }
}

async function ensurePadZero(chainKey) {
  const key = `${chainKey}:0`;
  // Pad 0 is Bankr's own: created by the registry constructor, so there is
  // no LaunchpadRegistered event and no register() transaction. Its
  // "registration" is the registry deployment itself.
  const scan = state.scan[chainKey] || (state.scan[chainKey] = {});
  if (scan.deployBlock == null) await findDeployBlock(chainKey);
  let pad = state.pads[key];
  if (!pad) {
    pad = state.pads[key] = {
      id: 0,
      chain: chainKey,
      name: null,
      registeredAt: null,
      blockNumber: null,
      metadataUri: '',
      registrationTx: null,
      signer: null,
      operator: null,
      payees: [],
    };
  }
  // Backfill deployment facts if they became known after the pad was created.
  if (scan.deployBlock != null && pad.blockNumber == null) {
    pad.blockNumber = scan.deployBlock;
    try { pad.registeredAt = await blockTimestamp(chainKey, scan.deployBlock); } catch (_) { /* leave null */ }
  }
  if (scan.createdTx && !pad.registrationTx) pad.registrationTx = scan.createdTx;
  // If the creation tx is still unknown (e.g. a CREATE2 factory deployment,
  // whose receipt carries no contractAddress), retry the Blockscout lookup
  // at most every 10 minutes — egress IPs differ per host, so a lookup that
  // is blocked in one environment may succeed in another.
  if (!scan.createdTx && Date.now() - (scan.createdTxTriedAt || 0) > 600000) {
    scan.createdTxTriedAt = Date.now();
    try {
      const info = await blockscoutJson(chainKey, `/api/v2/addresses/${REGISTRY}`, 1);
      if (info && info.creation_transaction_hash) {
        scan.createdTx = info.creation_transaction_hash;
        pad.registrationTx = scan.createdTx;
        const tx = await rpc(chainKey, 'eth_getTransactionByHash', [scan.createdTx]);
        if (tx && tx.blockNumber) {
          scan.deployBlock = parseInt(tx.blockNumber, 16);
          pad.blockNumber = scan.deployBlock;
          try { pad.registeredAt = await blockTimestamp(chainKey, scan.deployBlock); } catch (_) { /* keep */ }
        }
      }
    } catch (_) { /* retried later */ }
  }
}

async function refreshPads(chainKey, count) {
  await indexNewRegistrations(chainKey);
  await ensurePadZero(chainKey);
  // Sync current signer + metadataUri for every pad (tracks later
  // configuration changes) and resolve display names.
  for (let id = 0; id <= count; id++) {
    const key = `${chainKey}:${id}`;
    let pad = state.pads[key];
    if (!pad) {
      // Registered on-chain but no event was captured (should not happen);
      // create a shell from current values so the pad still appears.
      pad = state.pads[key] = {
        id, chain: chainKey, name: null, registeredAt: null, blockNumber: null,
        metadataUri: '', registrationTx: null, signer: null, operator: null, payees: [],
      };
    }
    try {
      const cur = await getPadCurrent(chainKey, id);
      if (cur.signer) pad.signer = cur.signer;
      if (cur.metadataUri !== pad.metadataUri) {
        pad.metadataUri = cur.metadataUri;
        pad.name = null; // re-resolve against the new URI
      }
    } catch (e) {
      console.error(`pad current-state read failed (${key}):`, e.message);
    }
    if (!pad.name) await resolvePadName(chainKey, pad);
    await sleep(80);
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
      try {
        await refreshPads(chainKey, count);
      } catch (e) {
        console.error(`pad indexing failed (${chainKey}):`, e.message);
      }
      saveState();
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
              upd.dexUrl = existing.dexUrl ?? null;
              upd.dexVolume24hUsd = existing.dexVolume24hUsd ?? null;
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

// V2 normalized view: one payload, frontend independent of data source.
function monitor() {
  const launchpads = Object.values(state.pads)
    .sort((a, b) => (a.chain < b.chain ? -1 : a.chain > b.chain ? 1 : a.id - b.id))
    .map(p => ({
      id: String(p.id),
      chain: p.chain,
      name: p.name || (p.id === 0 ? 'Bankr' : `Launchpad ${p.id}`),
      registeredAt: p.registeredAt || null,
      metadataUri: p.metadataUri || null,
      registrationTxUrl: p.registrationTx
        ? `${CHAINS[p.chain].explorer}/tx/${p.registrationTx}`
        : `${CHAINS[p.chain].explorer}/address/${REGISTRY}`,
      signer: p.signer || null,
      payees: (p.payees || []).map(x => ({ address: x.address, shareWad: String(x.shareWad) })),
    }));
  const tokens = allLaunches().map(l => ({
    id: `${l.chain}:${l.tokenAddress}`,
    chain: l.chain,
    name: l.name,
    symbol: l.symbol,
    address: l.tokenAddress,
    launchpadId: String(l.pad),
    launchedAt: l.deployedAt || null,
    marketCap: l.marketCapUsd ?? null,
    volume24h: l.volume24hUsd ?? l.dexVolume24hUsd ?? null,
    dexUrl: l.dexUrl || null,
    explorerUrl: `${CHAINS[l.chain].explorer}/token/${l.tokenAddress}`,
  }));
  return { launchpads, tokens, updatedAt: state.updatedAt };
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

  if (p === '/api/monitor') return sendJson(res, 200, monitor());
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
  console.log(`backfill done: ${JSON.stringify(overview().totals)}; pads indexed: ${Object.keys(state.pads).length}`);
  setInterval(refresh, POLL_MS);
});
