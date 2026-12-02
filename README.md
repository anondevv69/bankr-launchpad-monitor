# Bankr Launchpad Monitor

**Every Bankr launchpad. Every launch. Live.**

An unofficial community monitor for [Bankr](https://bankr.bot) launchpads on
**Base** and **Robinhood Chain**. It lists every registered launchpad, every
token launched through them, who launched it, where the fees go, and how much
volume each pad is doing — updated every minute, with new launches pushed to
open pages in real time.

> Not affiliated with Bankr. Read-only: no wallets, no keys, no trading.

## Live demo

Hosted instance: **https://web-production-5b7f4f7d.up.railway.app**
You can also run your own in under a minute — see below.

## What it shows

- **Header stats** — total launchpads indexed, new launchpads in the last
  24 hours, and new token launches in the last 24 hours. "New" is computed
  from the actual on-chain registration/deployment timestamp.
- **Recently registered launchpads** — the newest registry entries sit above
  the token table, including pads that have not launched a single token yet.
  That is the point of the monitor: discovering new launchpads *before*
  their first token exists.
- **Two tabs** — *Token launches* (token, launchpad, chain, age, market cap,
  24h volume, DexScreener pair link, explorer link, copy-address) and
  *All launchpads*. Search, chain filter, new-only filter and sorting work
  across both chains. Tokens without market data stay listed, with a dash
  instead of a fake number.
- **Launchpad details** — click any launchpad for its registration date,
  metadata/app link, registration transaction, signer, and its payees with
  their configured fee allocation (decoded from the registration
  transaction itself), plus a one-click filter to that pad's tokens.
- **Live updates** — the backend polls every 60 seconds (and pushes over
  Server-Sent Events). When new records arrive you get a "show latest"
  notice instead of losing your scroll position; the last successful sync
  time is always shown, with a stale-data warning if a sync fails.

## Data sources (all public, no API keys)

| Source | What it's used for |
| --- | --- |
| Bankr Launchpad Registry `0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80` (same address on both chains) | Full launchpad indexing: `LaunchpadRegistered` event logs (registration block, timestamp, transaction), the registration transaction's calldata decoded with the verified registry ABI (`register(address,address[],uint256[],string)`) for signer, payees and `steadySharesWad`, plus `launchpadCount()`, `getLaunchpad(id)` and `metadataUriOf(id)` re-read every poll to track later configuration changes |
| Launchpad metadata URIs | Display names: structured metadata JSON (including `data:` URIs) wins; for `bankr.bot` app links the `/apps/<slug>` is Title-Cased as a fallback; otherwise `Launchpad <id>` |
| `https://api.bankr.bot/launches?chain=<base\|robinhood>&launchpad=<id>&visibility=all` | Launch rows: token, launcher, fee recipient, deploy time, market data |
| `https://api.bankr.bot/launchpads/<chain>/<id>/stats` | Per-pad launch counts and 24h volume |
| `https://api.dexscreener.com/latest/dex/tokens/<addresses>` | Market cap, 24h volume and the actual pair URL: most liquid pair per token, refreshed every poll (batched, up to 30 tokens per call). Preferred over the Bankr row's market cap, which many launches lack; the Bankr value is the fallback. DexScreener currently returns no pairs for Robinhood Chain tokens, so those keep the Bankr value. |
| Public RPCs: `https://base-rpc.publicnode.com`, `https://mainnet.base.org`, `https://rpc.mainnet.chain.robinhood.com` | Registry reads and event-log scans (chunked, with fallback + backoff; scan progress is persisted so restarts resume where they left off) |
| Blockscout APIs (Base + Robinhood Chain) | The registry's deployment transaction, used as pad 0's registration record |

Quirks worth knowing if you build on this:

- `visibility=all` is **required** on the launches endpoint — SDK launches
  are hidden by default and won't show up without it.
- `launchpadCount()` returns the **highest** launchpad id, not the number
  of pads: ids run `0..count` inclusive. Pad `0` is Bankr's own — it is
  created by the registry constructor, so it has no `LaunchpadRegistered`
  event and no `register()` transaction; its registration record is the
  registry deployment itself.
- A registration is not always a direct `register()` call — smart wallets
  wrap it (e.g. an `execute` envelope) with the `register()` calldata
  embedded verbatim. The indexer finds and decodes the embedded call,
  preferring the candidate whose decoded metadata URI matches the event's.

## Run it locally

Requires Node.js 18+ (uses the built-in `fetch`). **Zero dependencies.**

```bash
git clone https://github.com/anondevv69/bankr-launchpad-monitor.git
cd bankr-launchpad-monitor
node server.js
```

Open http://localhost:8080. That's it — no install step, no `.env`, no keys.

## Deploy your own

Any host that runs a Node process works.

**Railway**

1. Fork this repo.
2. In Railway: New Project → Deploy from GitHub repo → pick your fork.
3. Railway detects `package.json` (or the included `Dockerfile`) and runs
   `node server.js`. It sets `PORT` automatically.
4. (Optional) Add a volume mounted at `/app/data` and set `DATA_DIR=/app/data`
   so first-seen history survives redeploys. Without it, the app simply
   re-backfills everything from the API on boot — nothing is lost except
   exact first-seen timestamps.

**Docker**

```bash
docker build -t bankr-launchpad-monitor .
docker run -p 8080:8080 bankr-launchpad-monitor
```

**Plain VPS**

```bash
PORT=8080 node server.js   # put it behind your reverse proxy of choice
```

## Configuration

No environment variables are required. Optional:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `8080` | HTTP port |
| `POLL_MS` | `60000` | Upstream poll interval in milliseconds |
| `DATA_DIR` | `./data` | Where the JSON state file is persisted |

## API

The frontend is served from the same process. JSON endpoints:

- `GET /api/monitor` — the V2 normalized payload consumed by the frontend:
  `{ launchpads, tokens, updatedAt }`. Launchpads carry `id`, `chain`,
  `name`, `registeredAt` (on-chain block timestamp), `metadataUri`,
  `registrationTxUrl`, `signer` and `payees` (`{address, shareWad}`);
  tokens carry `id`, `chain`, `name`, `symbol`, `address`, `launchpadId`,
  `launchedAt`, `marketCap`, `volume24h`, `dexUrl` (the actual DexScreener
  pair URL, or `null`) and `explorerUrl`. Every indexed launchpad and token
  is included whether or not market data exists — missing values are `null`,
  never mocked.
- `GET /api/overview` — totals, per-chain pad cards, latest 25 launches
- `GET /api/launches?chain=base&pad=7` — launches, optionally filtered
- `GET /api/launches?q=<symbol|name|address|launcher>` — search
- `GET /api/events` — Server-Sent Events stream (`launches`, `tick`)
- `GET /api/health` — liveness + last update timestamp

## How it works

On boot the server backfills the full current state: it scans the
registry's `LaunchpadRegistered` event logs from the deployment block
(chunked, deduplicated by chain + launchpad id, with scan progress
persisted in `DATA_DIR` so restarts resume instead of rescanning), decodes
each registration transaction, resolves pad names from their metadata, then
sweeps every pad's launches and stats from the Bankr API. Every `POLL_MS`
it repeats the sweep — new registrations are picked up from the log scan,
signer/metadata changes from the registry getters — persists changes to a
JSON file in `DATA_DIR`, and broadcasts any new launches to connected
browsers via SSE.

## License

MIT — see [LICENSE](LICENSE). Fork it, ship your own, improve it.
