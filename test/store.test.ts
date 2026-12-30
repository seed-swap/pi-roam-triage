// Stored verdicts across versions: what version 1 wrote stays readable, reviewable and open to version 2's labels.

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import {
	BACKGROUND_CONTEXT as context,
	createHost,
	defineFacet,
	type EpochMs,
	type Facet,
	type Host,
	method,
	obj,
	openStore,
	type PiRoamPrincipal,
	Server,
	SessionId,
	type Static,
	sessionOf,
	sqliteBackend,
} from "@earendil-works/pi-roam/v1";
import { callerKey, openNodeSqliteDatabase } from "@earendil-works/pi-roam/v1/server";
import { ids } from "@earendil-works/pi-roam/v1/testing";
import { triagePlugin } from "../plugin.ts";
import { HistoryV1, serveTriageStore, TriageStore, VerdictsV1 } from "../store.ts";
import { TriageVerdictV1 } from "../verdict-v1.ts";

/** The store's object as version 1 served it, down to a single write: the same name means the same tables. */
const StoreV1 = triagePlugin.local("store", {
	version: 1,
	params: {},
	members: { put: method(obj({ session: SessionId, verdict: TriageVerdictV1 })) },
});

const facetV1 = defineFacet((host) => {
	host.serve(StoreV1, (_params, self) => {
		const verdicts = self.table(VerdictsV1);
		const history = self.table(HistoryV1);
		return {
			put: (row, ctx) =>
				self.tx(async (tx) => {
					tx.put(verdicts, row);
					tx.put(history, { id: "1", ...row });
					return null;
				}, ctx),
		};
	});
});

it("keeps version 1 as the installed Pi recorded it", () => {
	// Read from the live store's catalog; another value means that store would refuse to open.
	assert.equal(VerdictsV1.fingerprint, "9dac052ccc83d80b");
	assert.equal(HistoryV1.fingerprint, "4eb53c0b7a57c86a");
});

it("migrates version 1 without inventing answer links, then stores and preserves a verified answer link", async (t) => {
	const folder = await mkdtemp(join(tmpdir(), "triage-store-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const path = join(folder, "store.db");
	const session = sessionOf(ids.workspace("old"));
	const verdict: Static<typeof TriageVerdictV1> = {
		turnId: "80",
		judgedAt: 1_700_000_000_000 as EpochMs,
		status: "unknown",
		resolution: "human",
		needsJan: true,
		needsHuman: true,
		reason: "Tiebreaker model unavailable",
		preview: "Shall I put it live?",
		jev: { model: "jev", status: "unknown", rawChoice: "question", confidence: 0.5, ms: 1, costUsd: 0 },
		deepseek: { model: "deepseek", status: "question", reason: "", ms: 1, costUsd: 0 },
		glm: null,
		human: null,
		totalCostUsd: 0,
	};

	await on(path, facetV1, async (host) => {
		await (await host.get(StoreV1, {}, context)).put({ session, verdict }, context);
	});
	await on(
		path,
		defineFacet((host) => serveTriageStore(host)),
		async (host) => {
			const store = await host.get(TriageStore, {}, context);
			assert.deepEqual(await store.all({}, context), [{ session, verdict }]);
			assert.deepEqual(await store.history({}, context), [{ id: "1", session, verdict }]);

			// The very first range scan after an upgrade must see the just-backfilled legacy record.
			assert.deepEqual((await store.runs({ session }, context)).runs, [
				{ turnId: verdict.turnId, at: verdict.judgedAt, state: "legacy" },
			]);

			const answer = { conversation: ids.conversation("1"), entry: ids.entry(20) };
			const original = { ...verdict, turnId: "81", answer };
			const trace = {
				turnId: "81",
				at: verdict.judgedAt,
				state: "judged" as const,
				answer,
				verdict: original,
				calls: [],
			};
			await store.reportRun(
				{ session, report: { trace: { ...trace, state: "started", verdict: undefined }, current: false } },
				context,
			);
			assert.equal((await store.trace({ session, turnId: "81" }, context))?.trace.state, "started");
			await store.reportRun({ session, report: { trace, current: true } }, context);
			// An interrupted retry cannot overwrite a terminal record.
			await store.reportRun({ session, report: { trace: { ...trace, state: "failed" }, current: false } }, context);
			const target = { session, turnId: "81" };
			await assert.rejects(() => store.finish(target, context), /Set at least one/);
			await assert.rejects(
				() => store.setScore({ ...target, turnId: "80", label: "done", score: 1 }, context),
				/no longer waiting/,
			);
			await store.setScore({ ...target, label: "confirmation", score: 0.9 }, context);
			await store.setScore({ ...target, label: "unfinished", score: 0.5 }, context);
			await store.setScore({ ...target, label: "done", score: 0 }, context);
			const [draft] = await store.all({}, context);
			assert.equal(draft?.verdict.needsHuman, true);
			assert.deepEqual(draft?.verdict.reviewScores, { confirmation: 0.9, unfinished: 0.5, done: 0 });
			await store.finish(target, context);
			const [approved] = await store.all({}, context);
			assert.equal(approved?.verdict.status, "confirmation");
			assert.deepEqual(approved?.verdict.answer, answer);
			assert.deepEqual(
				(await store.history({}, context)).find((row) => row.verdict.turnId === "81")?.verdict.answer,
				answer,
			);
			assert.deepEqual(approved?.verdict.labels, ["confirmation", "unfinished"]);
			assert.deepEqual(approved?.verdict.human?.scores, { confirmation: 0.9, unfinished: 0.5, done: 0 });
			assert.equal(approved?.verdict.reviewScores, undefined);
			await assert.rejects(
				() => store.setScore({ ...target, label: "done", score: 1 }, context),
				/no longer waiting/,
			);
			assert.equal(approved?.verdict.needsHuman, false);
			assert.equal(approved?.verdict.needsJan, true);
			await store.forget({ session }, context);
			assert.deepEqual(await store.all({}, context), []);
			const retained = await store.trace(target, context);
			assert.deepEqual(retained?.trace, trace);
			assert.equal(retained?.trace.verdict?.resolution, "human");
			assert.equal(retained?.reviewed?.resolution, "approved");
			assert.deepEqual(retained?.reviewed?.human?.scores, { confirmation: 0.9, unfinished: 0.5, done: 0 });
			const list = await store.runs({ session }, context);
			assert.equal(list.deleted, true);
			assert.deepEqual(
				list.runs.map(({ turnId, state }) => [turnId, state]),
				[
					["81", "judged"],
					["80", "legacy"],
				],
			);
		},
	);
});

it("caps operational skips at 500 without pruning a failed classification, and paginates without duplicates", async (t) => {
	const folder = await mkdtemp(join(tmpdir(), "triage-archive-cap-"));
	t.after(() => rm(folder, { recursive: true, force: true }));
	const session = sessionOf(ids.workspace("archive"));
	const start = 1_700_000_000_000;
	await on(
		join(folder, "store.db"),
		defineFacet((host) => serveTriageStore(host)),
		async (host) => {
			const store = await host.get(TriageStore, {}, context);
			const report = (turnId: string, offset: number, state: "failed" | "skipped") =>
				store.reportRun(
					{
						session,
						report: {
							current: false,
							trace: { turnId, at: (start + offset) as EpochMs, state, calls: [] },
						},
					},
					context,
				);
			await report("old-failure", 0, "failed");
			for (let i = 1; i <= 501; i++) await report(`skip-${i}`, i, "skipped");
			assert.equal(await store.trace({ session, turnId: "skip-1" }, context), null);
			assert.equal((await store.trace({ session, turnId: "old-failure" }, context))?.trace.state, "failed");
			const seen = new Set<string>();
			let before: string | undefined;
			do {
				const page = await store.runs({ session, before }, context);
				for (const { turnId } of page.runs) {
					assert.equal(seen.has(turnId), false);
					seen.add(turnId);
				}
				before = page.next;
			} while (before !== undefined);
			assert.equal(seen.size, 501);
		},
	);
});

/** Runs `work` on a host with `facet` over the store file at `path`, and closes both after it. */
async function on(path: string, facet: Facet<PiRoamPrincipal>, work: (host: Host<PiRoamPrincipal>) => Promise<void>) {
	const store = await openStore(sqliteBackend(await openNodeSqliteDatabase(path)), context);
	const host = createHost<PiRoamPrincipal>({
		address: Server(),
		principal: { kind: "server" },
		principalKey: callerKey,
		store,
		onError: (error) => assert.fail(error.kind),
	});
	try {
		await host.load([{ name: "janbam.triage", facet }], context);
		await work(host);
	} finally {
		await host.close(context);
		await store.close(context);
	}
}
