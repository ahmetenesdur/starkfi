# Security policy

StarkFi signs and sends transactions that move real funds. Please report vulnerabilities privately and give us time to fix them before publishing details.

## Supported versions

Security fixes go into the latest minor release line, published as a new patch or minor version.

| Version                     | Supported |
| --------------------------- | --------- |
| Latest minor release on npm | Yes       |
| Anything older              | No        |

If you run your own auth server, build `server/` from the latest release tag. Server fixes are part of the same releases.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting: [open a private report](https://github.com/ahmetenesdur/starkfi/security/advisories/new). Do not open a public issue or pull request.

Include:

- the StarkFi version (`starkfi --version`) or commit, and the affected part (CLI, MCP server, auth server)
- what an attacker needs, and what they gain
- steps to reproduce, or a proof of concept

Never include real private keys, session tokens or keystores, not even in a private report. Reproduce with a throwaway account on Sepolia and an auth server you run yourself.

### Response targets

| Step                                         | Target                     |
| -------------------------------------------- | -------------------------- |
| Acknowledge the report                       | 3 business days            |
| Confirm or reject it, with a severity        | 10 business days           |
| Release a fix for critical and high severity | 30 days after confirmation |
| Release a fix for other severities           | 90 days after confirmation |

StarkFi is maintained by one person, so these are targets, not guarantees. We agree on a disclosure date with you, publish a GitHub security advisory with the fix, and credit you if you want. There is no bug bounty.

## Scope

In scope, in this repository and the `starkfi` npm package:

- **Key handling:** creating, storing, encrypting or leaking private keys, keystores and the Tongo key for confidential transfers
- **Session tokens:** issuing, storing, verifying and revoking them, and any way to use one user's token on another user's wallet
- **Transaction construction:** wrong recipient, token, amount, unit, approval or contract address, and simulations or quotes that differ from what is sent
- **MCP tools:** tools that do more than their description and annotations say, missing input validation, secrets in tool output, bypasses of read-only mode or spending limits
- **Auth server (`server/`):** authentication, wallet ownership checks, rate limits, the paymaster proxy
- **Release pipeline:** the GitHub Actions workflows and the contents of the published package

Out of scope:

- Vulnerabilities in Privy, Starknet, Starkzap, AVNU, Ekubo, Fibrous, Vesu, Troves, Endur or Tongo themselves. Report those to the project concerned. How StarkFi uses them is in scope.
- Attacks that need control of the user's machine or account before they start
- The behavior documented below as a trust assumption, unless you find a way around its stated limits
- Denial of service by volume, and automated scanner output without a demonstrated impact
- The [Telegram bot](https://github.com/ahmetenesdur/starkfi-telegram-bot), which is a separate repository

Test only against accounts and servers you own. Do not test against third-party services such as Privy or AVNU.

## Threat model

### The auth server operator can sign for its users

With email login, the wallet is a Privy app-managed wallet. The auth server asks Privy for signatures with its app secret, and no key held by the user is involved. Therefore:

- Whoever operates an auth server, or obtains its `PRIVY_APP_SECRET`, can sign any transaction for every wallet of its users. Only log in to a server run by you or by someone you trust with the funds.
- Whoever obtains its `JWT_SECRET` can forge session tokens.
- `POST /sign/hash` receives a hash, not a transaction, so the server cannot tell the user what is being signed or refuse a harmful transaction.

The private keys are generated and kept by Privy. The CLI and the auth server do not receive them.

### Session tokens sign transactions

A session token is a bearer credential: whoever has it can sign with that user's wallet until it expires, 7 days after login, or is revoked. Signing does not ask for another email code.

- The CLI stores the token in `session.json` in its data directory, readable by the owner only (mode `0600`). On Windows this mode has no effect and the directory's permissions apply.
- `starkfi auth logout` revokes every token of the account on the auth server. If the server cannot be reached, only the local file is deleted and the token stays valid until it expires; the command says so.
- The server checks that the wallet in a signing request belongs to the token's user.

### Local keys are only as safe as the machine

- With a local wallet, StarkFi holds the private key itself: in an encrypted keystore, or from `STARKFI_PRIVATE_KEY`. No auth server takes part in signing. A leaked key cannot be revoked by logging out; move the funds to a new account.
- Environment variables, including `STARKFI_PRIVATE_KEY` and `STARKFI_KEYSTORE_PASSWORD`, are visible to other processes of the same user, and MCP clients usually keep them in a plain-text configuration file.
- The private key for confidential transfers (Tongo) is stored in `confidential.json` in the data directory, encrypted with a password like a wallet's keystore. Versions up to 0.8.0 stored it unencrypted; `starkfi conf-setup` encrypts such a file.

### Agents can send transactions

The MCP server acts with the wallet that is active on the machine. Any MCP client connected to it can call the tools that send transactions.

- Tool annotations such as `destructiveHint` tell the client to ask the user first. They are hints: the client decides whether to follow them.
- Models can be manipulated through the text they read, such as web pages, messages, or token and pool names. Assume that an agent with access to transaction tools can be talked into using them.
- Limits, approval and allowed recipients bind what StarkFi does. An agent that can run commands as you can change them, answer for you, or use the key without StarkFi. For such an agent, only the balance of the wallet is a limit.
- Reduce what an agent can do: use read-only mode, register only the toolsets it needs, set spending limits and allowed recipients, keep approval prompts on in the client, and give it a wallet that holds only what you can afford to lose.

### External services are trusted for data

Quotes, prices, pool lists and balances come from third-party APIs, contracts and the Starknet RPC endpoint. Before signing, StarkFi simulates the transaction and refuses it when a token would leave the wallet that the command does not name, when more of one would leave, when a contract would be approved for more, or when less than the promised minimum would arrive. This has limits:

- The simulation is only as honest as the RPC endpoint that runs it. The same endpoint also supplies the addresses of some contracts that receive funds, such as staking and lending pools. An endpoint that lies about both can send a deposit to a wrong contract. Use an endpoint you trust.
- It sees what happens now, not later. A pool can lose funds, a vault can be exploited, and a loan can be liquidated after the transaction.
- Tokens that do not emit the standard Transfer and Approval events are invisible to it.
- Spending limits and price impact rely on AVNU's price API. A missing price blocks a limited transaction and a swap; a wrong price can let one through.
- By default a paymaster (AVNU, or the proxy of the auth server) delivers the transactions and takes the fee. StarkFi writes the message to be signed itself, so the paymaster cannot change a transaction. It can refuse or delay one, report one as failed and still execute it within the 10 minutes the signature is valid, and it sets the fee, up to ten times the network's estimate.
