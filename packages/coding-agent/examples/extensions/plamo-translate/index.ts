import type { ExtensionAPI, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";

/**
 * Japanese in, English to the model, Japanese on screen: prompts are translated to English before
 * dispatch, and assistant replies and shown thinking are drawn in Japanese while the session keeps
 * the English text. They are only translated while the `extensionRenderers.assistantText` setting is on.
 *
 * Talks to an OpenAI-compatible server running PLaMo 3 Translate (Built with PLaMo):
 *   vllm serve pfnet/plamo-3-translate-31b-NVFP4 --trust-remote-code --served-model-name plamo-3-translate
 */
const MODEL = "plamo-3-translate";
const JAPANESE = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u;
const JAPANESE_CHARS = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/gu;
const LATIN_CHARS = /\p{sc=Latin}/gu;
/** A code span closes with a backtick run as long as the one that opened it, so `` `a` b `` is one span. */
const INLINE_CODE = /(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g;
/** Inline code and URLs: identifiers in a Japanese sentence must not make it count as English. */
const NOT_PROSE = new RegExp(`${INLINE_CODE.source}|https?:\\/\\/\\S+`, "g");
const REQUEST_TIMEOUT_MS = 60_000;
/** After a failed request, replies draw untranslated this long instead of each frame retrying a dead server. */
const RETRY_AFTER_MS = 30_000;
/** Matches vLLM's `--max-num-seqs` in the model card; more would only wait in its queue and time out. */
const MAX_DISPLAY_REQUESTS = 4;
const CACHE_LIMIT = 5000;
// ponytail: paragraphs dropped from a full backlog stay untranslated until their reply is drawn again;
// persist the cache across restarts if resumed history should come back translated.
const MAX_BACKLOG = 200;

type Lang = "ja" | "en";

export interface MarkdownBlock {
	text: string;
	/** False for fenced code, command lines and blank lines, which are never translated. */
	prose: boolean;
}

/** The model rewrites the backticks of a term it reads as quoted (`という日本語`) into quotation marks. */
const CODE_PLACEHOLDER = /[`"'“‘「『]C(\d+)[`"'”’」』]/g;

/**
 * Splits markdown into runs of prose lines and what lies between them: code fences, blank lines, and
 * lines opening with `/`, `!` or `$` (commands, also below an explanation). Joining the texts with
 * "\n" gives the input back.
 */
export function splitMarkdown(text: string): MarkdownBlock[] {
	const blocks: MarkdownBlock[] = [];
	let fence: string | undefined;
	for (const line of text.split("\n")) {
		const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
		const prose = fence === undefined && marker === undefined && line.trim() !== "" && !/^[/!$]/.test(line);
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
	const prose = block.text.replace(NOT_PROSE, "");
	if (target === "en") return JAPANESE.test(prose);
	// An English paragraph quoting some Japanese still needs translating; a Japanese one naming English terms does not.
	return (prose.match(LATIN_CHARS)?.length ?? 0) > (prose.match(JAPANESE_CHARS)?.length ?? 0);
}

/**
 * Translates one prose block. Inline code travels as numbered stand-ins, because the model translates
 * identifiers and sometimes drops the backticks; a translation that loses a stand-in is discarded and
 * the block is returned as written.
 */
async function translate(source: string, target: Lang): Promise<string> {
	const code: string[] = [];
	const text = source.replace(INLINE_CODE, span => `\`C${code.push(span) - 1}\``);
	const baseUrl = process.env.PLAMO_TRANSLATE_URL ?? "http://127.0.0.1:8000/v1";
	const response = await fetch(`${baseUrl}/chat/completions`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			model: MODEL,
			messages: [{ role: "user", content: text }],
			// Without `form` the register drifts between paragraphs (da/dearu here, casual there).
			chat_template_kwargs: target === "ja" ? { target_lang: target, form: "polite" } : { target_lang: target },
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
	const kept = [...translated.matchAll(CODE_PLACEHOLDER)].map(match => Number(match[1])).sort((a, b) => a - b);
	if (kept.length !== code.length || kept.some((index, at) => index !== at)) return source;
	return translated.replace(CODE_PLACEHOLDER, (_span, index: string) => code[Number(index)] as string);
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
	/** Block text being translated => timestamps of the replies drawing it. */
	const waiting = new Map<string, Set<number>>();
	/** Paragraphs not sent yet, newest last. */
	const backlog: string[] = [];
	let running = 0;
	let retryAt = 0;

	function translateForDisplay(text: string): void {
		backlog.push(text);
		// Resuming a long session draws its whole history at once. Translating all of it oldest-first would
		// keep the reply being read waiting for minutes, so the newest go first and the oldest are dropped.
		if (backlog.length > MAX_BACKLOG) waiting.delete(backlog.shift() as string);
		if (running < MAX_DISPLAY_REQUESTS) {
			running++;
			void drain();
		}
	}

	async function drain(): Promise<void> {
		for (let text = backlog.pop(); text !== undefined; text = backlog.pop()) {
			if (Date.now() >= retryAt) {
				try {
					cache.set(text, await translate(text, "ja"));
					if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
				} catch (error) {
					retryAt = Date.now() + RETRY_AFTER_MS;
					pi.logger.warn("PLaMo translation failed; replies draw untranslated", { error });
				}
			}
			const replies = waiting.get(text) ?? [];
			waiting.delete(text);
			const pending = [...waiting.values()];
			// Redraw a reply once, when its last block lands: redrawing one already in scrollback rebuilds the scrollback.
			for (const reply of replies) if (!pending.some(set => set.has(reply))) ui?.rerenderMessage(reply);
		}
		running--;
	}

	// ponytail: blocks are translated without their neighbours so finished paragraphs can be cached mid-stream;
	// pass the preceding blocks as history if terminology drifts between paragraphs.
	// Thinking blocks come through here too (`kind: "thinking"`) and are translated the same way.
	pi.registerAssistantTextRenderer(({ message, text, streaming }) => {
		const blocks = splitMarkdown(text);
		return blocks
			.map((block, index) => {
				// The last block of a streaming reply may still grow.
				if (!needsTranslation(block, "ja") || (streaming && index === blocks.length - 1)) return block.text;
				const translated = cache.get(block.text);
				if (translated !== undefined) return translated;
				const replies = waiting.get(block.text);
				if (replies) replies.add(message.timestamp);
				else if (Date.now() >= retryAt) {
					waiting.set(block.text, new Set([message.timestamp]));
					translateForDisplay(block.text);
				}
				return block.text;
			})
			.join("\n");
	});
}
