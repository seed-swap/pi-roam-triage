// Server facet: receives per-session turn verdicts, serves read-only triage overview, and guards human approvals.

import { type AdmitSelf, allow, constant, defineFacet, deny, type PiRoamPrincipal } from "@earendil-works/pi-roam/v1";
import { admitOwner, ConfigFiles, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionRemoved } from "@earendil-works/pi-roam/v1/server/sessions";
import { SessionRunReport } from "./archive-contract.ts";
import { ArchiveConfig, serveArchive } from "./archive-server.ts";
import { askToClarify } from "./clarify.ts";
import { TriageOverview, TriageReview } from "./contract.ts";
import { Overview, serveOverview } from "./overview.ts";
import { serveTriageStore, TriageStore } from "./store.ts";

export default defineFacet((host, self) => {
	self.contribute(ConfigFiles, [ArchiveConfig]);
	serveTriageStore(host);
	serveArchive(host);
	serveOverview(host);

	host.serve(
		TriageOverview,
		(_params, principal, _admitted, self) => {
			const overview = self.get(Overview, {});
			const asking = principal.kind === "worker" ? principal.session : undefined;
			return {
				counts: self.derive([overview.counts], ([c]) => c),
				list: async (args, ctx) => {
					const { sessions, ...rest } = await overview.list(args, ctx);
					return {
						...rest,
						sessions: sessions.map((row) => (row.session === asking ? { ...row, self: true } : row)),
					};
				},
			};
		},
		{ admit: ownersAndWorkers },
	);

	host.serve(
		TriageReview,
		(_params, _principal, _admitted, self) => {
			const store = self.get(TriageStore, {});
			const runtime = self.registry(ServerRuntime);
			return {
				setScore: (args, ctx) => store.setScore(args, ctx),
				finish: (args, ctx) => store.finish(args, ctx),
				clarify: async (args, ctx) => {
					const latest = (await store.all({}, ctx)).find(({ session }) => session === args.session);
					await askToClarify(runtime.value.host, latest?.verdict, args, ctx);
					return null;
				},
			};
		},
		// Only Pi owners may resolve human escalations, override model verdicts, or ask for a clearer answer.
		{ admit: admitOwner },
	);

	host.serve(
		SessionRunReport,
		({ session }, _principal, _admitted, self) => {
			const store = self.get(TriageStore, {});
			return {
				put: (report, ctx) => store.reportRun({ session, report }, ctx),
			};
		},
		{
			// Only a session's own worker may report runs; do not copy trace payloads into method spans.
			untraced: true,
			admit: ({ session }, principal) =>
				constant(
					principal.kind === "worker" && principal.session === session
						? allow({})
						: deny("triage: only a session's own worker reports"),
				),
		},
	);

	self.contribute(SessionRemoved, async (session, ctx) => {
		await (await ctx.get(TriageStore, {})).forget({ session }, ctx);
	});
});

/** Owners and workers may read triage summaries; human approvals stay owner-only on `TriageReview`. */
function ownersAndWorkers(params: unknown, principal: PiRoamPrincipal, self: AdmitSelf) {
	return principal.kind === "worker" ? constant(allow({})) : admitOwner(params, principal, self);
}
