// The three judges on Pi Roam's real server and session worker: the session runs on another provider's model, OpenCode
// Go sits at Global as from the Pi's models.json, and a local stub answers in its place.

import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	until,
} from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { DEEPSEEK_MODEL_ID, GLM_MODEL_ID, JEV_MODEL_ID } from "../judge.ts";
import { TriageStore } from "../store.ts";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
const STATUS_BAR = fileURLToPath(new URL("../../status-bar/", import.meta.url));

let t: TestServer;
let stub: Server;
let session: SessionId;
/** The requests the stub got, as they came over the wire. */
const asked: { model: string; thinking?: unknown; reasoning_effort?: unknown; max_tokens?: unknown }[] = [];

const asServer = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => t.host.root(fn, context);

/** Scores saying `confirmation` as given and a clear no to every other ask. */
const scores = (confirmation: number) => ({
	action: -1,
	question: -1,
	confirmation,
	blocked: -1,
	waiting: -1,
	unfinished: -1,
	done: 1,
});

/** Stands in for OpenCode Go: Jev sees a pending go-ahead, DeepSeek none, and GLM sides with Jev. */
function answerTo(body: { model: string; questions?: Record<string, unknown> }): string {
	if (body.model === JEV_MODEL_ID) {
		const yes = new Set(["asks_approval", "is_complete"]);
		const answers = Object.fromEntries(
			Object.keys(body.questions ?? {}).map((id) => [id, { type: "noul", noul: yes.has(id) ? 0.98 : 0.02 }]),
		);
		return JSON.stringify({ answers, usage: { input_tokens: 10, output_tokens: 0 } });
	}
	const verdict =
		body.model === GLM_MODEL_ID
			? { scores: scores(1), picked: "jev", reason: "Offers to install it" }
			: { scores: scores(-1), reason: "" };
	const chunk = {
		id: "1",
		object: "chat.completion.chunk",
		created: 0,
		model: body.model,
		choices: [{ index: 0, delta: { role: "assistant", content: JSON.stringify(verdict) }, finish_reason: "stop" }],
		usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 },
	};
	return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

before(async () => {
	stub = createServer(async (request, response) => {
		let text = "";
		for await (const part of request) text += part;
		const body = JSON.parse(text);
		asked.push(body);
		response.setHeader("content-type", body.model === JEV_MODEL_ID ? "application/json" : "text/event-stream");
		response.end(answerTo(body));
	});
	await new Promise<void>((done) => stub.listen(0, "127.0.0.1", done));
	const baseUrl = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;

	t = await testServer({ plugins: [STATUS_BAR, PLUGIN, TEST_MODEL_PROVIDER] }, context);
	const jan = await owner(t, context);
	// A fresh Pi's vault, which the model providers need, is made a moment after its start.
	await asServer(async (ctx) => {
		const { thing } = await ctx.get(OneThing, { kind: FileVaultKind.name });
		await until(thing, (vault) => vault !== "", within("the vault", ctx));
	});
	await writeFile(
		join(t.dataDir, "models.json"),
		JSON.stringify({ providers: { "opencode-go": { baseUrl, apiKey: "test-key" } } }),
		{ mode: 0o600 },
	);

	const pi = await asServer(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx));
	const script = ["It's built and tested. Want me to install it?"];
	const provider = await testModelProvider(t, { workspace: pi, by: jan, script }, context);
	session = await asServer(async (ctx) => {
		const made = await makeWorkspace(
			await ctx.get(Things, {}),
			SessionWorkspace,
			{
				workspace: pi,
				name: "Another provider's session",
				input: { model: { provider, model: ids.model("faux-1"), thinking: "off" } },
				by: { kind: "person", person: jan.person },
			},
			ctx,
		);
		return sessionOf(made.workspace);
	});
	// The file is read live: the session's agents get OpenCode Go a moment later.
	await asServer(async (ctx) => {
		const { listed } = await ctx.get(SessionModels, { workspace: session, agents: "own" });
		await until(listed, ({ rows }) => rows.length === 2, within("OpenCode Go in the session", ctx));
	});
});

after(async () => {
	await t?.close(context);
	stub?.close();
});

it("reaches all three judges from a session that runs on none of their models", async () => {
	const stored = await asServer(async (ctx) => {
		const store = await ctx.get(TriageStore, {});
		const judged = until(store.changes, (n) => n > 0, within("the verdict", ctx));
		await (await ctx.get(SessionControl, { session })).send(
			{
				text: "Build it",
				author: { kind: "plugin", plugin: ids.plugin("test.asker"), name: "Asker" },
				requestId: "1",
			},
			ctx,
		);
		await judged;
		return store.all({}, ctx);
	});

	const verdict = stored[0]!.verdict;
	assert.deepEqual([verdict.jev.error, verdict.deepseek.error, verdict.glm?.error], [undefined, undefined, undefined]);
	assert.deepEqual(
		asked.map(({ model }) => model).toSorted(),
		[DEEPSEEK_MODEL_ID, GLM_MODEL_ID, JEV_MODEL_ID].toSorted(),
	);
	// Checked on the wire, because Pi moves a thinking level the model lacks to another one without an error.
	const wire = (id: string) => {
		const { thinking, reasoning_effort, max_tokens } = asked.find(({ model }) => model === id)!;
		return { thinking, reasoning_effort, max_tokens };
	};
	assert.deepEqual(wire(DEEPSEEK_MODEL_ID), {
		thinking: { type: "enabled" },
		reasoning_effort: "low",
		max_tokens: 8000,
	});
	assert.deepEqual(wire(GLM_MODEL_ID), { thinking: undefined, reasoning_effort: "low", max_tokens: 8000 });
	assert.equal(verdict.resolution, "tiebroken");
	assert.deepEqual(verdict.labels, ["confirmation"]);
	assert.equal(verdict.needsHuman, false);
	const archived = await asServer(async (ctx) =>
		(await ctx.get(TriageStore, {})).trace({ session, turnId: verdict.turnId }, ctx),
	);
	assert.equal(archived?.trace.state, "judged");
	assert.deepEqual(archived?.trace.verdict, verdict);
	assert.deepEqual(
		archived?.trace.calls.map(({ model }) => model),
		[JEV_MODEL_ID, DEEPSEEK_MODEL_ID, GLM_MODEL_ID],
	);
	assert.ok(archived?.trace.calls.every(({ output }) => output !== undefined));
	assert.ok(archived?.trace.conflicts?.length);
	assert.doesNotMatch(JSON.stringify(archived), /test-key/);
});
