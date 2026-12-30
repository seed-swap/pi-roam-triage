// Shows the short response on a triage card and opens or reads its exact transcript entry.

import { Button } from "@earendil-works/elanor-react";
import type { SessionId } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import {
	type Access,
	type EntryRecord,
	ErrorLine,
	type Result,
	useAction,
	useComponent,
	useHeld,
	useMessages,
} from "@earendil-works/pi-roam/v1/web";
import { TranscriptEntryLink } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useEffectEvent, useState } from "react";
import { answerText } from "./answer-text.ts";
import type { AnswerRef, TriageVerdict } from "./contract.ts";
import { messages } from "./messages.ts";
import styles from "./triage.module.css";

/** An old verdict remains readable, but does not pretend to know its exact entry. */
export function TriageAnswer({
	session,
	verdict,
	onNavigate,
}: {
	readonly session: SessionId;
	readonly verdict: TriageVerdict;
	readonly onNavigate: () => void;
}) {
	const { t } = useMessages(messages);
	const Link = useComponent(TranscriptEntryLink);
	const [expanded, setExpanded] = useState(false);
	const answer = verdict.answer;
	return (
		<>
			{!expanded && verdict.preview ? <p className={styles.preview}>{verdict.preview}</p> : null}
			{answer !== undefined ? (
				<div className={styles.actions}>
					<Button hierarchy="tertiary" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
						{t(expanded ? "hideAnswer" : "showAnswer")}
					</Button>
					{Link === undefined ? null : (
						<Link session={session} {...answer}>
							{(href) => (
								<a href={href} onClick={onNavigate}>
									{t("openAnswer")}
								</a>
							)}
						</Link>
					)}
				</div>
			) : null}
			{answer !== undefined && expanded ? <FullAnswer session={session} answer={answer} /> : null}
		</>
	);
}

/** Open a read grant only on expansion, so collapsed cards never wake their workers. */
function FullAnswer({ session, answer }: { readonly session: SessionId; readonly answer: AnswerRef }) {
	const { t } = useMessages(messages);
	const hold = useHeld(AgentConversation, { session, conversation: answer.conversation }, []);
	if (hold.kind === "loading") return <output>{t("answerLoading")}</output>;
	if (hold.kind === "failed") return <ErrorLine text={hold.error} />;
	const reader = hold.kind === "ready" ? hold.held.can.read : undefined;
	return reader === undefined ? <p>{t("answerUnavailable")}</p> : <ReadAnswer reader={reader} answer={answer} />;
}

/** Read one entry under the page caller's grant and discard results on close or grant change. */
function ReadAnswer({
	reader,
	answer,
}: {
	readonly reader: Access<typeof AgentConversation, "read">;
	readonly answer: AnswerRef;
}) {
	const { t } = useMessages(messages);
	const { overlap } = useAction(reader);
	const read = useEffectEvent(overlap);
	const [loaded, setLoaded] = useState<{ readonly reader: typeof reader; readonly result: Result<string> }>();
	const { conversation, entry } = answer;
	useEffect(() => {
		let current = true;
		void read(async (ctx) => {
			const page = await reader.entries({ minEntry: entry, maxEntry: entry, limit: 1 }, ctx);
			// The feed carries committed entries with image references; read only the addressed assistant's text.
			const found = page.items[0] as EntryRecord | undefined;
			return found?.id === entry && conversationKey(found.conversationId) === conversation
				? answerText(found.model?.[0])
				: "";
		}).then((result) => {
			if (current) setLoaded({ reader, result });
		});
		return () => {
			current = false;
		};
	}, [reader, entry, conversation]);
	if (loaded?.reader !== reader || loaded.result.kind === "busy") return <output>{t("answerLoading")}</output>;
	if (loaded.result.kind === "failed") return <ErrorLine text={loaded.result.error} />;
	return <p className={styles.fullAnswer}>{loaded.result.value || t("answerUnavailable")}</p>;
}
