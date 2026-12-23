# Contributing to StarkFi

Bug reports, fixes, docs and new integrations are welcome. For a new command, MCP tool or protocol, open a [feature request](https://github.com/ahmetenesdur/starkfi/issues/new/choose) first so the design is agreed before you write code. Report vulnerabilities privately, as described in [SECURITY.md](SECURITY.md). Everyone taking part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

You need Git, Node.js 22.15 or later (`nvm use` reads `.nvmrc`) and pnpm. The pnpm version is pinned in `package.json`; `corepack enable` makes `pnpm` use it.

```bash
git clone https://github.com/ahmetenesdur/starkfi.git
cd starkfi
pnpm install
pnpm dev --help          # runs the CLI from source
```

The root, `server/` and `docs/` are separate packages with their own lockfiles. Run `pnpm install` in each one you work on.

## Layout

| Path            | Contents                                                 |
| --------------- | -------------------------------------------------------- |
| `src/commands/` | CLI commands, one directory per group                    |
| `src/cli/`      | Command tree, output, exit codes                         |
| `src/mcp/`      | MCP server and its tools                                 |
| `src/services/` | Protocols, wallets, transactions, limits: all logic      |
| `src/lib/`      | Helpers without dependencies on Starknet libraries       |
| `scripts/`      | Generates the reference pages of the documentation       |
| `server/`       | Auth server (Hono, Privy)                                |
| `docs/`         | Documentation site (Next.js, Fumadocs), docs.starkfi.app |
| `landing/`      | Static landing page, starkfi.app                         |
| `skills/`       | Agent skills, shipped in the npm package                 |

The Telegram bot is a [separate repository](https://github.com/ahmetenesdur/starkfi-telegram-bot).

## Checks

CI runs these commands on every pull request. Run them for each package you changed.

Root (Node.js 22 and 24):

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
```

`server/` (Node.js 22 and 24):

```bash
cd server
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm test
pnpm build
```

`docs/`:

```bash
cd docs
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm build
```

CI also:

- packs the npm package, installs the tarball into an empty directory on Linux, macOS and Windows, and runs `starkfi --version` and `starkfi --help`
- checks that the versions in `server.json` equal the one in `package.json`
- builds the image with `docker build server`, starts it and requests `/health`
- runs CodeQL, and rejects new dependencies with known high or critical vulnerabilities

`pnpm lint:fix` and `pnpm format` fix most lint and formatting errors. Do not disable lint rules, skip tests or loosen the TypeScript configuration to make a check pass.

## Tests

Tests use Vitest and sit next to the code as `*.test.ts`.

- Test behavior a user or client can observe: command output, returned values, HTTP responses, the calls in a transaction. Do not test private wiring or repeat the implementation in the assertion.
- A bug fix comes with a test that fails without the fix.
- Tests must pass offline. Stub the network at its boundary (RPC, auth server, protocol APIs).
- Never use real funds, private keys, session tokens or credentials, in tests, fixtures, logs or screenshots. Generate throwaway values.
- When you need to try a transaction by hand, use `--simulate` or Sepolia.

## Adding a command and MCP tool

1. **Service** in `src/services/<protocol>/`. It holds all logic. Reads return typed values (`Token`, `Amount`, numbers, dates) and never turn a failure into zero or an empty list. Anything that moves funds is a function `prepareX(ctx, input): Promise<Operation>`. It validates the input, builds the calls and declares what they do: `spends`, `receives`, `burns`, `passes` and `recipients`. It does not send.
2. **Command** in `src/commands/<group>/`, declared with `queryCommand` or `transactionCommand` from `src/cli/run.ts`. These add `--json` and `--simulate` and run the operation: limits, approval, simulation, check of the declared effects, sending and confirmation. Command files import services and SDKs only as types, so that `starkfi --help` stays fast; export the functions they call in `src/cli/runtime.ts`.
3. **MCP tool** in `src/mcp/tools/`, registered with `tools.query`, `tools.command` or `tools.transaction` from `src/mcp/registry.ts`. The description tells a model what the tool does, when to use it and what to tell the user first.
4. **Checks for foreign calls.** When a protocol's API delivers ready-made calls, verify contract, function, tokens, amounts and receiver before you use them. Declare `max` for share tokens in `burns`.
5. **Documentation**: run `pnpm docs:generate` for the reference pages, and update `MCP.md`, the topic page in `docs/content/`, the matching skill and `CHANGELOG.md` in the same pull request. `src/docs.test.ts` fails when a documented command or tool does not exist.

`src/services/tokens/transfer.ts`, `src/commands/wallet/wallet.ts` and `src/mcp/tools/wallet.ts` are the smallest complete example.

## Commits and pull requests

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/en/v1.0.0/), with the affected area as the scope:

```
fix(lending): repay accrued interest when closing a position
feat(mcp): add a read-only mode
```

Types in use: `feat`, `fix`, `docs`, `refactor`, `test`, `build`, `ci`, `chore`. Mark an incompatible change with `!` and a `BREAKING CHANGE:` footer.

Keep a pull request to one change, explain why it is needed, and list user-visible changes under `[Unreleased]` in [CHANGELOG.md](CHANGELOG.md).

## Releases

The maintainer releases as follows:

1. Set the new version in `package.json`, in both places in `server.json` and in every `skills/*/SKILL.md` (`src/docs.test.ts` compares them), and move what is under `[Unreleased]` in `CHANGELOG.md` below a heading with that version and date.
2. Refresh `src/services/troves/known-vaults.ts` as its header describes. Deposits into strategies that are not in it are refused.
3. Merge to `main`, then publish a GitHub release with the tag `v<version>`.
4. `release.yml` checks that the tag is on `main` and matches `package.json`, runs the root checks, and builds and packs the npm package.
5. Approve the `npm` deployment on the workflow run. A second job, the only one that can request npm's trusted publishing token, then verifies the tarball's SHA-256 and publishes it with provenance. It runs no code from the repository or its dependencies.
6. When npm serves the new version, publish `server.json` to the [MCP registry](https://registry.modelcontextprotocol.io) with `mcp-publisher login github` and `mcp-publisher publish`. Check its texts first: a published version cannot be changed there.

If the version is already on npm, the workflow skips the checks and publishes nothing.
