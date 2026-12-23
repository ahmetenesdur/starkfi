/**
 * The form of an address that ALLOWED_EMAILS compares. Privy still receives the address as the
 * user typed it, because another spelling could be another account there.
 */
export function normalizeEmail(email: string): string {
	return email.trim().toLowerCase();
}

/**
 * What a provider ignores in the name of a mailbox. Elsewhere vic.tim@ and victim@ can be two
 * people, and if they shared a limit, one of them could use it up for the other.
 */
const IGNORED: Record<string, RegExp> = {
	"gmail.com": /\./g,
	"proton.me": /[._-]/g,
	"protonmail.com": /[._-]/g,
	"pm.me": /[._-]/g,
};

/**
 * What the limits per address count for: the mailbox behind it, or each spelling would bring its
 * own share of mails. Many providers deliver name+tag@ to name@.
 */
export function mailboxOf(email: string): string {
	const [name = "", host = ""] = normalizeEmail(email).split("@");
	const domain = host === "googlemail.com" ? "gmail.com" : host;
	const mailbox = name.replace(/\+.*/, "").replace(IGNORED[domain] ?? "", "");
	return `${mailbox}@${domain}`;
}

/**
 * Whether an address may log in. `allowed` holds normalized addresses and "@domain" entries;
 * undefined allows everyone.
 *
 * An "@domain" entry matches every address at exactly that domain, except those with a "+". Each
 * of them is an account of its own at Privy, so one person could open any number of accounts, all
 * with their own share of sponsored transactions.
 */
export function isEmailAllowed(email: string, allowed: ReadonlySet<string> | undefined): boolean {
	if (allowed === undefined) return true;
	const address = normalizeEmail(email);
	if (allowed.has(address)) return true;
	return !address.includes("+") && allowed.has(address.slice(address.lastIndexOf("@")));
}
