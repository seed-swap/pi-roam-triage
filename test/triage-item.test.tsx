// The triage status bar in Chromium: exact transcript lookup, clarification and gestures for multi-label review.
// roam-test: plugins ../status-bar
// roam-test: server test/triage-item.node.ts

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { epochNow } from "@earendil-works/pi-roam/v1";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { componentPage } from "@earendil-works/pi-roam/v1/testing/component";
import { componentOf } from "@earendil-works/pi-roam/v1/web";
import { TranscriptEntryLink } from "@earendil-works/pi-roam/v1/web/transcript";
import { waitFor } from "@testing-library/dom";
import statusBarWeb from "../../status-bar/web.tsx";
import { TriageReview, type TriageVerdict } from "../contract.ts";
import { TriageItem } from "../triage-item.tsx";
import { makeVerdicts } from "./triage-item.node.ts";

/** The recorded verdict, with any per-case judge outputs overriding the defaults. */
function verdict(name: string, more: Partial<TriageVerdict>): TriageVerdict {
	return {
		turnId: `turn-${name}`,
		judgedAt: epochNow(),
		status: "done",
		resolution: "agreed",
		needsJan: false,
		needsHuman: false,
		reason: "",
		preview: "Preview text",
		jev: { model: "opencode-go/jev-1.16", status: "done", confidence: 0.94, ms: 290, costUsd: 0.00003 },
		deepseek: { model: "opencode-go/deepseek-v4.1-flash", status: "done", reason: "", ms: 2100, costUsd: 0.0002 },
		glm: null,
		human: null,
		totalCostUsd: 0.00023,
		...more,
	};
}

describe("the triage status bar item and human review sheet", () => {
	it("shows escalated and actionable counts, opens the sheet, and resolves human approval", async () => {
		const [actionable, unclear] = [
			verdict("Backup fix", {
				status: "action",
				resolution: "agreed",
				needsJan: true,
				reason: "Run sudo systemctl restart backup.timer",
				jev: { model: "opencode-go/jev-1.16", status: "action", confidence: 0.98, ms: 280, costUsd: 0.00003 },
				deepseek: {
					model: "opencode-go/deepseek-v4.1-flash",
					status: "action",
					reason: "Run sudo",
					ms: 2000,
					costUsd: 0.0002,
				},
			}),
			verdict("Mystery chat", {
				status: "unknown",
				resolution: "human",
				needsJan: true,
				needsHuman: true,
				reason: "Ambiguous fragment — needs human eyes",
				preview: "Maybe later … not sure.",
				jev: { model: "opencode-go/jev-1.16", status: "unknown", confidence: 0.44, ms: 310, costUsd: 0.00003 },
				deepseek: {
					model: "opencode-go/deepseek-v4.1-flash",
					status: "unknown",
					reason: "",
					ms: 2200,
					costUsd: 0.0002,
					error: "Rate or usage limit reached (429): Weekly limit reached",
				},
				glm: {
					model: "opencode-go/glm-5.3",
					status: "unknown",
					picked: "unknown",
					reason: "Too ambiguous",
					ms: 1900,
					costUsd: 0.0001,
				},
			}),
		];
		const page = await componentPage({
			as: "owner",
			builtIns: ["things", "transcript", "mentions", "preferences"],
			facets: [{ name: "janbam.statusbar", facet: statusBarWeb }],
			components: [
				componentOf(TranscriptEntryLink, ({ session, conversation, entry, children }) =>
					children(`/message/${session}/${conversation}/${entry}`),
				),
			],
		});
		const { mystery, answer } = await makeVerdicts(
			page.team,
			actionable,
			unclear,
			"Maybe later, after lunch, not sure.",
		);
		const calls = ({ name }: { readonly name: string }, verb: string) =>
			page.calls.log.flatMap(({ contract, method, args }) => (contract === name && method === verb ? args : []));

		page.render(<TriageItem />);
		const { user } = page;

		const segment = () => document.querySelector<HTMLButtonElement>("[data-triage-segment]");
		await waitFor(() => {
			assert.equal(segment()?.getAttribute("aria-label"), "Turn triage: 1 review, 1 need you");
			assert.equal(segment()?.textContent, "11");
		});

		await user.click(segment()!);
		await waitFor(() => assert.ok(document.querySelector("[data-triage-scorecard]")));
		assert.match(
			document.querySelector("[data-triage-sheet]")!.textContent!,
			/Run sudo systemctl restart backup\.timer/,
		);
		assert.match(document.querySelector("[data-triage-sheet]")!.textContent!, /Ambiguous fragment/);

		// A failed judge says why, instead of passing for an unsure one.
		assert.match(
			document.querySelector("[data-triage-sheet]")!.textContent!,
			/DS: failed \(Rate or usage limit reached \(429\): Weekly limit reached\)/,
		);

		// The card links to the recorded entry and reads only that entry, only when expanded.
		const sheet = document.querySelector("[data-triage-sheet]")!;
		const answerLink = [...sheet.querySelectorAll("a")].find((a) => a.textContent === "Jump to response");
		assert.equal(answerLink?.getAttribute("href"), `/message/${mystery}/${answer.conversation}/${answer.entry}`);
		const toggle = (label: string) => [...sheet.querySelectorAll("button")].find((b) => b.textContent === label)!;
		assert.match(sheet.textContent!, /Maybe later … not sure\./);
		assert.deepEqual(calls(AgentConversation, "entries"), []);
		await user.click(toggle("Show full response"));
		await waitFor(() => assert.match(sheet.textContent!, /Maybe later, after lunch, not sure\./));
		const reads = page.calls.log.filter(
			({ contract, method }) => contract === AgentConversation.name && method === "entries",
		);
		assert.ok(reads.length > 0);
		for (const { params, args } of reads) {
			assert.deepEqual(params, { session: mystery, conversation: answer.conversation });
			assert.deepEqual(args, [{ minEntry: answer.entry, maxEntry: answer.entry, limit: 1 }]);
		}
		await user.click(toggle("Hide full response"));
		await waitFor(() => assert.doesNotMatch(sheet.textContent!, /after lunch/));

		// Asking for a clearer answer keeps the card and its labels, and can't be tapped twice.
		const button = (text: string) =>
			[...document.querySelectorAll("[data-triage-clarify] button")].find((b) => b.textContent === text);
		await page.user.type(document.querySelector("[data-triage-clarify] textarea")!, "Later than what?");
		await user.click(button("Needs clarification")!);
		await waitFor(() =>
			assert.match(document.querySelector("[data-triage-sheet]")!.textContent!, /Asked for a clearer answer/),
		);
		assert.deepEqual(calls(TriageReview, "clarify"), [
			{ session: mystery, turnId: "turn-Mystery chat", note: "Later than what?" },
		]);
		assert.ok(button("Needs clarification") === undefined);

		// Drag starts on the label, and release saves that label without dismissing the review.
		const panel = document.querySelector<HTMLElement>("[data-triage-review]")!;
		const reviewButton = (prefix: string) =>
			[...panel.querySelectorAll("button")].find((item) => item.textContent?.startsWith(prefix))!;
		assert.equal(reviewButton("Finish review").disabled, true);
		await user.click(reviewButton("Question"));
		await waitFor(() => assert.equal(reviewButton("Question").getAttribute("aria-expanded"), "true"));
		await user.click(reviewButton("Question"));
		await waitFor(() => assert.equal(reviewButton("Question").getAttribute("aria-expanded"), "false"));
		assert.deepEqual(calls(TriageReview, "setScore"), []);
		const action = reviewButton("Action");
		await user.hover(action);
		await user.mouse.down();
		try {
			const slider = await page.screen.findByRole("slider");
			assert.equal(slider.getAttribute("aria-orientation"), "vertical");
			const { left, width, top, height } = slider.getBoundingClientRect();
			await user.mouse.move({ x: left + width / 2, y: top + height / 4 });
		} finally {
			await user.mouse.up();
		}
		await waitFor(() => assert.match(reviewButton("Action").textContent!, /\+0.50/));
		assert.ok(panel.querySelector("input[type=range]") === null);
		assert.equal(calls(TriageReview, "finish").length, 0);
		assert.match(segment()?.getAttribute("aria-label") ?? "", /1 review/);

		// An explicit neutral score on a different label is kept alongside the earlier score.
		await user.dblClick(reviewButton("Done"));
		await waitFor(() => assert.match(reviewButton("Done").textContent!, /0.00/));
		assert.deepEqual(calls(TriageReview, "setScore"), [
			{ session: mystery, turnId: "turn-Mystery chat", label: "action", score: 0.5 },
			{ session: mystery, turnId: "turn-Mystery chat", label: "done", score: 0 },
		]);
		await user.click(reviewButton("Finish review"));
		await waitFor(() => assert.equal(segment()?.getAttribute("aria-label"), "Turn triage: 2 need you"));
		assert.deepEqual(calls(TriageReview, "finish"), [{ session: mystery, turnId: "turn-Mystery chat" }]);
	});
});
