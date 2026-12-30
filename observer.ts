// Watches finished top-level turns on a session's worker, runs the 3-model judge off the critical path, and reports
// the verdict to the server. Hooks never throw or block a turn.

import { BACKGROUND_CONTEXT, type Context, epochNow, reportError, type SessionId } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	type Extension,
	GenerationTask,
	type Harness,
	hook,
	type Message,
	type Models,
} from "@earendil-works/pi-roam/v1/worker";
import { topLevel } from "@earendil-works/pi-roam/v1/worker/harness";
import { answerText } from "./answer-text.ts";
import type { ReportRun } from "./archive-contract.ts";
import type { AnswerRef, TriageVerdict } from "./contract.ts";
import { judgeTurn } from "./judge.ts";
import type { JudgeModels } from "./judge-models.ts";
import { observeJudges, type RunTrace, traceText } from "./trace.ts";

/** Minimum trimmed answer length worth judging (skips empty/trivial tool-only turns). */
const MIN_ANSWER_CHARS = 12;

/** What the observer needs from its worker facet. */
export type ObserverHost = {
	readonly session: SessionId;
	harness(): Harness | undefined;
	/** The judges' models, called through the session's `models`. */
	judges(models: Models): JudgeModels;
	send(report: ReportRun): Promise<unknown>;
	busy(count: number): void;
};

type Snapshot = {
	userMessage?: string;
	seq: number;
};

/** Observes `GenerationTask` lifecycle hooks on one session worker and triggers async turn triage on clean run ends. */
export class TriageObserver {
	readonly #host: ObserverHost;
	readonly #snapshots = new Map<ConversationId, Snapshot>();
	#closed = false;
	#active = 0;
	/** Stable array identity so the harness never reinstalls hooks on unrelated reloads. */
	readonly hooks: Extension["hooks"];

	constructor(host: ObserverHost) {
		this.#host = host;
		this.hooks = [
			hook(GenerationTask, {
				beforeRequest: ({ messages }, api) => {
					const snap = this.#snap(api.conversationId);
					const latestUser = lastUserText(messages);
					if (latestUser !== undefined) snap.userMessage = latestUser;
					return undefined;
				},
				onRunEnd: (end, api, context) => {
					if (this.#closed) return;
					const snap = this.#snap(api.conversationId);
					const userMessage = snap.userMessage;
					const seq = ++snap.seq;
					// Fire asynchronously so judging never delays the session's run-end commit or user reply.
					void this.#handleRunEnd({
						conversationId: api.conversationId,
						turnId: String(end.taskId),
						userMessage,
						entry: end.kind === "answered" ? end.answer : undefined,
						skip: end.kind === "answered" ? undefined : `Turn unanswered: ${end.reason}`,
						readAnswer: async () => {
							if (end.kind !== "answered") return "";
							const message = (await api.entry(end.answer, context))?.model?.[0];
							// Prose beside a terminating transition is not a reply. Keep the skipped trace, never a verdict.
							if (
								end.reason === "terminate" &&
								message?.role === "assistant" &&
								message.content.some((p) => p.type === "toolCall" && p.name === "transition")
							)
								return "";
							return answerText(message);
						},
						seq,
						models: api.models,
						context,
					});
				},
			}),
		];
	}

	/** Stops future reports on worker reload or shutdown. */
	close(): void {
		this.#closed = true;
		this.#snapshots.clear();
	}

	#snap(conversationId: ConversationId): Snapshot {
		let snap = this.#snapshots.get(conversationId);
		if (snap === undefined) {
			snap = { seq: 0 };
			this.#snapshots.set(conversationId, snap);
		}
		return snap;
	}

	async #handleRunEnd(args: {
		readonly conversationId: ConversationId;
		readonly turnId: string;
		readonly userMessage: string | undefined;
		readonly entry: AnswerRef["entry"] | undefined;
		readonly skip: string | undefined;
		readonly readAnswer: () => Promise<string>;
		readonly seq: number;
		readonly models: Models;
		readonly context: Context;
	}): Promise<void> {
		const conversation = conversationKey(args.conversationId);
		const answer = args.entry === undefined ? undefined : { conversation, entry: args.entry };
		const base: RunTrace = {
			turnId: args.turnId,
			conversation,
			answer,
			at: epochNow(),
			// Raise it when a judge's thinking or instructions change: scores are only comparable within one version.
			pipeline: "three-judge-v5",
			state: "started",
			calls: [],
		};
		let conflicts: string[] | undefined;
		let completed: TriageVerdict | undefined;
		let progress: Promise<unknown> = Promise.resolve();
		let phase = "identify top-level run";
		let verifiedTop = false;
		// Write progress snapshots in order without holding up either parallel judge.
		const checkpoint = () => {
			const trace = structuredClone({ ...base, conflicts, detail: phase });
			progress = progress
				.then(() => (this.#closed ? undefined : this.#host.send({ trace, current: false })))
				.catch((error: unknown) => {
					if (!this.#closed)
						reportError(
							"triage: could not checkpoint a judge run",
							new Error(traceText(error)),
							BACKGROUND_CONTEXT,
						);
				});
		};
		this.#host.busy(++this.#active);
		try {
			const harness = this.#host.harness();
			if (harness === undefined || this.#closed) return;
			// Only top-level turns belong to this session's archive, not its subagents.
			const isTop = await topLevel(
				{ commit: harness.commit.bind(harness), conversationId: args.conversationId },
				args.context,
			);
			if (!isTop || this.#closed) return;
			verifiedTop = true;

			// Keep skipped runs separate from failed judges. Neither replaces the current card.
			phase = "read committed answer";
			const finalAnswer = args.skip === undefined ? (await args.readAnswer()).trim() : "";
			if (this.#closed) return;
			if (finalAnswer.length < MIN_ANSWER_CHARS) {
				await this.#host.send({
					trace: {
						...base,
						state: "skipped",
						endedAt: epochNow(),
						detail: args.skip ?? "No substantial committed assistant text",
					},
					current: false,
				});
				return;
			}

			// A worker loss now leaves a visible started marker rather than a silent gap.
			phase = "judge answer";
			checkpoint();
			const verdict = await judgeTurn(
				observeJudges(this.#host.judges(args.models), base.calls, checkpoint),
				{
					session: this.#host.session,
					turnId: args.turnId,
					userMessage: args.userMessage,
					finalAnswer,
				},
				(why) => {
					conflicts = why;
				},
			);

			completed = { ...verdict, answer };
			phase = "persist verdict";
			await progress;
			if (this.#closed) return;

			// A newer answer supersedes the card but never discards the original classification record.
			const current = this.#snapshots.get(args.conversationId)?.seq === args.seq;
			await this.#host.send({
				trace: {
					...base,
					state: current ? "judged" : "superseded",
					endedAt: epochNow(),
					conflicts,
					verdict: completed,
				},
				current,
			});
		} catch (error) {
			if (this.#closed) return;
			const detail = traceText(`${phase}: ${traceText(error)}`);
			reportError("triage: judging finished turn failed", new Error(detail), BACKGROUND_CONTEXT);
			if (!verifiedTop) return;
			try {
				await progress;
				if (this.#closed) return;
				await this.#host.send({
					trace: { ...base, state: "failed", endedAt: epochNow(), conflicts, detail, verdict: completed },
					current: false,
				});
			} catch (writeError) {
				if (this.#closed) return;
				reportError("triage: recording run failure failed", new Error(traceText(writeError)), BACKGROUND_CONTEXT);
			}
		} finally {
			this.#active--;
			if (!this.#closed) this.#host.busy(this.#active);
		}
	}
}

/** Finds the latest human/user message text in `messages`. */
function lastUserText(messages: readonly Message[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg?.role !== "user") continue;
		if (typeof msg.content === "string") {
			const trimmed = msg.content.trim();
			if (trimmed.length > 0) return trimmed;
		} else if (Array.isArray(msg.content)) {
			const joined = msg.content
				.filter((part): part is { readonly type: "text"; readonly text: string } => part.type === "text")
				.map((part) => part.text)
				.join("\n")
				.trim();
			if (joined.length > 0) return joined;
		}
	}
	return undefined;
}
