// Detail sheet behind the triage status bar chip: human-review escalations first (with one-tap approval buttons),
// then sessions wanting something from Jan, then optional done/other turns and the live A/B scorecard.

import { Button, TextArea } from "@earendil-works/elanor-react";
import { type Context, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { ErrorLine, SheetFrame, useAction, useLinks, useMessages } from "@earendil-works/pi-roam/v1/web";
import { TimeAgo } from "@earendil-works/pi-roam/v1/web/sessions";
import { useEffect, useEffectEvent, useState } from "react";
import {
	CLARIFY_NOTE_MAX,
	type ClarifyArgs,
	type FinishReviewArgs,
	type LabelKey,
	type LabelScores,
	type ListFilter,
	type SetReviewScoreArgs,
	type TriageCounts,
	type TriageList,
	type TriageRow,
	type TurnStatus,
} from "./contract.ts";
import { HumanScorePanel } from "./human-score-panel.tsx";
import { messages } from "./messages.ts";
import styles from "./triage.module.css";
import { TriageAnswer } from "./triage-answer.tsx";

/** Refresh interval while the sheet is open so new verdicts appear without reopening. */
const REFRESH_MS = 5_000;
/** How much of a judge's failure a card shows. */
const FAILURE_SHOWN = 160;

type OverviewClient = {
	readonly list: (args: { readonly filter?: ListFilter }, ctx: Context) => Promise<TriageList>;
};

type ReviewClient = {
	readonly setScore: (args: SetReviewScoreArgs, ctx: Context) => Promise<unknown>;
	readonly finish: (args: FinishReviewArgs, ctx: Context) => Promise<unknown>;
	readonly clarify: (args: ClarifyArgs, ctx: Context) => Promise<unknown>;
};

/** Sheet showing live turn-triage verdicts, A/B stats, and owner approval controls. */
export function TriageSheet({
	overview,
	review,
	counts,
	onClose,
}: {
	readonly overview: OverviewClient;
	readonly review: ReviewClient | undefined;
	readonly counts: TriageCounts;
	readonly onClose: () => void;
}) {
	const { t } = useMessages(messages);
	const action = useAction();
	const [showDone, setShowDone] = useState(false);
	const [data, setData] = useState<TriageList>();
	// Only feedback for this open sheet; the server itself takes one request per turn.
	const [asked, setAsked] = useState<ReadonlySet<string>>(new Set());

	const load = useEffectEvent(async (signal: AbortSignal) => {
		const result = await action.overlap((ctx) => overview.list({ filter: "all" }, withAbortSignal(signal, ctx)));
		if (!signal.aborted && result.kind === "done") setData(result.value);
	});

	const key = `${counts.total}:${counts.needsJan}:${counts.needsHuman}:${counts.done}`;
	// biome-ignore lint/correctness/useExhaustiveDependencies: count changes trigger a fresh list fetch
	useEffect(() => {
		const controller = new AbortController();
		void load(controller.signal);
		const timer = setInterval(() => void load(controller.signal), REFRESH_MS);
		return () => {
			clearInterval(timer);
			controller.abort();
		};
	}, [key]);

	// Re-read saved scores and resolution so a reopening or another page sees the same review.
	const saveReview = async (send: (ctx: Context) => Promise<unknown>) => {
		const res = await action.overlap(send);
		if (res.kind === "done") await load(new AbortController().signal);
	};

	// The card stays in review until the restated answer's own verdict replaces it, so a failed run can't hide it.
	const handleClarify = async (row: TriageRow, note: string) => {
		if (review === undefined) return;
		const {
			session,
			verdict: { turnId },
		} = row;
		const res = await action.run((ctx) => review.clarify({ session, turnId, ...(note.trim() ? { note } : {}) }, ctx));
		if (res.kind === "done") setAsked((before) => new Set(before).add(answerKey(row)));
	};

	const sessions = data?.sessions ?? [];
	const humanRows = sessions.filter((r) => r.verdict.needsHuman);
	const needsYouRows = sessions.filter((r) => !r.verdict.needsHuman && r.verdict.needsJan);
	const otherRows = sessions.filter((r) => !r.verdict.needsHuman && !r.verdict.needsJan);
	const ab = data?.ab;

	return (
		<SheetFrame onClose={onClose} title={t("title")}>
			<div className={styles.sheet} data-triage-sheet="">
				<ErrorLine text={action.error} />
				{ab !== undefined && ab.total > 0 ? (
					<div className={styles.scorecard} data-triage-scorecard="">
						<span>
							{t(
								"abSummary",
								ab.total,
								ab.agreed,
								ab.tiebroken,
								ab.humanPending + ab.humanApproved,
								formatUsd(ab.totalCostUsd),
							)}
						</span>
						{ab.tiebroken > 0 ? (
							<span>{t("abWins", ab.glmPickedJev, ab.glmPickedDeepSeek, ab.glmPickedOther)}</span>
						) : null}
					</div>
				) : null}

				{data === undefined && action.error === undefined ? <output>{t("loading")}</output> : null}
				{data !== undefined && sessions.length === 0 ? <p className={styles.note}>{t("nothing")}</p> : null}

				{humanRows.length > 0 ? (
					<section>
						<h3 className={styles.heading}>{t("sectionHuman")}</h3>
						<ul className={styles.rows}>
							{humanRows.map((row) => (
								<TriageCard
									asked={asked.has(answerKey(row))}
									// A new answer of the same session starts with an empty note.
									key={answerKey(row)}
									review={review}
									saveReview={saveReview}
									onClarify={handleClarify}
									onOpen={onClose}
									row={row}
								/>
							))}
						</ul>
					</section>
				) : null}

				{needsYouRows.length > 0 ? (
					<section>
						<h3 className={styles.heading}>{t("sectionNeedsYou")}</h3>
						<ul className={styles.rows}>
							{needsYouRows.map((row) => (
								<TriageCard key={answerKey(row)} onOpen={onClose} row={row} />
							))}
						</ul>
					</section>
				) : null}

				{otherRows.length > 0 ? (
					<section>
						<Button hierarchy="tertiary" onClick={() => setShowDone((v) => !v)}>
							{showDone ? t("hideDone") : t("showDone", otherRows.length)}
						</Button>
						{showDone ? (
							<ul className={styles.rows}>
								{otherRows.map((row) => (
									<TriageCard key={answerKey(row)} onOpen={onClose} row={row} />
								))}
							</ul>
						) : null}
					</section>
				) : null}
			</div>
		</SheetFrame>
	);
}

function TriageCard({
	row,
	review,
	saveReview,
	asked = false,
	onClarify,
	onOpen,
}: {
	readonly row: TriageRow;
	readonly review?: ReviewClient | undefined;
	readonly saveReview?: (send: (ctx: Context) => Promise<unknown>) => Promise<void>;
	/** Whether a clearer answer was already asked for from this sheet. */
	readonly asked?: boolean;
	/** Asks the agent to restate its answer, with the person's own words if any; only cards awaiting review offer it. */
	readonly onClarify?: (row: TriageRow, note: string) => Promise<void>;
	readonly onOpen: () => void;
}) {
	const { t } = useMessages(messages);
	const links = useLinks();
	const [note, setNote] = useState("");
	const { verdict } = row;
	const activeLabels = verdict.labels && verdict.labels.length > 0 ? verdict.labels : [verdict.status];
	const jevSummary = judgeSummary(verdict.jev, t);
	const dsSummary = judgeSummary(verdict.deepseek, t);
	const glm = verdict.glm;
	const glmSummary =
		glm === null ? undefined : glm.scores ? `${glm.picked}: ${judgeSummary(glm, t)}` : judgeSummary(glm, t);

	return (
		<li className={styles.card} data-triage-row={verdict.status}>
			<a
				className={styles.rowLink}
				href={links.href({ kind: "workspace", workspace: row.session })}
				onClick={onOpen}
			>
				<span className={styles.name}>{row.name}</span>
				{activeLabels.map((lbl) => (
					<span className={styles.pill} key={lbl}>
						{statusLabel(lbl, t)}
					</span>
				))}
				<span className={styles.badge}>{resolutionBadge(verdict, t)}</span>
				<TimeAgo at={verdict.judgedAt} className={styles.time} />
			</a>
			{verdict.reason ? <p className={styles.reason}>{verdict.reason}</p> : null}
			<p className={styles.meta}>{t("judgeLine", jevSummary, dsSummary, glmSummary)}</p>
			<TriageAnswer session={row.session} verdict={verdict} onNavigate={onOpen} />
			{verdict.needsHuman && review !== undefined && saveReview !== undefined ? (
				<HumanScorePanel
					scores={verdict.reviewScores}
					labelText={(label) => statusLabel(label, t)}
					onScore={(label, score) =>
						saveReview((ctx) =>
							review.setScore({ session: row.session, turnId: verdict.turnId, label, score }, ctx),
						)
					}
					onFinish={() =>
						saveReview((ctx) => review.finish({ session: row.session, turnId: verdict.turnId }, ctx))
					}
				/>
			) : null}
			{asked ? (
				<output className={styles.meta}>{t("clarifyAsked")}</output>
			) : verdict.needsHuman && review !== undefined && onClarify !== undefined ? (
				<div className={styles.clarify} data-triage-clarify="">
					<TextArea
						aria-label={t("clarifyNote")}
						maxLength={CLARIFY_NOTE_MAX}
						onValueChange={(value: string) => setNote(value)}
						placeholder={t("clarifyNote")}
						rows={2}
						value={note}
					/>
					<Button hierarchy="secondary" onClick={() => void onClarify(row, note)}>
						{t("clarify")}
					</Button>
				</div>
			) : null}
		</li>
	);
}

const useTexts = () => useMessages(messages);
type Translate = ReturnType<typeof useTexts>["t"];

function statusLabel(status: TurnStatus, t: Translate): string {
	switch (status) {
		case "action":
			return t("statusAction");
		case "question":
			return t("statusQuestion");
		case "confirmation":
			return t("statusConfirmation");
		case "blocked":
			return t("statusBlocked");
		case "waiting":
			return t("statusWaiting");
		case "unfinished":
			return t("statusUnfinished");
		case "done":
			return t("statusDone");
		case "unknown":
			return t("statusUnknown");
	}
}

function resolutionBadge(verdict: TriageRow["verdict"], t: Translate): string {
	if (verdict.resolution === "agreed") return t("badgeAgreed");
	if (verdict.resolution === "approved") return t("badgeApproved");
	if (verdict.resolution === "human") return t("badgeHuman");
	if (verdict.glm?.picked === "jev") return t("badgeGlmJev");
	if (verdict.glm?.picked === "deepseek") return t("badgeGlmDs");
	return t("badgeGlmOther");
}

/** One judged answer across sessions: turn ids are counted per session, so they repeat between sessions. */
function answerKey({ session, verdict }: TriageRow): string {
	return `${session}:${verdict.turnId}`;
}

/** One judge's side of the card: its scores, or why it has none, so a failed call never reads as an unsure judge. */
function judgeSummary(
	judge: {
		readonly status: TurnStatus;
		readonly scores?: LabelScores | undefined;
		readonly error?: string | undefined;
	},
	t: Translate,
): string {
	if (judge.scores) return formatCompactScores(judge.scores);
	if (judge.error === undefined) return judge.status;
	// Provider messages can run long; the cause comes first, and the archive keeps the rest.
	const { error } = judge;
	return t("judgeFailed", error.length > FAILURE_SHOWN ? `${error.slice(0, FAILURE_SHOWN)}…` : error);
}

function formatCompactScores(scores: LabelScores): string {
	const keys: readonly LabelKey[] = ["action", "question", "confirmation", "blocked", "waiting", "unfinished"];
	const notable = keys
		.filter((k) => scores[k] > -0.4)
		.map((k) => `${k} ${scores[k] >= 0 ? "+" : ""}${scores[k].toFixed(2)}`);
	if (notable.length > 0) return notable.join(", ");
	return `done ${scores.done >= 0 ? "+" : ""}${scores.done.toFixed(2)}`;
}

function formatUsd(usd: number): string {
	if (usd < 0.01) return `$${usd.toFixed(4)}`;
	return `$${usd.toFixed(3)}`;
}
