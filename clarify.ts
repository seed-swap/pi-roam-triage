// Asks a session's agent to restate an answer nobody could label, as the owner who tapped "Needs clarification".
// The restated answer ends a turn like any other, so the observer judges it and its verdict replaces the unclear one.

import { type Ctx, forbidden, type Host, invalid, type PiRoamPrincipal, until } from "@earendil-works/pi-roam/v1";
import { callerKey, SessionAccess } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import type { ClarifyArgs, TriageVerdict } from "./contract.ts";
import { messages } from "./messages.ts";

/**
 * What the agent reads. The judges see it too, as the restated turn's `last_user_message`, so it stays well below
 * their 600-character cut and names every status in plain words without steering towards one.
 */
export const CLARIFY_PROMPT = `I couldn't tell from your last answer whether you need something from me. Please say it again so that is obvious.

Open with one plain sentence: nothing is needed from me, or exactly what I should decide, do or say yes to, what blocks you, what you are waiting for, or what is still unfinished. Then add only the context I need to follow it without rereading the chat.

Only restate it; don't do any further work.`;

/** `CLARIFY_PROMPT` with the person's own words last, where the agent and the judges' cut both keep them. */
export function clarifyText(note: string | undefined): string {
	const own = note?.trim();
	return own ? `${CLARIFY_PROMPT}\n\n${own}` : CLARIFY_PROMPT;
}

/** Sends `clarifyText` to the session's main agent as the calling person, once per judged turn. */
export async function askToClarify(
	host: Pick<Host<PiRoamPrincipal>, "root">,
	latest: TriageVerdict | undefined,
	{ session, turnId, note }: ClarifyArgs,
	ctx: Ctx<PiRoamPrincipal>,
): Promise<void> {
	// The message carries the person's name, so only a person's own call may cause it.
	const principal = ctx.principal;
	if (principal?.kind !== "person") throw forbidden("triage: only a person asks for clarification");

	// "Your last answer" must still mean the answer the person was looking at.
	if (latest?.turnId !== turnId || !latest.needsHuman) {
		throw invalid("args", "triage: this verdict is no longer waiting for review", {
			message: messages.message("clarifyStale"),
		});
	}

	// Sending as the server skips the session's own access rules, so check the person's Send first.
	const access = await ctx.get(SessionAccess, { session, callerKey: callerKey(principal) });
	try {
		const answer = await until(access.answer, (now) => now !== undefined, ctx);
		if (!answer?.ticks.includes("send")) {
			throw forbidden("triage: you may not send to this session's agent", {
				message: messages.message("clarifyMayNotSend"),
			});
		}
	} finally {
		access.release();
	}

	await host.root(async (root) => {
		const control = await root.get(SessionControl, { session });
		// The stored verdict lags behind the chat: a run under way or an answer not judged yet means the agent moved on,
		// also when it is already restating this one.
		const { state, answers } = await control.answer({ entries: 20 }, root);
		const newest = answers.at(-1);
		if (state === "working" || (newest !== undefined && newest.at > latest.judgedAt)) {
			throw invalid("args", "triage: the agent has moved on since this answer", {
				message: messages.message("clarifyMovedOn"),
			});
		}
		// One request id per turn: two taps at the same moment, as from two devices, ask once.
		await control.send(
			{
				text: clarifyText(note),
				author: { kind: "person", person: principal.person, name: principal.name },
				requestId: `triage-clarify:${turnId}`,
				whenBusy: "followUp",
			},
			root,
		);
	}, ctx);
}
