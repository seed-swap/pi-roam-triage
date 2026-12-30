// Status bar segment showing how many finished turns want Jan's attention or human review.

import { InboxIcon, useHeld, useMessages, useSheet, VisibilityIcon, WarningIcon } from "@earendil-works/pi-roam/v1/web";
import { type TriageCounts, TriageOverview, TriageReview } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./triage.module.css";
import { TriageSheet } from "./triage-sheet.tsx";

const READ_COUNTS = ["counts"] as const;
const NO_MEMBERS = [] as const;

/** Status bar segment for `janbam.triage`. Visible to Pi owners; taps open the triage & A/B review sheet. */
export function TriageItem() {
	const { t } = useMessages(messages);
	const overviewHold = useHeld(TriageOverview, {}, READ_COUNTS);
	const reviewHold = useHeld(TriageReview, {}, NO_MEMBERS);
	const sheet = useSheet();

	if (overviewHold.kind === "failed") {
		return (
			<span className={styles.failed} data-triage-error="" title={overviewHold.error}>
				!
			</span>
		);
	}
	if (overviewHold.kind !== "ready" || overviewHold.held.data.counts === null) return null;

	const { counts } = overviewHold.held.data;
	// Keep the full summary readable while using just icons and counts on the bar.
	const summary = summaryOf(counts, t);
	const label = t("open", summary.map(({ text }) => text).join(", "));
	const review = reviewHold.kind === "ready" ? reviewHold.held.plain : undefined;

	return (
		<>
			<button
				aria-label={label}
				className={styles.segment}
				data-triage-segment=""
				onClick={() => sheet.open("triage")}
				title={label}
				type="button"
			>
				{summary.map(({ key, Icon, count }) => (
					<span aria-hidden="true" className={styles.counter} data-attention={key !== "quiet"} key={key}>
						<Icon />
						{count}
					</span>
				))}
			</button>
			{sheet.isOpen("triage") ? (
				<TriageSheet counts={counts} onClose={sheet.close} overview={overviewHold.held.plain} review={review} />
			) : null}
		</>
	);
}

const useTexts = () => useMessages(messages);
type Translate = ReturnType<typeof useTexts>["t"];

/** What needs attention now, or an inbox icon when nothing does. */
function summaryOf(counts: TriageCounts, t: Translate) {
	const nonHumanNeeds = Math.max(0, counts.needsJan - counts.needsHuman);
	const parts = [
		{ key: "human", count: counts.needsHuman, text: t("barHuman", counts.needsHuman), Icon: VisibilityIcon },
		{ key: "needs", count: nonHumanNeeds, text: t("barNeedsYou", nonHumanNeeds), Icon: WarningIcon },
	].filter(({ count }) => count > 0);
	return parts.length > 0 ? parts : [{ key: "quiet", text: t("barQuiet"), Icon: InboxIcon, count: undefined }];
}
