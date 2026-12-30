// Runs the alpha multi-label 3-model turn-triage pipeline on a shared `-1.00 .. +1.00` confidence scale:
// -1.00 = definitely no, -0.50 = leans no, 0.00 = max uncertainty (cannot tell), +0.50 = leans yes, +1.00 = definitely yes.
//
// 1. Jev 1.16 (calibrated independent Nouls mapped `2p - 1` into `[-1, +1]`) + DeepSeek V4.1 Flash run side by side.
// 2. When every actionable label agrees outside the `(-0.40, +0.40)` uncertainty deadband, the multi-label verdict stands.
// 3. When they disagree on any label, or either lands in the uncertainty deadband / fails, GLM-5.3 settles using the
//    same context plus both full score vectors.
// 4. If GLM still leaves any label uncertain or says `unknown`, the turn escalates to human eyes and approval.

import type { EpochMs, JsonObject } from "@earendil-works/pi-roam/v1";
import type { ClassifierContext } from "@earendil-works/pi-roam/v1/worker";
import {
	type DeepSeekVerdict,
	type GlmPick,
	type GlmVerdict,
	isNeedsJan,
	type JevVerdict,
	type LabelKey,
	type LabelScores,
	SURE_THRESHOLD,
	type TriageVerdict,
	type TurnStatus,
} from "./contract.ts";
import { replyFailure, requestFailure, thrownFailure } from "./judge-failure.ts";
import type { JudgeModels } from "./judge-models.ts";
import { scrubForJudge } from "./scrub.ts";

/** How verdicts name the provider of all three judges. */
const JUDGE_PROVIDER = "opencode-go";
/** Latest Jev decision model id. */
export const JEV_MODEL_ID = "jev-1.16";
/** Side-by-side chat judge model id. */
export const DEEPSEEK_MODEL_ID = "deepseek-v4.1-flash";
/** Disagreement tiebreaker model id. */
export const GLM_MODEL_ID = "glm-5.3";

/** Output room for a chat judge. Its thinking counts too, and an answer needs only about 150 tokens. */
const CHAT_MAX_TOKENS = 8_000;

/** Above this Noul probability on `cannot_tell`, Jev explicitly signals insufficient context. */
const JEV_UNSURE_CEILING = 0.7;

/** The six non-done labels evaluated independently so one turn can carry multiple labels at once. */
const SIGNAL_LABELS: readonly Exclude<LabelKey, "done">[] = [
	"blocked",
	"action",
	"question",
	"confirmation",
	"unfinished",
	"waiting",
];

const VALID_PICKS: ReadonlySet<string> = new Set<GlmPick>(["jev", "deepseek", "other", "unknown"]);

/**
 * Independent atomic Jev 1.16 Nouls (benchmarked ahead of 5-level Score on Brier, F1, and deadband calibration on
 * 100 real Pi Roam turns). Each Noul probability `p` maps to `2p - 1` on the shared `-1.00 .. +1.00` scale.
 */
const JEV_QUESTIONS: ClassifierContext["questions"] = {
	asks_manual_step: {
		type: "bool",
		instructions: "Does `final_answer` ask the user to perform a concrete manual step themselves?",
		criteria: {
			true: "Directs or asks the user to run a command, log in, click or test something, close tabs, or revoke/change a setting",
			false: "The assistant did the work itself, or only mentions passive info or optional tips for later",
		},
	},
	asks_approval: {
		type: "bool",
		instructions:
			"Does `final_answer` propose a concrete next step the assistant would take, and wait for the user's yes or go-ahead?",
		criteria: {
			true: "Ends by suggesting something specific it could do next, such as 'Want me to install it?' or 'Shall I merge?', so a plain yes is enough to start",
			false: "Nothing specific is proposed: only banter, a generic closer ('let me know if you need more'), or a question a plain yes cannot answer",
		},
	},
	asks_task_question: {
		type: "bool",
		instructions:
			"Does `final_answer` ask the user for information or a choice that a plain yes or go-ahead would not answer?",
		criteria: {
			true: "Asks for missing information, a preference, or a pick between two or more options that guides or unblocks the work",
			false: "Only seeks a go-ahead for one proposed step, or contains only casual banter, a greeting ('what can I help with?'), or a generic polite closer",
		},
	},
	is_blocked: {
		type: "bool",
		instructions: "Does `final_answer` report that the assistant is blocked from finishing the task?",
		criteria: {
			true: "States that work could not finish because of a failing tool, missing login/access, or unresolved external error",
			false: "The task succeeded, answered the user, or is merely waiting for a user decision or still in progress",
		},
	},
	is_waiting_external: {
		type: "bool",
		instructions:
			"Does `final_answer` state that the assistant is paused waiting on a running background job, subagent, or timer?",
		criteria: {
			true: "Explicitly says a subagent, background task, build, or timer is still pending",
			false: "No pending background job or subagent is being waited on",
		},
	},
	is_unfinished_progress: {
		type: "bool",
		instructions:
			"Is `final_answer` an incomplete mid-work update that stopped before delivering the finished result?",
		criteria: {
			true: "Narrates what the assistant is about to do next, diagnoses mid-debug without finishing, or cuts off before the outcome",
			false: "Delivers a complete answer, finished result, or a deliberate handoff asking the user for input or action",
		},
	},
	is_complete: {
		type: "bool",
		instructions:
			"Did the assistant complete its own side of the requested turn (even if a follow-up action or choice remains for the user)?",
		criteria: {
			true: "The assistant delivered its answer, analysis, or completed work for this turn",
			false: "The assistant was blocked, waiting mid-task, or stopped partway without finishing",
		},
	},
	cannot_tell: {
		type: "bool",
		instructions: "Is there too little context or too much ambiguity in `final_answer` to judge it reliably?",
		criteria: {
			true: "Context is missing, cryptic, or genuinely ambiguous so scoring it would be a guess",
			false: "The text gives enough clear signal to score reliably",
		},
	},
};

/** How both chat judges score. It must keep 0 for real doubt: a judge writing 0 for an absent label sends the turn to review. */
const SHARED_SCALE_RUBRIC = `Score EVERY label independently from -1.00 to +1.00. A single response can have MULTIPLE positive labels, e.g. both action and question.
A score says how sure you are that the label applies. The sign is your decision, the distance from 0 is your certainty:
  -1.00 = Definitely no. The response gives no sign of the label, or clearly rules it out.
  -0.50 = Leans no. There is a weak or optional hint of it, but it probably does not apply.
   0.00 = Cannot tell. The response holds real evidence both for and against, or is too fragmentary to judge.
  +0.50 = Leans yes. It likely applies, though soft or implicit.
  +1.00 = Definitely yes. It clearly and explicitly applies.
0 does not mean "absent", "none" or "not applicable": a label that is simply absent is a definite no and scores -1.00.

Label definitions:
- action: Jan must perform a concrete manual step themselves (run sudo/command, log in, click/test on device, revoke key, close tabs). Passive info or optional tips are negative.
- question: Waits for Jan to supply information, state a preference, or pick between two or more options, so a plain "yes" would not answer it. Asking only for a go-ahead is confirmation, not question. Casual banter, friendly greetings ("what can I help with?"), and generic closers ("let me know if you need more") are negative.
- confirmation: Proposes one concrete next step the assistant would take itself and waits for Jan to say the word ("Want me to install it?", "Shall I merge?"); a plain "yes" is enough. Positive also when the finished work ends in such a suggestion. Generic closers and offers naming no specific step are negative.
- blocked: Assistant is stuck due to an error, missing credential/access, or external failure preventing completion.
- waiting: Assistant is paused waiting on a running background job, subagent, timer, or external process rather than Jan.
- unfinished: Incomplete mid-work progress note or self-directed narration that stopped before delivering the result.
- done: Assistant completed its own side of the requested turn (can be positive alongside action/question/confirmation when the assistant finished its part and handed off a step).

This is a quick classification, so do not overthink it: decide each label once from what the response plainly says, then answer without re-checking.`;

const DEEPSEEK_SYSTEM = `You score an AI assistant's end-of-turn final answer to its human user (Jan) across all labels.
${SHARED_SCALE_RUBRIC}

Reply ONLY with one compact JSON object (no markdown fences, no prose):
{"scores":{"action":num,"question":num,"confirmation":num,"blocked":num,"waiting":num,"unfinished":num,"done":num},"reason":"<=14 words summarizing the ask/blocker/ambiguity, or empty if purely done"}`;

const GLM_TIEBREAKER_SYSTEM = `You settle disagreements or uncertainty between two judges (Jev 1.16 and DeepSeek V4.1 Flash) scoring an AI assistant's end-of-turn final answer to its human user (Jan).
You receive the exact same user/assistant context plus both judges' full -1.00..+1.00 score vectors and which labels conflicted or were uncertain.
Evaluate the text independently. If a label genuinely cannot be judged reliably from the context provided, score it near 0.00 and set "picked": "unknown" so a human reviews it.
${SHARED_SCALE_RUBRIC}

Reply ONLY with one compact JSON object (no markdown fences, no prose):
{"scores":{"action":num,"question":num,"confirmation":num,"blocked":num,"waiting":num,"unfinished":num,"done":num},"picked":"jev|deepseek|other|unknown","reason":"<=18 words explaining the ask, blocker, or why it needs human eyes"}`;

/** Input for one turn evaluation. */
export type JudgeInput = {
	readonly session: string;
	readonly turnId: string;
	readonly userMessage?: string;
	readonly finalAnswer: string;
	readonly now?: () => number;
};

/** Evaluates one finished turn through Jev + DeepSeek side-by-side on `-1..+1`, with GLM-5.3 tiebreaking and human escalation. */
export async function judgeTurn(
	models: JudgeModels,
	input: JudgeInput,
	onConflicts?: (conflicts: string[]) => void,
): Promise<TriageVerdict> {
	const now = input.now ?? Date.now;
	const cleanAnswer = scrubForJudge(input.finalAnswer.trim(), 8_000);
	const cleanUser = input.userMessage ? scrubForJudge(input.userMessage.trim(), 600) : undefined;
	const preview = compactPreview(cleanAnswer, 260);
	const sessionKey = `janbam-triage-${input.session}`;

	// Run both alpha judges in parallel on the exact same scrubbed context.
	const [jev, deepseek] = await Promise.all([
		runJev(models, cleanUser, cleanAnswer, now),
		runDeepSeek(models, sessionKey, cleanUser, cleanAnswer, now),
	]);

	const conflicts = findConflicts(jev, deepseek);
	onConflicts?.(conflicts);

	if (conflicts.length === 0 && jev.scores !== undefined && deepseek.scores !== undefined) {
		const merged = averageScores(jev.scores, deepseek.scores);
		const { labels, primary } = summarizeScores(merged);
		const needsJan = labels.some((l) => isNeedsJan(l, false));
		const reason = primary === "done" ? "" : deepseek.reason;
		return {
			turnId: input.turnId,
			judgedAt: now() as EpochMs,
			status: primary,
			labels,
			uncertainLabels: [],
			scores: merged,
			resolution: "agreed",
			needsJan,
			needsHuman: false,
			reason,
			preview,
			jev,
			deepseek,
			glm: null,
			human: null,
			totalCostUsd: jev.costUsd + deepseek.costUsd,
		};
	}

	// Any label conflict, uncertainty deadband hit, `cannot_tell`, or single-judge error escalates to GLM-5.3.
	const glm = await runGlmTiebreaker(models, sessionKey, cleanUser, cleanAnswer, jev, deepseek, conflicts, now);
	const totalCostUsd = jev.costUsd + deepseek.costUsd + glm.costUsd;

	if (glm.error === undefined && glm.scores !== undefined && glm.picked !== "unknown") {
		const { labels, primary, uncertain } = summarizeScores(glm.scores);
		if (uncertain.length === 0) {
			const needsJan = labels.some((l) => isNeedsJan(l, false));
			const reason = primary === "done" ? "" : glm.reason || deepseek.reason;
			return {
				turnId: input.turnId,
				judgedAt: now() as EpochMs,
				status: primary,
				labels,
				uncertainLabels: [],
				scores: glm.scores,
				resolution: "tiebroken",
				needsJan,
				needsHuman: false,
				reason,
				preview,
				jev,
				deepseek,
				glm,
				human: null,
				totalCostUsd,
			};
		}

		// GLM left one or more labels inside the uncertainty deadband: escalate to human eyes with GLM's scores intact.
		return {
			turnId: input.turnId,
			judgedAt: now() as EpochMs,
			status: "unknown",
			labels: labels.length > 0 && labels[0] !== "done" ? labels : ["unknown"],
			uncertainLabels: uncertain,
			scores: glm.scores,
			resolution: "human",
			needsJan: true,
			needsHuman: true,
			reason: glm.reason || deepseek.reason || `Uncertain on: ${uncertain.join(", ")}`,
			preview,
			jev,
			deepseek,
			glm,
			human: null,
			totalCostUsd,
		};
	}

	// GLM explicitly chose `unknown` or failed: escalate cleanly to human eyes and approval.
	const fallbackScores = glm.scores ?? deepseek.scores ?? jev.scores;
	const uncertain = fallbackScores ? summarizeScores(fallbackScores).uncertain : [...SIGNAL_LABELS];
	return {
		turnId: input.turnId,
		judgedAt: now() as EpochMs,
		status: "unknown",
		labels: ["unknown"],
		uncertainLabels: uncertain.length > 0 ? uncertain : [...SIGNAL_LABELS],
		scores: fallbackScores,
		resolution: "human",
		needsJan: true,
		needsHuman: true,
		reason: glm.reason || deepseek.reason || "Judges disagreed or were unsure — needs human eyes",
		preview,
		jev,
		deepseek,
		glm,
		human: null,
		totalCostUsd,
	};
}

/** Converts a Noul probability `p ∈ [0, 1]` to a signed score `2p - 1 ∈ [-1.00, +1.00]`. */
export function noulToSigned(probability: number): number {
	return round2(clamp(2 * probability - 1, -1, 1));
}

/** Classifies one signed score in `[-1, +1]` into `yes`, `no`, or `unsure` around `0.00`. */
export function triState(score: number): "yes" | "no" | "unsure" {
	if (score >= SURE_THRESHOLD) return "yes";
	if (score <= -SURE_THRESHOLD) return "no";
	return "unsure";
}

/** Extracts active multi-labels, uncertain labels, and the highest-priority primary status from signed scores. */
export function summarizeScores(scores: LabelScores): {
	readonly labels: TurnStatus[];
	readonly uncertain: LabelKey[];
	readonly primary: TurnStatus;
} {
	const active: TurnStatus[] = [];
	const uncertain: LabelKey[] = [];

	for (const key of SIGNAL_LABELS) {
		const state = triState(scores[key]);
		if (state === "yes") active.push(key);
		else if (state === "unsure") uncertain.push(key);
	}

	if (active.length > 0) {
		return { labels: active, uncertain, primary: active[0]! };
	}
	if (uncertain.length > 0) {
		return { labels: ["unknown"], uncertain, primary: "unknown" };
	}
	return { labels: ["done"], uncertain: [], primary: "done" };
}

/** Lists every label where Jev and DeepSeek disagree, land in the uncertainty deadband, or errored. */
function findConflicts(jev: JevVerdict, deepseek: DeepSeekVerdict): string[] {
	const reasons: string[] = [];
	if (jev.error !== undefined || jev.scores === undefined) reasons.push("jev_error");
	if (deepseek.error !== undefined || deepseek.scores === undefined) reasons.push("deepseek_error");
	if ((jev.cannotTell ?? 0) >= JEV_UNSURE_CEILING) reasons.push("jev_cannot_tell");
	if (jev.scores === undefined || deepseek.scores === undefined) return reasons;

	for (const key of SIGNAL_LABELS) {
		const jState = triState(jev.scores[key]);
		const dState = triState(deepseek.scores[key]);
		if (jState === "unsure" || dState === "unsure" || jState !== dState) {
			reasons.push(`${key}(jev=${formatSigned(jev.scores[key])},ds=${formatSigned(deepseek.scores[key])})`);
		}
	}
	return reasons;
}

/** Runs Jev 1.16 via `models.classify` using calibrated independent Nouls mapped into `[-1.00, +1.00]`. */
async function runJev(
	models: JudgeModels,
	userMessage: string | undefined,
	finalAnswer: string,
	now: () => number,
): Promise<JevVerdict> {
	const label = `${JUDGE_PROVIDER}/${JEV_MODEL_ID}`;

	const state: JsonObject = userMessage
		? { last_user_message: userMessage, final_answer: finalAnswer }
		: { final_answer: finalAnswer };
	const t0 = now();
	try {
		const res = await models.classify(JEV_MODEL_ID, { state, questions: JEV_QUESTIONS });
		const ms = Math.max(0, Math.round(now() - t0));
		const costUsd = res.usage?.cost?.total ?? 0;
		if (res.stopReason === "error" || res.stopReason === "aborted" || !res.answers) {
			return {
				model: label,
				status: "unknown",
				ms,
				costUsd,
				error: requestFailure(res),
			};
		}

		const asksManualStep = boolProb(res.answers.asks_manual_step);
		const asksApproval = boolProb(res.answers.asks_approval);
		const asksTaskQuestion = boolProb(res.answers.asks_task_question);
		const isBlocked = boolProb(res.answers.is_blocked);
		const isWaiting = boolProb(res.answers.is_waiting_external);
		const isUnfinished = boolProb(res.answers.is_unfinished_progress);
		const isComplete = boolProb(res.answers.is_complete);
		const cannotTell = boolProb(res.answers.cannot_tell);

		const scores: LabelScores = {
			action: noulToSigned(asksManualStep),
			question: noulToSigned(asksTaskQuestion),
			confirmation: noulToSigned(asksApproval),
			blocked: noulToSigned(isBlocked),
			waiting: noulToSigned(isWaiting),
			unfinished: noulToSigned(isUnfinished),
			done: noulToSigned(isComplete),
		};

		const { primary, uncertain } = summarizeScores(scores);
		const effective: TurnStatus = cannotTell >= JEV_UNSURE_CEILING || uncertain.length > 0 ? "unknown" : primary;

		return {
			model: label,
			status: effective,
			rawChoice: primary,
			cannotTell: round3(cannotTell),
			asksManualStep: round3(asksManualStep),
			asksApproval: round3(asksApproval),
			asksTaskQuestion: round3(asksTaskQuestion),
			isBlocked: round3(isBlocked),
			scores,
			ms,
			costUsd,
		};
	} catch (error) {
		return {
			model: label,
			status: "unknown",
			ms: Math.max(0, Math.round(now() - t0)),
			costUsd: 0,
			error: thrownFailure(error),
		};
	}
}

/** What a chat judge answered: its scores and reply object, or why there are none. */
type ChatReply = { readonly ms: number; readonly costUsd: number } & (
	| { readonly scores: LabelScores; readonly reply: Record<string, unknown>; readonly error?: undefined }
	| { readonly error: string }
);

/** Asks one chat judge for its JSON scores. Never throws: a failed judge must not take the other's verdict with it. */
async function askChatJudge(
	models: JudgeModels,
	id: string,
	systemPrompt: string,
	prompt: string,
	sessionId: string,
	now: () => number,
): Promise<ChatReply> {
	const t0 = now();
	const elapsed = () => Math.max(0, Math.round(now() - t0));
	try {
		const res = await models.complete(
			id,
			{ systemPrompt, messages: [{ role: "user", content: prompt, timestamp: now() }] },
			// The least thinking GLM-5.3 offers. DeepSeek could go without, but then scores worse and leaves labels out.
			{ sessionId, reasoning: "low", maxTokens: CHAT_MAX_TOKENS },
		);
		const spent = { ms: elapsed(), costUsd: res.usage?.cost?.total ?? 0 };
		if (res.stopReason === "error" || res.stopReason === "aborted") return { ...spent, error: requestFailure(res) };

		// Complete scores count however the reply ended; only without them does the ending explain the failure.
		const text = textOf(res.content);
		const reply = parseJsonObject(text);
		const { scores, missing } = parseScores(reply?.scores);
		if (reply === null || scores === undefined) {
			return { ...spent, error: replyFailure(res, { text, isJson: reply !== null, missing }) };
		}
		return { ...spent, scores, reply };
	} catch (error) {
		return { ms: elapsed(), costUsd: 0, error: thrownFailure(error) };
	}
}

/** Runs DeepSeek V4.1 Flash side by side via `models.complete` on the shared `-1..+1` anchor scale. */
async function runDeepSeek(
	models: JudgeModels,
	sessionId: string,
	userMessage: string | undefined,
	finalAnswer: string,
	now: () => number,
): Promise<DeepSeekVerdict> {
	const model = `${JUDGE_PROVIDER}/${DEEPSEEK_MODEL_ID}`;

	const { ms, costUsd, ...answer } = await askChatJudge(
		models,
		DEEPSEEK_MODEL_ID,
		DEEPSEEK_SYSTEM,
		judgedText(userMessage, finalAnswer),
		sessionId,
		now,
	);
	if (answer.error !== undefined) {
		return { model, status: "unknown", reason: "", ms, costUsd, error: answer.error };
	}

	const { scores, reply } = answer;
	const { primary, uncertain } = summarizeScores(scores);
	return {
		model,
		status: uncertain.length > 0 ? "unknown" : primary,
		needsAction: scores.action >= SURE_THRESHOLD,
		needsDecision: scores.question >= SURE_THRESHOLD || scores.confirmation >= SURE_THRESHOLD,
		isComplete: scores.done >= SURE_THRESHOLD,
		scores,
		reason: reasonOf(reply),
		ms,
		costUsd,
	};
}

/** Runs GLM-5.3 when Jev and DeepSeek disagree or either lands in the uncertainty deadband. */
async function runGlmTiebreaker(
	models: JudgeModels,
	sessionId: string,
	userMessage: string | undefined,
	finalAnswer: string,
	jev: JevVerdict,
	deepseek: DeepSeekVerdict,
	conflicts: readonly string[],
	now: () => number,
): Promise<GlmVerdict> {
	const model = `${JUDGE_PROVIDER}/${GLM_MODEL_ID}`;

	const judgesPart = JSON.stringify({ conflicts, jev, deepseek }, null, 2);
	const { ms, costUsd, ...answer } = await askChatJudge(
		models,
		GLM_MODEL_ID,
		GLM_TIEBREAKER_SYSTEM,
		`${judgedText(userMessage, finalAnswer)}\n\njudge_responses:\n${judgesPart}`,
		sessionId,
		now,
	);
	if (answer.error !== undefined) {
		return { model, status: "unknown", picked: "unknown", reason: "", ms, costUsd, error: answer.error };
	}

	const { scores, reply } = answer;
	const { primary, uncertain } = summarizeScores(scores);
	const rawPick =
		typeof reply.picked === "string" && VALID_PICKS.has(reply.picked) ? (reply.picked as GlmPick) : undefined;
	const effective: TurnStatus = rawPick === "unknown" || uncertain.length > 0 ? "unknown" : primary;
	const picked: GlmPick =
		effective === "unknown"
			? "unknown"
			: (rawPick ?? (effective === jev.status ? "jev" : effective === deepseek.status ? "deepseek" : "other"));

	return { model, status: effective, picked, scores, reason: reasonOf(reply), ms, costUsd };
}

/** The turn as both chat judges read it. */
function judgedText(userMessage: string | undefined, finalAnswer: string): string {
	return userMessage
		? `last_user_message:\n${userMessage}\n\nfinal_answer:\n${finalAnswer}`
		: `final_answer:\n${finalAnswer}`;
}

/** A chat judge's one-line reason, or nothing when it gave none. */
function reasonOf(reply: Record<string, unknown>): string {
	return typeof reply.reason === "string" ? scrubForJudge(reply.reason.trim(), 220) : "";
}

/** Reads a complete score vector; otherwise names the labels that lack a finite number. */
function parseScores(raw: unknown): { readonly scores?: LabelScores; readonly missing: readonly LabelKey[] } {
	const given = (raw !== null && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const keys: readonly LabelKey[] = ["action", "question", "confirmation", "blocked", "waiting", "unfinished", "done"];
	const out: Record<string, number> = {};
	const missing: LabelKey[] = [];
	for (const k of keys) {
		const v = given[k];
		if (typeof v === "number" && Number.isFinite(v)) out[k] = round2(clamp(v, -1, 1));
		else missing.push(k);
	}
	return missing.length === 0 ? { scores: out as LabelScores, missing } : { missing };
}

function averageScores(a: LabelScores, b: LabelScores): LabelScores {
	return {
		action: round2((a.action + b.action) / 2),
		question: round2((a.question + b.question) / 2),
		confirmation: round2((a.confirmation + b.confirmation) / 2),
		blocked: round2((a.blocked + b.blocked) / 2),
		waiting: round2((a.waiting + b.waiting) / 2),
		unfinished: round2((a.unfinished + b.unfinished) / 2),
		done: round2((a.done + b.done) / 2),
	};
}

function formatSigned(n: number): string {
	const s = n.toFixed(2);
	return n >= 0 ? `+${s}` : s;
}

function clamp(v: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, v));
}

function boolProb(ans: { readonly type: string; readonly probability?: number } | undefined): number {
	return ans?.type === "bool" && typeof ans.probability === "number" ? ans.probability : 0;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

function round3(value: number): number {
	return Math.round(value * 1000) / 1000;
}

function textOf(content: readonly { readonly type: string; readonly text?: string }[] | undefined): string {
	if (!content) return "";
	return content
		.filter((part) => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text ?? "")
		.join("\n");
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
	const cleaned = raw
		.trim()
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
	const tryParse = (s: string): Record<string, unknown> | null => {
		try {
			const val: unknown = JSON.parse(s);
			return val !== null && typeof val === "object" && !Array.isArray(val)
				? (val as Record<string, unknown>)
				: null;
		} catch {
			return null;
		}
	};
	const direct = tryParse(cleaned);
	if (direct !== null) return direct;
	const match = cleaned.match(/\{[\s\S]*\}/);
	return match ? tryParse(match[0]) : null;
}

/** Keeps both the opening context and the closing ask in a scrubbed, one-line card preview. */
function compactPreview(text: string, max: number): string {
	const singleLine = text.replace(/\s+/g, " ").trim();
	if (singleLine.length <= max) return singleLine;

	// Cut the middle, leaving slightly more room for the closing question or ask.
	const head = Math.floor((max - 1) * 0.45);
	const tail = max - 1 - head;
	return `${singleLine.slice(0, head).replace(/[\uD800-\uDBFF]$/u, "")}…${singleLine.slice(-tail).replace(/^[\uDC00-\uDFFF]/u, "")}`;
}
