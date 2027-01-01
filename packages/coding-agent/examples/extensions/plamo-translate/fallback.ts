import { type Api, completeSimple, type Model } from "@oh-my-pi/pi-ai";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { prompt } from "@oh-my-pi/pi-utils";
import systemPrompt from "./fallback.md" with { type: "text" };

const PROVIDER = "openai-codex";
const MODEL = "gpt-6.2-sol";
/** Texts asked for together (a form's labels, a resumed history) arrive within this time of each other. */
const COLLECT_MS = 50;
/**
 * Least time between requests for replies. The subscription stalls requests for up to a minute after
 * roughly 20 in one minute, and a streaming reply alone can finish more paragraphs than that.
 */
const PACE_MS = 4000;
/** About 10 s of output for paragraphs; the 40 of a resumed history in one request come close to its timeout. */
const MAX_TEXTS = 10;

interface Waiting {
	text: string;
	timeoutMs: number;
	resolve(translated: string): void;
	reject(error: unknown): void;
}

/** Translates with a chat model from omp's own sign-ins, many texts to a request. */
export class FallbackTranslator {
	static readonly label = `${PROVIDER}/${MODEL}`;
	readonly #models: ExtensionContext["modelRegistry"];
	/** Texts for the next request, by target language. */
	readonly #queues = new Map<string, { waiting: Waiting[]; due: number; timer: NodeJS.Timeout }>();
	#sentAt = 0;

	constructor(models: ExtensionContext["modelRegistry"]) {
		this.#models = models;
	}

	/** The model, or undefined while omp is not signed in to its provider. */
	model(): Model<Api> | undefined {
		const model = this.#models.find(PROVIDER, MODEL);
		return model && this.#models.hasConfiguredAuth(model) ? model : undefined;
	}

	/** `paced` texts wait their turn; others go at once and take the waiting ones along. */
	translate(
		model: Model<Api>,
		text: string,
		language: string,
		{ timeoutMs, paced }: { timeoutMs: number; paced?: boolean },
	): Promise<string> {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		const now = Date.now();
		const due = Math.max(now + COLLECT_MS, paced ? this.#sentAt + PACE_MS : 0);
		const queued = this.#queues.get(language);
		const waiting = queued?.waiting ?? [];
		waiting.push({ text, timeoutMs, resolve, reject });
		if (!queued || due < queued.due) {
			clearTimeout(queued?.timer);
			const timer = setTimeout(() => {
				this.#queues.delete(language);
				for (let at = 0; at < waiting.length; at += MAX_TEXTS) {
					void this.#send(model, waiting.slice(at, at + MAX_TEXTS), language);
				}
			}, due - now);
			this.#queues.set(language, { waiting, due, timer });
		}
		return promise;
	}

	async #send(model: Model<Api>, waiting: Waiting[], language: string): Promise<void> {
		this.#sentAt = Date.now();
		try {
			const message = await completeSimple(
				model,
				{
					systemPrompt: [prompt.render(systemPrompt, { language })],
					messages: [
						{ role: "user", content: JSON.stringify(waiting.map(({ text }) => text)), timestamp: this.#sentAt },
					],
				},
				{
					apiKey: this.#models.resolver(model),
					disableReasoning: true,
					signal: AbortSignal.timeout(Math.min(...waiting.map(({ timeoutMs }) => timeoutMs))),
				},
			);
			if (message.stopReason !== "stop") throw new Error(message.errorMessage ?? "incomplete translation");
			const reply = message.content.map(part => (part.type === "text" ? part.text : "")).join("");
			const translations: unknown = JSON.parse(reply);
			// A missing or extra item would put translations under the wrong texts.
			if (!Array.isArray(translations) || translations.length !== waiting.length) {
				throw new Error("incomplete translation");
			}
			for (const [index, { resolve, reject }] of waiting.entries()) {
				const translated: unknown = translations[index];
				if (typeof translated === "string" && translated.trim()) resolve(translated.trim());
				else reject(new Error("incomplete translation"));
			}
		} catch (error) {
			for (const { reject } of waiting) reject(error);
		}
	}
}
