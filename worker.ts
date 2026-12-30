// Worker facet: attaches the turn-triage observer to the session's harness and exposes a read-only triage list tool.

// Needs our fork of Pi Roam: a chat model for one call. Upstream has no such module, so this facet fails to build there.
import "@earendil-works/pi-roam/v1/janbam-fork";
import { BACKGROUND_CONTEXT, contribute, defineFacet, described, nullable, obj, opt } from "@earendil-works/pi-roam/v1";
import { SessionModels } from "@earendil-works/pi-roam/v1/providers";
import { chord, defineExtension, WorkerBusy, WorkerRuntime } from "@earendil-works/pi-roam/v1/worker";
import { answered, defineTool, HarnessPlugins, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { TypedModels } from "@earendil-works/pi-roam/v1/worker/providers";
import { RunArgs, RunsArgs, RunsResult, SessionRunReport, TriageArchive } from "./archive-contract.ts";
import { ListFilter, TriageList, TriageOverview } from "./contract.ts";
import { judgeModels } from "./judge-models.ts";
import { TriageObserver } from "./observer.ts";
import { triagePlugin } from "./plugin.ts";
import { ReadRun } from "./trace.ts";

/** Code-mode namespace advertised to agents for reading turn-triage verdicts without waking sessions. */
const NAMESPACE = {
	name: "janbam__triage",
	aliases: ["triage", "needs-jan", "verdicts"],
	description:
		"Read-only verdicts of what finished turns want from Jan (action, question, confirmation, blocked, done, unknown) plus alpha A/B stats.",
	instructions:
		"Use `janbam__triage__list` to inspect triaged finished turns and human-review escalations without waking other sessions.",
} as const;

const ListToolInput = obj({
	filter: opt(described(ListFilter, 'Which sessions to return: "needs_jan", "human", or "all" (default: "all").')),
});

const listTool = defineTool({
	name: "janbam__triage__list",
	description:
		"Read-only list of triaged finished turns across sessions (status, 1-line reason, Jev vs DeepSeek vs GLM A/B stats) without waking any session worker.",
	parameters: ListToolInput,
	structuredOutputSchema: TriageList,
	replay: "safe",
	execute: async (args, _api, context) => {
		const list = await chord(
			async (ctx) => (await ctx.get(TriageOverview, {})).list({ filter: args.filter }, ctx),
			context,
		);
		return answered(list);
	},
});

/** Find runs by session, including failures and older results. */
const runsTool = defineTool({
	name: "janbam__triage__runs",
	description:
		"List past classification runs in one session, newest first. Use the returned next cursor as before for older runs.",
	parameters: RunsArgs,
	structuredOutputSchema: RunsResult,
	replay: "safe",
	execute: async (args, _api, context) =>
		answered(await chord(async (ctx) => (await ctx.get(TriageArchive, {})).runs(args, ctx), context)),
});

/** Read one recorded run without starting a session or running judges again. */
const traceTool = defineTool({
	name: "janbam__triage__trace",
	description:
		"Read a classification run's recorded judge requests, visible responses, errors, tie-break triggers, verdict and human scores. Null means no retained record for that turn.",
	parameters: RunArgs,
	structuredOutputSchema: nullable(ReadRun),
	replay: "safe",
	execute: async (args, _api, context) =>
		answered(await chord(async (ctx) => (await ctx.get(TriageArchive, {})).trace(args, ctx), context)),
});

export default defineFacet((host) => {
	contribute(host, triagePlugin.id("observer"), (self) => {
		const { session } = self.registry(WorkerRuntime).value;
		const reportRef = self.get(SessionRunReport, { session });
		const harness = self.registry(SessionHarness);
		const chatModels = self.get(SessionModels, { workspace: session, agents: "own" });
		const typedModels = self.registry(TypedModels);

		// Do not let a normal idle sweep interrupt a judge run whose original turn already ended.
		const busy = self.writable(0);
		self.contribute(WorkerBusy, busy);
		const observer = new TriageObserver({
			session,
			harness: () => (harness.value?.closing === false ? harness.value.durable : undefined),
			judges: (models) => judgeModels(models, chatModels, () => typedModels.value),
			send: (run) => reportRef.put(run, BACKGROUND_CONTEXT),
			busy: (count) => busy.set(count),
		});

		self.open(
			async () => observer,
			() => observer.close(),
		);

		self.contribute(HarnessPlugins, [
			defineExtension({
				name: triagePlugin.id("agent"),
				namespace: NAMESPACE,
				hooks: observer.hooks,
				tools: [listTool, runsTool, traceTool],
			}),
		]);
	});
});
