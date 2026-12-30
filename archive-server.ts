// Authorizes access to full run evidence without reaching the source session's worker.

import {
	allow,
	arr,
	type Ctx,
	constant,
	deny,
	type FacetHost,
	forbidden,
	obj,
	type PiRoamPrincipal,
	SessionId,
	until,
} from "@earendil-works/pi-roam/v1";
import {
	callerKey,
	configFile,
	defineConfigFile,
	OwnerAccess,
	ServerRuntime,
	SessionAccess,
} from "@earendil-works/pi-roam/v1/server";
import { TriageArchive } from "./archive-contract.ts";
import { TriageStore } from "./store.ts";

/** A local owner-managed allowlist for evaluation workers reading source sessions that no longer exist. */
export const ArchiveConfig = defineConfigFile({
	name: "janbam.triage-archive.json",
	format: "jsonc",
	schema: obj({ deletedSessionReaders: arr(SessionId, { max: 100 }) }),
	display: {},
	reporters: [],
});

/** Keep row-level archive authority separate from the broader attention-queue access. */
export function serveArchive(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(
		TriageArchive,
		(_params, principal, _admitted, self) => {
			const store = self.get(TriageStore, {});
			const runtime = self.registry(ServerRuntime);
			const config = self.follow(configFile(self, ArchiveConfig).attach);
			const caller = callerKey(principal);
			const check = async (session: SessionId, ctx: Ctx<PiRoamPrincipal>) => {
				if (await store.deleted({ session }, ctx)) {
					if (principal.kind === "person") {
						const access = await ctx.get(OwnerAccess, { callerKey: caller });
						try {
							if (await until(access.owner, (value) => value !== undefined, ctx)) return;
						} finally {
							access.release();
						}
					}
					const policy = config.value;
					if (
						principal.kind === "worker" &&
						policy?.layers.pi.kind === "read" &&
						policy.problems.length === 0 &&
						policy.layers.pi.value.deletedSessionReaders.includes(principal.session)
					)
						return;
				} else {
					// The worker route may ask only about its own session. Ask from the server with the authenticated
					// caller's key, so cross-session reads get exactly that caller's real Read ticks, never the server's.
					const readable = await runtime.value.host.root(async (root) => {
						const access = await root.get(SessionAccess, { session, callerKey: caller });
						try {
							await until(access.answer, (value) => value !== undefined, root);
							return access.answer.value?.ticks.includes("read") === true;
						} finally {
							access.release();
						}
					}, ctx);
					if (readable) return;
				}
				throw forbidden("Turn Triage: no read access to that source session's archive");
			};

			// Check again after the database read, which may have overlapped a change of access or deletion.
			const authorized = async <T>(session: SessionId, ctx: Ctx<PiRoamPrincipal>, read: () => Promise<T>) => {
				await check(session, ctx);
				const result = await read();
				await check(session, ctx);
				return result;
			};
			return {
				runs: (args, ctx) => authorized(args.session, ctx, () => store.runs(args, ctx)),
				trace: (args, ctx) => authorized(args.session, ctx, () => store.trace(args, ctx)),
			};
		},
		{
			admit: (_params, principal) =>
				constant(
					principal.kind === "person" || principal.kind === "worker"
						? allow({})
						: deny("Triage archive requires a person or agent"),
				),
			untraced: true,
		},
	);
}
