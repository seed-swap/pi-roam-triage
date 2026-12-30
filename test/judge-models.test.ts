// Which provider a judge's model is taken from, and that a judge's request can't outlive its deadline.

import assert from "node:assert/strict";
import { it } from "node:test";
import type { Reference } from "@earendil-works/pi-roam/v1";
import type { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import type { Models } from "@earendil-works/pi-roam/v1/worker";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";
import { judgeModels } from "../judge-models.ts";

/** The judges' models in a session offered `rows`: what was fetched, and the options each request got. */
function world(rows: readonly { provider: string; providerName: string; models: { model: string }[] }[]) {
	const fetched: string[] = [];
	const sent: { signal?: AbortSignal; usageLabel?: string }[] = [];
	const fetch = async (provider: string, model: string) => {
		fetched.push(`${provider}/${model}`);
		return { id: model };
	};
	const send = async (_model: unknown, _context: unknown, options: { signal?: AbortSignal }) => {
		sent.push(options);
		return {};
	};
	// Stand-ins for the few members `judgeModels` reads; `until` follows a watchable, here one already complete.
	const complete = {
		value: true,
		watch: async () => ({ value: true, start: () => {}, stop: async () => {} }),
	};
	const judges = judgeModels(
		{ classify: send, completeSimple: send } as unknown as Models,
		{ complete, list: async () => rows } as unknown as Reference<typeof SessionModels>,
		() => ({ list: async () => rows, model: fetch, chat: fetch }) as unknown as TypedModelAccess,
	);
	return { judges, fetched, sent };
}

const OTHER = { provider: "other", providerName: "Other endpoint", models: [{ model: "judge" }] };
const OPENCODE = { provider: "go", providerName: "OpenCode Go", models: [{ model: "judge" }] };

it("takes a model from OpenCode Go though another provider offers the same id first, under a deadline", async () => {
	const { judges, fetched, sent } = world([OTHER, OPENCODE]);
	await judges.complete("judge", { messages: [] }, { maxTokens: 10 });
	await judges.classify("judge", { state: {}, questions: {} });
	assert.deepEqual(fetched, ["go/judge", "go/judge"]);
	assert.ok(sent.every(({ signal }) => signal instanceof AbortSignal));
	// Both kinds of call are told apart from the session's own in the usage log.
	assert.deepEqual(
		sent.map(({ usageLabel }) => usageLabel),
		["pi-roam-triage", "pi-roam-triage"],
	);
});

it("sends an answer nowhere when OpenCode Go doesn't offer the model", async () => {
	const { judges, fetched, sent } = world([OTHER]);
	await assert.rejects(judges.complete("judge", { messages: [] }, {}), /OpenCode Go offers this session no model/);
	await assert.rejects(judges.classify("judge", { state: {}, questions: {} }), /offers this session no model/);
	assert.deepEqual([fetched, sent], [[], []]);
});
