// Persists each session's latest triage verdict and a rolling A/B history log in Chord SQLite tables.

import {
	arr,
	bool,
	type Context,
	type EpochMs,
	epochNow,
	eq,
	evolveTable,
	type FacetHost,
	int,
	invalid,
	json,
	lt,
	method,
	nullable,
	obj,
	type PiRoamPrincipal,
	query,
	SessionId,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { ReportRun, RunArgs, RunsArgs, RunsResult } from "./archive-contract.ts";
import { ArchiveMigrations, DeletedSessions, RunReviews, Runs } from "./archive-tables.ts";
import {
	type AbStats,
	FinishReviewArgs,
	isNeedsJan,
	type LabelKey,
	SetReviewScoreArgs,
	SURE_THRESHOLD,
	type TriageCounts,
	TriageVerdict,
	TriageVerdictV2,
} from "./contract.ts";
import { triagePlugin } from "./plugin.ts";
import { ReadRun, type RunSummary, type RunTrace } from "./trace.ts";
import { TriageVerdictV1 } from "./verdict-v1.ts";

/** Maximum history rows retained for live A/B statistics. */
const HISTORY_MAX = 500;

/** One stored latest-verdict entry. */
const StoredVerdict = obj({ session: SessionId, verdict: TriageVerdict });
/** One stored latest-verdict entry (see `StoredVerdict`). */
export type StoredVerdict = Static<typeof StoredVerdict>;

/** One stored A/B history row. */
const StoredHistory = obj({ id: str({ max: 200 }), session: SessionId, verdict: TriageVerdict });

/** Server-local store for latest verdicts, A/B history, and human approvals. */
export const TriageStore = triagePlugin.local("store", {
	version: 4,
	params: {},
	members: {
		/** Incremented on every write so live overview counts recompute immediately. */
		changes: int(),
		all: method(obj({}), arr(StoredVerdict)),
		history: method(obj({}), arr(StoredHistory)),
		reportRun: method(obj({ session: SessionId, report: ReportRun })),
		runs: method(RunsArgs, RunsResult),
		trace: method(RunArgs, nullable(ReadRun)),
		deleted: method(obj({ session: SessionId }), bool()),
		setScore: method(SetReviewScoreArgs),
		finish: method(FinishReviewArgs),
		forget: method(obj({ session: SessionId })),
	},
});

/** Version 1 of the latest verdict per session, as released. */
export const VerdictsV1 = triagePlugin.table("verdicts", {
	version: 1,
	columns: {
		session: SessionId,
		verdict: json(TriageVerdictV1, { version: 1 }),
	},
	key: ["session"],
});

/** Version 1 of the A/B history, as released. */
export const HistoryV1 = triagePlugin.table("history", {
	version: 1,
	columns: {
		id: str(),
		session: SessionId,
		verdict: json(TriageVerdictV1, { version: 1 }),
	},
	key: ["id"],
});

/** Version 2 added only optional scores and labels to the old rows. */
const verdictV2 = json(TriageVerdictV2, { version: 2, migrate: (old) => old as Static<typeof TriageVerdictV2> });

/** Version 3 adds optional transcript references and multi-label human scores without inventing old data. */
const verdictV3 = json(TriageVerdict, { version: 3, migrate: (old) => old as Static<typeof TriageVerdictV2> });

/** Latest verdict per session. Evolve through the released v2 codec, then add answer links. */
const VerdictsV2 = evolveTable(VerdictsV1, (t) => t.json("verdict", verdictV2));
const VerdictsTable = evolveTable(VerdictsV2, (t) => t.json("verdict", verdictV3));

/** Rolling A/B history across judged turns (`id` = `${judgedAt}:${session}:${turnId}`). */
const HistoryV2 = evolveTable(HistoryV1, (t) => t.json("verdict", verdictV2));
const HistoryTable = evolveTable(HistoryV2, (t) => t.json("verdict", verdictV3));

/** Serves `TriageStore` on `host`. */
export function serveTriageStore(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(TriageStore, (_params, self) => {
		const verdicts = self.table(VerdictsTable);
		const history = self.table(HistoryTable);
		const changes = self.writable(0);
		const runs = self.table(Runs);
		const reviews = self.table(RunReviews);
		const deleted = self.table(DeletedSessions);
		const migrations = self.table(ArchiveMigrations);
		type Tx = Parameters<Parameters<typeof self.tx>[0]>[0];

		const bump = () => changes.set(changes.value + 1);

		// Transfer all still-available legacy rows before the first post-upgrade write can prune any.
		const seedArchive = async (tx: Tx) => {
			const marker = { name: "legacy-verdicts" };
			if (await tx.get(migrations, marker)) return;
			const remember = async ({ session, verdict }: StoredVerdict) => {
				const key = { session, turnId: verdict.turnId };
				if (await tx.get(runs, key)) return;
				const trace: RunTrace = {
					turnId: verdict.turnId,
					at: verdict.judgedAt,
					state: "legacy",
					calls: [],
					verdict: verdict.human === null ? verdict : undefined,
				};
				tx.put(runs, { ...key, position: runPosition(trace), state: trace.state, trace });
				if (verdict.human !== null || verdict.reviewScores !== undefined) tx.put(reviews, { ...key, verdict });
			};
			for await (const row of tx.rows(verdicts, query(VerdictsTable))) await remember(row);
			for await (const row of tx.rows(history, query(HistoryTable))) await remember(row);
			tx.put(migrations, marker);
		};

		// A range read sees committed rows, not writes staged in this transaction. Reserve the incoming slot explicitly.
		const updateCurrent = async (tx: Tx, session: SessionId, verdict: TriageVerdict) => {
			tx.put(verdicts, { session, verdict });
			const id = historyKey(verdict.judgedAt, session, verdict.turnId);
			let remaining = HISTORY_MAX - 1;
			for await (const row of tx.rows(
				history,
				query(HistoryTable).orderBy((row) => row.id, "desc"),
			)) {
				if (row.id === id) continue;
				if (remaining-- <= 0) tx.delete(history, { id: row.id });
			}
			tx.put(history, { id, session, verdict });
		};

		// Seed in a separate committed transaction before the first read, so its range scan sees the backfill.
		const afterSeed = async <T>(ctx: Context, read: (tx: Tx) => Promise<T>) => {
			await self.tx(seedArchive, ctx);
			return self.tx(read, ctx);
		};

		// Serialize score edits and finish with the verdict write; the visible card may have become stale.
		const editReview = async (
			{ session, turnId }: FinishReviewArgs,
			edit: (verdict: TriageVerdict) => TriageVerdict,
			ctx: Context,
		) => {
			await self.tx(async (tx) => {
				const existing = await tx.get(verdicts, { session });
				if (existing?.verdict.turnId !== turnId || !existing.verdict.needsHuman) {
					throw invalid("args", "This turn is no longer waiting for review.");
				}
				await seedArchive(tx);
				const verdict = edit(existing.verdict);
				tx.put(verdicts, { session, verdict });
				const id = historyKey(verdict.judgedAt, session, verdict.turnId);
				if (await tx.get(history, { id })) tx.put(history, { id, session, verdict });
				tx.put(reviews, { session, turnId, verdict });
				return null;
			}, ctx);
			bump();
			return null;
		};

		return {
			changes: self.derive([changes], ([n]) => n),
			all: (_args, ctx) =>
				self.tx(async (tx) => {
					const found: StoredVerdict[] = [];
					for await (const row of tx.rows(verdicts, query(VerdictsTable))) {
						found.push({ session: row.session, verdict: row.verdict });
					}
					return found;
				}, ctx),
			history: (_args, ctx) =>
				self.tx(async (tx) => {
					const found: Static<typeof StoredHistory>[] = [];
					for await (const row of tx.rows(history, query(HistoryTable))) {
						found.push({ id: row.id, session: row.session, verdict: row.verdict });
					}
					return found;
				}, ctx),
			reportRun: async ({ session, report: { trace, current } }, ctx) => {
				await self.tx(async (tx) => {
					await seedArchive(tx);
					const key = { session, turnId: trace.turnId };
					const prior = await tx.get(runs, key);
					// Retries after a terminal record may not replace its original evidence.
					if (prior !== undefined && prior.trace.state !== "started") return;
					tx.put(runs, { ...key, position: runPosition(trace), state: trace.state, trace });
					if (trace.state === "skipped") {
						let remaining = HISTORY_MAX - 1;
						const skips = query(Runs)
							.where((row) => eq(row.state, "skipped"))
							.orderBy((row) => row.position, "desc");
						for await (const row of tx.rows(runs, skips)) {
							if (row.session === session && row.turnId === trace.turnId) continue;
							if (remaining-- <= 0) tx.delete(runs, { session: row.session, turnId: row.turnId });
						}
					}
					if (current && trace.state === "judged" && trace.verdict && !(await tx.get(deleted, { session }))) {
						await updateCurrent(tx, session, trace.verdict);
					}
				}, ctx);
				if (current) bump();
				return null;
			},
			runs: ({ session, before }, ctx) =>
				afterSeed(ctx, async (tx) => {
					const result: RunSummary[] = [];
					const all = query(Runs)
						.where((row) => eq(row.session, session))
						.orderBy((row) => row.position, "desc");
					const page = before === undefined ? all : all.where((row) => lt(row.position, before));
					let last: string | undefined;
					let next: string | undefined;
					for await (const row of tx.rows(runs, page)) {
						if (result.length === 25) {
							next = last;
							break;
						}
						const { turnId, at, state } = row.trace;
						result.push({ turnId, at, state });
						last = row.position;
					}
					return { runs: result, next, deleted: (await tx.get(deleted, { session })) !== undefined };
				}),
			trace: (key, ctx) =>
				afterSeed(ctx, async (tx) => {
					const row = await tx.get(runs, key);
					return row === undefined
						? null
						: { trace: row.trace, reviewed: (await tx.get(reviews, key))?.verdict ?? null };
				}),
			deleted: ({ session }, ctx) => self.tx(async (tx) => (await tx.get(deleted, { session })) !== undefined, ctx),
			setScore: (args, ctx) =>
				editReview(
					args,
					(verdict) => ({
						...verdict,
						reviewScores: { ...verdict.reviewScores, [args.label]: args.score },
					}),
					ctx,
				),
			finish: (args, ctx) => editReview(args, finishVerdict, ctx),
			forget: async ({ session }, ctx) => {
				await self.tx(async (tx) => {
					await seedArchive(tx);
					tx.put(deleted, { session, at: epochNow() });
					tx.delete(verdicts, { session });
					return null;
				}, ctx);
				bump();
				return null;
			},
		};
	});
}

/** Positive labels in priority order, after explicit scores override just those dimensions. */
const REVIEW_LABELS: readonly LabelKey[] = [
	"blocked",
	"action",
	"question",
	"confirmation",
	"unfinished",
	"waiting",
	"done",
];

/** Completes a review without treating untouched predictions as human training labels. */
function finishVerdict({ reviewScores, ...verdict }: TriageVerdict): TriageVerdict {
	if (reviewScores === undefined || !Object.values(reviewScores).some((score) => score !== undefined)) {
		throw invalid("args", "Set at least one label score before finishing the review.");
	}
	const labels = REVIEW_LABELS.filter(
		(label) => (reviewScores[label] ?? verdict.scores?.[label] ?? 0) >= SURE_THRESHOLD,
	);
	const status = labels[0] ?? "unknown";
	return {
		...verdict,
		status,
		labels: labels.length === 0 ? [status] : labels,
		uncertainLabels: [],
		resolution: "approved",
		needsHuman: false,
		needsJan: labels.some((label) => isNeedsJan(label, false)),
		human: { status, reviewedAt: epochNow(), scores: reviewScores },
	};
}

/** Stable pagination within one session even when multiple turns share a timestamp. */
function runPosition(trace: RunTrace): string {
	return `${String(trace.at).padStart(15, "0")}:${trace.turnId}`;
}

/** Orders the rolling stats rows by when the verdict arrived. */
function historyKey(judgedAt: EpochMs, session: SessionId, turnId: string): string {
	return `${String(judgedAt).padStart(15, "0")}:${session}:${turnId}`;
}

/** Computes live status-bar counts from the latest verdict per active session. */
export function countVerdicts(verdicts: readonly TriageVerdict[]): TriageCounts {
	let needsJan = 0;
	let needsHuman = 0;
	let action = 0;
	let question = 0;
	let confirmation = 0;
	let blocked = 0;
	let done = 0;
	let other = 0;

	for (const v of verdicts) {
		if (v.needsJan) needsJan++;
		if (v.needsHuman) needsHuman++;
		if (v.status === "action") action++;
		else if (v.status === "question") question++;
		else if (v.status === "confirmation") confirmation++;
		else if (v.status === "blocked") blocked++;
		else if (v.status === "done") done++;
		else other++;
	}

	return { needsJan, needsHuman, action, question, confirmation, blocked, done, other, total: verdicts.length };
}

/** Aggregates A/B agreement, GLM tiebreaker picks, human approvals, and spend from history. */
export function computeAbStats(verdicts: readonly TriageVerdict[]): AbStats {
	let agreed = 0;
	let tiebroken = 0;
	let humanPending = 0;
	let humanApproved = 0;
	let glmPickedJev = 0;
	let glmPickedDeepSeek = 0;
	let glmPickedOther = 0;
	let glmUnknown = 0;
	let humanAgreedWithJev = 0;
	let humanAgreedWithDeepSeek = 0;
	let totalCostUsd = 0;

	for (const v of verdicts) {
		totalCostUsd += v.totalCostUsd;
		if (v.resolution === "agreed") agreed++;
		else if (v.resolution === "tiebroken") tiebroken++;
		else if (v.resolution === "human") humanPending++;
		else if (v.resolution === "approved") humanApproved++;

		if (v.glm !== null) {
			if (v.glm.picked === "jev") glmPickedJev++;
			else if (v.glm.picked === "deepseek") glmPickedDeepSeek++;
			else if (v.glm.picked === "other") glmPickedOther++;
			else glmUnknown++;
		}

		if (v.human !== null) {
			if (v.jev.status === v.human.status) humanAgreedWithJev++;
			if (v.deepseek.status === v.human.status) humanAgreedWithDeepSeek++;
		}
	}

	return {
		total: verdicts.length,
		agreed,
		tiebroken,
		humanPending,
		humanApproved,
		glmPickedJev,
		glmPickedDeepSeek,
		glmPickedOther,
		glmUnknown,
		humanAgreedWithJev,
		humanAgreedWithDeepSeek,
		totalCostUsd,
	};
}
