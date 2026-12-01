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

- **Overview** — pad cards for both chains (pad ID, launch count, 24h volume),
  global totals, and a live feed of the latest launches across all pads.
- **Per-pad view** — click a pad for its full launch table: symbol, name,
  token address (with copy button and explorer link), launcher wallet, fee
  recipient, deploy time, 24h volume, and market cap when available. Every
  pad card and the per-pad header link to the Launchpad Registry contract
  on the chain explorer (Basescan / Blockscout) — pads are IDs inside that
  one registry contract, so it is the contract that defines them.
- **Search** — by token symbol, name, or address, or paste a launcher wallet
  address to see everything that wallet has launched across every pad.
- **Live updates** — the server polls every 60 seconds and pushes new
  launches to connected browsers over Server-Sent Events. No refresh needed.

## Data sources (all public, no API keys)

| Source | What it's used for |
| --- | --- |
| Bankr Launchpad Registry `0x893Bfef8dD523e9cf28f91498eE305Cbeb37ac80` (same address on both chains) | `launchpadCount()` via public RPC — how many pads exist |
| `https://api.bankr.bot/launches?chain=<base\|robinhood>&launchpad=<id>&visibility=all` | Launch rows: token, launcher, fee recipient, deploy time, market data |
| `https://api.bankr.bot/launchpads/<chain>/<id>/stats` | Per-pad launch counts and 24h volume |
| `https://api.dexscreener.com/latest/dex/tokens/<addresses>` | Market cap: most liquid pair per token, refreshed every poll (batched, up to 30 tokens per call). Preferred over the Bankr row's market cap, which many launches lack; the Bankr value is the fallback. DexScreener currently returns no pairs for Robinhood Chain tokens, so those keep the Bankr value. |
| Public RPCs: `https://mainnet.base.org`, `https://rpc.mainnet.chain.robinhood.com` | Registry reads |

Two quirks worth knowing if you build on this:

- `visibility=all` is **required** on the launches endpoint — SDK launches
  are hidden by default and won't show up without it.
- The registry's `getLaunchpad(id)` getter reverts on the public RPCs, so
  pad operator addresses are not read from the contract; launcher and fee
  recipient addresses come from the API rows instead.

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

- `GET /api/overview` — totals, per-chain pad cards, latest 25 launches
- `GET /api/launches?chain=base&pad=7` — launches, optionally filtered
- `GET /api/launches?q=<symbol|name|address|launcher>` — search
- `GET /api/events` — Server-Sent Events stream (`launches`, `tick`)
- `GET /api/health` — liveness + last update timestamp

## How it works

On boot the server backfills the full current state (registry counts, then
every pad's launches and stats). Every `POLL_MS` it repeats the sweep, diffs
against its stored state, persists changes to a JSON file in `DATA_DIR`, and
broadcasts any new launches to connected browsers via SSE.

## License

MIT — see [LICENSE](LICENSE). Fork it, ship your own, improve it.
