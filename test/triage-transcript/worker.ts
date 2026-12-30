// A transcript branch with an assistant answer, written through Durable as the session would write it.

import { allow, constant, defineFacet, deny, until } from "@earendil-works/pi-roam/v1";
import { conversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AssistantEntry, fauxAssistantMessage, fauxText } from "@earendil-works/pi-roam/v1/worker";
import { SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { TranscriptFixture } from "./contract.ts";

export default defineFacet((host) => {
	host.serve(
		TranscriptFixture,
		(_params, _principal, _admitted, self) => {
			const open = self.registry(SessionHarness);
			return {
				reply: async ({ text }, ctx) => {
					const harness = await until(open, (value) => value !== undefined, ctx);
					if (harness === undefined) throw new Error("the fixture session has no harness");
					const branch = await harness.durable.createConversation({ ownership: { kind: "ownerless" } }, ctx);
					const entry = await harness.durable.commit(
						(tx) =>
							tx.appendEntry(AssistantEntry, branch.id, { model: [fauxAssistantMessage([fauxText(text)])] }),
						ctx,
					);
					return { conversation: conversationKey(branch.id), entry: entry.id };
				},
			};
		},
		{ admit: (_params, principal) => constant(principal.kind === "server" ? allow({}) : deny("test server only")) },
	);
});
