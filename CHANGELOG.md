# Changelog

## [0.1.1]

- The judges' requests are named `pi-roam-triage` in the local usage log, apart from the session's own. This needs fork version 1.12.0.2; on 1.12.0.1 the judges work as before and nothing is logged.

## [0.1.0]

- First public release, an early alpha, under the Seed Swap Licence 1.0.
- The chat judges are told that a label with no sign in the answer is a definite no. DeepSeek often scored such labels 0, which means doubt and sent settled turns to GLM and to review.
- Both chat judges may use 8,000 tokens. DeepSeek could spend its former 1,200 on thinking alone and return nothing.
- A judge without scores shows as failed with its cause, such as the token limit, a timeout or a rate limit, instead of `unknown`.
- Preserve individual judge calls and human evaluations in a durable, access-checked archive. Agents can inspect older runs and failures without waking the source worker; session deletion does not delete the evaluation record.
- Review multiple labels on vertical −1…+1 sliders. Release saves one score, double-click resets it to zero, and **Finish review** resolves the card.
- New verdicts preserve both ends of the reply preview, can expand to the full transcript response, and link to that exact message.
- "Needs clarification" on turns awaiting review: asks the session's agent to restate its answer clearly, which is then judged again. An optional text box adds your own words.
- New label `confirmation`: the answer proposes a concrete next step and only needs your go-ahead. `question` now means it needs information or a choice.
- The judges work in every session, not only in those running on their models: each one's model is fetched for the call. Needs a Pi Roam build with `TypedModels.chat`.
- Stored verdicts move to version 2. Fixes the store refusing to open after the multi-label update changed version 1 in place.
- Alpha release: side-by-side Jev 1.16 + DeepSeek V4.1 Flash turn triage with explicit `unknown` option, GLM-5.3 tiebreaker on disagreements, human-review escalation and one-tap approval in the status bar sheet, and persistent A/B history.
