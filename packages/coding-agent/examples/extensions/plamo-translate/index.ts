import type { ExtensionAPI, ExtensionContext, ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";
import { parseHtmlForm, spansText } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { Element, type Node, parseHTML, Text } from "@oh-my-pi/pi-utils/dom";

/**
 * Japanese in, English to the model, Japanese on screen: prompts are translated to English before
 * dispatch, and assistant replies and shown thinking are drawn in Japanese while the session keeps
 * the English text. They are only translated while the `extensionRenderers.assistantText` setting is on.
 * `ask` forms are shown in Japanese too; the model still gets the `value`s it wrote.
 *
 * Talks to an OpenAI-compatible server running PLaMo 3 Translate (Built with PLaMo):
 *   vllm serve pfnet/plamo-3-translate-31b-NVFP4 --trust-remote-code --served-model-name plamo-3-translate
 */
const MODEL = "plamo-3-translate";
const JAPANESE = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/u;
const JAPANESE_CHARS = /[\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Han}]/gu;
const LATIN_CHARS = /\p{sc=Latin}/gu;
/**
 * A code span closes with a backtick run as long as the one that opened it, so `` `a` b `` is one span.
 * It may wrap over lines; blank lines, which it cannot cross, already end the block.
 */
const INLINE_CODE = /(?<!`)(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g;
/** Inline code and URLs: identifiers in a Japanese sentence must not make it count as English. */
const NOT_PROSE = new RegExp(`${INLINE_CODE.source}|https?:\\/\\/\\S+`, "g");
const REQUEST_TIMEOUT_MS = 60_000;
/** Nothing is on screen to answer until a form is translated, so a slow server must not hold it for long. */
const FORM_TIMEOUT_MS = 10_000;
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
		// No `$` at the end: `.` stops before the "\r" of a CRLF line, so the fence would not match.
		const [, marker, info] = /^\s*(`{3,}|~{3,})(.*)/.exec(line) ?? [];
		const prose = fence === undefined && marker === undefined && line.trim() !== "" && !/^[/!$]/.test(line);
		if (fence === undefined) fence = marker;
		else if (marker?.startsWith(fence) && info?.trim() === "") fence = undefined;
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
async function translate(
	source: string,
	target: Lang,
	signal: AbortSignal = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
): Promise<string> {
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
		signal,
	});
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	const body = (await response.json()) as { choices?: { message?: { content?: string }; finish_reason?: string }[] };
	const choice = body.choices?.[0];
	const translated = choice?.message?.content?.trim();
	// A truncated translation would silently drop the end of the text.
	if (!translated || choice?.finish_reason !== "stop") throw new Error("incomplete translation");
	const kept = [...translated.matchAll(CODE_PLACEHOLDER)].map(match => Number(match[1])).sort((a, b) => a - b);
	if (kept.length !== code.length || kept.some((index, at) => index !== at)) return source;
	const restored = translated.replace(CODE_PLACEHOLDER, (_span, index: string) => code[Number(index)] as string);
	return source.endsWith("\r") ? `${restored}\r` : restored;
}

const CODE_TAGS: Record<string, true> = { code: true, kbd: true, samp: true, tt: true };
const INLINE_TAGS: Record<string, true> = {
	...CODE_TAGS,
	a: true,
	b: true,
	em: true,
	i: true,
	mark: true,
	small: true,
	span: true,
	strong: true,
	sub: true,
	sup: true,
	u: true,
};
/** Preformatted text, diagrams and prefilled answers stay as written. */
const VERBATIM_TAGS: Record<string, true> = { pre: true, script: true, style: true, svg: true, textarea: true };
/** Attributes the form shows as text. `value` is not one: it is the answer the model reads. */
const SHOWN_ATTRIBUTES = ["placeholder", "aria-label", "yes", "no"];
/** As the native form: a radio or checkbox group with such a label gets no free-text answer added. */
const OTHER_OPTION = /^\s*other\b/i;

function inlineMarkdown(node: Node): string {
	if (node instanceof Text) return node.data;
	if (!(node instanceof Element)) return "";
	return CODE_TAGS[node.localName] ? `\`${node.textContent}\`` : node.childNodes.map(inlineMarkdown).join("");
}

/** Translates the text an `ask` form shows. Control names and submitted values are those of `html`. */
async function translateForm(html: string, signal: AbortSignal): Promise<string> {
	const { document } = parseHTML(html);
	const form = document.querySelector("form");
	if (!form) return html;
	const optionLabels = parseHtmlForm(html).fields.flatMap(field =>
		field.kind === "choice" && !field.select
			? field.options.map(option => spansText(option.label).replace(/\s+/g, " ").trim())
			: [],
	);
	const jobs: Promise<void>[] = [];
	const queue = (source: string, apply: (translated: string) => void): void => {
		const text = source.replace(/\s+/g, " ").trim();
		if (!needsTranslation({ text, prose: true }, "ja")) return;
		const shown = text.replaceAll("`", "");
		const opensOption = optionLabels.some(label => label.startsWith(shown));
		jobs.push(
			translate(text, "ja", signal).then(translated => {
				// Such an option stays in English: its translation would add or remove the group's free-text answer.
				const changesAnswers =
					opensOption && OTHER_OPTION.test(shown) !== OTHER_OPTION.test(translated.replaceAll("`", ""));
				if (!changesAnswers) apply(translated);
			}),
		);
	};
	// ponytail: a sentence is translated whole, so bold and italics inside it are lost (code is kept);
	// send them as placeholders too if forms come to rely on emphasis.
	const replaceRun = (run: Node[]): void => {
		queue(run.map(inlineMarkdown).join(""), translated => {
			const nodes = translated.split(/`([^`]+)`/).map((part, index) => {
				if (index % 2 === 0) return document.createTextNode(part);
				const code = document.createElement("code");
				code.textContent = part;
				return code;
			});
			for (const node of run.slice(1)) node.remove();
			run[0]?.replaceWith(...nodes);
		});
	};
	const visit = (element: Element): void => {
		for (const name of SHOWN_ATTRIBUTES) {
			queue(element.getAttribute(name) ?? "", translated => element.setAttribute(name, translated));
		}
		if (VERBATIM_TAGS[element.localName]) return;
		// An option without a `value` submits its text, which is about to change.
		if (element.localName === "option" && !element.hasAttribute("value")) {
			element.setAttribute("value", (element.textContent ?? "").replace(/\s+/g, " ").trim());
		}
		let run: Node[] = [];
		for (const node of element.childNodes) {
			const breaksRun =
				node instanceof Element &&
				[node, ...node.querySelectorAll("*")].some(({ localName }) => !INLINE_TAGS[localName]);
			if (!breaksRun) {
				run.push(node);
				continue;
			}
			replaceRun(run);
			run = [];
			visit(node);
		}
		replaceRun(run);
	};
	visit(form);
	await Promise.all(jobs);
	return form.outerHTML;
}

/**
 * Render hook of the replaced `ask`. Without hooks a replaced built-in draws as raw arguments; hooks that
 * throw make omp fall back to the built-in card.
 */
function drawBuiltInCard(): never {
	throw new Error("ask is drawn by the built-in card");
}

export default function plamoTranslate(pi: ExtensionAPI): void {
	pi.setLabel("PLaMo Translate");

	let ui: ExtensionUIContext | undefined;
	pi.on("session_start", (_event, ctx) => {
		ui = ctx.ui;
		// Registered here, not at load: sessions that cannot prompt the user have no `ask`, and must not gain one.
		const native = pi.getAllTools().find(tool => tool.name === "ask");
		if (!native) return;
		const ask = {
			name: native.name,
			label: "Ask",
			description: native.description,
			parameters: native.parameters,
			approval: "read" as const,
			strict: true,
			// As the native tool: it recovers a form from arguments that miss the schema.
			lenientArgValidation: true,
			touchedFiles: () => [],
			mergeCallAndResult: true,
			renderCall: drawBuiltInCard,
			renderResult: drawBuiltInCard,
			async execute(
				_id: string,
				params: unknown,
				signal: AbortSignal | undefined,
				_onUpdate: unknown,
				toolCtx: ExtensionContext,
			) {
				if (!toolCtx.invokeTool) throw new Error("The native ask tool is unavailable");
				const args = params as Record<string, unknown>;
				if (typeof args?.html !== "string" || Date.now() < retryAt) return toolCtx.invokeTool(args);
				let html = args.html;
				try {
					const timeout = AbortSignal.timeout(FORM_TIMEOUT_MS);
					html = await translateForm(html, signal ? AbortSignal.any([signal, timeout]) : timeout);
				} catch (error) {
					if (!signal?.aborted) {
						retryAt = Date.now() + RETRY_AFTER_MS;
						pi.logger.warn("PLaMo translation failed; form shown untranslated", { error });
					}
				}
				return toolCtx.invokeTool({ ...args, html });
			},
		};
		// Not from the model's call (a `tool_call` revision): that would put the Japanese form in the session.
		pi.registerTool(ask);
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
