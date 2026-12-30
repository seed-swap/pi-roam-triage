// Redacts secret-like tokens, keys, and credential URLs before any transcript snippet leaves this Pi.

/** Patterns matching common credentials that must never be sent to external judge providers. */
const SECRET_PATTERNS: readonly (readonly [RegExp, string])[] = [
	[
		/\b(sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g,
		"[REDACTED_TOKEN]",
	],
	[/\b(?:Bearer|Basic)\s+[A-Za-z0-9._+/=-]{8,}/gi, "[REDACTED_AUTH]"],
	[
		/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g,
		"[REDACTED_PRIVATE_KEY]",
	],
	[/(https?:\/\/[^\s]*?(?:token|key|secret|sign-in|invite|code)=[^\s)&"']+)/gi, "[REDACTED_SECRET_URL]"],
	[
		/(\b(?:password|passwd|api_key|apikey|secret|access_token|refresh_token|client_secret)["']?\s*[:=]\s*["']?)([^\s"']{6,})/gi,
		"$1[REDACTED]",
	],
];

/** Returns `text` with known secret shapes replaced by placeholders, truncated to `maxChars`. */
export function scrubForJudge(text: string, maxChars: number): string {
	let out = text;
	for (const [pattern, replacement] of SECRET_PATTERNS) {
		out = out.replace(pattern, replacement);
	}
	if (out.length <= maxChars) return out;
	// Preserve both the opening context and the closing ask when a long answer is trimmed.
	const head = Math.floor(maxChars * 0.45);
	const tail = maxChars - head - 24;
	return `${out.slice(0, head)}\n[…trimmed…]\n${out.slice(-tail)}`;
}
