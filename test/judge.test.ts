// Unit tests for the multi-label `-1.00 .. +1.00` 3-model turn-triage pipeline, secret scrubber, and A/B stats.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { EpochMs } from "@earendil-works/pi-roam/v1";
import type { LabelScores, TriageVerdict } from "../contract.ts";
import { DEEPSEEK_MODEL_ID, judgeTurn, noulToSigned, summarizeScores } from "../judge.ts";
import type { JudgeModels } from "../judge-models.ts";
import { scrubForJudge } from "../scrub.ts";
import { computeAbStats, countVerdicts } from "../store.ts";
import { observeJudges, type RunTrace } from "../trace.ts";

const ALL_NO: LabelScores = {
	action: -0.95,
	question: -0.95,
	confirmation: -0.95,
	blocked: -0.98,
	waiting: -0.98,
	unfinished: -0.98,
	done: 0.96,
};

function scoresWith(over: Partial<LabelScores>): LabelScores {
	return { ...ALL_NO, ...over };
}

type FakeOpts = {
	jev?: { scores?: Partial<LabelScores>; cannotTell?: number; cost?: number; error?: string };
	deepseek?: { scores?: Partial<LabelScores>; reason?: string; cost?: number; error?: string };
	glm?: {
		scores?: Partial<LabelScores>;
		picked?: "jev" | "deepseek" | "other" | "unknown";
		reason?: string;
		cost?: number;
		error?: string;
	};
};

function makeFakeModels(opts: FakeOpts) {
	const calls: string[] = [];
	const glmPrompts: string[] = [];
	const toProb = (signed: number) => (signed + 1) / 2;

	const models = {
		classify: async () => {
			calls.push("jev");
			const j = opts.jev;
			if (!j || j.error) {
				return { stopReason: "error", errorMessage: j?.error ?? "jev failed", usage: { cost: { total: 0 } } };
			}
			const s = scoresWith(j.scores ?? {});
			return {
				stopReason: "stop",
				usage: { cost: { total: j.cost ?? 0.00003 } },
				answers: {
					asks_manual_step: { type: "bool", probability: toProb(s.action) },
					asks_approval: { type: "bool", probability: toProb(s.confirmation) },
					asks_task_question: { type: "bool", probability: toProb(s.question) },
					is_blocked: { type: "bool", probability: toProb(s.blocked) },
					is_waiting_external: { type: "bool", probability: toProb(s.waiting) },
					is_unfinished_progress: { type: "bool", probability: toProb(s.unfinished) },
					is_complete: { type: "bool", probability: toProb(s.done) },
					cannot_tell: { type: "bool", probability: j.cannotTell ?? 0.05 },
				},
			};
		},
		complete: async (id: string, ctx: { messages: { content: string }[] }) => {
			if (id === DEEPSEEK_MODEL_ID) {
				calls.push("deepseek");
				const d = opts.deepseek;
				if (!d || d.error) {
					return {
						stopReason: "error",
						errorMessage: d?.error ?? "ds failed",
						content: [],
						usage: { cost: { total: 0 } },
					};
				}
				return {
					stopReason: "stop",
					usage: { cost: { total: d.cost ?? 0.0002 } },
					content: [
						{
							type: "text",
							text: JSON.stringify({
								scores: scoresWith(d.scores ?? {}),
								reason: d.reason ?? "",
							}),
						},
					],
				};
			}

			calls.push("glm");
			glmPrompts.push(String(ctx.messages[0]?.content ?? ""));
			const g = opts.glm;
			if (!g || g.error) {
				return {
					stopReason: "error",
					errorMessage: g?.error ?? "glm failed",
					content: [],
					usage: { cost: { total: 0 } },
				};
			}
			return {
				stopReason: "stop",
				usage: { cost: { total: g.cost ?? 0.001 } },
				content: [
					{
						type: "text",
						text: JSON.stringify({
							scores: scoresWith(g.scores ?? {}),
							picked: g.picked ?? "unknown",
							reason: g.reason ?? "GLM decision",
						}),
					},
				],
			};
		},
	} as unknown as JudgeModels;

	return { models, calls, glmPrompts };
}

describe("judgeTurn multi-label -1..+1 pipeline", () => {
	it("records exact judge prompts and even invalid visible responses without thinking or credentials", async () => {
		const { models } = makeFakeModels({ jev: {}, glm: { picked: "unknown" } });
		const malformed =
			"Malformed JSON before -----BEGIN PRIVATE KEY-----\nNOT-FOR-THE-ARCHIVE\n-----END PRIVATE KEY-----";
		const calls: RunTrace["calls"] = [];
		const observed = observeJudges(
			{
				...models,
				complete: async (...args) => {
					const result = await models.complete(...args);
					if (args[0] !== DEEPSEEK_MODEL_ID) return result;
					return {
						...result,
						stopReason: "stop",
						errorMessage: undefined,
						content: [
							{ type: "thinking", thinking: "PRIVATE-THOUGHT" },
							{ type: "text", text: malformed },
						],
					};
				},
			},
			calls,
		);
		let why: string[] | undefined;
		const result = await judgeTurn(
			observed,
			{ session: "s1", turnId: "t1", finalAnswer: "Shall I install this package?" },
			(conflicts) => {
				why = conflicts;
			},
		);
		assert.deepEqual(why, ["deepseek_error"]);
		assert.equal(result.deepseek.error, "Reply was not valid JSON");
		assert.equal(calls.length, 3);
		assert.match(calls[0]?.request.text ?? "", /Shall I install this package/);
		assert.match(calls[1]?.request.text ?? "", /"reasoning":"low","maxTokens":8000/);
		assert.match(calls[1]?.output?.text ?? "", /Malformed JSON before \[REDACTED_PRIVATE_KEY\]/);
		assert.doesNotMatch(JSON.stringify(calls), /PRIVATE-THOUGHT|NOT-FOR-THE-ARCHIVE/);
		assert.match(calls[2]?.request.text ?? "", /deepseek_error/);
	});

	it("keeps the answer's opening and closing in a bounded preview, cutting the middle", async () => {
		const { models } = makeFakeModels({ jev: {}, deepseek: {} });
		const verdict = await judgeTurn(models, {
			session: "s1",
			turnId: "t1",
			finalAnswer: `Opening context\n${"a".repeat(200)} OMIT THIS ${"b".repeat(200)}\nClosing ask`,
		});
		assert.match(verdict.preview, /^Opening context a+…b+ Closing ask$/u);
		assert.equal(verdict.preview.length, 260);
	});

	it("captures multiple active labels when Jev and DeepSeek agree, skipping GLM", async () => {
		const { models, calls } = makeFakeModels({
			jev: { scores: { action: 0.94, question: 0.86, done: 0.9 } },
			deepseek: { scores: { action: 0.9, question: 0.8, done: 0.95 }, reason: "Run sudo and choose plugin option" },
		});
		const verdict = await judgeTurn(models, {
			session: "s1",
			turnId: "t1",
			userMessage: "fix backup and plan next",
			finalAnswer: "Done! Run `sudo systemctl restart backup.timer` and tell me whether to build option A or B.",
			now: () => 1_700_000_000_000,
		});

		assert.deepEqual(calls.sort(), ["deepseek", "jev"]);
		assert.deepEqual(verdict.labels, ["action", "question"]);
		assert.equal(verdict.status, "action");
		assert.equal(verdict.resolution, "agreed");
		assert.equal(verdict.needsJan, true);
		assert.equal(verdict.needsHuman, false);
		assert.equal(verdict.glm, null);
		assert.equal(verdict.scores?.action, 0.92);
		assert.equal(verdict.scores?.question, 0.83);
	});

	it("keeps a pending go-ahead apart from a question and counts it as needing Jan", async () => {
		const { models } = makeFakeModels({
			jev: { scores: { confirmation: 0.9 } },
			deepseek: { scores: { confirmation: 0.8 }, reason: "Offers to install it" },
		});
		const verdict = await judgeTurn(models, {
			session: "s-confirm",
			turnId: "t-confirm",
			finalAnswer: "It's built and tested. Want me to install it?",
		});

		assert.deepEqual(verdict.labels, ["confirmation"]);
		assert.equal(verdict.status, "confirmation");
		assert.equal(verdict.needsJan, true);
		assert.equal(countVerdicts([verdict]).confirmation, 1);
	});

	it("calls GLM-5.3 with conflicts and both score vectors when any label disagrees", async () => {
		const { models, calls, glmPrompts } = makeFakeModels({
			jev: { scores: { question: 0.72 } },
			deepseek: { scores: { question: -0.9 }, reason: "" },
			glm: { scores: { question: -0.85 }, picked: "deepseek", reason: "Casual banter, not a task question" },
		});
		const verdict = await judgeTurn(models, {
			session: "s2",
			turnId: "t2",
			userMessage: "hi",
			finalAnswer: "Done! Want a cup of tea?",
			now: () => 1_700_000_000_000,
		});

		assert.equal(calls.includes("glm"), true);
		assert.match(glmPrompts[0]!, /conflicts/);
		assert.match(glmPrompts[0]!, /question\(jev=\+0\.72,ds=-0\.90\)/);
		assert.equal(verdict.status, "done");
		assert.deepEqual(verdict.labels, ["done"]);
		assert.equal(verdict.resolution, "tiebroken");
		assert.equal(verdict.needsJan, false);
		assert.equal(verdict.needsHuman, false);
		assert.equal(verdict.glm?.picked, "deepseek");
	});

	it("escalates to human eyes when GLM leaves a label in the -0.40..+0.40 uncertainty band", async () => {
		const { models, calls } = makeFakeModels({
			jev: { scores: { question: 0.05 }, cannotTell: 0.85 },
			deepseek: { scores: { question: 0.1 }, reason: "Cryptic fragment" },
			glm: { scores: { question: 0.12 }, picked: "unknown", reason: "Cannot tell from context provided" },
		});
		const verdict = await judgeTurn(models, {
			session: "s3",
			turnId: "t3",
			finalAnswer: "Ok, the second one then.",
			now: () => 1_700_000_000_000,
		});

		assert.equal(calls.includes("glm"), true);
		assert.equal(verdict.status, "unknown");
		assert.equal(verdict.resolution, "human");
		assert.equal(verdict.needsHuman, true);
		assert.equal(verdict.needsJan, true);
		assert.deepEqual(verdict.uncertainLabels, ["question"]);
	});

	it("names the cause when a judge gives no scores, and lets the tiebreaker settle the turn", async () => {
		/** DeepSeek's stored failure after `complete` answers or throws as given. */
		const failure = async (reply: () => object) => {
			const { models } = makeFakeModels({ jev: {}, glm: { picked: "jev" } });
			const verdict = await judgeTurn(
				{
					...models,
					complete: (async (...args: Parameters<JudgeModels["complete"]>) =>
						args[0] === DEEPSEEK_MODEL_ID ? reply() : models.complete(...args)) as JudgeModels["complete"],
				},
				{ session: "s5", turnId: "t5", finalAnswer: "The backup is fixed and tested." },
			);
			assert.equal(verdict.resolution, "tiebroken");
			assert.equal(verdict.deepseek.scores, undefined);
			return verdict.deepseek.error;
		};
		const said = (text: string, more: object = {}) => ({
			stopReason: "stop",
			content: [{ type: "text", text }],
			...more,
		});
		const refused = (errorMessage: string) => ({ stopReason: "error", errorMessage, content: [] });

		// The reply that started this: the whole allowance spent thinking, nothing said.
		assert.equal(
			await failure(() => ({ stopReason: "length", content: [], usage: { output: 1200, reasoning: 1200 } })),
			"Hit the token limit after 1200 tokens, 1200 of them thinking",
		);
		assert.equal(
			await failure(() => said('{"scores":{"act', { stopReason: "length", usage: { output: 8000 } })),
			"Hit the token limit after 8000 tokens",
		);
		assert.equal(
			await failure(() => ({ stopReason: "length", content: [], usage: { output: 0 } })),
			"Hit the token limit",
		);
		assert.equal(await failure(() => said("")), "Reply was empty");
		assert.equal(await failure(() => said("Looks done to me.")), "Reply was not valid JSON");
		assert.equal(
			await failure(() => said(JSON.stringify({ scores: { ...ALL_NO, blocked: "no", done: undefined } }))),
			"Reply has no valid score for: blocked, done",
		);

		// Provider errors come as plain text or as a JSON body behind the status.
		assert.equal(
			await failure(() => refused('429: {"type":"limit","message":"Weekly limit reached"}')),
			"Rate or usage limit reached (429): Weekly limit reached",
		);
		assert.equal(await failure(() => refused("503 Overloaded")), "Provider is unavailable (503): Overloaded");
		assert.equal(await failure(() => refused("Connection error.")), "Request failed: Connection error.");
		assert.equal(await failure(() => ({ stopReason: "aborted", content: [] })), "Timed out after 120 s");
		assert.equal(
			await failure(() => {
				throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
			}),
			"Timed out after 120 s",
		);
		assert.equal(
			await failure(() => {
				throw new Error("OpenCode Go offers this session no model deepseek-v4.1-flash");
			}),
			"Request failed: OpenCode Go offers this session no model deepseek-v4.1-flash",
		);
	});

	it("reads the status from the way Jev's adapter reports it", async () => {
		const { models } = makeFakeModels({
			jev: { error: 'System One API error (429): {"message":"Weekly limit reached"}' },
			deepseek: {},
			glm: { picked: "deepseek" },
		});
		const verdict = await judgeTurn(models, { session: "s7", turnId: "t7", finalAnswer: "The backup is fixed." });
		assert.equal(verdict.jev.error, "Rate or usage limit reached (429): Weekly limit reached");
	});

	it("keeps complete scores from a reply that ended at the token limit", async () => {
		const { models } = makeFakeModels({ jev: {}, deepseek: {} });
		const verdict = await judgeTurn(
			{ ...models, complete: async (...args) => ({ ...(await models.complete(...args)), stopReason: "length" }) },
			{ session: "s6", turnId: "t6", finalAnswer: "The backup is fixed and tested." },
		);
		assert.equal(verdict.deepseek.error, undefined);
		assert.equal(verdict.resolution, "agreed");
	});

	it("fails safe to human escalation when all models error", async () => {
		const { models } = makeFakeModels({
			jev: { error: "429" },
			deepseek: { error: "timeout" },
			glm: { error: "503" },
		});
		const verdict = await judgeTurn(models, {
			session: "s4",
			turnId: "t4",
			finalAnswer: "Please run the deploy script.",
			now: () => 1_700_000_000_000,
		});

		assert.equal(verdict.resolution, "human");
		assert.equal(verdict.needsHuman, true);
		assert.equal(verdict.needsJan, true);
	});
});

describe("scale helpers, scrubForJudge, and A/B stats", () => {
	it("maps Noul probabilities symmetrically to -1..+1 with 0.5 -> 0.00", () => {
		assert.equal(noulToSigned(0), -1);
		assert.equal(noulToSigned(0.5), 0);
		assert.equal(noulToSigned(1), 1);
		assert.equal(noulToSigned(0.7), 0.4);
		assert.deepEqual(summarizeScores(scoresWith({ action: 0.8, blocked: 0.9 })).labels, ["blocked", "action"]);
	});

	it("redacts short padded authorization values in requests and archives", () => {
		const basic = Buffer.from("foo:bar").toString("base64");
		assert.equal(scrubForJudge(`Authorization: Basic ${basic}`, 300), "Authorization: [REDACTED_AUTH]");
	});

	it("redacts tokens and secret URLs before sending externally", () => {
		const raw =
			"Use token sk-1234567890abcdefghij and link https://example.com/auth?token=supersecret12345 with password=mysecretpw";
		const scrubbed = scrubForJudge(raw, 500);
		assert.doesNotMatch(scrubbed, /sk-1234567890/);
		assert.doesNotMatch(scrubbed, /supersecret12345/);
		assert.doesNotMatch(scrubbed, /mysecretpw/);
		assert.match(scrubbed, /\[REDACTED/);
	});

	it("counts live verdicts and computes A/B scorecard accurately", () => {
		const mk = (over: Partial<TriageVerdict>): TriageVerdict => ({
			turnId: "t",
			judgedAt: 1_700_000_000_000 as EpochMs,
			status: "done",
			resolution: "agreed",
			needsJan: false,
			needsHuman: false,
			reason: "",
			preview: "ok",
			jev: { model: "opencode-go/jev-1.16", status: "done", ms: 300, costUsd: 0.00003 },
			deepseek: { model: "opencode-go/deepseek-v4.1-flash", status: "done", reason: "", ms: 2000, costUsd: 0.0002 },
			glm: null,
			human: null,
			totalCostUsd: 0.00023,
			...over,
		});

		const list = [
			mk({ status: "done", resolution: "agreed" }),
			mk({
				status: "action",
				resolution: "tiebroken",
				needsJan: true,
				glm: {
					model: "opencode-go/glm-5.3",
					status: "action",
					picked: "jev",
					reason: "sudo",
					ms: 1500,
					costUsd: 0.001,
				},
				totalCostUsd: 0.00123,
			}),
			mk({
				status: "unknown",
				resolution: "human",
				needsJan: true,
				needsHuman: true,
				glm: {
					model: "opencode-go/glm-5.3",
					status: "unknown",
					picked: "unknown",
					reason: "unsure",
					ms: 1500,
					costUsd: 0.001,
				},
				totalCostUsd: 0.00123,
			}),
		];

		const counts = countVerdicts(list);
		assert.equal(counts.total, 3);
		assert.equal(counts.needsJan, 2);
		assert.equal(counts.needsHuman, 1);
		assert.equal(counts.action, 1);
		assert.equal(counts.done, 1);

		const ab = computeAbStats(list);
		assert.equal(ab.agreed, 1);
		assert.equal(ab.tiebroken, 1);
		assert.equal(ab.humanPending, 1);
		assert.equal(ab.glmPickedJev, 1);
		assert.equal(ab.glmUnknown, 1);
	});
});
