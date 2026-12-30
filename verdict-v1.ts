// The verdict schema as version 1 of the stored tables recorded it. Frozen: the store refuses to open when a shipped
// version's schema differs from what it recorded, so change `TriageVerdict` in `contract.ts` and add a table version.

import { bool, EpochMs, int, nullable, num, obj, oneOf, opt, str } from "@earendil-works/pi-roam/v1";

const TurnStatus = oneOf("done", "question", "action", "blocked", "waiting", "unfinished", "unknown");

const ResolvedStatus = oneOf("done", "question", "action", "blocked", "waiting", "unfinished");

const Resolution = oneOf("agreed", "tiebroken", "human", "approved");

const GlmPick = oneOf("jev", "deepseek", "other", "unknown");

const JevVerdict = obj({
	model: str({ max: 120 }),
	status: TurnStatus,
	rawChoice: opt(TurnStatus),
	confidence: opt(num()),
	cannotTell: opt(num()),
	asksManualStep: opt(num()),
	asksApproval: opt(num()),
	asksTaskQuestion: opt(num()),
	isBlocked: opt(num()),
	ms: int(),
	costUsd: num(),
	error: opt(str({ max: 400 })),
});

const DeepSeekVerdict = obj({
	model: str({ max: 120 }),
	status: TurnStatus,
	needsAction: opt(bool()),
	needsDecision: opt(bool()),
	isComplete: opt(bool()),
	reason: str({ max: 240 }),
	ms: int(),
	costUsd: num(),
	error: opt(str({ max: 400 })),
});

const GlmVerdict = obj({
	model: str({ max: 120 }),
	status: TurnStatus,
	picked: GlmPick,
	reason: str({ max: 240 }),
	ms: int(),
	costUsd: num(),
	error: opt(str({ max: 400 })),
});

const HumanReview = obj({
	status: ResolvedStatus,
	reviewedAt: EpochMs,
});

/** A verdict as version 1 of the stored tables holds it: one status, no scores. */
export const TriageVerdictV1 = obj({
	turnId: str({ max: 120 }),
	judgedAt: EpochMs,
	status: TurnStatus,
	resolution: Resolution,
	needsJan: bool(),
	needsHuman: bool(),
	reason: str({ max: 240 }),
	preview: str({ max: 320 }),
	jev: JevVerdict,
	deepseek: DeepSeekVerdict,
	glm: nullable(GlmVerdict),
	human: nullable(HumanReview),
	totalCostUsd: num(),
});
