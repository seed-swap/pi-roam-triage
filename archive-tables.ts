// Permanent judge records, bounded skip markers, and tombstones that outlive the session's transcript.

import { EpochMs, json, SessionId, str } from "@earendil-works/pi-roam/v1";
import { TriageVerdict } from "./contract.ts";
import { triagePlugin } from "./plugin.ts";
import { RunTrace } from "./trace.ts";

/** Original inputs and results, with review data in a separate table so finishing cannot rewrite them. */
export const Runs = triagePlugin.table("runs", {
	version: 1,
	columns: { session: SessionId, turnId: str(), position: str(), state: str(), trace: json(RunTrace, { version: 1 }) },
	key: ["session", "turnId"],
	indexes: { source_history: ["session", "position"], state_history: ["state", "position"] },
});

/** The final, potentially sparse, completed human review. */
export const RunReviews = triagePlugin.table("run-reviews", {
	version: 1,
	columns: { session: SessionId, turnId: str(), verdict: json(TriageVerdict, { version: 1 }) },
	key: ["session", "turnId"],
});

/** Only native deletion events create a tombstone; lack of access cannot reclassify a live session. */
export const DeletedSessions = triagePlugin.table("deleted-sessions", {
	version: 1,
	columns: { session: SessionId, at: EpochMs },
	key: ["session"],
});

/** Records that the bounded pre-trace history has already been saved. */
export const ArchiveMigrations = triagePlugin.table("archive-migrations", {
	version: 1,
	columns: { name: str() },
	key: ["name"],
});
