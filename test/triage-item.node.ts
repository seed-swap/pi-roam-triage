// A real transcript and stored verdicts without any live model or network dependency.

import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	BACKGROUND_CONTEXT as context,
	epochNow,
	sessionOf,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { FileVaultKind } from "@earendil-works/pi-roam/v1/secrets";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	caseServer,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	testModelProvider,
	thingsStore,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { TriageVerdict } from "../contract.ts";
import { TriageStore } from "../store.ts";
import { TranscriptFixture } from "./triage-transcript/contract.ts";

/** The two test plugins sit beside triage; requiring a nested plugin is refused. */
export async function server() {
	const root = await mkdtemp(join(tmpdir(), "triage-transcript-"));
	const close = () => rm(root, { force: true, recursive: true });
	const writer = join(root, "writer");
	try {
		await cp(new URL("./triage-transcript/", import.meta.url), writer, { recursive: true });
		return { options: { plugins: [TEST_MODEL_PROVIDER, writer] }, close };
	} catch (error) {
		await close();
		throw error;
	}
}

/** Publishes a substantial answer and gives its real entry to the test's unclear verdict. */
export async function makeVerdicts(
	team: WorkspaceId,
	actionable: TriageVerdict,
	unclear: TriageVerdict,
	fullReply: string,
) {
	const t = caseServer();
	const jan = await owner(t, context);
	await t.host.root(async (ctx) => {
		const vault = await ctx.get(OneThing, { kind: FileVaultKind.name });
		await until(vault.thing, (id) => id !== "", within("the test vault", ctx));
	}, context);
	// The short reply to a clarification is deliberately too short to replace the card while the case scores it.
	const provider = await testModelProvider(t, { workspace: team, by: jan, script: ["OK."] }, context);
	const things = await thingsStore(t.host, context);
	const make = async (name: string) =>
		sessionOf(
			await things.makeWorkspace(
				{
					workspace: team,
					kind: SessionWorkspace.name,
					name,
					by: { kind: "person", person: jan.person },
					input: { model: { provider, model: ids.model("faux-1"), thinking: "off" } },
				},
				context,
			),
		);
	const backup = await make("Backup fix");
	const mystery = await make("Mystery chat");
	return t.host.root(async (ctx) => {
		const store = await ctx.get(TriageStore, {});
		const writer = await ctx.get(TranscriptFixture, { session: mystery });
		const answer = await writer.reply({ text: fullReply }, ctx);
		for (const [session, verdict] of [
			[backup, actionable],
			[mystery, { ...unclear, answer }],
		] as const) {
			const at = epochNow();
			await store.reportRun(
				{
					session,
					report: {
						current: true,
						trace: {
							turnId: verdict.turnId,
							at,
							state: "judged",
							calls: [],
							verdict: { ...verdict, judgedAt: at },
						},
					},
				},
				ctx,
			);
		}
		return { mystery, answer };
	}, context);
}
