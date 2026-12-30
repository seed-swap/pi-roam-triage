// Reads only the visible assistant text shared by the committed transcript and the judge.

/** Extracts text blocks, never thinking, tool arguments, or content from other roles. */
export function answerText(message: unknown): string {
	if (typeof message !== "object" || message === null || !("role" in message) || message.role !== "assistant") {
		return "";
	}
	if (!("content" in message) || !Array.isArray(message.content)) return "";
	return (message.content as unknown[])
		.flatMap((part) => {
			if (typeof part !== "object" || part === null || !("type" in part) || part.type !== "text") return [];
			return "text" in part && typeof part.text === "string" ? [part.text] : [];
		})
		.join("\n");
}
