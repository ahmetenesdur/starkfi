# StarkFi skills

Skills are instructions for coding agents that can run shell commands, such as Claude Code. Each one tells the agent how to do one kind of task on Starknet with the [StarkFi CLI](../README.md): which commands to run, what to tell you before money moves, and what to do when something fails. They follow the [Agent Skills](https://agentskills.io) format.

An agent that uses MCP instead of a shell needs the [MCP server](../MCP.md), not these skills.

## Install

```bash
npx skills add ahmetenesdur/starkfi
npx skills add ahmetenesdur/starkfi --skill trade    # only this one
```

This uses the [skills CLI](https://skills.sh), which installs them for the agents it finds. You need Node.js 22.12 or later. The skills run StarkFi with `npx starkfi@latest`, so there is nothing else to install.

## Which skill for what

| Skill | Use it to |
| --- | --- |
| [authenticate-wallet](authenticate-wallet/SKILL.md) | Set up, check, switch or deploy a wallet |
| [balance](balance/SKILL.md) | See token balances |
| [portfolio](portfolio/SKILL.md) | See everything an account holds and owes, or rebalance the wallet |
| [send](send/SKILL.md) | Send tokens to an address |
| [trade](trade/SKILL.md) | Swap tokens, or get a quote |
| [multi-swap](multi-swap/SKILL.md) | Make 2 or 3 swaps in one transaction |
| [batch](batch/SKILL.md) | Combine different operations in one transaction |
| [staking](staking/SKILL.md) | Stake with a validator, claim rewards, unstake |
| [lst](lst/SKILL.md) | Stake with Endur for a token such as xSTRK, and redeem it |
| [lending](lending/SKILL.md) | Supply and borrow on Vesu, and check loans |
| [troves](troves/SKILL.md) | Use Troves yield vaults |
| [dca](dca/SKILL.md) | Buy a token at regular intervals |
| [confidential](confidential/SKILL.md) | Hold and send tokens without showing amounts |
| [config](config/SKILL.md) | Check a transaction, set spending limits, change network and fees |

You do not have to name a skill. Say what you want, such as "swap 100 USDC for STRK" or "is my loan safe?", and the agent picks one.

## Before you let an agent use your wallet

1. Create the wallet yourself, in your own terminal: `npx starkfi@latest auth create`. The agent never needs to see your key or password in the chat.
2. Set limits: `npx starkfi@latest limits set --per-tx 50 --daily 200 --approval-above 20`. An agent can tighten them; loosening asks for a confirmation in a terminal. A determined program with your shell can get around that, so the next point matters more.
3. Use a wallet that holds only what you can afford to lose.

A wallet on your machine stays locked for the agent unless you put its password into the environment. [authenticate-wallet](authenticate-wallet/SKILL.md) explains how. Without it the agent can read and simulate, and you send the transactions.

## What runs without asking you

The skills pre-approve only commands that read, and simulations, which send nothing. In Claude Code everything else asks for your permission first: sending a transaction, changing settings or limits, and switching wallets. The rule for a simulation matches only `npx starkfi@latest <command> --simulate ...` in exactly this order. The same command without `--simulate` does not match it.

This depends on the agent and its mode. If you let it run commands without asking, only its instructions and your limits stand between it and your funds. [SECURITY.md](https://github.com/ahmetenesdur/starkfi/blob/main/SECURITY.md) describes what limits can and cannot do.
