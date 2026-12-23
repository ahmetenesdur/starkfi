<p align="center">
  <a href="https://starkfi.app">
    <img src="https://raw.githubusercontent.com/ahmetenesdur/starkfi/main/landing/readme-banner.png" alt="StarkFi" width="100%" />
  </a>
</p>

<p align="center">
  <a href="https://github.com/ahmetenesdur/starkfi/actions/workflows/ci.yml"><img src="https://github.com/ahmetenesdur/starkfi/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"/></a>
  <a href="https://www.npmjs.com/package/starkfi"><img src="https://img.shields.io/npm/v/starkfi?style=flat-square&color=CB3837&logo=npm&logoColor=white" alt="npm version"/></a>
  <a href="LICENSE"><img src="https://img.shields.io/npm/l/starkfi?style=flat-square" alt="MIT license"/></a>
  <a href="https://docs.starkfi.app/docs"><img src="https://img.shields.io/badge/docs-docs.starkfi.app-blue?style=flat-square" alt="Documentation"/></a>
</p>

StarkFi is a command line tool and an MCP server for DeFi on [Starknet](https://www.starknet.io). People use it in a terminal; AI agents use the same operations through the [Model Context Protocol](https://modelcontextprotocol.io). It covers swaps, staking, liquid staking, lending, vaults, recurring buys and confidential transfers.

- **It checks before it signs.** Every transaction is simulated first. StarkFi refuses to sign when the simulation shows more leaving your wallet than the command says, an approval you did not ask for, or a swap below its minimum.
- **You set the limits.** Cap what one transaction or one day may spend, list the allowed recipients, or require your approval above an amount. The limits hold for you and for every agent that uses StarkFi.
- **Your key stays with you.** Create or import a wallet on your machine, encrypted with a password. An auth server with email login is optional.

## Install

You need Node.js 22.12 or later.

```bash
npm install -g starkfi
starkfi --help
```

Or run it without installing: `npx starkfi@latest --help`.

## Quick start

Reading needs no wallet:

```bash
starkfi quote 100 USDC STRK
starkfi portfolio --address 0x04a3...
```

Create a wallet, send it some STRK, and trade:

```bash
starkfi auth create                      # key stays on this machine, encrypted
starkfi balance

starkfi trade 10 STRK USDC --simulate    # shows the outcome and the fee
starkfi trade 10 STRK USDC
starkfi stake 50 -v karnot
```

The first transaction deploys the account. Network fees are paid in STRK by default; `starkfi config set-gas-token USDC` pays them in USDC instead.

## Use it with an AI agent

Set limits first. An agent can be talked into bad decisions by the text it reads:

```bash
starkfi limits set --per-tx 50 --daily 200 --approval-above 20
```

Then add the server to your MCP client (Claude, Cursor and others):

```json
{
  "mcpServers": {
    "starkfi": {
      "command": "npx",
      "args": ["-y", "starkfi@latest", "mcp-start"],
      "env": { "STARKFI_KEYSTORE_PASSWORD": "<your keystore password>" }
    }
  }
}
```

To let an agent look but not act, add `"--read-only"` to `args` and leave out the password. `"--toolsets", "wallet,trade"` registers only the tools you need, which also saves the model context.

[MCP.md](MCP.md) lists every tool. For coding agents that run shell commands, install the [skills](skills/README.md):

```bash
npx skills add ahmetenesdur/starkfi
```

A [Telegram bot](https://github.com/ahmetenesdur/starkfi-telegram-bot) with the same tools lives in its own repository.

## Commands

| Task | Commands |
| --- | --- |
| Wallet | `auth` `address` `balance` `tokens` `send` `deploy` `portfolio` |
| Trade | `quote` `trade` `multi-swap` `batch` `portfolio-rebalance` |
| Stake with a validator | `validators` `pools` `stake` `unstake` `rewards` `stake-status` |
| Liquid staking (Endur) | `lst-stats` `lst-stake` `lst-redeem` `lst-exit-all` `lst-withdrawals` `lst-claim` `lst-position` |
| Lend and borrow (Vesu) | `lend-pools` `lend-supply` `lend-withdraw` `lend-borrow` `lend-repay` `lend-close` `lend-status` `lend-monitor` `lend-auto` |
| Yield vaults (Troves) | `troves-list` `troves-deposit` `troves-withdraw` `troves-position` |
| Recurring buys (AVNU, Ekubo) | `dca-preview` `dca-create` `dca-list` `dca-cancel` |
| Confidential transfers (Tongo) | `conf-setup` `conf-balance` `conf-fund` `conf-transfer` `conf-withdraw` `conf-rollover` `conf-ragequit` |
| Settings and system | `config` `limits` `status` `tx-status` `mcp-start` |

`starkfi <command> --help` shows arguments, options and examples. The [CLI reference](https://docs.starkfi.app/docs/cli) explains them in full.

Several operations can share one transaction, so that all of them happen or none:

```bash
starkfi batch --withdraw "200 USDC Prime" --swap "200 USDC ETH" --simulate
```

## Scripting

Every command takes `--json` and then prints exactly one JSON document to stdout, also when it fails. Progress goes to stderr.

```json
{ "success": false, "code": "INSUFFICIENT_BALANCE", "error": "Not enough USDC: 500 USDC needed, 27.4 USDC available." }
```

| Exit code | Meaning |
| --- | --- |
| 0 | Done |
| 1 | Failed for another reason; see `code` |
| 2 | Wrong arguments or settings |
| 3 | No wallet connected, or it is locked |
| 4 | An external service is unreachable |
| 5 | The transaction cannot be done now, was refused, or reverted |
| 6 | Blocked by your spending limits |
| 7 | Sent, but not confirmed yet: check `starkfi tx-status` before you send it again |
| 130, 143 | Interrupted |

## Wallets

| | Wallet on this machine | Wallet on an auth server |
| --- | --- | --- |
| Set up with | `auth create` or `auth import` | `auth login <email>` |
| Who holds the key | You, in an encrypted keystore | [Privy](https://privy.io), used by the server's operator |
| Who can sign | Whoever has the keystore and its password | You while logged in, and the operator |

Keystores use the same format as [starkli](https://book.starkli.rs), so you can move keys between the two. Nobody can restore a lost keystore or password: back up both.

> StarkFi operates no auth server. `auth login` needs one you run yourself, with its address in `STARKFI_API_URL`; [`server/`](server/README.md) contains it, with a Docker image. Only log in to a server whose operator you trust with your funds.

## Configuration

`starkfi config` stores the network, RPC endpoint and fee settings. Environment variables override them:

| Variable | Purpose |
| --- | --- |
| `STARKFI_NETWORK` | `mainnet` (default) or `sepolia` |
| `STARKFI_RPC_URL` | Your own Starknet RPC endpoint; public ones are used by default |
| `STARKFI_KEYSTORE_PASSWORD` | Unlocks the wallet where nobody can type the password |
| `STARKFI_PRIVATE_KEY`, `STARKFI_ACCOUNT_ADDRESS` | Use this key instead of a stored wallet |
| `STARKFI_MAX_TX_USD`, `STARKFI_MAX_DAILY_USD` | Spending limits; the stricter of these and `starkfi limits` applies |
| `STARKFI_APPROVAL_ABOVE_USD`, `STARKFI_ALLOWED_RECIPIENTS` | Approval threshold and recipient allowlist |
| `STARKFI_MCP_READ_ONLY`, `STARKFI_MCP_TOOLSETS` | Defaults for `mcp-start` |
| `STARKFI_API_URL` | The auth server for `auth login`; there is no default |
| `STARKFI_TONGO_KEY` | Key for confidential transfers |
| `AVNU_PAYMASTER_API_KEY` | Sponsors fees for wallets on this machine, with `config set-gasfree on` |
| `STARKFI_DEBUG` | `1` prints diagnostics to stderr |

## Security

StarkFi moves real funds, and it is young software without a third-party audit. Try things with `--simulate` and small amounts first.

Limits and simulation protect against mistakes, misled agents and faulty protocol APIs. They trust the RPC endpoint you use, and they do not hold back a program that can act as you on your machine, such as an agent with a shell. [SECURITY.md](SECURITY.md) describes the threat model and how to report a vulnerability.

## Development

```bash
git clone https://github.com/ahmetenesdur/starkfi.git
cd starkfi
corepack enable
pnpm install

pnpm dev --help     # run from source
pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build
```

The auth server ([`server/`](server/README.md)) and the documentation site (`docs/`) are separate packages. [CONTRIBUTING.md](CONTRIBUTING.md) explains the layout, the checks and how to add a protocol. Changes are listed in [CHANGELOG.md](CHANGELOG.md).

StarkFi is built on the [Starkzap SDK](https://github.com/keep-starknet-strange/starkzap).

## License

[MIT](LICENSE)
