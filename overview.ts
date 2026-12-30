// Server-side triage overview: joins stored verdicts with live session names from Roam's server selection list
// without ever waking a session worker.

import {
	type Context,
	type Ctx,
	type FacetHost,
	method,
	nullable,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	type Reference,
	reportError,
	SelectionList,
	type SelectionRow,
	type SessionId,
	sessionOf,
	untilAborted,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { ServerRuntime, serveSelections } from "@earendil-works/pi-roam/v1/server";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { ListArgs, TriageCounts, TriageList, type TriageRow } from "./contract.ts";
import { triagePlugin } from "./plugin.ts";
import { computeAbStats, countVerdicts, TriageStore } from "./store.ts";

/** Every live session of this Pi, read server-side without waking workers. */
const AllSessions = triagePlugin.selection("all-sessions", {
	kinds: [SessionWorkspace],
	depth: "everything",
	sort: [],
});

/** Server-local overview combining `TriageStore` and session names. */
export const Overview = triagePlugin.local("index", {
	version: 3,
	params: {},
	members: {
		counts: nullable(TriageCounts),
		list: method(ListArgs, TriageList),
	},
});

type AsServer = <T>(fn: (root: Ctx<PiRoamPrincipal>) => Promise<T>, context: Context) => Promise<T>;

/** Serves `Overview` on `host`. */
export function serveOverview(host: FacetHost<PiRoamPrincipal>): void {
	serveSelections(host, [AllSessions]);
	host.serve(Overview, (_params, self) => {
		const runtime = self.registry(ServerRuntime);
		const store = self.get(TriageStore, {});
		const counts = self.writable<TriageCounts | null>(null);
		const asServer: AsServer = (fn, context) => runtime.value.host.root(fn, context);

		self.onLive((ctx) =>
			asServer(async (root) => {
				const sessions = await root.get(SelectionList, listOn("live"));
				const listed = await sessions.list.watch(root);
				const changed = await store.changes.watch(root);
				let running = false;
				let dirty = false;

				const recount = async () => {
					dirty = true;
					if (running) return;
					running = true;
					try {
						while (dirty) {
							dirty = false;
							const names = await sessionNames(sessions, root);
							const stored = await store.all({}, root);
							const liveVerdicts = stored
								.filter(({ session }) => names.has(session))
								.map(({ verdict }) => verdict);
							counts.set(countVerdicts(liveVerdicts));
						}
					} catch (error) {
						if (root.abortSignal?.aborted !== true) {
							reportError("triage: counting verdicts failed", error, root);
						}
					} finally {
						running = false;
					}
				};

				try {
					listed.start(async () => {
						await recount();
					});
					changed.start(async () => {
						await recount();
					});
					await recount();
					await untilAborted(root);
				} finally {
					await Promise.all([listed.stop(), changed.stop()]);
					sessions.release();
				}
			}, ctx),
		);

		return {
			counts: self.derive([counts], ([c]) => c),
			list: ({ filter }, ctx) =>
				asServer(async (root) => {
					const sessions = await root.get(SelectionList, listOn("asked"));
					const followed = await sessions.list.watch(root);
					try {
						const [names, stored, hist] = await Promise.all([
							sessionNames(sessions, root),
							store.all({}, root),
							store.history({}, root),
						]);

						const liveRows: TriageRow[] = stored
							.filter(({ session }) => names.has(session))
							.map(({ session, verdict }) => ({
								session,
								name: names.get(session) ?? session,
								verdict,
							}));

						const liveCounts = countVerdicts(liveRows.map((r) => r.verdict));
						const ab = computeAbStats(hist.map((h) => h.verdict));

						const filtered = liveRows
							.filter((row) => {
								if (filter === "human") return row.verdict.needsHuman;
								if (filter === "needs_jan") return row.verdict.needsJan;
								return true;
							})
							.sort(compareRows);

						return { counts: liveCounts, ab, sessions: filtered };
					} finally {
						await followed.stop();
						sessions.release();
					}
				}, ctx),
		};
	});
}

function listOn(use: "live" | "asked") {
	return { screen: triagePlugin.id(use), selection: AllSessions.name, workspace: PI_WORKSPACE };
}

/** Priority order: needs human eyes first, then action/blocked/question/confirmation, then newest first. */
function compareRows(a: TriageRow, b: TriageRow): number {
	const rank = (row: TriageRow): number => {
		if (row.verdict.needsHuman) return 0;
		if (row.verdict.status === "action") return 1;
		if (row.verdict.status === "blocked") return 2;
		if (row.verdict.status === "question") return 3;
		if (row.verdict.status === "confirmation") return 4;
		if (row.verdict.status === "unfinished") return 5;
		if (row.verdict.status === "waiting") return 6;
		return 7;
	};
	const diff = rank(a) - rank(b);
	return diff !== 0 ? diff : b.verdict.judgedAt - a.verdict.judgedAt;
}

/** Collects a `sessionId -> name` map from `SelectionList` without waking workers. */
async function sessionNames(
	sessions: Reference<typeof SelectionList>,
	root: Ctx<PiRoamPrincipal>,
): Promise<Map<SessionId, string>> {
	while (sessions.list.value.moreAfter) await sessions.more(root);
	const map = new Map<SessionId, string>();
	for (const row of sessions.list.value.rows as readonly SelectionRow[]) {
		map.set(sessionOf(row.row as WorkspaceId), row.name);
	}
	return map;
}
