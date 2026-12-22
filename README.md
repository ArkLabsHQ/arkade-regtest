# arkade-regtest

A self-contained, cross-platform regtest environment for Ark protocol development. It orchestrates Bitcoin Core, Fulcrum, mempool, NBXplorer, arkd, Fulmine, two LND nodes with a channel between them, an end-to-end-encrypted bucket sync server, and a strfry Nostr relay into a single reproducible Docker Compose stack — driven by a small zero-dependency Node CLI.

There is **no dependency on nigiri** and **no compiled binary** to maintain: everything is standard Docker images plus a Node orchestrator. It runs the same on Linux, macOS, and Windows (no WSL required).

## Requirements

- **Docker** + the **`docker compose`** plugin
- **Node.js >= 18** (uses only the standard library — no `npm install` needed)

## Quick start

```bash
# Start the whole environment
node regtest.mjs start

# Stop all services (preserves data)
node regtest.mjs stop

# Stop and remove all containers + volumes
node regtest.mjs clean
```

The lifecycle commands have npm aliases too, so from inside this repo you can use either form:

```bash
npm start        # = node regtest.mjs start
npm stop         # = node regtest.mjs stop
npm run clean    # = node regtest.mjs clean
```

Use **`node regtest.mjs`** for the argument-taking commands below (npm would need the awkward `npm run … -- <args>` form), and whenever this repo is embedded as a submodule (`node regtest/regtest.mjs start`).

### Other commands

```bash
node regtest.mjs faucet <address> <amountBtc> [--confirm]   # send from the node wallet; --confirm mines 1
node regtest.mjs mine [n]                        # mine n blocks (default 1)
node regtest.mjs reorg [depth]                   # simulate a reorg of `depth` blocks (default 1)
node regtest.mjs rpc <args...>                   # bitcoin-cli passthrough (replaces `nigiri rpc`)
node regtest.mjs create-invoice [--secondary]    # 100k-sat invoice (lnd-peer, or lnd)
node regtest.mjs pay-invoice <invoice>           # pay from the non-destination node
node regtest.mjs ark <args...>                   # ark client CLI, run inside the arkd container
node regtest.mjs arkd <args...>                  # arkd server CLI, run inside the arkd container
node regtest.mjs rotate-signer [--cutoff <secs>] # rotate the operator signer; deprecate the previous key
node regtest.mjs signer-info                     # print the active + deprecated signer set
```

`start` initializes the `ark` client (pointed at the local arkd + mempool explorer) and seeds it with offchain funds, so commands like `node regtest.mjs ark balance` / `ark receive` / `ark send …` work out of the box. The `arkd` passthrough exposes the server CLI (e.g. `node regtest.mjs arkd note --amount 100000000`).

> **Block production.** A built-in auto-miner mines one block every `AUTOMINE_INTERVAL` seconds (default **600 / 10 min**); set `AUTOMINE_INTERVAL=0` to disable it and mine only explicitly. `faucet` spends from the node wallet's balance and does **not** confirm by default — pass `--confirm` to mine a block immediately, or rely on the auto-miner / an explicit `node regtest.mjs mine`. The `start` flow mines explicitly where it needs confirmed funds, so a fresh start is deterministic regardless of the auto-miner. arkd's default locktimes are themselves block-denominated (see [Fast VTXO expiry & sweeps](#fast-vtxo-expiry--sweeps-block-denominated-locktimes)), so the auto-miner will eventually drive a default stack toward expiry/sweeps too — disable it (`AUTOMINE_INTERVAL=0`) for deterministic tests, so background mining can't advance the chain tip and fire sweeps mid-test.

## Architecture

Two compose files are merged into one project (`arkade-regtest`):

- **`docker/compose.base.yml`** — chain + indexers + explorer + counterparty LN:
  `bitcoin` (Bitcoin Core regtest), `postgres`, `nbxplorer`, `fulcrum` (Electrum server),
  `mempool_api` + `mempool_web` + `mempool_mariadb` (block explorer & Esplora REST API), and `lnd`.
- **`docker/compose.ark.yml`** — the Ark stack: `arkd` + `arkd-wallet` + `arkd-signer` + `redis`, `lnd-peer`,
  `fulmine-delegator`, `arkade-wallet`, `arkade-explorer`, and the profile-gated `emulator` and
  `intent-solver` — plus `bucket-sync` (and its one-shot `bucket-sync-initdb`) and `strfry`, which
  ride on the same base but have no Ark dependency of their own.

arkd and Fulmine consume the **Esplora-compatible REST API that mempool serves under `/api`**
(`http://mempool_web/api` inside the network) — an officially supported arkd explorer backend.

Bitcoin Core and the counterparty LND node use the BTCPay images, so their configuration is embedded directly via `BITCOIN_EXTRA_ARGS` / `LND_EXTRA_ARGS` in `compose.base.yml` — there are no bind-mounted conf files.

## Profiles

Services are grouped into compose profiles so you can bring up just the tier you need. The CLI resolves the dependency closure automatically:

| Profile         | Services                                                          | Depends on                 |
| --------------- | ----------------------------------------------------------------- | -------------------------- |
| `base`          | bitcoin, postgres, nbxplorer, fulcrum, mempool (api/web/db), lnd  | —                          |
| `ark`           | arkd, arkd-wallet, arkd-signer, redis, arkade-wallet, arkade-explorer | `base`                     |
| `delegate`      | fulmine-delegator                                                 | `ark`                      |
| `lightning`     | lnd-peer (+ its channel to the base `lnd`)                        | `ark`                      |
| `emulator`      | emulator                                                          | `ark`                      |
| `solver`        | solver, pricefeed                                                 | `ark`, `emulator`          |
| `intent-solver` | intent-solver                                                     | `ark`, `emulator`, `lightning`, `nostr` |
| `executor`      | executor                                                          | `ark`, `emulator`          |
| `lnurl`         | lnurl-server                                                      | `ark`, `emulator`, `intent-solver`, `nostr` |
| `taxi`          | taxi (opt-in)                                                     | `ark`                      |
| `evm-e2e`       | anvil, evm-pricefeed, evm-init, intent-solver-evm-send, intent-solver-evm-receive | `ark`, `emulator`          |
| `sync`          | bucket-sync, bucket-sync-initdb                                   | `base`                     |
| `nostr`         | strfry                                                            | `base`                     |

```bash
node regtest.mjs start                      # standard profiles (Taxi and evm-e2e are opt-in)
node regtest.mjs start --profile base       # just the chain + explorer/indexer
node regtest.mjs start --profile ark        # base + ark (incl. web wallet + explorer)
node regtest.mjs start --profile lightning  # base + ark + lnd-peer, channel opened and balanced
node regtest.mjs start --profile solver     # base + ark + emulator + solver
node regtest.mjs start --profile executor   # base + ark + emulator + executor
node regtest.mjs start --profile intent-solver   # base + ark + emulator + lightning + nostr + the swap solver
node regtest.mjs start --profile lnurl           # ... + LNURL-pay/LN-address server with offline receives
node regtest.mjs start --profile evm-e2e    # base + ark + emulator + EVM swap solvers (Anvil + ERC20Swap)
node regtest.mjs start --profile sync       # base + bucket sync server (no arkd)
node regtest.mjs start --profile nostr      # base + strfry Nostr relay (no arkd)
node regtest.mjs start --profile emulator --profile lightning   # combine targets
```

You can also pin profiles via the `REGTEST_PROFILES` env var (comma-separated, e.g. in `.env.regtest`) instead of passing `--profile`. Precedence: `--profile` flags > `REGTEST_PROFILES` > full stack.

Starting the `solver` profile also bootstraps it: once solverd is up, a one-shot container funds it with BTC and a freshly minted regtest asset, then registers a bidirectional `BTC/<asset>` market against the mock `pricefeed`. Amounts are tunable via `SOLVER_INIT_BTC`, `SOLVER_INIT_ASSET_SUPPLY`, and `SOLVER_INIT_ASSET_FUNDING`, and the market's solver margin via `SOLVER_INIT_FEE_BPS` (basis points; default 50 = 0.5%, 0 = no fee).

`stop` and `clean` always act on the whole project regardless of profiles.

## Configuration

All defaults live in `.env.defaults`. Overrides are discovered in this priority order:

1. `--env <path>` (explicit, highest priority)
2. `../.env.regtest` (parent repo override — typical submodule case)
3. `.env` (local override in arkade-regtest itself)

Variables in the override file replace their `.env.defaults` counterparts; unspecified variables keep their defaults. A variable already set in your shell environment wins over the files.

### Host ports

Every host-exposed port is configurable via `${VAR:-default}` so you can avoid local collisions or run multiple stacks side by side — only the host side is remapped; container-internal ports stay fixed. Base layer: `BITCOIN_RPC_PORT` (18443), `BITCOIN_P2P_PORT` (18444), `BITCOIN_ZMQ_BLOCK_PORT` (28332), `BITCOIN_ZMQ_TX_PORT` (28333), `NBXPLORER_PORT` (32838), `POSTGRES_PORT` (39372), `FULCRUM_TCP_PORT` (50001), `FULCRUM_WS_PORT` (50003), `LND_P2P_PORT` (9735), `LND_RPC_PORT` (10009), `MEMPOOL_WEB_PORT` (3000). Ark layer: `ARKD_PORT` (7070), `ARKD_ADMIN_PORT` (7071), `ARKD_WALLET_PORT` (6060), plus the existing peer-LND/delegator/solver/lnurl port vars. The CLI reads `ARKD_PORT`/`ARKD_ADMIN_PORT` itself, so overriding them keeps `start`'s arkd setup pointed at the right host ports.

Some default host ports (NBXplorer, Postgres, Fulcrum) fall inside Linux's ephemeral port range, so an outbound connection on the host can occasionally hold one just as compose binds it ("address already in use"). In CI on Linux (`CI=true`), `start` therefore adds every configured `*_PORT` inside that range to `net.ipv4.ip_local_reserved_ports` via `sudo -n sysctl`, which stops the kernel handing them out. It's best effort and only warns on failure. Set `REGTEST_RESERVE_PORTS=1` to do it outside CI, or `0` to turn it off.

### Container name prefix (multi-stack isolation)

Set `REGTEST_CONTAINER_PREFIX` (e.g. `arkade-regtest-evm-e2e-`) to namespace **all container names** for a given stack. This lets you run multiple independent regtest environments on the same Docker host without name collisions. The prefix is applied by the CLI's `containerName()` helper to every service, so `docker exec`, logs, and Compose operations all target the correct namespaced container.

Combine with a unique `REGTEST_PROJECT` (Docker Compose project name) and a dedicated port range (via an env file like `.env.evm-e2e`) for full isolation:

```bash
# .env.evm-e2e example
REGTEST_PROJECT=arkade-regtest-evm-e2e
REGTEST_CONTAINER_PREFIX=arkade-regtest-evm-e2e-
REGTEST_PROFILES=evm-e2e
# ... non-overlapping port assignments ...
```

Then start with:

```bash
node regtest.mjs start --env .env.evm-e2e
```

The default stack uses no prefix (empty string) and the default `arkade-regtest` project name, preserving backward compatibility.

### Custom arkd version

arkd is always run from `ARKD_IMAGE` / `ARKD_WALLET_IMAGE` / `ARKD_SIGNER_IMAGE` (there is no built-in fallback). The defaults are `v0.9.29`. `v0.9.25` moved the signer into its own `arkd-signer` service and made Postgres + Redis mandatory (SQLite, Badger and the in-memory live store are gone), so the compose file no longer runs arkd `v0.9.16` or older — pin an older release of this repo for those. Pin a different `v0.9.25`+ version in your override file:

```bash
ARKD_IMAGE=ghcr.io/arkade-os/arkd:v0.9.25
ARKD_WALLET_IMAGE=ghcr.io/arkade-os/arkd-wallet:v0.9.25
ARKD_SIGNER_IMAGE=ghcr.io/arkade-os/arkd-signer:v0.9.25
```

### Operator signer rotation

Simulate an arkd operator rotating its VTXO **signer key**: generate a new active key and advertise the previous one as a *deprecated signer* with an optional cutoff date. This drives the client-side migration / recovery flows — clients must re-sign or recover VTXOs locked to a retired signer before its cutoff.

```bash
node regtest.mjs rotate-signer                 # new active key; deprecate the current one (no cutoff → DUE_NOW)
node regtest.mjs rotate-signer --cutoff +86400 # …deprecate with a cutoff 1 day in the future (MIGRATABLE)
node regtest.mjs rotate-signer --cutoff -3600  # …deprecate with a cutoff 1 hour in the past (EXPIRED)
node regtest.mjs rotate-signer --new-key <hex> # rotate to a specific 32-byte hex private key
node regtest.mjs set-signers --active <priv> --deprecated <priv>:<cutoff>,<priv>  # apply an EXPLICIT set
node regtest.mjs signer-info                   # print the active + deprecated signer set
```

`--cutoff` is a Unix-seconds timestamp, or a signed `+N` / `-N` offset in seconds from now. arkd classifies each deprecated signer by its cutoff: **no cutoff → DUE_NOW**, **future → MIGRATABLE**, **past → EXPIRED**.

`set-signers` applies a **precise** set rather than generating keys: `--active <priv>` plus a comma-separated `--deprecated <priv>[:<cutoff>],…` (each cutoff a Unix-seconds timestamp or `+N`/`-N` offset). It's the primitive the ts-sdk e2e drives rotation through; `rotate-signer` is the convenience wrapper that generates + tracks keys for you.

How it works: arkd reads its signer set from arkd-signer's `ARKD_SIGNER_SECRET_KEY` (active) and `ARKD_SIGNER_DEPRECATED_KEYS` (`<hexpriv>[:<cutoff>],…`) env, so a rotation recreates arkd-signer with the new env, waits for it to be healthy, and restarts arkd so it re-fetches the rotated set. The signer boots from a **known default key** (`ARKD_SIGNER_SECRET_KEY` in `.env.defaults`), and the CLI seeds `.signer-state.json` with it — so even the **first** rotation can advertise the boot signer as deprecated (arkd needs the deprecated **private** key to co-sign migration of pre-rotation funds). `clean` resets the signer set. Requires arkd `v0.9.25`+ (see [Custom arkd version](#custom-arkd-version)).

### Fast VTXO expiry & sweeps (block-denominated locktimes)

arkd interprets `ARKD_VTXO_TREE_EXPIRY` and the exit delays (`ARKD_*_EXIT_DELAY`) **by magnitude** — the BIP68 boundary is **512** — and auto-selects its scheduler from the result:

| Value      | Interpreted as              | Scheduler           | Expiry / sweeps fire when…                                            |
| ---------- | --------------------------- | ------------------- | -------------------------------------------------------------------- |
| **≥ 512**  | seconds                     | time (wall-clock)   | the real-time deadline passes                                        |
| **< 512**  | **blocks** *(regtest only)* | block (polls the tip)| the chain **tip height** reaches the target — i.e. when you **mine** |

The block path is the "fast regtest" trick: set small values and trigger VTXO-tree expiry / sweeps **instantly by mining** instead of waiting real time (arkd's mainnet default is 7 days). arkd **rejects** block-denominated locktimes on any non-regtest network.

**arkade-regtest's own defaults are already block-denominated** — `ARKD_VTXO_TREE_EXPIRY=180`, `ARKD_UNILATERAL_EXIT_DELAY=5`, `ARKD_PUBLIC_UNILATERAL_EXIT_DELAY=5`, `ARKD_BOARDING_EXIT_DELAY=180`, `ARKD_CHECKPOINT_EXIT_DELAY=5` (all < 512, see `docker/compose.ark.yml`) — so a default stack already runs the **block** scheduler, and the auto-miner (on by default, one block per `AUTOMINE_INTERVAL` seconds) will eventually drive it toward expiry/sweeps on its own. Override all five vars to seconds values (≥ 512) if you want the old wall-clock behaviour instead.

For even faster iteration than the defaults, shrink the values further — these are arkd's own e2e values:

```bash
ARKD_VTXO_TREE_EXPIRY=40
ARKD_UNILATERAL_EXIT_DELAY=20
ARKD_PUBLIC_UNILATERAL_EXIT_DELAY=20
ARKD_BOARDING_EXIT_DELAY=30
ARKD_CHECKPOINT_EXIT_DELAY=10
AUTOMINE_INTERVAL=0   # required — see below
```

Two rules when using block values:

- **Disable the auto-miner** (`AUTOMINE_INTERVAL=0`) for deterministic tests. Otherwise the background miner advances the chain tip on its own and fires sweeps/expiry mid-test, making block-height-sensitive tests non-deterministic — mine explicitly with `node regtest.mjs mine <n>` instead.
- **All values must share the same type** (all blocks *or* all seconds). arkd validates this and refuses to start on a mismatch.

### Lightning (`lnd-peer` and its channel)

The base layer ships one LND node (`lnd`) with no funds and no channel. The `lightning` profile adds a second, `lnd-peer`, and `start` funds it, opens a `LND_CHANNEL_SIZE` channel to `lnd`, and pushes 500k sats back through it so the channel carries payments in **both** directions. That is what every Lightning corridor in this stack — the intent solver's included — actually runs on.

`lnd-peer` was previously called `boltz-lnd`, and kept the `boltz_lnd_datadir` volume so existing stacks don't re-sync from scratch. It also keeps a **network alias** of `boltz-lnd`, so anything dialling it over the docker network (`boltz-lnd:10009`, a REST URL, a peer address) still resolves. An alias is DNS only, so it does **not** cover `docker exec boltz-lnd …` — use `lnd-peer` there. `LND_PEER_IMAGE` / `LND_PEER_P2P_PORT` / `LND_PEER_RPC_PORT` fall back to the old `BOLTZ_LND_*` names, so an existing override file keeps working.

```bash
node regtest.mjs create-invoice              # on lnd-peer
node regtest.mjs create-invoice --secondary  # on lnd
node regtest.mjs pay-invoice <invoice>       # pays from whichever node is not the destination
docker exec lnd-peer lncli --network=regtest listchannels
```

### Emulator (arkade-script signing service)

The [arkade-os/emulator](https://github.com/arkade-os/emulator) runs **by default** at `http://localhost:${EMULATOR_PORT}` (default `7073`). It is started last, after arkd is wallet-ready. Disable it for a faster boot by clearing the image in your override:

```bash
EMULATOR_IMAGE=
```

### Intent solver (Lightning <-> Arkade swaps)

[arkade-os/intent-solver](https://github.com/arkade-os/intent-solver) is the reference swap solver: it quotes and settles Lightning <-> Arkade swaps against a real LND node. It is **not** the `solver` service — that one is solverd, the virtual-mempool intent solver. Two different daemons under two different profiles.

It runs in the `intent-solver` profile at `http://localhost:${INTENT_SOLVER_PORT}` (default `8787`), started last so its dependencies are ready. That profile resolves to `ark`, `emulator`, `lightning` **and `nostr`**, matching `PROFILE_DEPS` in `regtest.mjs` and the table above. `lightning` is not optional here: it is the only thing in this repo that funds the base `lnd` node and opens a channel to it, so without it every Lightning corridor would be dead on arrival. Nostr (strfry) comes along because the solver's registry card advertises a relay — it is not how a trader reaches this container, which answers swaps over HTTP. The solver reuses that node rather than adding a second funding path (`lnd:10009`, with the cert and admin macaroon read straight off the `lnd_datadir` volume).

The profile is **on by default**, pinned in `.env.defaults`:

```bash
INTENT_SOLVER_IMAGE=ghcr.io/arkade-os/intent-solver:0.7.1
```

The solver's `release.yml` publishes the Git tag `v0.7.1` as the image tag `0.7.1`.

Clear the variable to turn the profile off — `start` then logs `intent-solver disabled (INTENT_SOLVER_IMAGE empty), skipping...` and carries on, the same "clear the image to disable it" idiom as `EMULATOR_IMAGE`.

It runs the image's `serve` command (an HTTP host) rather than its default `relay` (outbound-only, no port), bound to `0.0.0.0` so the published port is reachable. Liveness is `/healthz`:

```bash
curl -s http://localhost:8787/healthz    # {"ok":true,"network":"regtest"}
```

Its Arkade wallet is derived from `INTENT_SOLVER_MNEMONIC`, fixed in `.env.defaults` so the solver's address is stable across restarts. That phrase is public — regtest only. Its databases live in the `intent_solver_datadir` volume, so swaps survive `stop`/`start` and `clean` drops them with everything else.

> **The container runs as root, on purpose.** lnd's admin macaroon is `0640 root:root` behind `0700` directories, and the image's own user (`node`) cannot read it. The volume is mounted read-only. This is a regtest convenience — don't copy it to a deployment.

> **Two explorers, and both are set.** The two chains are watched by different clients with different defaults, so one knob is not enough. `LND_ESPLORA_URL` points the Lightning side at mempool; `ARK_ESPLORA_URL` points the Arkade wallet there too. Leave the second unset and the SDK falls back to its regtest default `http://localhost:3000/api` — which, inside the container, is the container. The solver then logs `Failed to fetch chain tip; height-based expiry will not be evaluated` once and keeps serving, so the stack reads healthy while block-denominated VTXO expiry goes unwatched. This was a real gap until the knob shipped in [arkade-os/intent-solver@5fd1677](https://github.com/arkade-os/intent-solver/commit/5fd1677); the profile sets it.

### LNURL server (LNURL-pay + LN addresses)

[ArkLabsHQ/lnurl-server](https://github.com/ArkLabsHQ/lnurl-server) runs in the `lnurl` profile at `http://localhost:${LNURL_PORT}` (default `9090`). It relays LNURL-pay sessions for online wallets over SSE and serves LN addresses on the bootstrap domain (`user@localhost` out of the box, no setup), plus server-orchestrated offline receives through the intent-solver corridor (`lightning:BTC -> arkade:BTC`): the wallet registers an Arkade receive identity once and gets paid while offline, with settlement polling over LUD-21 `verify`.

The profile is **on by default**, pinned in `.env.defaults`:

```bash
LNURL_IMAGE=ghcr.io/arklabshq/lnurl-server:0.7.0
```

Clear the variable to turn the profile off. State lives in the `lnurl_datadir` volume (SQLite at `/data/lnurl.sqlite`), so sessions, addresses and accepted swaps survive `stop`/`start` and `clean` drops them with everything else.

Offline discovery needs the solver's registry card, which no image ships — so `start` asks the running solver for its signed card (`card regtest`) and writes it to `docker/.lnurl-solver-cards.json` (gitignored, regenerated every start, deleted on `clean`), mounted read-only as the service's `SOLVER_CARDS_FILE`. The file keeps the solver's identity, markets and signature and only adapts the relays: the card schema admits `wss://` only while the stack's strfry terminates no TLS, so the generator emits with the scheme upgraded and writes the dialable `ws://` value both sides actually use (from `INTENT_SOLVER_RELAY_URL`). Override `LNURL_CARDS_FILE` to pin your own file; when the card cannot be obtained the file is written as `[]` and only the relay flow comes up. lnurl-server 0.7.0 self-claims offline swaps. Its solver-discovery health check is optional to the overall `/readyz` status, so this orchestrator additionally requires `components.solverDiscovery.ok` before declaring the profile ready:

```bash
curl -s http://localhost:9090/readyz | jq .components.solverDiscovery
```

> **Live offline quotes need the solver's Nostr ingress.** The stack's solver runs the HTTP `serve` mode, which answers no Nostr RFQs — and the server's corridor client negotiates over Nostr only. Relay flow and offline discovery come up verified; an offline invoice request fails at the Nostr round trip until the solver runs its `relay` mode instead (a one-line `command:` override on `intent-solver`, at the cost of its HTTP API and every probe that hits it).

The admin UI (port `3001` in the container) is not published; the relay flow needs no admin access. To browse discovery status or paste cards by hand, add a `ports` entry for the service in a raw compose override.

### Bucket sync server (encrypted backup / restore / sync)

The [bucket-sync-server](https://github.com/Kukks/bucket-sync-server) runs in the `sync` profile at `http://localhost:${BUCKET_SYNC_PORT}` (default `7100`). It's a schema-agnostic, end-to-end-encrypted key/value **bucket** store: clients encrypt before they upload, so the server only ever holds opaque ciphertext. That means it has no Ark dependency — `sync` resolves to `base` alone, and `--profile sync` gives you the chain plus a sync server without booting arkd.

Point a client at it with the URL its SDKs expect:

```bash
BUCKET_SYNC_URL=http://localhost:7100
```

It gets its own database (`BUCKET_SYNC_DB`, default `bucketsync`) on the shared `postgres`, created on `start` by the one-shot `bucket-sync-initdb` container; the server applies its own migrations at boot. Buckets therefore survive `stop`/`start`, and `clean` discards them with the rest of the volumes. Pin a different build in your override file:

```bash
BUCKET_SYNC_IMAGE=ghcr.io/kukks/bucket-sync-server:latest
```

`:latest` is a mutable tag, so Docker will keep using an older copy you already have cached rather than re-pulling (true of the other `:latest` images here too). Refresh it explicitly when you need the current server, or pin a `sha-<commit>` tag in your override file:

```bash
docker compose -f docker/compose.base.yml -f docker/compose.ark.yml pull bucket-sync
```

Browser clients can call it directly. The stack passes `BUCKET_SYNC_CORS` through as the server's `Cors__AllowedOrigins`, defaulting to `*` since this is a local dev environment — so a page on `http://localhost:3003` (or a Vite dev server on any port) can reach it without a proxy. Narrow it to a comma-separated origin list, or clear it to send no CORS headers at all:

```bash
BUCKET_SYNC_CORS=http://localhost:5173   # only this origin
BUCKET_SYNC_CORS=                        # no CORS headers
```

Credentials are never enabled server-side — clients authenticate with an explicit `Authorization` header rather than cookies — so a wildcard origin stays legal, and preflight accepts `Authorization` and SSE's `Last-Event-ID`. A `BUCKET_SYNC_IMAGE` pinned to a build older than this setting simply ignores it and sends no CORS headers.

### strfry (Nostr relay)

[strfry](https://github.com/hoytech/strfry) runs in the `nostr` profile at `ws://localhost:${STRFRY_PORT}` (default `7777`). It's a plain relay: it stores and forwards signed Nostr events and knows nothing about Ark, so `nostr` resolves to `base` alone and `--profile nostr` gives you the chain plus a relay without booting arkd. It's here for services that reach each other over a relay instead of an inbound port — a provider that publishes nothing but connects out, and clients that address it by pubkey.

Point a client at it:

```bash
RELAY_URL=ws://localhost:7777
```

The same port answers plain HTTP, which is where the NIP-11 relay document lives — handy as a liveness check without a websocket client:

```bash
curl -s -H 'Accept: application/nostr+json' http://localhost:7777/ | jq
```

Three settings differ from the image's defaults, all in [`docker/strfry.conf`](docker/strfry.conf): it binds `0.0.0.0` (the default is loopback, unreachable from other containers or the published port); NIP-42 auth is **off**, so any client can read and write without an AUTH challenge — a dev-relay stance, don't copy this config to anything public; and `relay.nofiles` is `0`, meaning leave the OS file-descriptor limit alone. Upstream's `524288` is fatal, not a warning, wherever the container's `RLIMIT_NOFILE` hard limit is lower — GitHub runners cap it at 65536 — and strfry exits 1 on boot. strfry takes its whole configuration from that one file, not env vars, so the file is a copy of the image's default with those deltas marked at the top; diff it against a newer image's `/app/strfry.conf` when you bump the image.

Events live in an LMDB database in the `strfry_db` volume, so they survive `stop`/`start` and `clean` drops them with everything else. Upstream publishes only a mutable `latest` tag, so Docker keeps using whatever copy you already cached — refresh or pin it explicitly:

```bash
docker compose -f docker/compose.base.yml -f docker/compose.ark.yml pull strfry
STRFRY_IMAGE=ghcr.io/hoytech/strfry@sha256:<digest>   # in your override file
```

> **Relay clients must speak Nostr.** The relay only accepts NIP-01 frames (`["EVENT", …]`, `["REQ", …]`, `["CLOSE", …]`) carrying schnorr-signed events. A client using its own JSON framing over the same websocket will connect and then have every frame silently dropped. `lightning-swap-service` ships both dialects behind one codec seam and defaults to Nostr, so point it here with `RELAY_PROTOCOL=nostr RELAY_URL=ws://localhost:7777`; its `dev` framing is for its own mock relay, not for this one.

### EVM swap solvers (Anvil + ERC20Swap)

The `evm-e2e` profile provides an isolated Anvil + ERC20Swap topology for client-side composed swap testing. It runs two independent intent-solver instances against the same Arkade regtest stack — one for **Ark → EVM (send)** and one for **EVM → Ark (receive)** — sharing a payment hash for client-side composition. Quote legs remain independent; the client composes them.

It uses the `REGTEST_CONTAINER_PREFIX` mechanism to namespace all containers (`arkade-regtest-evm-e2e-<service>`) and a dedicated port range (`.env.evm-e2e`) so it can run side-by-side with the default stack.

```bash
# Start the EVM E2E stack using the dedicated env file
node regtest.mjs start --env .env.evm-e2e

# Or pin the profile via REGTEST_PROFILES in your override
# REGTEST_PROFILES=evm-e2e
# node regtest.mjs start --env .env.evm-e2e
```

The profile includes:

- **Anvil** (Foundry) at `http://localhost:28545` — chain ID 31337, 1s block time, pre-funded with the canonical Hardhat/Foundry accounts
- **ERC20Swap** contract deployed at `0x00000000000000000000000000000000deadbeef` (deterministic via `anvil_setCode`), with WETH9 at `0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2`
- **evm-pricefeed** (nginx) at `http://localhost:28088/btc/weth` — serves a static BTC/WETH price for the solver
- **intent-solver-evm-send** at `http://localhost:28787` — quotes `arkade:BTC → ethereum:WETH` (send leg)
- **intent-solver-evm-receive** at `http://localhost:28788` — quotes `ethereum:WETH → arkade:BTC` (receive leg)

Key environment variables (from `.env.evm-e2e`):

| Variable | Value | Purpose |
| -------- | ----- | ------- |
| `REGTEST_CONTAINER_PREFIX` | `arkade-regtest-evm-e2e-` | Namespaces all containers to avoid collisions |
| `REGTEST_PROJECT` | `arkade-regtest-evm-e2e` | Docker Compose project name |
| `EVM_ORDER_MARGIN_SECONDS` | `7500` | Solver quote margin = client recourse (7200) + clock drift headroom (300) |
| `EVM_QUOTE_VALIDITY_SECONDS` | `300` | Quote TTL, exceeds checkout safety floor (`EVM_FEE_HEADROOM_SECONDS + 60`) |
| `ARKD_VTXO_TREE_EXPIRY` | `21600` | VTXO lifetime covers 3× ingress refund horizons (3 × 7200s) |
| `AUTOMINE_INTERVAL` | `0` | Disables auto-miner for deterministic block-denominated expiry |

The ERC20Swap bytecode (`docker/evm/erc20swap.runtime.hex`) was captured with `eth_getCode` from the live Arbitrum deployment at `0x6398B76DF91C5eBe9f488e3656658E79284dDc0F` (Boltz `ERC20Swap.sol` at `a932d49c`, Solidity 0.8.33, 10M optimizer runs). The `evm-init` one-shot container verifies the deployed code hashes match before proceeding.

Client SDKs compose swaps by requesting quotes from both solvers using the **same payment hash**:

```bash
# Send leg: Ark -> EVM
curl -X POST http://localhost:28787/rfq \
  -H 'Content-Type: application/json' \
  -d '{"v":1,"type":"rfq_request","rfq_id":"...","pair":"arkade:BTC->ethereum:WETH","amount_side":"from","amount":100000,"profile":{"payment_hash":"<shared>","evm_claim_address":"0x...","refund_address":"tark1...","client_refund_pubkey":"..."}}'

# Receive leg: EVM -> Ark
curl -X POST http://localhost:28788/rfq \
  -H 'Content-Type: application/json' \
  -d '{"v":1,"type":"rfq_request","rfq_id":"...","pair":"ethereum:WETH->arkade:BTC","amount_side":"from","amount":100000,"profile":{"payment_hash":"<shared>","evm_amount":"...","evm_timeout_block":900,"evm_refund_address":"0x...","payout_address":"tark1...","payout_pubkey":"..."}}'
```

### Smoke RFQ profile (seconds-mode delays)

Multi-step RFQ smokes against intent-solver's `ASSET_MARKETS` path need arkd's expiry knobs in **seconds mode** (all values ≥ 512) with the auto-miner off — the block-denominated defaults expire mid-run, and background mining would burn seconds-denominated delay before the test reaches its assertion. `.env.smoke-rfq` is a committed override that pins exactly that:

```bash
node regtest.mjs start --env .env.smoke-rfq
# Nostr variant: node regtest.mjs start --env .env.smoke-rfq --profile emulator,nostr
```

| Variable | Value | Purpose |
| -------- | ----- | ------- |
| `REGTEST_PROFILES` | `ark,emulator` | Boots base + ark + emulator; add `nostr` via `--profile` for relay smokes |
| `AUTOMINE_INTERVAL` | `0` | No background mining; use `node regtest.mjs mine <n>` explicitly |
| `ARKD_SESSION_DURATION` | `30` seconds | Longer sessions so multi-step RFQs don't hit the 10s default mid-flow |
| `ARKD_VTXO_TREE_EXPIRY` | `86400` | 24h VTXO lifetime in seconds mode |
| `ARKD_UNILATERAL_EXIT_DELAY` | `8192` | Above the 512 BIP68 boundary and the 1200s intent-solver checkpoint floor |
| `ARKD_PUBLIC_UNILATERAL_EXIT_DELAY` | `8192` | Matches the unilateral delay |
| `ARKD_BOARDING_EXIT_DELAY` | `16384` | Comfortably above the unilateral delay |
| `ARKD_CHECKPOINT_EXIT_DELAY` | `4096` | Above the 1200s floor the intent-solver SDK enforces |

All five delay vars stay in seconds mode together — arkd refuses to start on a mixed-type set (see [Fast VTXO expiry & sweeps](#fast-vtxo-expiry--sweeps-block-denominated-locktimes)). The file uses the default host ports and does not set `REGTEST_PROJECT` or `REGTEST_CONTAINER_PREFIX`, so it shares the default Docker Compose project and cannot run alongside a default stack; stop any other stack first.

## Service URLs

| Service                    | URL / endpoint                                | Default port | EVM-E2E port |
| -------------------------- | --------------------------------------------- | ------------ | ------------ |
| Bitcoin Core RPC           | `localhost:18443` (admin1 / 123)              | 18443        | 28443        |
| Mempool explorer           | `http://localhost:3000`                       | 3000         | 23000       |
| Esplora REST API           | `http://localhost:3000/api`                   | 3000         | 23000        |
| Fulcrum (Electrum)         | `localhost:50001` (TCP), `localhost:50003` (WS) | 50001 / 50003 | 51001 / 51003 |
| NBXplorer                  | `http://localhost:32838`                      | 32838        | 42838        |
| Postgres                   | `localhost:39372` (trust; DBs: arkd, nbxplorer, bucketsync) | 39372 | 49372 |
| Arkd                       | `http://localhost:7070` (admin `7071`)        | 7070         | 27070        |
| Arkd Wallet                | `http://localhost:6060`                       | 6060         | 26060        |
| Delegator API              | `http://localhost:7011`                       | 7011         | 27011        |
| Counterparty LND           | `localhost:10009` (gRPC)                      | 10009        | 20009        |
| Peer LND (`lnd-peer`)      | `localhost:10010` (gRPC)                      | 10010        | 20010        |
| Web wallet                 | `http://localhost:3003`                       | 3003         | 23003        |
| Arkade explorer            | `http://localhost:7080`                       | 7080         | 27080        |
| Emulator                   | `http://localhost:7073`                       | 7073         | 27073        |
| Executor                   | `http://localhost:7280` (admin `7281`)        | 7280         | —            |
| Solver HTTP                | `http://localhost:7091`                       | 7091         | —            |
| Solver gRPC                | `localhost:7090`                              | 7090         | —            |
| Pricefeed                  | `http://localhost:8088`                       | 8088         | —            |
| Intent solver (LN swaps)   | `http://localhost:8787` (`/healthz`)          | 8787         | —            |
| LNURL server               | `http://localhost:9090` (`/livez`, `/readyz`) | 9090         | —            |
| **Anvil (EVM RPC)**        | `http://localhost:8545`                       | —            | 28545        |
| **EVM Pricefeed**          | `http://localhost:8088/btc/weth`              | —            | 28088        |
| **Intent solver (EVM send)** | `http://localhost:8787` (`/healthz`)        | —            | 28787        |
| **Intent solver (EVM recv)** | `http://localhost:8787` (`/healthz`)        | —            | 28788        |
| Bucket sync server         | `http://localhost:7100`                       | 7100         | —            |
| strfry (Nostr)             | `ws://localhost:7777` (NIP-11 over `http://`) | 7777         | —            |

> **EVM-E2E ports** are used when starting with `--env .env.evm-e2e` (or any override that sets the port variables). The default stack uses the "Default port" column.

## Using as a git submodule

```bash
git submodule add https://github.com/arkade-os/arkade-regtest.git regtest
```

Create `.env.regtest` in your repo root to override defaults, then:

```bash
node regtest/regtest.mjs start
```

The CLI auto-discovers `../.env.regtest` from the parent directory.

### CI integration

```yaml
- uses: actions/checkout@v4
  with:
    submodules: true

- uses: actions/setup-node@v4
  with:
    node-version: '20'

- name: Start regtest environment
  run: node regtest/regtest.mjs start

- name: Run tests
  run: <your test command>

- name: Cleanup
  if: always()
  run: node regtest/regtest.mjs clean
```

No build cache step is needed — the stack is pulled Docker images only.

## Migrating from the nigiri-based version

- Entry points changed: `./start-env.sh` → `node regtest.mjs start` (same for `stop` / `clean`). Update local usage and CI.
- The `NIGIRI_*` variables and the `_build/` cache are gone.
- The explorer/indexer is now Fulcrum + mempool instead of electrs + chopsticks + esplora. The Esplora REST API moved from `http://localhost:3000` (chopsticks root) to `http://localhost:3000/api` (mempool).
- There is no auto-miner — mine explicitly (see the note above).

### Taxi payments

Taxi is opt-in and uses the stack's arkd and persistent Compose lifecycle, without the emulator: `.env.taxi` pins arkd v0.9.27, whose signer runs Arkade Script itself. Build the current Taxi checkout, then start with the time-based expiry and fee-free `.env.taxi` fixture:

```bash
docker build -t arkade-taxi:regtest /path/to/arkade-taxi
node regtest.mjs start --env .env.taxi
```

Set `TAXI_IMAGE` in your shell or override file to use another locally built or published image. The image must run without an emulator (Taxi 2.0.0 or later). A fresh stack sends one `TAXI_FLOAT_SATS` payment to Taxi's runtime funding address and enables free bitcoin and asset fares. Taxi's own inventory maintenance splits that coin for parallel use; quote availability may lag funding while that transaction is indexed. The default positive reserve is one sat; override `TAXI_OPERATOR_MIN_RESERVE_SATS` for reserve scenarios.

The public API is `http://localhost:8080`, and the admin console/API is `http://localhost:8081`; both bind only to loopback. Override `TAXI_HTTP_PORT` and `TAXI_ADMIN_PORT` alongside the existing host port settings to isolate simultaneous stacks. The configured operator key is public and only for regtest.

`stop` and subsequent `start` preserve Taxi's database, operator policy and funding. Startup bootstraps policy only when no policy edits exist, and leaves an intentionally paused service paused. `clean` removes the selected project's Taxi volume along with its other volumes. Clients/tests fund their own wallets with `node regtest.mjs ark send --to <address> --amount <sats> --password secret` and use the real public Taxi API for payment/claim scenarios; no separate stack runner is required. Taxi uses internal Docker provider URLs and advertises their host-facing ports to browser and host clients.

#### Isolated Taxi RFQ tests

For a temporary, funded market, import `withTaxiRfq` from `lib/taxi-rfq.mjs` in
a Node 24 process with `--experimental-eventsource`. Supply `solverRoot` (a built
intent-solver checkout) and `taxiRoot` (a Taxi Docker build context). The fixture
uses the Taxi profile above and adds an emulator for the solver, a local TLS
relay, a price feed and a zero-decimal ARFQ asset. It requires Docker Compose
and OpenSSL. Run one fixture at a time per working directory.

- `prepare({ env, rawCard, discoveryPubkey, solverAddress })` receives the funded
  market and signed card before the solver starts. Consumers validate the card
  and install any application-specific registries here.
- `run({ env, runCommand, root, namespace })` runs after the relay is connected.
  Use `runCommand(label, executable, args, options)` to inherit the fixture
  environment and capture redacted logs under `.local-tests/native-evidence/`.
- The fixture supplies the funded solver address, asset ID, units and fare in
  the child environment. The optional `await proveFunding({ source, cohort })`
  callback in `run` exercises a lost funding response, reopens the swap database
  and checks that retries cause one submission with exact final balances. It uses
  the consumer's installed `@arkade-os/sdk`, `@arkade-os/swap` and
  `@arkade-os/solver-discovery`. Pass only public revision and package metadata
  for the evidence report. Run this before advancing the isolated clock.
- For a final reclaim test, `advanceTaxiClock(recoveryTime)` in
  `lib/taxi-rfq-ownership.mjs` checks the active project's containers and ports,
  sets the Bitcoin clock just beyond the deadline and mines eleven blocks.
- Both callbacks can register cleanup with `onCleanup(fn)`. The fixture runs
  these hooks in reverse order on success, failure and termination signals.
- The fixture tears down its Compose project and temporary files on exit.
  Call `cleanupTaxiRfq()` from the same directory after an interrupted run.
  Keep private files under `.local-tests/` out of source control and artifacts.
