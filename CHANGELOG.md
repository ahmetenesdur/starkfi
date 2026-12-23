# Changelog

This file lists the user-visible changes to the `starkfi` npm package (CLI, MCP server, agent skills) and to the auth server in `server/`.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Before 1.0.0, a minor version can contain incompatible changes. Dates are npm publish dates (UTC). Entries before 0.8.0 were written afterwards from the git history.

## [Unreleased]

## [0.9.0] - 2026-12-23

### Added

- Wallets on your own machine, without an auth server: `auth create`, `auth import`, `auth use` and `auth export`. The key is encrypted with a password in a keystore that starkli can read too. `STARKFI_PRIVATE_KEY` works as well.
- Spending limits for every transaction StarkFi sends, from the CLI and from agents: `limits set` caps a transaction or 24 hours in USD, lists the allowed recipients, and asks for your approval above an amount. Loosening a limit asks for a confirmation in a terminal. An approval counts for exactly the transaction that was shown. `STARKFI_MAX_TX_USD`, `STARKFI_MAX_DAILY_USD`, `STARKFI_APPROVAL_ABOVE_USD` and `STARKFI_ALLOWED_RECIPIENTS` set them for one MCP client.
- Every transaction is simulated before it is signed, and refused when more than the command says would leave the wallet, when a contract would be approved for more, or when a swap would deliver less than its minimum. Results list the balance changes. This works before the account is deployed, too.
- MCP server: `--read-only` and `--toolsets` (`STARKFI_MCP_READ_ONLY`, `STARKFI_MCP_TOOLSETS`), approval questions through the client, progress messages, and support for the 2026-07-28 protocol version.
- `quote` and `tokens`; `lst-withdrawals` and `lst-claim` (`get_lst_withdrawals`, `lst_claim`) for liquid staking redemptions that Endur has not paid out.
- Reading without a wallet: `--address` on `balance`, `portfolio`, `stake-status`, `lend-status`, `lend-monitor`, `lst-position`, `lst-withdrawals`, `troves-position` and `dca-list`, and an `address` input on the matching tools. Quotes, pools, validators and strategies need no account at all.
- `--simulate` on every command that sends a transaction, `--json` on every command, and `max` as an amount. "max" keeps enough of the token that pays network fees.
- `batch` can stake and redeem liquid staking tokens. Its operations run in the order you write them, and a later one can spend what an earlier one returns.
- Swaps show their price impact, warn from 3 % and are refused from 15 %, or when the impact cannot be calculated, unless `--max-price-impact` allows more. `dca-create` has the same protection.
- `status` and `get_auth_status` say in `canSign` whether the wallet can sign right now, or is locked.
- Liquid staking of strkBTC, and strkBTC and xstrkBTC in the token list.
- `troves-list` shows which strategies take deposits. `dca-preview`, `dca-create` and `dca-list` show the fee of the Ekubo pool.
- `conf-transfer --recipient` takes a Tongo address. `config set-gas-token direct` pays fees in STRK without a paymaster.
- Auth server: `ALLOWED_EMAILS` restricts who can log in, `SPONSORED_TRANSACTIONS_PER_DAY` limits what each user can spend of your paymaster credits, `HOST` sets the listening address, and there is a Dockerfile and a Compose file.

### Changed

- **Breaking:** Node.js 22.12 or later is required. On an older version StarkFi says so and stops.
- **Breaking:** errors with `--json` are one JSON document on stdout (`success`, `code`, `error`), progress goes to stderr, and exit codes tell the kind of failure: 2 wrong arguments, 3 no usable wallet, 4 a service is unreachable, 5 the transaction cannot be done or was refused, 6 blocked by a limit, 7 sent but not confirmed. MCP errors set `isError`.
- **Breaking:** the JSON of most commands and tools changed. Amounts are plain decimals next to a token symbol, percentages and USD values are numbers, and what could not be read is listed under `unavailable`.
- **Breaking:** a validator, pool or strategy name must match exactly or fit only one. Before, the first match was used, which could be the wrong one.
- **Breaking:** the MCP server rejects unknown inputs instead of ignoring them, `config_action` can no longer change the RPC endpoint, and the tools accept at most 5 % slippage.
- **Breaking:** new funds only go into Vesu pools that Vesu has verified, and into Troves vaults this version knows. Taking funds out works everywhere.
- **Breaking:** in a `batch`, each loan, and each token supplied to a pool, can change only once. Two changes were checked as if the other did not exist.
- **Breaking:** `auth login` has no default auth server any more, because the hosted one is offline. Set `STARKFI_API_URL`.
- Default RPC endpoints: Starknet Foundation and PublicNode, with automatic failover. The previous default no longer answers. Reads are sent in batches: `portfolio` makes about 15 requests instead of several hundred, `stake-status` 9 instead of 702.
- Swaps ask Fibrous, AVNU and Ekubo, simulate each offer, and take the one that leaves the most after the network fee. Before, they used Fibrous alone unless you added `--provider auto`. `--provider fibrous` still does that. Swaps in a `batch` choose the same way.
- `portfolio` counts debt, liquid staking withdrawals and unsold recurring buys, does not count liquid staking tokens twice, and names positions it could not read or price.
- `lend-monitor` exits with code 1 when a loan is at risk, so that it can be used from cron.
- The first transaction of a new account deploys it in the same transaction, for one fee, when a paymaster pays.
- `fee` in a result is what you paid for the transaction, after the paymaster's refund.
- The MCP server sends one transaction after the other, answers within 55 seconds, and sends nothing for a call that the client has given up on.
- Staking pools and lending pools are checked against the protocol's own registry before tokens are approved to them.
- `--help` and `--version` answer without loading the Starknet libraries, and the package is about 10 % smaller.
- Auth server: codes sent and codes entered are limited per client and email address, requests to Privy and the paymaster time out, and logs mask email addresses and tokens.

### Removed

- **Breaking:** `conf-setup --key` and the MCP tool `confidential_setup`. They put the private key for confidential transfers into the shell history, or handed it to the AI model. Use `conf-setup` in a terminal, which asks for the key without showing it.
- Auth server: `POST /wallet/find`. No StarkFi client used it.

### Fixed

- A transaction that reverted was reported as confirmed, and one whose outcome is unknown as failed. The latter is now `TX_PENDING`, with exit code 7.
- `stake`, `unstake`, `rewards`, `lst-*` and `troves-*` printed "confirmed" without waiting for the transaction.
- `lend-borrow --use-supplied` moved the whole supplied balance into the loan, on top of the requested collateral. It now takes exactly the requested amount out of the supplied tokens.
- `portfolio-rebalance` treated a missing price as zero and could sell the wrong tokens.
- `--simulate` and read-only tools could deploy the account.
- Liquid staking was described as redeemable at once. Endur pays redemptions later, after up to 7 days.
- Lending positions of type "multiply" were missing from `lend-status` and `lend-monitor`.
- Recurring buys at Ekubo could not be created or listed. `dca-preview` printed raw contract units. Orders now use the cheapest pool with enough liquidity, and none with a fee above 1 %.
- `stake` in a `batch` failed when it named a validator.
- Confidential balances were shown in the contract's internal units.
- Amounts were formatted by the system's locale and could be misread.
- The gas token USDC did not work on Sepolia.
- Estimated fees were more than twice what the network estimates.
- Tokens that are hardly traded on Starknet, such as AAVE, were valued at a price that means nothing. When the price there is far from the one elsewhere, the latter counts.
- Auth server: a login could replace the wallet on record when Privy knew the email address in another spelling.
- Auth server: the limits per IP did not hold behind a proxy that writes a port into `X-Forwarded-For`, or for clients that switch between IPv6 addresses.

### Security

- The private key for confidential transfers is stored encrypted. Run `starkfi conf-setup` once to encrypt an existing one; the balance is not affected.
- StarkFi writes the message that a paymaster delivers itself and signs no other. The fee is capped, and the signature expires after 10 minutes. A transaction counts as confirmed only when your account has executed that message, not because the paymaster says so.
- Swap calls from Fibrous, AVNU and Ekubo, recurring orders from AVNU, and vault calls from Troves are checked for contract, tokens, amount, minimum and receiver before they are used.
- Calls to the user's own account, which could replace its owner, are refused.
- Auth server: the paymaster proxy only forwards transactions of the session's own account, without extras. A user could deploy any contract or add any tip at the operator's expense.
- All dependencies with known vulnerabilities were updated. **Upgrade if you pay fees through a paymaster, which is the default:** version 0.8.0 contains a starknet.js that lets a dishonest or compromised paymaster take more than the fee it shows, or add calls of its own ([GHSA-h32h-x935-6345](https://github.com/starknet-foundation/starknet.js/security/advisories/GHSA-h32h-x935-6345), [GHSA-wcqp-4fff-8rjj](https://github.com/starknet-foundation/starknet.js/security/advisories/GHSA-wcqp-4fff-8rjj)).

## [0.8.0] - 2026-11-14

### Added

- `POST /auth/logout` on the auth server. `starkfi auth logout` now revokes every session of the account before deleting the local one, and says when the token expires if the server cannot be reached.
- `starkfi status` and `get_auth_status` report whether the auth server is reachable. New error code `AUTH_SERVER_UNAVAILABLE`, with a pointer to the self-hosting guide.
- Lending positions show `maxLtv`.
- Auth server: `TRUST_PROXY` selects where rate limiting reads the client IP.

### Changed

- **Breaking:** Node.js 22 or later is required.
- **Breaking:** the lending health factor accounts for the pair's liquidation threshold (collateral value × max LTV / debt value). Below 1.0, Vesu can liquidate the position. Values read lower than before, and the unchanged alert thresholds (1.3, 1.1, 1.05) and default target (1.3) trigger earlier.
- The npm package has no runtime dependencies and no longer contains source maps.
- Auth server: the paymaster proxy forwards only `paymaster_buildTransaction` and `paymaster_executeTransaction`, with limits per IP, per user and per day.
- Auth server: `/sign/hash`, `/paymaster` and `/wallet/find` return 502 while Privy's API is unreachable, because each request checks whether the session was revoked.

### Removed

- Auth server: `POST /wallet/create` and `POST /sign/message`. No StarkFi client used them.

### Fixed

- `lend-auto` / `auto_rebalance_lending` computed amounts in the wrong unit. Amounts are now in the token's own units, and the action is refused unless the projected health factor reaches the target.
- `lend-close` / `close_position` failed for every position with debt. It now repays the whole debt and withdraws all collateral in one transaction.
- `lend-monitor` / `monitor_lending_position` never returned a recommendation, and a failed position read was reported as "no active position".
- Every confidential command except `conf-setup` failed with `... is not a constructor`, because the package did not contain the Tongo SDK.
- A wrong email code was submitted three times.

### Security

- The session file is readable by its owner only (mode 0600). Files written by earlier versions are fixed when loaded.
- Auth server: rate limiting ignores proxy headers unless `TRUST_PROXY` is set, because clients can forge them.
- Auth server: the issuer, audience and expiry of session tokens are verified.
- Auth server: login never replaces an existing wallet with a new one.

## [0.7.2] - 2026-04-28

### Added

- `portfolio` / `get_portfolio` include Troves vault and Endur liquid staking positions.

## [0.7.1] - 2026-04-28

### Added

- Troves deposits and withdrawals support strategies that take two tokens, in the CLI, the MCP tools and batches.

### Changed

- Troves tokens and amounts are checked against the strategy's deposit tokens before a transaction is built.

## [0.7.0] - 2026-04-26

### Added

- Troves vaults: four CLI commands and the MCP tools `list_troves_strategies`, `get_troves_position`, `troves_deposit` and `troves_withdraw`.
- Endur liquid staking: `lst-position`, `lst-stats`, `lst-stake`, `lst-redeem` and `lst-exit-all`, with matching MCP tools.
- `batch` accepts `--troves-deposit` and `--troves-withdraw`.
- Agent skills for Troves and liquid staking.

### Changed

- Updated to Starkzap v3 and its built-in fee modes.

## [0.6.4] - 2026-04-09

### Changed

- Help output has a new layout, with examples for `balance`, `send`, `stake-status`, `portfolio`, `deploy`, `status` and `tx-status`.

## [0.6.3] - 2026-04-08

### Changed

- Shortened `README.md` and `MCP.md`, which ship in the package. No code changes.

## [0.6.2] - 2026-04-05

### Added

- `portfolio` / `get_portfolio` include active DCA orders and confidential balances.

## [0.6.1] - 2026-04-05

### Added

- `dca-cancel` accepts an order's contract address as well as its ID, and `dca-list` prints that address.

### Changed

- Updated dependencies.

### Fixed

- The documentation link in the CLI help output.

## [0.6.0] - 2026-04-04

### Added

- Confidential transfers through Tongo Cash: seven `conf-*` commands and seven `confidential_*` MCP tools.
- Recurring buys: `dca-create`, `dca-list`, `dca-cancel` and `dca-preview`, with matching MCP tools, and DCA operations in batches.
- Swaps can use AVNU and Ekubo as well as Fibrous, and `--provider auto` compares their quotes.
- `batch` supports borrow, repay and withdraw. `lending_quote_health` previews how a lending action changes the health factor.

### Changed

- `config set-network` switches between mainnet and Sepolia without a new login. Lending goes through the Starkzap SDK instead of the Vesu API.

## [0.5.0] - 2026-03-23

### Added

- `lend-monitor` / `monitor_lending_position` checks the health factor of lending positions.
- `lend-auto` / `auto_rebalance_lending` adjusts a lending position, with a simulation mode.
- `portfolio-rebalance` / `rebalance_portfolio` swaps tokens to reach a target allocation.

## [0.4.4] - 2026-03-20

### Changed

- The default auth server URL is `https://starkfi-production.up.railway.app`.
- The session file is validated when loaded. An invalid file counts as not logged in.

## [0.4.3] - 2026-03-18

### Changed

- Documentation for the StarkFi Telegram bot. No code changes.

## [0.4.2] - 2026-03-16

### Added

- `stake --json`.

### Changed

- `batch`, `trade`, `multi-swap`, `send` and `stake` print simulation results in the same format.

## [0.4.1] - 2026-03-15

### Fixed

- Supply operations in `batch` use the pool's address instead of its name, and receive the session.

## [0.4.0] - 2026-03-15

### Changed

- The CLI is bundled with tsup, and its dependencies are part of the bundle.

### Removed

- The `postinstall` script added in 0.3.1.

## [0.3.4] - 2026-03-15

### Added

- `config reset` and the matching `config_action` action.
- `lend-status` without arguments lists every active lending position.
- `portfolio` and `stake-status` show unstaking amounts and when their cooldown ends.

### Changed

- The default auth server is a hosted instance instead of `http://localhost:3001`.
- Starknet errors are translated to readable messages in the CLI and MCP server, and simulated fees are shown in STRK instead of ETH.

## [0.3.2] - 2026-03-14

### Changed

- Updated dependencies.

## [0.3.1] - 2026-03-11

### Fixed

- A `postinstall` script patches Starkzap's import paths so that Node.js can load them. Without it, `npx starkfi` hung.

## [0.3.0] - 2026-03-11

### Added

- Help texts with examples for CLI commands.

### Changed

- The portfolio reads lending positions concurrently.

### Fixed

- `deploy_account` uses the configured gas mode.
- The portfolio values each staking position at its own token's price instead of the STRK price.

## [0.2.0] - 2026-03-09

### Added

- `multi-swap`, `batch`, `portfolio` and `lend-close`, with matching MCP tools.
- `--simulate` and `--json` options.
- Staking for tokens other than STRK, and the `claim_rewards` MCP tool.
- `lend-borrow --use-supplied` uses supplied assets as collateral.

### Removed

- `auth import`, which signed with a local private key, and the deprecated `config set-gasless` alias.

## [0.1.0] - 2026-02-27

### Added

- First npm release: a CLI and MCP server for Starknet.
- Email login through Privy, with an auth server in `server/`.
- Swaps through Fibrous, lending on Vesu, STRK staking, balances and transfers.
- Gas payment in other tokens and sponsored transactions through a paymaster.

[Unreleased]: https://github.com/ahmetenesdur/starkfi/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/ahmetenesdur/starkfi/releases/tag/v0.9.0
[0.8.0]: https://github.com/ahmetenesdur/starkfi/releases/tag/v0.8.0
[0.7.2]: https://www.npmjs.com/package/starkfi/v/0.7.2
[0.7.1]: https://www.npmjs.com/package/starkfi/v/0.7.1
[0.7.0]: https://www.npmjs.com/package/starkfi/v/0.7.0
[0.6.4]: https://www.npmjs.com/package/starkfi/v/0.6.4
[0.6.3]: https://www.npmjs.com/package/starkfi/v/0.6.3
[0.6.2]: https://www.npmjs.com/package/starkfi/v/0.6.2
[0.6.1]: https://www.npmjs.com/package/starkfi/v/0.6.1
[0.6.0]: https://www.npmjs.com/package/starkfi/v/0.6.0
[0.5.0]: https://www.npmjs.com/package/starkfi/v/0.5.0
[0.4.4]: https://www.npmjs.com/package/starkfi/v/0.4.4
[0.4.3]: https://www.npmjs.com/package/starkfi/v/0.4.3
[0.4.2]: https://www.npmjs.com/package/starkfi/v/0.4.2
[0.4.1]: https://www.npmjs.com/package/starkfi/v/0.4.1
[0.4.0]: https://www.npmjs.com/package/starkfi/v/0.4.0
[0.3.4]: https://www.npmjs.com/package/starkfi/v/0.3.4
[0.3.2]: https://www.npmjs.com/package/starkfi/v/0.3.2
[0.3.1]: https://www.npmjs.com/package/starkfi/v/0.3.1
[0.3.0]: https://www.npmjs.com/package/starkfi/v/0.3.0
[0.2.0]: https://www.npmjs.com/package/starkfi/v/0.2.0
[0.1.0]: https://www.npmjs.com/package/starkfi/v/0.1.0
