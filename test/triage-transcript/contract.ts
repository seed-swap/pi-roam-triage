// A test-only worker writer, so a transcript read must ask for the right conversation as well as the entry.

import { method, obj, plugin, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { HistoryEntryId } from "@earendil-works/pi-roam/v1/search";

/** The fixture plugin's names. */
const fixture = plugin("triage-test.transcript");

/** Writes a real transcript entry on the case server's session worker. */
export const TranscriptFixture = fixture.remote("writer", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: { reply: method(obj({ text: str() }), obj({ conversation: ConversationKey, entry: HistoryEntryId })) },
});
