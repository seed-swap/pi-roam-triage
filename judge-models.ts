// The judges' models on a session's worker. A worker holds only the chat models its own conversations chose, so each
// judge's model is fetched from the inherited OpenCode Go provider for the call it is needed for.

import { BACKGROUND_CONTEXT, type Context, type Reference, until, withAbortSignal } from "@earendil-works/pi-roam/v1";
import type { ModelId, ProviderId, SessionModels } from "@earendil-works/pi-roam/v1/providers";
import type { Models } from "@earendil-works/pi-roam/v1/worker";
import type { TypedModelAccess } from "@earendil-works/pi-roam/v1/worker/providers";

/** The only provider that judges: answers go to no other, even one offering a model of the same id. */
const PROVIDER_NAME = "OpenCode Go";
/** How long one judge may take, finding its model included: a stalled response ends in review instead of never. */
export const JUDGE_MS = 120_000;

/**
 * Names the judges' requests in the local usage log, apart from the session's own. Pi Roam reads it from fork version
 * 1.12.0.2 on; an older one ignores it. Kept as a value of its own because the types of an older one don't know the
 * option and would refuse it written into a call.
 */
const LOGGED = { usageLabel: "pi-roam-triage" };

/** The judges' models by id; a call throws when the session's agents may not use the model. */
export type JudgeModels = {
	classify(id: string, context: Parameters<Models["classify"]>[1]): ReturnType<Models["classify"]>;
	complete(
		id: string,
		context: Parameters<Models["completeSimple"]>[1],
		options: Parameters<Models["completeSimple"]>[2],
	): ReturnType<Models["completeSimple"]>;
};

/** The judges' models over the session's `models`; `chat` lists its chat models, `typed` fetches one for a call. */
export function judgeModels(
	models: Models,
	chat: Reference<typeof SessionModels>,
	typed: () => TypedModelAccess | undefined,
): JudgeModels {
	const access = () => {
		const now = typed();
		if (now === undefined) throw new Error("The session's models are not loaded");
		return now;
	};

	return {
		classify: async (id, context) => {
			const signal = AbortSignal.timeout(JUDGE_MS);
			const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const offer = offered(await access().list("classifier", undefined, ctx), id);
			return models.classify(await access().model(offer.provider, offer.model, "classifier", ctx), context, {
				...LOGGED,
				signal,
			});
		},
		complete: async (id, context, options) => {
			const signal = AbortSignal.timeout(JUDGE_MS);
			const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const offer = await offeredChat(chat, id, ctx);
			const model = await access().chat(offer.provider, offer.model, ctx);
			return models.completeSimple(model, context, { ...options, ...LOGGED, signal });
		},
	};
}

/** Chat model `id` as the session's providers offer it, once they are all listed. */
async function offeredChat(chat: Reference<typeof SessionModels>, id: string, ctx: Context) {
	await until(chat.complete, (complete) => complete === true, ctx);
	const list = chat.list;
	if (list === undefined) throw new Error("This worker may not list the session's models");
	return offered(await list({}, ctx), id);
}

/** Model `id` of OpenCode Go among `rows`; throws naming what is missing. */
function offered(
	rows: readonly {
		readonly provider: ProviderId;
		readonly providerName: string;
		readonly models: readonly { readonly model: ModelId }[];
	}[],
	id: string,
): { readonly provider: ProviderId; readonly model: ModelId } {
	for (const { provider, providerName, models } of rows) {
		const found = providerName === PROVIDER_NAME ? models.find(({ model }) => model === id) : undefined;
		if (found !== undefined) return { provider, model: found.model };
	}
	throw new Error(`${PROVIDER_NAME} offers this session no model ${id}`);
}
