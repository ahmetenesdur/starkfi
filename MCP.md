# MCP server

`starkfi mcp-start` serves StarkFi's operations to AI agents over the [Model Context Protocol](https://modelcontextprotocol.io) (stdio transport, protocol versions 2025-11-25 and 2026-07-28).

- [Setup](#setup)
- [Limit what an agent can do](#limit-what-an-agent-can-do)
- [Results and errors](#results-and-errors)
- [Tools](#tools)

## Setup

Claude Desktop, Cursor and most other clients read this configuration:

```json
{
  "mcpServers": {
    "starkfi": {
      "command": "npx",
      "args": ["-y", "starkfi@latest", "mcp-start"]
    }
  }
}
```

Claude Code: `claude mcp add starkfi -- npx -y starkfi@latest mcp-start`

The server uses the wallet that is active on this machine, the one `starkfi address` shows. Set it up in a terminal first, with `starkfi auth create`, `auth import` or `auth login`. No tool can create, import or show a key.

The server cannot ask for a keystore password. To let it sign with a wallet on this machine, give it the password in the configuration:

```json
"env": { "STARKFI_KEYSTORE_PASSWORD": "<your keystore password>" }
```

Most clients store that file as plain text. Use a wallet that holds only what the agent needs. Without the password the server can still read and simulate, except for confidential transfers.

## Limit what an agent can do

An agent acts on text it reads, and that text can be written by an attacker. Decide in advance what it may do:

| Measure | How |
| --- | --- |
| Look, but not act | `mcp-start --read-only`, or `STARKFI_MCP_READ_ONLY=true` |
| Only some groups of tools | `mcp-start --toolsets wallet,trade`, or `STARKFI_MCP_TOOLSETS` |
| Most it may spend per transaction or per day | `starkfi limits set --per-tx 50 --daily 200`, or `STARKFI_MAX_TX_USD` and `STARKFI_MAX_DAILY_USD` |
| Ask you above an amount | `starkfi limits set --approval-above 20`, or `STARKFI_APPROVAL_ABOVE_USD` |
| Send only to known accounts | `starkfi limits set --allow-recipient 0x04a3...`, or `STARKFI_ALLOWED_RECIPIENTS` |

Limits apply to every transaction StarkFi sends from this machine, and no tool can change them. An approval is a question the client shows to you (MCP elicitation), and the answer does not pass through the model. If the client has no such dialog, the transaction is refused. An agent that also has a shell is not confined to these tools: for it, only the balance of the wallet is a limit.

Two things are left to a person in a terminal: swaps and recurring buys that lose 15 % of their value or more, or an unknown part of it, and slippage above 5 %.

Groups: `wallet`, `trade`, `staking`, `lst`, `lending`, `dca`, `troves`, `confidential`. The account tools are always available. Fewer groups also leave the model more context.

## Results and errors

Every tool returns one JSON object as text.

A tool that sends a transaction waits until it is confirmed:

```json
{
  "success": true,
  "status": "confirmed",
  "action": "swap",
  "amountIn": "100 USDC",
  "txHash": "0x…",
  "explorerUrl": "https://voyager.online/tx/0x…",
  "balanceChanges": [{ "amount": "-100", "token": "USDC" }, { "amount": "+1779.2", "token": "STRK" }],
  "fee": "0.052 STRK"
}
```

With `simulate: true` nothing is sent. `status` is `simulated`, `success` says whether the transaction would go through, and `balanceChanges`, `estimatedFee` and `estimatedFeeUsd` show the outcome. `blockedBy` names a spending limit that would stop it.

Errors have `isError` set and a code to act on:

```json
{ "success": false, "code": "LIMIT_EXCEEDED", "error": "Blocked by your spending limits. …" }
```

| Code | Meaning |
| --- | --- |
| `AUTH_REQUIRED`, `SESSION_EXPIRED`, `KEYSTORE_LOCKED` | No wallet that can sign; the user has to fix this in a terminal |
| `INVALID_INPUT`, `INVALID_AMOUNT`, `INVALID_ADDRESS`, `TOKEN_NOT_FOUND` | Correct the arguments |
| `INSUFFICIENT_BALANCE` | Not enough of the token, or of the token that pays the fee |
| `SIMULATION_FAILED` | The transaction would fail, so it was not sent |
| `UNSAFE_TRANSACTION` | It would do more than requested, or put funds into an unverified lending pool, so it was not sent |
| `PRICE_IMPACT_TOO_HIGH` | The swap would lose too much of its value |
| `LIMIT_EXCEEDED`, `APPROVAL_REQUIRED` | The user's limits; do not work around them |
| `TX_REVERTED` | Included in a block, but without effect except for the fee |
| `TX_PENDING` | Sent, and it may still go through: check `get_tx_status` or the balances before sending again |

## Tools

Tools marked **S** send transactions and take `simulate`. The others read, except `config_action` and `deploy_account`. Every description and input schema comes with the tool itself.

### Account

| Tool | Purpose |
| --- | --- |
| `get_auth_status` | Whether a wallet can sign, its address, the network, the fee mode and the user's limits |
| `config_action` | Show or change the network and how fees are paid |

### Wallet (`wallet`)

| Tool | | Purpose |
| --- | --- | --- |
| `get_balance` | | Token balances of the wallet or of any account |
| `get_portfolio` | | Everything an account holds and owes, with USD values |
| `get_tx_status` | | Whether a transaction is confirmed, reverted or pending |
| `deploy_account` | | Deploy the account contract |
| `send_tokens` | S | Transfer tokens |

### Trade (`trade`)

| Tool | | Purpose |
| --- | --- | --- |
| `get_swap_quote` | | Expected and least output, and the price impact |
| `swap_tokens` | S | Swap through Fibrous, AVNU or Ekubo |
| `get_multi_swap_quote` | | Quotes for 2 or 3 swaps |
| `multi_swap` | S | 2 or 3 swaps in one transaction |
| `rebalance_portfolio` | S | Bring the wallet to a target allocation |
| `batch_execute` | S | Up to 10 different operations in one transaction |

### Staking (`staking`)

| Tool | | Purpose |
| --- | --- | --- |
| `list_validators` | | Validators with commission and tokens |
| `list_pools` | | Delegation pools of a validator |
| `get_staking_info` | | One pool, and the account's stake in it |
| `get_stake_status` | | All stakes of an account |
| `stake_tokens` | S | Stake STRK or a BTC token |
| `unstake_tokens` | S | Request stake back, then withdraw it after the waiting period |
| `claim_rewards` | S | Claim staking rewards |
| `compound_rewards` | S | Claim rewards and stake them |

### Liquid staking with Endur (`lst`)

| Tool | | Purpose |
| --- | --- | --- |
| `get_lst_stats` | | APY, size and exchange rate |
| `get_lst_position` | | Liquid staking tokens and what they are worth |
| `get_lst_withdrawals` | | Redemptions that are not paid out yet |
| `lst_stake` | S | Stake an asset for its liquid staking token |
| `lst_redeem` | S | Request the asset back |
| `lst_exit_all` | S | Request all of it back |
| `lst_claim` | S | Collect a redemption Endur has not paid out |

### Lending on Vesu (`lending`)

| Tool | | Purpose |
| --- | --- | --- |
| `list_lending_pools` | | Pools with rates and tokens |
| `get_lending_position` | | Supplied tokens and loans, with health factor |
| `lending_quote_health` | | Effect of a change on a loan's health |
| `monitor_lending_position` | | Loans at risk of liquidation, and what would help |
| `supply_assets` | S | Supply tokens |
| `withdraw_assets` | S | Withdraw supplied tokens |
| `borrow_assets` | S | Add collateral and borrow |
| `repay_debt` | S | Repay a loan |
| `close_position` | S | Repay a loan and take out its collateral |
| `auto_rebalance_lending` | S | Raise a loan's health factor |

### Recurring buys (`dca`)

| Tool | | Purpose |
| --- | --- | --- |
| `dca_preview` | | Expected output of one cycle |
| `dca_list` | | Orders of an account |
| `dca_create` | S | Create an order at AVNU or Ekubo |
| `dca_cancel` | S | Cancel an order, or collect a finished one |

### Troves vaults (`troves`)

| Tool | | Purpose |
| --- | --- | --- |
| `list_troves_strategies` | | Strategies with APY, size and risk |
| `get_troves_position` | | Positions of an account |
| `troves_deposit` | S | Deposit into a strategy |
| `troves_withdraw` | S | Withdraw from a strategy |

### Confidential transfers with Tongo (`confidential`)

Set up the Tongo key once with `starkfi conf-setup` in a terminal. No tool takes or returns it.

| Tool | | Purpose |
| --- | --- | --- |
| `confidential_balance` | | Confidential balance and the Tongo address |
| `confidential_fund` | S | Move public tokens into the confidential balance |
| `confidential_transfer` | S | Send without revealing the amount |
| `confidential_rollover` | S | Make received transfers spendable |
| `confidential_withdraw` | S | Turn confidential balance into public tokens |
| `confidential_ragequit` | S | Withdraw all of it |
