// Shared schemas and remote contracts for `janbam.triage`: worker verdict reports, server overview, and owner approval.

import {
	arr,
	bool,
	EpochMs,
	int,
	method,
	nullable,
	num,
	obj,
	oneOf,
	opt,
	Server,
	SessionId,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { HistoryEntryId } from "@earendil-works/pi-roam/v1/search";
import { triagePlugin } from "./plugin.ts";

export { messages } from "./messages.ts";

/**
 * What a finished turn wants from the human, plus an explicit `unknown` escape hatch when context is too thin or
 * ambiguous for a reliable prediction.
 */
export const TurnStatus = oneOf(
	"done",
	"question",
	"confirmation",
	"action",
	"blocked",
	"waiting",
	"unfinished",
	"unknown",
);
/** What a finished turn wants from the human (see `TurnStatus`). */
export type TurnStatus = Static<typeof TurnStatus>;

/** A concrete label chosen when a human approves or overrides a turn verdict. */
export const ResolvedStatus = oneOf("done", "question", "confirmation", "action", "blocked", "waiting", "unfinished");

/** How the final verdict was reached: side-by-side agreement, GLM tie-break, escalated to human, or human-approved. */
export const Resolution = oneOf("agreed", "tiebroken", "human", "approved");
/** How the final verdict was reached (see `Resolution`). */
export type Resolution = Static<typeof Resolution>;

/** Which side the GLM tiebreaker chose when settling a disagreement. */
export const GlmPick = oneOf("jev", "deepseek", "other", "unknown");
/** Which side the GLM tiebreaker chose (see `GlmPick`). */
export type GlmPick = Static<typeof GlmPick>;

/** Individual scored dimensions on the shared `-1.00 .. +1.00` scale (`0.00` = max uncertainty). */
export const LabelKey = oneOf("action", "question", "confirmation", "blocked", "waiting", "unfinished", "done");
/** One scored label dimension (see `LabelKey`). */
export type LabelKey = Static<typeof LabelKey>;

/** Signed confidence scores in `[-1.00, +1.00]` across all labels (`-1` certain no, `0` max uncertainty, `+1` certain yes). */
export const LabelScores = obj({
	action: num(),
	question: num(),
	confirmation: num(),
	blocked: num(),
	waiting: num(),
	unfinished: num(),
	done: num(),
});
/** Signed per-label confidence vector (see `LabelScores`). */
export type LabelScores = Static<typeof LabelScores>;

/** Shared deadband half-width: +0.40 and above is yes, -0.40 and below is no. */
export const SURE_THRESHOLD = 0.4;

/** A human score on the same scale as the judges. */
const ReviewScore = num({ min: -1, max: 1 });

/** Sparse human scores. Omission is unassessed; 0 is an explicit assessment. */
export const HumanScores = obj({
	action: opt(ReviewScore),
	question: opt(ReviewScore),
	confirmation: opt(ReviewScore),
	blocked: opt(ReviewScore),
	waiting: opt(ReviewScore),
	unfinished: opt(ReviewScore),
	done: opt(ReviewScore),
});
/** The labels the reviewer actually assessed. */
export type HumanScores = Static<typeof HumanScores>;

/** Jev 1.16's side of the alpha evaluation. */
export const JevVerdict = obj({
	model: str({ max: 120 }),
	status: TurnStatus,
	rawChoice: opt(TurnStatus),
	confidence: opt(num()),
	cannotTell: opt(num()),
	asksManualStep: opt(num()),
	asksApproval: opt(num()),
	asksTaskQuestion: opt(num()),
	isBlocked: opt(num()),
	scores: opt(LabelScores),
	ms: int(),
	costUsd: num(),
	error: opt(str({ max: 400 })),
});
/** Jev 1.16's verdict (see `JevVerdict`). */
export type JevVerdict = Static<typeof JevVerdict>;

/** DeepSeek V4.1 Flash's side of the alpha evaluation. */
export const DeepSeekVerdict = obj({
	model: str({ max: 120 }),
	status: TurnStatus,
	needsAction: opt(bool()),
	needsDecision: opt(bool()),
	isComplete: opt(bool()),
	scores: opt(LabelScores),
	reason: str({ max: 240 }),
	ms: int(),
	costUsd: num(),
	error: opt(str({ max: 400 })),
});
/** DeepSeek V4.1 Flash's verdict (see `DeepSeekVerdict`). */
export type DeepSeekVerdict = Static<typeof DeepSeekVerdict>;

/** GLM-5.3's tiebreaker verdict, present only when Jev and DeepSeek disagreed or were unsure. */
export const GlmVerdict = obj({
	model: str({ max: 120 }),
	status: TurnStatus,
	picked: GlmPick,
	scores: opt(LabelScores),
	reason: str({ max: 240 }),
	ms: int(),
	costUsd: num(),
	error: opt(str({ max: 400 })),
});
/** GLM-5.3's tiebreaker verdict (see `GlmVerdict`). */
export type GlmVerdict = Static<typeof GlmVerdict>;

/** Human approval or override recorded for an escalated or reviewed turn. */
const HumanReviewV2 = obj({
	status: ResolvedStatus,
	reviewedAt: EpochMs,
});
/** Completed review, preserving the original judge scores separately from the human's sparse input. */
const HumanReview = obj({ status: TurnStatus, reviewedAt: EpochMs, scores: opt(HumanScores) });

/** The exact committed assistant reply, addressing an entry within its conversation. */
export const AnswerRef = obj({ conversation: ConversationKey, entry: HistoryEntryId });
/** The exact committed assistant reply (see `AnswerRef`). */
export type AnswerRef = Static<typeof AnswerRef>;

/** Fields of the released version 2 storage codec. Keep its shape unchanged. */
const verdictV2Fields = {
	/** Unique per judged turn (Durable task id). */
	turnId: str({ max: 120 }),
	judgedAt: EpochMs,
	status: TurnStatus,
	/** All active labels whose final score >= +0.40 (supports multi-label turns like action + question). */
	labels: opt(arr(TurnStatus)),
	/** Labels still inside the uncertainty deadband (-0.40 .. +0.40) after GLM tiebreaking. */
	uncertainLabels: opt(arr(LabelKey)),
	/** Final merged `-1.00 .. +1.00` scores across all labels. */
	scores: opt(LabelScores),
	resolution: Resolution,
	needsJan: bool(),
	needsHuman: bool(),
	/** One-line summary of what the turn asks or blocks on (empty for plain `done`). */
	reason: str({ max: 240 }),
	/** Short preview of the final answer's closing lines for human review context. */
	preview: str({ max: 320 }),
	jev: JevVerdict,
	deepseek: DeepSeekVerdict,
	glm: nullable(GlmVerdict),
	human: nullable(HumanReviewV2),
	totalCostUsd: num(),
};

/** The version 2 storage codec, before verdicts could point to a transcript entry. */
export const TriageVerdictV2 = obj(verdictV2Fields);

/** A judged turn and its provenance. Pre-existing rows have no verified answer reference. */
export const TriageVerdict = obj({
	...verdictV2Fields,
	answer: opt(AnswerRef),
	reviewScores: opt(HumanScores),
	human: nullable(HumanReview),
});
/** One judged turn verdict (see `TriageVerdict`). */
export type TriageVerdict = Static<typeof TriageVerdict>;

/** Live counts for the status bar chip and sheet header. */
export const TriageCounts = obj({
	needsJan: int(),
	needsHuman: int(),
	action: int(),
	question: int(),
	confirmation: int(),
	blocked: int(),
	done: int(),
	other: int(),
	total: int(),
});
/** Live counts (see `TriageCounts`). */
export type TriageCounts = Static<typeof TriageCounts>;

/** Cumulative A/B scorecard across recorded turns in history. */
export const AbStats = obj({
	total: int(),
	agreed: int(),
	tiebroken: int(),
	humanPending: int(),
	humanApproved: int(),
	glmPickedJev: int(),
	glmPickedDeepSeek: int(),
	glmPickedOther: int(),
	glmUnknown: int(),
	humanAgreedWithJev: int(),
	humanAgreedWithDeepSeek: int(),
	totalCostUsd: num(),
});
/** Cumulative A/B scorecard (see `AbStats`). */
export type AbStats = Static<typeof AbStats>;

/** One session row as returned by the overview list. */
export const TriageRow = obj({
	session: SessionId,
	name: str(),
	self: opt(bool()),
	verdict: TriageVerdict,
});
/** One session row (see `TriageRow`). */
export type TriageRow = Static<typeof TriageRow>;

/** Filter for listing triaged sessions. */
export const ListFilter = oneOf("needs_jan", "human", "all");
/** Filter for listing triaged sessions (see `ListFilter`). */
export type ListFilter = Static<typeof ListFilter>;

/** Arguments for `TriageOverview.list`. */
export const ListArgs = obj({ filter: opt(ListFilter) });

/** The list response: live counts, A/B stats, and matching session rows. */
export const TriageList = obj({
	counts: TriageCounts,
	ab: AbStats,
	sessions: arr(TriageRow),
});
/** The list response (see `TriageList`). */
export type TriageList = Static<typeof TriageList>;

/** Session and turn prevent a stale review from touching a newer answer. */
const reviewTarget = { session: SessionId, turnId: str({ max: 120 }) };

/** Dismisses a review after the owner has entered their scores. */
export const FinishReviewArgs = obj(reviewTarget);
/** Identifies the review to finish. */
export type FinishReviewArgs = Static<typeof FinishReviewArgs>;

/** Persists one explicit score without finishing the review. */
export const SetReviewScoreArgs = obj({ ...reviewTarget, label: LabelKey, score: ReviewScore });
/** Identifies the turn, label, and score to persist. */
export type SetReviewScoreArgs = Static<typeof SetReviewScoreArgs>;

/** How long the owner's own words to a request for clarification may be, in UTF-16 units. */
export const CLARIFY_NOTE_MAX = 4_000;

/** Which judged answer the owner wants restated, and what they add in their own words. */
export const ClarifyArgs = obj({
	session: SessionId,
	turnId: str({ max: 120 }),
	note: opt(str({ max: CLARIFY_NOTE_MAX })),
});
/** Which judged answer the owner wants restated (see `ClarifyArgs`). */
export type ClarifyArgs = Static<typeof ClarifyArgs>;

/** Read-only triage overview served on the server without waking any session worker. */
export const TriageOverview = triagePlugin.remote("overview", {
	version: 3,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {
		counts: nullable(TriageCounts),
	},
	methods: {
		list: method(ListArgs, TriageList),
	},
});

/** Owner-only control surface for human-escalated turns: label one, or ask its agent for a clearer answer. */
export const TriageReview = triagePlugin.remote("review", {
	version: 3,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: {
		setScore: method(SetReviewScoreArgs),
		finish: method(FinishReviewArgs),
		clarify: method(ClarifyArgs),
	},
});

/** Whether a verdict asks Jan for attention (action, question, confirmation, blocked, or human escalation). */
export function isNeedsJan(status: TurnStatus, needsHuman: boolean): boolean {
	return (
		needsHuman || status === "action" || status === "question" || status === "confirmation" || status === "blocked"
	);
}
