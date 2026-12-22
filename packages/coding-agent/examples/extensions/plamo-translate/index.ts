import type { ExtensionAPI, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";

/**
 * Japanese in, English to the model, Japanese on screen: prompts are translated to English before
 * dispatch, and assistant replies are drawn in Japanese while the session keeps the English text.
 * Replies are only translated while the `extensionRenderers.assistantText` setting is on.
 * Thinking keeps its English text, with the Japanese drawn under each shown block.
 *
 * Talks to an OpenAI-compatible server running PLaMo 3 Translate (Built with PLaMo):
 *   vllm serve pfnet/plamo-3-translate-31b-NVFP4 --trust-remote-code --served-model-name plamo-3-translate
 */
const MODEL = "plamo-3-translate";
const JAPANESE = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u;
const LETTER = /\p{L}/u;
const REQUEST_TIMEOUT_MS = 60_000;
/** After a failed request, replies draw untranslated this long instead of each frame retrying a dead server. */
const RETRY_AFTER_MS = 30_000;
/** Matches vLLM's `--max-num-seqs` in the model card; more would only wait in its queue and time out. */
const MAX_DISPLAY_REQUESTS = 4;
const CACHE_LIMIT = 5000;
/** A thinking block's last paragraph is translated once it has stopped growing for this long. */
const THINKING_SETTLE_MS = 1000;

type Lang = "ja" | "en";

export interface MarkdownBlock {
	text: string;
	/** False for fenced code and blank lines, which are never translated. */
	prose: boolean;
}

/** Splits markdown into runs of prose lines and the code fences and blank lines between them; joining the texts with "\n" gives the input back. */
export function splitMarkdown(text: string): MarkdownBlock[] {
	const blocks: MarkdownBlock[] = [];
	let fence: string | undefined;
	for (const line of text.split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		const prose = fence === undefined && marker === undefined && line.trim() !== "";
		if (fence === undefined) fence = marker;
		else if (marker?.startsWith(fence)) fence = undefined;
		const last = blocks.at(-1);
		if (last?.prose === prose) last.text += `\n${line}`;
		else blocks.push({ text: line, prose });
	}
	return blocks;
}

function needsTranslation(block: MarkdownBlock, target: Lang): boolean {
	if (!block.prose) return false;
	return target === "en" ? JAPANESE.test(block.text) : LETTER.test(block.text) && !JAPANESE.test(block.text);
}

async function translate(text: string, target: Lang): Promise<string> {
	const baseUrl = process.env.PLAMO_TRANSLATE_URL ?? "http://127.0.0.1:8000/v1";
	const response = await fetch(`${baseUrl}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: MODEL,
			messages: [{ role: "user", content: text }],
			chat_template_kwargs: { target_lang: target },
			temperature: 0,
			max_tokens: 4096,
			stop: ["<|plamo:tag|>", "<|plamo:bos|>"],
		}),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const body = (await response.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
	const choice = body.choices?.[0];
	const translated = choice?.message?.content?.trim();
	// A truncated translation would silently drop the end of the text.
	if (!translated || choice?.finish_reason !== "stop") throw new Error("incomplete translation");
	return translated;
}

export default function plamoTranslate(pi: ExtensionAPI): void {
	pi.setLabel("PLaMo Translate");

	let ui: ExtensionUIContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		ui = ctx.ui;
	});

	pi.on("input", async (event, ctx) => {
		// Commands, `!` bash and `$` eval lines are not prose for the model.
		if (/^[/!$]/.test(event.text) || !JAPANESE.test(event.text)) return;
		try {
			const blocks = splitMarkdown(event.text);
			const texts = await Promise.all(
				blocks.map(block => (needsTranslation(block, "en") ? translate(block.text, "en") : block.text)),
			);
			return { text: texts.join("\n") };
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			ctx.ui.notify(`PLaMo translation failed (${reason}); prompt sent as written.`, "warning");
		}
	});

	const cache = new Map<string, string>();
	/** Block text being translated => how to redraw each reply or thinking block showing it, by its key. */
	const waiting = new Map<string, Map<number | string, () => void>>();
	const queue: (() => void)[] = [];
	let running = 0;
	let retryAt = 0;

	async function translateForDisplay(text: string): Promise<void> {
		if (running >= MAX_DISPLAY_REQUESTS) {
			const { promise, resolve } = Promise.withResolvers<void>();
			queue.push(resolve);
			await promise;
		} else running++;
		try {
			if (Date.now() < retryAt) return;
			cache.set(text, await translate(text, "ja"));
			if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
		} catch (error) {
			retryAt = Date.now() + RETRY_AFTER_MS;
			pi.logger.warn("PLaMo translation failed; replies draw untranslated", { error });
		} finally {
			// Hand the slot to the next waiter instead of releasing it, so a new caller cannot overtake the queue.
			const next = queue.shift();
			if (next) next();
			else running--;
			const redraws = waiting.get(text) ?? [];
			waiting.delete(text);
			const pending = [...waiting.values()];
			// Redraw a reply once, when its last block lands: redrawing one already in scrollback rebuilds the scrollback.
			for (const [key, redraw] of redraws) if (!pending.some(keys => keys.has(key))) redraw();
		}
	}

	/** The block in Japanese, or `undefined` after starting its translation; `redraw` runs when it lands. */
	function japanese(text: string, key: number | string, redraw: () => void): string | undefined {
		const translated = cache.get(text);
		if (translated !== undefined) return translated;
		const redraws = waiting.get(text);
		if (redraws) redraws.set(key, redraw);
		else if (Date.now() >= retryAt) {
			waiting.set(text, new Map([[key, redraw]]));
			void translateForDisplay(text);
		}
		return undefined;
	}

	// ponytail: blocks are translated without their neighbours so finished paragraphs can be cached mid-stream;
	// pass the preceding blocks as history if terminology drifts between paragraphs.
	pi.registerAssistantTextRenderer(({ message, text, streaming }) => {
		const blocks = splitMarkdown(text);
		return blocks
			.map((block, index) => {
				// The last block of a streaming reply may still grow.
				if (!needsTranslation(block, "ja") || (streaming && index === blocks.length - 1)) return block.text;
				const { timestamp } = message;
				return japanese(block.text, timestamp, () => ui?.rerenderMessage(timestamp)) ?? block.text;
			})
			.join("\n");
	});

	/** Thinking block => its last paragraph, waiting to see whether it grows. */
	const settling = new Map<string, { text: string; timer: NodeJS.Timeout }>();

	pi.registerAssistantThinkingRenderer(({ contentIndex, thinkingIndex, text, requestRender }, theme) => {
		const key = `thinking:${contentIndex}:${thinkingIndex}`;
		const blocks = splitMarkdown(text).filter(block => needsTranslation(block, "ja"));
		const translated = blocks.flatMap((block, index) => {
			// The renderer is not told when thinking ends, so the last paragraph waits until it stops growing.
			if (index === blocks.length - 1 && !cache.has(block.text)) {
				const tail = settling.get(key);
				if (tail?.text === block.text) return [];
				clearTimeout(tail?.timer);
				const timer = setTimeout(() => {
					settling.delete(key);
					japanese(block.text, key, requestRender);
				}, THINKING_SETTLE_MS);
				settling.set(key, { text: block.text, timer });
				return [];
			}
			return japanese(block.text, key, requestRender) ?? [];
		});
		if (translated.length === 0) return undefined;
		return {
			render: width =>
				Bun.wrapAnsi(translated.join("\n\n"), width, { hard: true })
					.split("\n")
					.map(line => theme.fg("dim", line)),
		};
	});
}
