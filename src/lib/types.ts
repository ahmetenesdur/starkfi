export const NETWORKS = ["mainnet", "sepolia"] as const;

export type Network = (typeof NETWORKS)[number];

/** Account classes Starkzap can derive an address for. */
export const ACCOUNT_CLASSES = ["argentXV050", "argent", "braavos", "openzeppelin"] as const;

export type AccountClass = (typeof ACCOUNT_CLASSES)[number];
