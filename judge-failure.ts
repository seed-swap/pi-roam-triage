// Says in plain words why a judge gave no usable scores. Each text leads with the cause, so a clipped one still tells it.

import { JUDGE_MS } from "./judge-models.ts";
import { scrubForJudge } from "./scrub.ts";

/** Longest failure text a verdict keeps; the archive's trace holds the full provider message. */
const FAILURE_MAX = 350;

/** What the HTTP statuses a provider answers with mean for a judge; other statuses get a general cause. */
const HTTP_CAUSES: Readonly<Record<number, string>> = {
	400: "Provider rejected the request",
	401: "Provider refused the credentials",
	402: "Provider account is out of credit",
	403: "Provider denied access",
	404: "Provider doesn't know the model or address",
	413: "Request is too large for the provider",
	429: "Rate or usage limit reached",
};

/** The parts of a model's result that tell how its request ended. */
type Ending = { readonly stopReason?: string; readonly errorMessage?: string | undefined };

/** Why a request failed, from the result a provider adapter answered with. */
export function requestFailure({ stopReason, errorMessage }: Ending): string {
	// Nothing but the judge deadline aborts a judge's request.
	if (stopReason === "aborted") return timedOut();
	return describe(errorMessage ?? "");
}

/** Why a call threw: its model could not be found or loaded, or the deadline passed meanwhile. */
export function thrownFailure(error: unknown): string {
	if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) return timedOut();
	return describe(error instanceof Error ? error.message : String(error));
}

/** Why a chat judge's finished reply has no usable scores; `missing` names the labels without a valid one. */
export function replyFailure(
	reply: Ending & { readonly usage?: { readonly output?: number; readonly reasoning?: number | undefined } },
	{ text, isJson, missing }: { readonly text: string; readonly isJson: boolean; readonly missing: readonly string[] },
): string {
	// A cut-off reply is also empty or broken JSON, so name the cut first: it is the cause.
	if (reply.stopReason === "length") {
		const { output, reasoning } = reply.usage ?? {};
		// Pi counts 0 when the provider reported no usage.
		const spent = output ? ` after ${output} tokens` : "";
		const thinking = reasoning ? `, ${reasoning} of them thinking` : "";
		return `Hit the token limit${spent}${thinking}`;
	}
	if (text.trim() === "") return "Reply was empty";
	if (!isJson) return "Reply was not valid JSON";
	return `Reply has no valid score for: ${missing.join(", ")}`;
}

function timedOut(): string {
	return `Timed out after ${JUDGE_MS / 1000} s`;
}

/** Leads with the meaning of the HTTP status `message` opens with, if any, and keeps the provider's own words. */
function describe(message: string): string {
	// Chat models put the status first ("429: …"); Jev's adapter names itself before it ("System One API error (429): …").
	const http = /^(?:[\w ]+ error \()?([45]\d\d)\b[):\s]*([\s\S]*)$/.exec(message.trim());
	const status = http === null ? undefined : Number(http[1]);
	const cause =
		status === undefined
			? "Request failed"
			: `${HTTP_CAUSES[status] ?? (status >= 500 ? "Provider is unavailable" : "Provider answered with an error")} (${status})`;
	const detail = providerWords(http?.[2] ?? message);
	return scrubForJudge(detail === "" ? cause : `${cause}: ${detail}`, FAILURE_MAX);
}

/** The human-readable message inside a JSON error body, or `body` itself when it holds none. */
function providerWords(body: string): string {
	try {
		const parsed = JSON.parse(body);
		const words = parsed?.error?.message ?? parsed?.message;
		return typeof words === "string" ? words : body;
	} catch {
		return body.trim();
	}
}
