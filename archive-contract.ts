// The archive is separate from the attention queue. Read one source session at a time.

import { arr, bool, method, nullable, obj, opt, Server, SessionId, type Static, str } from "@earendil-works/pi-roam/v1";
import { triagePlugin } from "./plugin.ts";
import { ReadRun, RunSummary, RunTrace, TurnId } from "./trace.ts";

/** A bounded page of runs, with a cursor independent of the current/latest verdict. */
export const RunsArgs = obj({ session: SessionId, before: opt(str({ max: 180 })) });
/** The small index used to find a trace without disclosing raw prompts in listings. */
export const RunsResult = obj({ deleted: bool(), runs: arr(RunSummary, { max: 25 }), next: opt(str({ max: 180 })) });
/** A run's exact address; ids are only unique within a session. */
export const RunArgs = obj({ session: SessionId, turnId: TurnId });
/** A run's exact address. */
export type RunArgs = Static<typeof RunArgs>;

/** Agent-facing archive reads, protected independently from the legacy overview. */
export const TriageArchive = triagePlugin.remote("archive", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { runs: method(RunsArgs, RunsResult), trace: method(RunArgs, nullable(ReadRun)) },
});

/** The worker reports its own trace and whether the verdict is still current, atomically. */
export const ReportRun = obj({ trace: RunTrace, current: bool() });
/** The worker's report. */
export type ReportRun = Static<typeof ReportRun>;

/** A session worker may only submit records for its own session. */
export const SessionRunReport = triagePlugin.remote("run-report", {
	version: 1,
	params: { session: SessionId },
	hostAddress: () => Server(),
	admission: obj({}),
	methods: { put: method(ReportRun) },
});
