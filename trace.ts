// Records judge I/O and pipeline decisions, never hidden thought blocks or provider credentials.

import { arr, bool, EpochMs, int, nullable, obj, oneOf, opt, type Static, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AnswerRef, TriageVerdict } from "./contract.ts";
import type { JudgeModels } from "./judge-models.ts";
import { scrubForJudge } from "./scrub.ts";

/** A turn key may be read even when no verdict was produced. */
export const TurnId = str({ min: 1, max: 120 });
/** Durable outcome, including a start that was never followed by a terminal report. */
export const RunState = oneOf("started", "skipped", "failed", "judged", "superseded", "legacy");
/** A run's index entry fits in an agent's list response without returning transcript text. */
export const RunSummary = obj({ turnId: TurnId, at: EpochMs, state: RunState });
/** One run's metadata for the list response. */
export type RunSummary = Static<typeof RunSummary>;

/** Bound the debugging payload and explicitly report whether storage trimmed it. */
const Payload = obj({ text: str({ max: 36_000 }), trimmed: bool() });

/** One model call's redacted visible output and exact request apart from redactions/size limits. */
const JudgeCall = obj({
	model: str({ max: 120 }),
	request: Payload,
	output: opt(Payload),
	error: opt(str({ max: 1000 })),
	ms: int({ min: 0 }),
});

/** The recorded calls and explicit branch triggers, independent of the final scores. */
export const RunTrace = obj({
	turnId: TurnId,
	at: EpochMs,
	state: RunState,
	pipeline: opt(str({ max: 80 })),
	conversation: opt(ConversationKey),
	answer: opt(AnswerRef),
	detail: opt(str({ max: 1000 })),
	endedAt: opt(EpochMs),
	calls: arr(JudgeCall, { max: 3 }),
	conflicts: opt(arr(str({ max: 150 }), { max: 12 })),
	verdict: opt(TriageVerdict),
});
/** Store the original result, not a reconstruction from the current card. */
export type RunTrace = Static<typeof RunTrace>;

/** An archived run and independently recorded review; the original is never overwritten by a review. */
export const ReadRun = obj({ trace: RunTrace, reviewed: nullable(TriageVerdict) });

/** Redact visible diagnostic text with the same credential scrubber used for model inputs. */
export function traceText(value: unknown, max = 1000): string {
	return scrubForJudge(value instanceof Error ? value.message : String(value), max);
}

/** Mark size truncation separately; redaction alone is not truncation. */
function payload(text: string): Static<typeof Payload> {
	const clean = scrubForJudge(text, Infinity);
	return { text: clean.length > 36_000 ? scrubForJudge(clean, 36_000) : clean, trimmed: clean.length > 36_000 };
}

/** Redact each string before JSON escaping can obscure multiline credentials. */
function visibleJson(data: unknown): string {
	return JSON.stringify(data, (_key, value: unknown) =>
		typeof value === "string" ? traceText(value, Infinity) : value,
	);
}

/** Wrap calls at the judge boundary so malformed output and throws are visible too. */
export function observeJudges(models: JudgeModels, calls: RunTrace["calls"], onProgress?: () => void): JudgeModels {
	const call = async <T>(
		model: string,
		request: unknown,
		run: () => Promise<T>,
		visible: (result: T) => string,
	): Promise<T> => {
		const at = Date.now();
		const row: RunTrace["calls"][number] = { model, request: payload(visibleJson(request)), ms: 0 };
		// Parallel calls keep their invocation order even when the second one finishes first.
		calls.push(row);
		onProgress?.();
		try {
			const result = await run();
			row.output = payload(visible(result));
			return result;
		} catch (error) {
			row.error = traceText(error);
			throw error;
		} finally {
			row.ms = Math.max(0, Date.now() - at);
			onProgress?.();
		}
	};
	return {
		classify: (model, context) =>
			call(
				model,
				context,
				() => models.classify(model, context),
				(result) =>
					visibleJson({
						provider: result.provider,
						model: result.model,
						stop: result.stopReason,
						error: result.errorMessage,
						answers: result.answers,
						usage: result.usage,
					}),
			),
		complete: (model, context, options) =>
			call(
				model,
				{ context, reasoning: options?.reasoning, maxTokens: options?.maxTokens },
				() => models.complete(model, context, options),
				(result) =>
					visibleJson({
						provider: result.provider,
						model: result.model,
						stop: result.stopReason,
						error: result.errorMessage,
						usage: result.usage,
						text: result.content.filter((part) => part.type === "text").map((part) => part.text),
					}),
			),
	};
}
