/**
 * The vault of every Troves strategy, as of 2026-12-23. The Troves API names the vaults
 * too, but it also prepares the calls: a tampered answer could name its own contract
 * and pass every other check. So a deposit goes only to the vault recorded here.
 *
 * How an entry is verified before it is added, or changed:
 * - The address comes from https://app.troves.fi/api/strategies (contract "Vault").
 * - The contract holds the strategy's tokens: `asset()`, or the pool in `get_settings()`.
 * - Its `access_control()` or `fees_recipient()` is one that vaults in Troves' npm package
 *   @strkfarm/sdk have. That package (1.1.85) also lists 30 of these 38 addresses itself.
 */
export const KNOWN_TROVES_VAULTS: ReadonlyMap<string, string> = new Map([
	["btc-yolo-31-dec-2026", "0x18ccdff25a642e211f86ace35ba282ebdf342330319ead98cae37258bc9cce1"],
	["ekubo_cl_ethusdc", "0x160d8fa4569ef6a12e6bf47cb943d7b5ebba8a41a69a14c1d943050ba5ff947"],
	["ekubo_cl_ethusdc_v2", "0x4d00c7423b3c0fae3640f6099ac97acbfd8708f099e09bfe3a7a6a680399228"],
	["ekubo_cl_strkbtceth", "0x7118ecd7dece83462b0ac8302c682fb17c7e18b0be13d81867c5bf3f80933ef"],
	["ekubo_cl_strkbtcstrk", "0x4784e62a4847484528ba65f500b37a9347e88632e90d866e213f2c2651be828"],
	["ekubo_cl_strkbtcusdc", "0x2dfe5af1665a7adf549008161c818eb18dcf89fc9518ab812294f2b691b2845"],
	["ekubo_cl_strketh", "0x4ce3024b0ee879009112d7b0e073f8a87153dd35b029347d4247ffe48d28f51"],
	["ekubo_cl_strkusdc", "0x351b36d0d9d8b40010658825adeeddb1397436cd41acd0ff6c6e23aaa8b5b30"],
	["ekubo_cl_strkusdc_v2", "0x4de22bd0a8eb4d0a18736e66dd36d20ba50bc106346bbfac3dbeaac1ab37ce1"],
	["ekubo_cl_usdc_v2usdt", "0x5203a08b471e46bf33990ac83aff577bbe5a5d789e61de2c6531e3c4773d1c9"],
	["ekubo_cl_usdcusdt", "0x3a4f8debaf12af97bb911099bc011d63d6c208d4c5ba8e15d7f437785b0aaa2"],
	["ekubo_cl_wbtceth", "0x1c9232b8186d9317652f05055615f18a120c2ad9e5ee96c39e031c257fb945b"],
	["ekubo_cl_wbtcstrk", "0x1248e385c23a929a015ec298a26560fa7745bbd6e41a886550e337b02714b1b"],
	["ekubo_cl_wbtcstrkbtc", "0x7e927222730899442b2438bfd6218ff8ac44bd7a3420646fca359b8392e42c1"],
	["ekubo_cl_wbtcusdc", "0x2bcaef2eb7706875a5fdc6853dd961a0590f850bc3a031c59887189b5e84ba1"],
	["ekubo_cl_wbtcusdc_v2", "0x76101c3b80af1103c9c6d541ca627f61b5ae7ae79d7fce96ccdf7bdb648450d"],
	["ekubo_cl_xlbtclbtc", "0x314c4653ab1aa01f5465773cb879f525d7e369a137bc3ae084761aee99a1712"],
	["ekubo_cl_xsbtcsolvbtc", "0x3af1c7faa7c464cf2c494e988972ad1939f1103dbfb6e47e9bf0c47e49b14ef"],
	[
		"ekubo_cl_xstrkbtcstrkbtc",
		"0x3d1d1932ef6882d4acf763dd0430f4abed3e2a9da28e028f1e2e8dd934b8bf7",
	],
	["ekubo_cl_xstrkstrk", "0x1f083b98674bc21effee29ef443a00c7b9a500fd92cf30341a3da12c73f2324"],
	["ekubo_cl_xtbtctbtc", "0x785dc3dfc4e80ef2690a99512481e3ed3a5266180adda5a47e856245d68a4af"],
	["ekubo_cl_xwbtcwbtc", "0x2ea99b4971d3c277fa4a9b4beb7d4d7d169e683393a29eef263d5d57b4380a"],
	["evergreen_eth", "0x446c22d4d3f5cb52b4950ba832ba1df99464c6673a37c092b1d9622650dbd8"],
	["evergreen_strk", "0x55d012f57e58c96e0a5c7ebbe55853989d01e6538b15a95e7178aca4af05c21"],
	["evergreen_usdc.e", "0x7e6498cf6a1bfc7e6fc89f1831865e2dacb9756def4ec4b031a9138788a3b5e"],
	["evergreen_usdt", "0x1c4933d1880c6778585e597154eaca7b428579d72f3aae425ad2e4d26c6bb3"],
	["evergreen_wbtc", "0x5a4c1651b913aa2ea7afd9024911603152a19058624c3e425405370d62bf80c"],
	["hyper_xlbtc", "0x64cf24d4883fe569926419a0569ab34497c6956a1a308fa883257f7486d7030"],
	["hyper_xsbtc", "0x437ef1e7d0f100b2e070b7a65cafec0b2be31b0290776da8b4112f5473d8d9"],
	["hyper_xstrk", "0x46c7a54c82b1fe374353859f554a40b8bd31d3e30f742901579e7b57b1b5960"],
	["hyper_xtbtc", "0x47d5f68477e5637ce0e56436c6b5eee5a354e6828995dae106b11a48679328"],
	["hyper_xwbtc", "0x2da9d0f96a46b453f55604313785dc866424240b1c6811d13bef594343db818"],
	["usdc_boosted", "0x2490bd7fa730790e220b40a3cb7bec14ddf030e15c9813610aabbe391f781c4"],
	["vesu_fusion_eth", "0x5eaf5ee75231cecf79921ff8ded4b5ffe96be718bcb3daf206690ad1a9ad0ca"],
	["vesu_fusion_strk", "0x7fb5bcb8525954a60fde4e8fb8220477696ce7117ef264775a1770e23571929"],
	["vesu_fusion_usdc", "0xa858c97e9454f407d1bd7c57472fc8d8d8449a777c822b41d18e387816f29c"],
	["vesu_fusion_usdt", "0x115e94e722cfc4c77a2f15c4aefb0928c1c0029e5a57570df24c650cb7cec2c"],
	["wbtc_boosted", "0xa4c7c06313a3e06e408dd19a57e633d26cec5b9c4483223bca5d5b467f4ff6"],
]);
