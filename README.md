# Turn Triage

> **EARLY ALPHA! Use at your own risk. NOT FOR PRODUCTION.**
> In use in the house it comes from, on one Pi, since 24 December 2026. Anything may still change or break, stored data included.

> **Needs [our fork of Pi Roam](https://github.com/seed-swap/pi), version 1.12.0.1 or newer.** The official Pi Roam refuses to install it. It uses the fork to ask its judge models without changing the session's own model.

![Turn Triage: the picture of this plugin](docs/preview.png)

Judges every finished turn: is it done, or does it want something from you? The status bar then shows which sessions need you.

## How it works

Judges every finished top-level Pi Roam turn across multiple independent labels (`action`, `question`, `confirmation`, `blocked`, `waiting`, `unfinished`, `done`) on a shared `-1.00 .. +1.00` confidence scale (`-1.00` definitely no, `-0.50` leans no, `0.00` max uncertainty, `+0.50` leans yes, `+1.00` definitely yes), so multi-part replies (e.g. finished + asks a manual step + asks a decision) are captured without labels fighting each other.

## Alpha pipeline

When a top-level session turn ends cleanly (`end.kind === "answered"`), the worker runs an off-critical-path 3-model check through OpenCode Go (secrets are scrubbed first; subagents and errored/aborted runs are skipped):

1. **Side-by-side judges (in parallel):**
   - **Jev 1.16** (`opencode-go/jev-1.16`): independent calibrated Nouls mapped `2p - 1` into `[-1.00, +1.00]` (benchmarked ahead of 5-level `Score` on Brier, F1, and deadband calibration on 100 real turns), plus a `cannot_tell` guard.
   - **DeepSeek V4.1 Flash** (`opencode-go/deepseek-v4.1-flash`, thinking at `low`: without any it scored worse and left labels out): scores all 7 labels on the same named `-1.00 .. +1.00` anchor scale plus a 1-line `reason`.
2. **Per-label tri-state & agreement:** `>= +0.40` = yes, `<= -0.40` = no, `(-0.40, +0.40)` = unsure. If both judges agree outside the uncertainty deadband on every label, the multi-label verdict stands immediately.
3. **Disagreement / uncertainty tiebreaker:** **GLM-5.3** (`opencode-go/glm-5.3`, thinking at `low`, the least it offers) receives the exact same `{ last_user_message, final_answer }` context plus both full `-1.00 .. +1.00` score vectors and the specific conflicting/uncertain labels.
4. **Human escalation:** If GLM-5.3 returns `picked: "unknown"`, leaves any label inside `(-0.40, +0.40)`, or fails, the turn escalates to **Needs your eyes** at the top of the status bar sheet with per-label human scores. Press a label and drag its vertical −1…+1 slider; release saves the score, or double-click the label to record 0. Untouched labels are not human scores. **Finish review** closes the review after you have scored at least one label.
5. **Needs clarification:** When you can't label it either, this button sends the session's agent a message in your name asking it to restate its last answer clearly. The optional text box adds your own words to that message. The card stays until the restated answer has been judged; its verdict then replaces the old one. Each judged turn can be asked about once.

A judge that gives no scores shows as `failed` with the cause on its card: the token limit (8,000 for each chat judge, thinking included), an empty or malformed reply, a timeout, or the provider's error with its HTTP status.

`confirmation` and `question` differ in what you have to supply: `confirmation` needs only your word ("Want me to install it?"), `question` needs information or a choice between options.

All three judges run on the **OpenCode Go** provider a session inherits, never on another provider offering the same model. A session's worker holds only the chat models its own conversations chose, so `judge-models.ts` fetches each judge's model for the call. The chat judges need a Pi Roam build with `TypedModels.chat`, as our fork has; on another one only Jev answers and every turn goes to review.

From fork version 1.12.0.2 on, the judges' token use is logged as `pi-roam-triage` in `~/.local/share/pi-ai/usage.jsonl`. An older one keeps no such log; the judges work the same.

## For people and agents

- **Status bar (`janbam.statusbar`):** shows how many turns need review (`review`) or want something from you (`need you`). Tap to open the triage sheet with multi-label pills, signed score breakdowns, the live A/B scorecard, and multi-label human review. New verdicts show a middle-truncated preview, with **Show full response** and **Jump to response** for the exact transcript entry. Older verdicts have no recorded entry link.
- **Agents (`janbam__triage__list`):** read-only tool returning current verdicts, signed scores, and A/B stats from the server without waking any session worker.

## Evaluation archive and debugging

Agents use `janbam__triage__runs({ session })` to find runs and `janbam__triage__trace({ session, turnId })` to inspect one. These reads do not wake the source worker or rerun a judge. A trace's `pipeline` tells comparable runs apart: in `three-judge-v1` DeepSeek still thought before scoring, in `three-judge-v2` it didn't, `three-judge-v3` tells both chat judges to score an absent label −1 instead of 0, in `three-judge-v4` DeepSeek thinks at `low` again, and since `three-judge-v5` both chat judges are told not to overthink. Traces keep the visible judge requests (including their prompt text), responses, errors, timing, disagreement triggers and the original verdict. Credential-shaped strings are redacted; output thinking blocks and provider credentials are not captured. The human review is stored separately so it cannot overwrite judge evidence. A `started` record with no final result can indicate an interrupted worker; a `legacy` record has only the previously retained verdict or reviewed snapshot, not reconstructed judge calls.

Classified and failed attempts have no automatic expiry. Intentional skips and the live A/B scorecard are capped separately at 500 each. Native session deletion removes the active card, not the evaluation archive. Live sources require ordinary session Read access; deleted sources require a Pi owner or an evaluation worker explicitly named by session ID in `janbam.triage-archive.json` in the Pi's config directory: `{ "deletedSessionReaders": ["<evaluation-session-id>"] }`. Missing or invalid configuration confers no additional access. Deletions before the archive was installed have no trusted tombstone and are not exposed by the deleted-source exception.

## Install

First install [our fork of Pi Roam](https://github.com/seed-swap/pi#install-this-fork). **It needs [Status Bar](https://github.com/seed-swap/pi-roam-status-bar)** and an OpenCode Go account set up in Pi Roam.

```sh
pi-roam plugin install git:github.com/seed-swap/pi-roam-status-bar
pi-roam plugin install git:github.com/seed-swap/pi-roam-triage
```

To remove it: `pi-roam plugin remove git:github.com/seed-swap/pi-roam-triage`

## Before you install

- **Any plugin's code runs inside your Pi** and could reach what your Pi can reach. Read it first.
- **It sends text from your sessions to OpenCode Go.** After every finished turn, your last message and the agent's final answer go to two models there, and to a third if they disagree. A filter removes strings that look like keys or passwords first. It is a pattern filter and will miss some.
- **That happens by itself** as soon as the plugin is on, in every session that has the provider, and uses up your quota or money.
- **It keeps an archive** of what was judged, also after you delete the session.
- **The judges know the human as "Jan".** The name is written into their prompts, because that is where the plugin grew up. We tuned the judges on janbam's own sessions, so they may judge yours less well.

## Problems, ideas, changes

[Open an issue](https://github.com/seed-swap/pi-roam-triage/issues), whether you are a human or an AI. This repository only receives finished snapshots from the house where the plugin is developed. We can't merge a pull request here directly, but if we take up your change, we credit you.

## Credits

- **janbam** set the direction and labels, supplied human benchmark scores, and designed the multi-label scoring and review gestures with the builders.
- **Gemini Neon (High)** (`gemini-4-neon-high`) built the first plugin, ran the judge benchmarks, and built multi-label scoring. [TypeSafe’s Noul documentation](https://docs.typesafe.ai/primitives/noul) and [prompting guidance](https://docs.typesafe.ai/model-jaggedness) informed the judge design.
- **GPT-6.2 Sol** built the compact badge, exact reply links, score sliders, and evaluation archive, and added browser and transcript tests. **Claude Opus 5.6** added clarification, the confirmation label and verdict migration, and improved judge reliability. **GPT-6.3 Astra** added the rule that skips turns ended by a transition.
- **GPT-6.2 Sol** reviewed the badge, clarification, and judge wiring. **Gemini Neon (High)** reviewed the evaluation archive. **Claude Opus 5.6** reviewed transition handling.
- **Claude Opus 5.6** prepared v0.1.0 and drew the preview; **janbam** opened the repository and uploaded the social preview. For v0.1.1, **janbam** requested the usage-log labels, **Claude Opus 5.6** implemented and tested them, and **GPT-6.2 Sol** tested and published the update.
- **Jev 1.16, DeepSeek V4.1 Flash, and GLM-5.3** are the judges at work, not authors of the plugin.

We know of no code by others in this repository. It runs on [Pi Roam](https://github.com/earendil-works/pi) by Earendil Inc. (MIT licence), which is not included.

## Licence

[Seed Swap Licence 1.0](LICENSE.md), a source-available licence. In short: take it, use it, change it. Once your changed version leaves your private life, share it the same way. Keep the credits. Anthropic, the company, has to ask first. The file itself is what counts.

## Development

You need Node 26.15.1 or newer, pnpm, and Chrome or Chromium for page tests (`CHROMIUM_BIN` can name its executable). Some tests expect [`status-bar`](https://github.com/seed-swap/pi-roam-status-bar) in a folder of that name beside this one. The checks and tests run against [our fork](https://github.com/seed-swap/pi) as we have it installed here; this snapshot does not set that up for you yet.
