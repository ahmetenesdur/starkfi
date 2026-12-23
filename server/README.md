# StarkFi Auth Server

The [Hono](https://hono.dev) server behind `starkfi auth login`. It logs users in with a one-time password (OTP) sent by email through [Privy](https://privy.io), creates a Starknet wallet for each user, signs transaction hashes with that wallet, and forwards paymaster requests to AVNU for sponsored gas.

The wallets' private keys stay with Privy; the server never receives them. It can still request a signature from every wallet it created, because its `PRIVY_APP_SECRET` authorizes that. **Whoever runs this server has custody of its users' funds.**

## Quick Start

You need Node.js 22.12 or later and a [Privy app](https://dashboard.privy.io) with email enabled as a login method.

```bash
corepack enable
pnpm install
cp .env.example .env    # Set PRIVY_APP_ID, PRIVY_APP_SECRET and JWT_SECRET
pnpm dev                # Listens on http://127.0.0.1:3001 and restarts when a file changes
```

Point the CLI at it and log in:

```bash
export STARKFI_API_URL=http://localhost:3001
npx starkfi@latest auth login user@example.com
npx starkfi@latest auth verify user@example.com <OTP_CODE>
```

## Environment Variables

A variable that is set to an empty string counts as unset.

| Variable                         | Required | Default                                              | Description                                                                                                                                                                                                                                                                                                                          |
| -------------------------------- | -------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `PRIVY_APP_ID`                   | **Yes**  | —                                                    | App ID from the Privy dashboard                                                                                                                                                                                                                                                                                                      |
| `PRIVY_APP_SECRET`               | **Yes**  | —                                                    | App secret from the Privy dashboard. Whoever has it can sign with every wallet the server created                                                                                                                                                                                                                                    |
| `JWT_SECRET`                     | **Yes**  | —                                                    | Signs the session tokens. At least 32 characters; a new value ends all sessions                                                                                                                                                                                                                                                      |
| `NODE_ENV`                       | No       | `development`                                        | `production` changes the default of `HOST`, logs JSON and hides the message of unexpected errors from clients. `test` does not listen at all                                                                                                                                                                                         |
| `HOST`                           | No       | `127.0.0.1`, or `0.0.0.0` with `NODE_ENV=production` | Address to listen on                                                                                                                                                                                                                                                                                                                 |
| `PORT`                           | No       | `3001`                                               | Port to listen on                                                                                                                                                                                                                                                                                                                    |
| `ALLOWED_EMAILS`                 | No       | everyone                                             | Who may log in: comma-separated addresses and `@domain` entries, see [Who can log in](#who-can-log-in)                                                                                                                                                                                                                               |
| `TRUST_PROXY`                    | No       | `false`                                              | Where the per-IP limits read the client address. `false`: the TCP peer. `cloudflare`: `CF-Connecting-IP`, only safe if the server is reachable through Cloudflare alone. A number `N`: the Nth `X-Forwarded-For` entry from the right, for `N` trusted proxies in front (`1` behind one load balancer). The entry may contain a port |
| `ALLOWED_ORIGINS`                | No       | none                                                 | Comma-separated browser origins that CORS admits. The CLI needs none                                                                                                                                                                                                                                                                 |
| `PUBLIC_URL`                     | No       | `http://localhost:<PORT>`                            | `Origin` header of the OTP requests to Privy                                                                                                                                                                                                                                                                                         |
| `AVNU_API_KEY`                   | No       | —                                                    | AVNU paymaster API key. Its credits pay for sponsored transactions                                                                                                                                                                                                                                                                   |
| `SPONSORED_TRANSACTIONS_PER_DAY` | No       | `50`                                                 | How many sponsored transactions each user gets in 24 hours                                                                                                                                                                                                                                                                           |
| `AVNU_PAYMASTER_URL`             | No       | `https://starknet.paymaster.avnu.fi/v1`              | Paymaster endpoint                                                                                                                                                                                                                                                                                                                   |

### Who can log in

Without `ALLOWED_EMAILS`, anyone with an email address can log in, gets a wallet in your Privy app and, if `AVNU_API_KEY` is set, can have you pay for `SPONSORED_TRANSACTIONS_PER_DAY` transactions a day. The server logs a warning at startup when both apply.

```bash
ALLOWED_EMAILS=alice@example.com,@my-team.example
```

This admits one address and every address at exactly `my-team.example`, not its subdomains. Case does not matter. Everybody else gets `403 EMAIL_NOT_ALLOWED` from `/auth/login` and `/auth/verify`, and Privy is not contacted. An entry that is neither an address nor an `@domain` stops the server at startup.

An `@domain` entry admits no address with a `+`, such as `alice+2@my-team.example`: Alice could use any number of them, and each would get a wallet and sponsored transactions of its own. List such an address itself to admit it. For the same reason, do not use `@domain` for a domain where one person can receive mail under any name, for example with a catch-all mailbox.

Removing an entry does not end sessions that exist already. They last until their token expires, at most 7 days, or until you change `JWT_SECRET`.

---

## Running in Production

### Docker

```bash
cp .env.example .env    # Set the variables above
docker compose up --build -d
```

The server is then available on `127.0.0.1:3001` of this machine only; `PORT` in `.env` picks another port. The image contains the compiled server and its production dependencies, runs as the unprivileged user `node`, and checks `GET /health` every 30 seconds.

### Without Docker

```bash
pnpm install --frozen-lockfile
pnpm build
NODE_ENV=production node --env-file=.env dist/src/index.js
```

`pnpm start` runs the same file without reading `.env`, for platforms that set the variables themselves.

### Behind a reverse proxy

The server speaks plain HTTP, and OTPs and session tokens pass through it. Put a reverse proxy with TLS in front of it before clients on other machines use it, and set `TRUST_PROXY`: otherwise every request seems to come from the proxy, and all clients share one per-IP limit.

---

## API Endpoints

| Endpoint            | Auth | Limits                                                               | Description                                                                       |
| ------------------- | ---- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `POST /auth/login`  | —    | 5/min/IP (1) · per email address (2)                                 | Sends an OTP                                                                      |
| `POST /auth/verify` | —    | 5/min/IP (1) · per email address (2)                                 | Checks the OTP, creates the wallet at the first login and returns a session token |
| `POST /auth/logout` | JWT  | 5/min/IP (1)                                                         | Revokes every session token of the caller's account                               |
| `POST /sign/hash`   | JWT  | 30/min/IP · 30/min/user                                              | Signs a Starknet hash with the caller's own wallet                                |
| `POST /paymaster`   | JWT  | 60/min/IP · 30/min/user · 50 sponsored transactions per day/user (3) | Forwards the user's transactions to AVNU, see [Paymaster](#paymaster)             |
| `GET /`             | —    | —                                                                    | Name, version and status of the server                                            |
| `GET /health`       | —    | —                                                                    | `{"status":"ok"}` while the server runs. Does not contact Privy or AVNU           |

(1) The three `/auth` routes share this limit.

(2) Requests about one email address, counted separately for each of the two routes:

|                  | In 10 minutes | In 24 hours |
| ---------------- | ------------- | ----------- |
| One IP           | 5             | 10          |
| All IPs together | 20            | 100         |

A stranger who enters wrong codes for somebody's address, or has codes sent to it, uses up the share of his own IP. It takes 4 IPs to lock the owner out for 10 minutes and 10 to do it for a day. The right code gives an IP its full share back. Case, spaces around it and a `+tag` do not make another address here, nor do dots at Gmail, or dots, hyphens and underscores at Proton, because all these spellings reach the same mailbox. `googlemail.com` counts as `gmail.com`.

(3) Set by `SPONSORED_TRANSACTIONS_PER_DAY`. Transactions whose fee the user pays do not count.

An IP is an IPv4 address or the /64 network of an IPv6 address. On the `/auth` routes it is the /48 network, because one customer of a provider can have hundreds of /64 networks. All limits are kept in memory: every instance counts for itself, and a restart starts over.

### Paymaster

`/paymaster` sends requests to AVNU with your `AVNU_API_KEY`. It therefore accepts only what the CLI sends:

- The methods `paymaster_buildTransaction` and `paymaster_executeTransaction`.
- Transactions of the types `invoke`, `deploy` and `deploy_and_invoke`, in the fee mode `sponsored` (you pay) or `default` (the user pays). Any other field is refused, such as a tip or a privacy pool fee.
- Transactions of the session's own account: the Ready v0.5.0 account of the wallet's public key, which is the one the CLI uses. A deployment has to create exactly this account.

It does not restrict what the calls in a transaction do.

### Errors

Errors have a JSON body `{ "error": { "code": "…", "message": "…" } }`.

| Status | Code                                                                                                                                                                                | Meaning                                                                                            |
| ------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 400    | `VALIDATION_ERROR`                                                                                                                                                                  | The request body is not valid; the message names the problem                                       |
| 400    | `OTP_INIT_FAILED`                                                                                                                                                                   | Privy does not accept the email address                                                            |
| 401    | `OTP_VERIFY_FAILED`                                                                                                                                                                 | The OTP is wrong or expired                                                                        |
| 401    | `UNAUTHORIZED`, `SESSION_REVOKED`                                                                                                                                                   | The session token is missing, invalid or expired, or was revoked by a logout                       |
| 403    | `EMAIL_NOT_ALLOWED`                                                                                                                                                                 | `ALLOWED_EMAILS` does not admit the address                                                        |
| 403    | `WALLET_MISMATCH`                                                                                                                                                                   | The wallet belongs to somebody else                                                                |
| 404    | `NOT_FOUND`                                                                                                                                                                         | There is no such route                                                                             |
| 409    | `WALLET_REQUIRES_OWNER_AUTHORIZATION`                                                                                                                                               | The user's wallet needs its owner's signature, which the server cannot give                        |
| 409    | `WALLET_ALREADY_RECORDED`                                                                                                                                                           | Another login recorded a wallet for the user at the same moment. It was not replaced; log in again |
| 413    | `PAYLOAD_TOO_LARGE`                                                                                                                                                                 | The request body is larger than 1 MB                                                               |
| 429    | `RATE_LIMITED`                                                                                                                                                                      | One of the limits above; `Retry-After` has the seconds to wait                                     |
| 429    | `OTP_INIT_FAILED`                                                                                                                                                                   | Privy's own limit for OTPs                                                                         |
| 500    | `INTERNAL_ERROR`                                                                                                                                                                    | A bug in the server. The log has the stack trace                                                   |
| 502    | `OTP_INIT_FAILED`, `OTP_VERIFY_FAILED`, `WALLET_LOOKUP_FAILED`, `WALLET_CREATE_FAILED`, `METADATA_SAVE_FAILED`, `SESSION_CHECK_FAILED`, `SESSION_REVOKE_FAILED`, `SIGN_HASH_FAILED` | Privy refused the server's request or failed. The log has Privy's answer, the client does not      |
| 504    | The same codes as for 502                                                                                                                                                           | Privy did not respond within 10 seconds                                                            |

`/paymaster` passes AVNU's responses through. When it refuses a request (400, or 403 for another account), cannot reach AVNU (502) or gets no response in time (504), it answers with a JSON-RPC error: `{ "jsonrpc": "2.0", "id": …, "error": { "code": …, "message": "…" } }`. The time limit is 10 seconds, or 30 for `paymaster_executeTransaction`. Errors about the session and the limits have the format above here too.

---

## Security

| Layer          | Implementation                                                                                                                                                                                                                                                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Sessions**   | HS256 JWT, valid for 7 days, bound to one user and one wallet                                                                                                                                                                                                                                                                                                |
| **Revocation** | `POST /auth/logout` increments a session epoch in the user's Privy metadata, which invalidates all older tokens. Each instance remembers the epochs it has read for 15 seconds, so the instance that handles the logout rejects the old tokens at once and any other instance within 15 seconds. If Privy cannot be asked, the request fails with 502 or 504 |
| **Wallets**    | The server records each user's wallet once, in the user's Privy metadata, and never replaces it. If it cannot read the record, or Privy returns no public key for the wallet, the login fails                                                                                                                                                                |
| **Validation** | Request bodies are checked against a schema and limited to 1 MB                                                                                                                                                                                                                                                                                              |
| **CORS**       | Only the origins in `ALLOWED_ORIGINS`                                                                                                                                                                                                                                                                                                                        |
| **Headers**    | `secureHeaders()` (X-Content-Type-Options, X-Frame-Options, etc.)                                                                                                                                                                                                                                                                                            |
| **Logs**       | Email addresses are masked (`a***@example.com`) and tokens removed                                                                                                                                                                                                                                                                                           |

## Logs

The server logs one line per request and one per failure: a JSON object with `time`, `level` and `message` in production, readable text otherwise. All lines of a request carry its `requestId`, which the client receives in the `X-Request-Id` header. A client can choose the id by sending that header with up to 255 letters, digits, `_`, `-` or `=`.

## Shutdown

On SIGTERM or SIGINT the server stops accepting connections and exits when the open requests are done, after 5 seconds at the latest.

## Middleware Stack

| Middleware         | Purpose                                                    |
| ------------------ | ---------------------------------------------------------- |
| `requestId()`      | Reads or creates the request id                            |
| `contextStorage()` | Lets every log line of a request carry its id              |
| `requestLog`       | Logs method, path, status and duration when a request ends |
| `secureHeaders()`  | Sets security headers                                      |
| `bodyLimit()`      | Rejects bodies larger than 1 MB                            |
| `cors()`           | Admits the origins in `ALLOWED_ORIGINS`                    |

## Development

```bash
pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build
```

The tests need neither credentials nor network access.

---

## See Also

- **[Auth Server Architecture](https://docs.starkfi.app/docs/architecture/auth-server)** — Endpoints and authentication flow
- **[Security Architecture](https://docs.starkfi.app/docs/architecture/security)** — Custody, sessions and limits
- **[Authentication Guide](https://docs.starkfi.app/docs/authentication)** — Logging in with the CLI
