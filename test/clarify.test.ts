// "Needs clarification" on Pi Roam's real server and session worker: the agent is asked once, as the owner, and its
// restated answer is judged as a new turn.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	type EpochMs,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	until,
	Workspace,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { makeWorkspace, OneThing, Things } from "@earendil-works/pi-roam/v1/server";
import { SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	ids,
	owner,
	type PagePerson,
	person,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { TriageArchive } from "../archive-contract.ts";
import { CLARIFY_PROMPT, clarifyText } from "../clarify.ts";
import { TriageReview, type TriageVerdict } from "../contract.ts";
import { TriageStore } from "../store.ts";

const PLUGIN = fileURLToPath(new URL("../", import.meta.url));
const STATUS_BAR = fileURLToPath(new URL("../../status-bar/", import.meta.url));

const UNCLEAR: TriageVerdict = {
	turnId: "unclear-turn",
	judgedAt: 1_700_000_000_000 as EpochMs,
	status: "unknown",
	resolution: "human",
	needsJan: true,
	needsHuman: true,
	reason: "Ambiguous",
	preview: "Maybe later, not sure.",
	jev: { model: "jev", status: "unknown", ms: 1, costUsd: 0 },
	deepseek: { model: "deepseek", status: "unknown", reason: "", ms: 1, costUsd: 0 },
	glm: null,
	human: null,
	totalCostUsd: 0,
};

describe("asking for clarification", () => {
	it("adds the owner's own words, and nothing for a blank note", () => {
		assert.equal(clarifyText("  Which backup?\n"), `${CLARIFY_PROMPT}\n\nWhich backup?`);
		assert.equal(clarifyText("  \n"), CLARIFY_PROMPT);
		assert.equal(clarifyText(undefined), CLARIFY_PROMPT);
	});

	let t: TestServer;
	let jan: PagePerson;
	let session: SessionId;
	let evaluator: SessionId;

	const asServer = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => t.host.root(fn, context);
	const clarify = async (turnId: string) =>
		(await t.client(jan, context)).root(
			async (ctx) => (await ctx.get(TriageReview, {})).clarify({ session, turnId }, ctx),
			context,
		);
	const answers = () =>
		asServer(async (ctx) => (await ctx.get(SessionControl, { session })).answer({ entries: 100 }, ctx));
	const seed = (turnId: string) =>
		asServer(async (ctx) =>
			(await ctx.get(TriageStore, {})).reportRun(
				{
					session,
					report: {
						current: true,
						trace: { turnId, at: UNCLEAR.judgedAt, state: "judged", calls: [], verdict: { ...UNCLEAR, turnId } },
					},
				},
				ctx,
			),
		);

	before(async () => {
		t = await testServer({ plugins: [STATUS_BAR, PLUGIN, TEST_MODEL_PROVIDER] }, context);
		jan = await owner(t, context);
		// A fresh Pi's vault, which the model provider needs, is made a moment after its start.
		await asServer(async (ctx) => {
			const { thing } = await ctx.get(OneThing, { kind: FileVaultKind.name });
			await until(thing, (vault) => vault !== "", within("the vault", ctx));
		});
		const pi = await asServer(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx));
		const script = ["Nothing is needed from you; the backup is fixed.", "Asked a second time."];
		const provider = await testModelProvider(t, { workspace: pi, by: jan, script }, context);
		const makeSession = (name: string) =>
			asServer(async (ctx) => {
				const made = await makeWorkspace(
					await ctx.get(Things, {}),
					SessionWorkspace,
					{
						workspace: pi,
						name,
						input: { model: { provider, model: ids.model("faux-1"), thinking: "off" } },
						by: { kind: "person", person: jan.person },
					},
					ctx,
				);
				return sessionOf(made.workspace);
			});
		session = await makeSession("Mystery chat");
		evaluator = await makeSession("Evaluation agent");
		await seed(UNCLEAR.turnId);
	});

	after(async () => {
		await t?.close(context);
	});

	it("reads the archive under the owner's session grant", async () => {
		const archive = await (await t.client(jan, context)).root(async (ctx) => {
			const ref = await ctx.get(TriageArchive, {});
			return ref.trace({ session, turnId: UNCLEAR.turnId }, within("the archive read", ctx));
		}, context);
		assert.equal(archive?.trace.verdict?.turnId, UNCLEAR.turnId);
	});

	it("denies the same raw archive to a signed-in caller without session Read", async () => {
		const outsider = await person(t, { name: "No source grant" }, context);
		await assert.rejects(
			(await t.client(outsider, context)).root(async (ctx) => {
				const ref = await ctx.get(TriageArchive, {});
				return ref.trace({ session, turnId: UNCLEAR.turnId }, within("the restricted trace", ctx));
			}, context),
			/no read access/,
		);
	});

	it("enforces the actual cross-session worker grant, denying before it is given and allowing after", async () => {
		const asEvaluator = await t.client({ kind: "worker", session: evaluator }, context);
		const read = () =>
			asEvaluator.root(
				async (ctx) =>
					(await ctx.get(TriageArchive, {})).trace(
						{ session, turnId: UNCLEAR.turnId },
						within("the cross-session trace", ctx),
					),
				context,
			);
		await assert.rejects(read, /Turn Triage: no read access/);
		const asJan = await t.client(jan, context);
		await asJan.root(async (ctx) => {
			const share = withTicks(await ctx.get(Workspace, { workspace: session }), "share")!;
			await share.setRole({ party: { kind: "agent", session: evaluator }, role: "viewer" }, ctx);
		}, context);
		assert.equal((await read())?.trace.verdict?.turnId, UNCLEAR.turnId);
	});

	it("refuses an answer that is no longer the one under review, without starting a run", async () => {
		await assert.rejects(clarify("older-turn"), /no longer waiting for review/);
		assert.deepEqual(await answers(), { state: "idle", answers: [] });
	});

	it("asks once in the owner's name and replaces the verdict with the restated answer's", async () => {
		const restated = asServer(async (ctx) => {
			const store = await ctx.get(TriageStore, {});
			const { changes } = store;
			const before = await until(changes, (n) => n !== undefined, ctx);
			await until(changes, (n) => n > before, within("the restated answer's verdict", ctx));
			return store.all({}, ctx);
		});
		// Two taps at once, as from two devices.
		const taps = await Promise.allSettled([clarify(UNCLEAR.turnId), clarify(UNCLEAR.turnId)]);
		assert.ok(taps.some(({ status }) => status === "fulfilled"));

		const [stored] = await restated;
		assert.notEqual(stored?.verdict.turnId, UNCLEAR.turnId);
		assert.match(stored!.verdict.preview, /Nothing is needed from you/);

		const { state, answers: given } = await answers();
		assert.equal(state, "idle");
		assert.equal(given.length, 1, "asked once");
		assert.deepEqual(given[0]!.author, { kind: "person", person: jan.person, name: jan.name });
	});

	it("refuses when the agent has answered again but that answer is not judged yet", async () => {
		await seed("previous-judgment");
		await assert.rejects(clarify("previous-judgment"), /moved on/);
		assert.equal((await answers()).answers.length, 1);
	});
	it("keeps a removed source's trace accessible to the owner but not to a formerly authorized worker", async () => {
		// Simulate the native removal contribution after the live-source tests are done.
		await asServer(async (ctx) => (await ctx.get(TriageStore, {})).forget({ session }, ctx));
		const readAs = async (principal: PiRoamPrincipal) =>
			(await t.client(principal, context)).root(
				async (ctx) =>
					(await ctx.get(TriageArchive, {})).trace(
						{ session, turnId: UNCLEAR.turnId },
						within("the removed source trace", ctx),
					),
				context,
			);
		assert.equal((await readAs(jan))?.trace.verdict?.turnId, UNCLEAR.turnId);
		await assert.rejects(() => readAs({ kind: "worker", session: evaluator }), /Turn Triage: no read access/);
	});
});
