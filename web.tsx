// Web facet: registers the triage status bar chip (between session-status at 10 and headroom at 20) and translations.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { statusBarItem } from "janbam-status-bar/web";
import { messages } from "./messages.ts";
import { triagePlugin } from "./plugin.ts";
import { TriageItem } from "./triage-item.tsx";

export default defineFacet((_host, self) => {
	statusBarItem(self, {
		slot: "end",
		part: triagePlugin.id("triage"),
		order: 15,
		component: TriageItem,
	});
	self.contribute(Translations, messages.translations);
});
