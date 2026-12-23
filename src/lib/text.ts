/**
 * Text that strangers wrote, such as token and pool names, made safe to print: one
 * line of visible characters. Control and formatting characters could hide text from
 * a person or restyle a terminal, and long texts could carry instructions to a model.
 */
export function plainText(value: string, maxLength: number): string {
	const text = value.replace(/[\p{C}\p{Z}]+/gu, " ").trim();
	return text.length > maxLength ? `${text.slice(0, maxLength - 1).trimEnd()}…` : text;
}
