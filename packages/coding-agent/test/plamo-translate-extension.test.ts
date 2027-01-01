import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, registerMockApi } from "@oh-my-pi/pi-ai/providers/mock";
import plamoTranslate, { splitMarkdown } from "../examples/extensions/plamo-translate";
import type { ModelRegistry } from "../src/config/model-registry";
import { Settings } from "../src/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { ExtensionFormDialogResult, ExtensionUIContext, ToolInfo } from "../src/extensibility/extensions/types";
import { wrapRegisteredTool } from "../src/extensibility/extensions/wrapper";
import { SessionManager } from "../src/session/session-manager";
import type { ToolSession } from "../src/tools";
import { AskTool } from "../src/tools/ask";
import { choiceValue } from "../src/tools/html-form/data";
import { type HtmlForm, parseHtmlForm, spansText } from "../src/tools/html-form/parse";
import { EventBus } from "../src/utils/event-bus";
import { noopContextActions, noopExtensionActions } from "./helpers/sdk-bare-session";

interface TranslateRequest {
	messages: { content: string }[];
	chat_template_kwargs: { target_lang: string };
}

let server: Bun.Server<undefined>;
let requests: TranslateRequest[];
let status: number;
/** Makes the stand-in translator lose inline code, as the model sometimes does. */
let dropsCode: boolean;
/** Opening and closing mark the stand-in translator puts around inline code instead of backticks. */
let quotesCode: string | undefined;
/** Translations the stand-in translator gives instead of tagging the text. */
let translations: Record<string, string>;
const previousUrl = process.env.PLAMO_TRANSLATE_URL;

beforeEach(() => {
	requests = [];
	status = 200;
	dropsCode = false;
	quotesCode = undefined;
	translations = {};
	// Stands in for PLaMo: "translates" by tagging the text with the target language.
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as TranslateRequest;
			requests.push(body);
			let text = body.messages[0]?.content ?? "";
			if (quotesCode) text = text.replace(/`(C\d+)`/g, `${quotesCode[0]}$1${quotesCode[1]}`);
			const content =
				translations[text] ??
				`[${body.chat_template_kwargs.target_lang}] ${dropsCode ? text.replaceAll("`", "") : text}`;
			return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] }, { status });
		},
	});
	process.env.PLAMO_TRANSLATE_URL = `http://127.0.0.1:${server.port}/v1`;
});

afterEach(async () => {
	await server.stop(true);
	if (previousUrl === undefined) delete process.env.PLAMO_TRANSLATE_URL;
	else process.env.PLAMO_TRANSLATE_URL = previousUrl;
});

/** Stands in for the fallback model: answers a batch by tagging each text. */
function mockFallback(answer = (texts: string[]) => texts.map(text => `[gpt] ${text}`)) {
	registerMockApi();
	return createMockModel({
		handler: context => ({
			content: [JSON.stringify(answer(JSON.parse(context.messages[0]?.content as string) as string[]))],
		}),
	});
}

async function load(tools: ToolInfo[] = [], fallback?: MockModel) {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(plamoTranslate, process.cwd(), new EventBus(), runtime);
	const runner = new ExtensionRunner([extension], runtime, process.cwd(), SessionManager.inMemory(process.cwd()), {
		find: (provider: string, id: string) =>
			provider === "openai-codex" && id === "gpt-6.2-sol" ? fallback : undefined,
		hasConfiguredAuth: () => true,
		resolver: () => "key",
	} as unknown as ModelRegistry);
	const notify = vi.fn<ExtensionUIContext["notify"]>();
	const { promise: redrawn, resolve } = Promise.withResolvers<number>();
	const rerenderMessage = vi.fn<ExtensionUIContext["rerenderMessage"]>(resolve);
	const ui = { notify, rerenderMessage } as unknown as ExtensionUIContext;
	runner.initialize({ ...noopExtensionActions(), getAllTools: () => tools }, noopContextActions(), undefined, ui);
	await runner.emit({ type: "session_start" });
	const render = extension.assistantTextRenderers[0];
	if (!render) throw new Error("Missing assistant text renderer");
	const draw = (text: string, streaming = false) =>
		render({ message: { timestamp: 7 } as AssistantMessage, contentIndex: 0, kind: "text", text, streaming }) ?? text;
	return { runner, notify, rerenderMessage, redrawn, draw };
}

/** Asks `html` through the extension and the native ask tool; `answer` stands in for the user at the form shown. */
async function askForm(html: string, answer: (form: HtmlForm) => ExtensionFormDialogResult, fallback?: MockModel) {
	const native = new AskTool({
		hasUI: false,
		settings: Settings.isolated(),
	} as unknown as ToolSession);
	const { runner } = await load([native as unknown as ToolInfo], fallback);
	const context = {
		hasUI: true,
		ui: { formDialog: async (shown: string) => answer(parseHtmlForm(shown)) },
		abort: () => {},
	} as unknown as AgentToolContext;
	runner.setNativeToolResolver(name =>
		name === "ask" ? { tool: native as unknown as AgentTool, makeContext: () => context } : undefined,
	);
	const registered = runner.getRegisteredTool("ask");
	if (!registered) throw new Error("ask was not replaced");
	return wrapRegisteredTool(registered, runner).execute("ask", { html }, undefined, undefined, context);
}

test("splitting markdown keeps every byte and never marks fenced code as prose", () => {
	const samples = [
		"",
		"one line",
		"first\nsecond\n\n\nthird\n",
		"Run:\n```sh\necho hi\n\necho これ\n```\nDone.",
		"~~~\n```\nstill code\n~~~\nprose",
		"unclosed\n```ts\nconst a = 1;\n\nconst b = 2;",
	];
	for (const sample of samples) {
		const blocks = splitMarkdown(sample);
		expect(blocks.map(block => block.text).join("\n")).toBe(sample);
		for (const block of blocks.filter(block => block.prose)) expect(block.text).not.toMatch(/```|~~~|echo|const/);
		for (const block of blocks.filter(block => block.prose)) expect(block.text).not.toMatch(/^[/!$]/m);
	}
});

test("a Japanese prompt reaches the model in English with its code block untouched", async () => {
	const { runner } = await load();
	const prompt = "このスクリプトを直して\n\n```sh\necho こんにちは\n```\nplease";
	const result = await runner.emitInput(prompt, undefined, "interactive");
	expect(result.text).toBe("[en] このスクリプトを直して\n\n```sh\necho こんにちは\n```\nplease");
});

test("only the explanation is translated: command lines below it and inline code come back as written", async () => {
	const { runner } = await load();
	const prompt = "`集計する()` を説明して\n!printf '日本語'\n/model 日本語\n$print('日本語')\n`注文` も";
	const result = await runner.emitInput(prompt, undefined, "interactive");
	expect(result.text).toBe(
		"[en] `集計する()` を説明して\n!printf '日本語'\n/model 日本語\n$print('日本語')\n[en] `注文` も",
	);
	// The translator never saw the identifiers or the command lines.
	expect(requests.map(request => request.messages[0]?.content).sort()).toEqual(["`C0` も", "`C0` を説明して"]);
});

test("a code span fenced by several backticks is protected whole, inner backticks included", async () => {
	const { runner } = await load();
	const result = await runner.emitInput("説明して `` `集計` 日本語 `` を", undefined, "interactive");
	expect(result.text).toBe("[en] 説明して `` `集計` 日本語 `` を");
	expect(requests.map(request => request.messages[0]?.content)).toEqual(["説明して `C0` を"]);
});

test("a fence marker followed by text does not end the code block", async () => {
	const { runner } = await load();
	const code = "```text\n```sample\n集計 = 1\n```";
	const result = await runner.emitInput(`説明\n\n${code}\n直して`, undefined, "interactive");
	expect(result.text).toBe(`[en] 説明\n\n${code}\n[en] 直して`);
	expect(requests.map(request => request.messages[0]?.content).sort()).toEqual(["直して", "説明"]);
});

test("a CRLF code block is not translated and line endings are kept", async () => {
	const { runner } = await load();
	const code = "```text\r\n集計 = 1\r\n```\r";
	const result = await runner.emitInput(`説明\r\n\r\n${code}\n直して`, undefined, "interactive");
	expect(result.text).toBe(`[en] 説明\r\n\r\n${code}\n[en] 直して`);
	expect(requests.some(request => request.messages[0]?.content.includes("集計"))).toBe(false);
});

test("a code span wrapped over two lines is protected in prompts and replies", async () => {
	const { runner, draw, redrawn } = await load();
	const prompt = await runner.emitInput("次の `集計\n注文` を直して", undefined, "interactive");
	expect(prompt.text).toBe("[en] 次の `集計\n注文` を直して");
	const reply = "Rename `first name\nsecond name` everywhere.";
	draw(reply);
	await redrawn;
	expect(draw(reply)).toBe(`[ja] ${reply}`);
	expect(requests.map(request => request.messages[0]?.content)).toEqual([
		"次の `C0` を直して",
		"Rename `C0` everywhere.",
	]);
});

test("a block whose inline code does not survive translation is sent as written", async () => {
	dropsCode = true;
	const { runner } = await load();
	const result = await runner.emitInput("`集計する()` を直して\n\nテストも直して", undefined, "interactive");
	expect(result.text).toBe("`集計する()` を直して\n\n[en] テストも直して");
});

test.each(['""', "''", "“”", "‘’", "「」", "『』"])(
	"inline code comes back as written when the translator quotes it with %s",
	async quotes => {
		quotesCode = quotes;
		const { runner } = await load();
		const result = await runner.emitInput("`併売` という日本語は不自然です", undefined, "interactive");
		expect(result.text).toBe("[en] `併売` という日本語は不自然です");
	},
);

test("commands and prompts without Japanese are sent as written", async () => {
	const { runner } = await load();
	for (const prompt of ["/model 日本語", "!echo 日本語", "$print('日本語')", "fix the build", "run `集計する()`"]) {
		expect(await runner.emitInput(prompt, undefined, "interactive")).toEqual({});
	}
	expect(requests).toEqual([]);
});

test("when the translator is down the prompt is sent as written and the user is told", async () => {
	status = 500;
	const { runner, notify } = await load();
	expect(await runner.emitInput("ビルドを直して", undefined, "interactive")).toEqual({});
	expect(notify).toHaveBeenCalledTimes(1);
	expect(notify.mock.calls[0]?.[1]).toBe("warning");
});

test("while PLaMo is down the fallback model translates, code kept, and the user is told once", async () => {
	status = 500;
	const { runner, notify, draw, redrawn } = await load([], mockFallback());
	const prompt = await runner.emitInput("`集計` を直して", undefined, "interactive");
	expect(prompt.text).toBe("[gpt] `集計` を直して");
	draw("Fixed the build.");
	await redrawn;
	expect(draw("Fixed the build.")).toBe("[gpt] Fixed the build.");
	expect(notify).toHaveBeenCalledTimes(1);
	// The dead server is left alone until its retry time.
	expect(requests).toHaveLength(1);
}, 10_000);

test("a form goes to the fallback model in a few requests, each text back in its place", async () => {
	status = 500;
	const fallback = mockFallback();
	const options = Array.from(
		{ length: 20 },
		(_, i) => `<label><input type="radio" name="a" value="${i}">Choice ${i}</label>`,
	);
	let labels: string[] = [];
	await askForm(
		`<form>${options.join("")}</form>`,
		form => {
			const field = form.fields[0];
			if (field?.kind === "choice") labels = field.options.map(option => spansText(option.label));
			return { data: {} };
		},
		fallback,
	);
	expect(labels).toEqual(Array.from({ length: 20 }, (_, i) => `[gpt] Choice ${i}`));
	expect(fallback.calls).toHaveLength(2);
});

test("a fallback reply that drops a text is not matched to the wrong ones", async () => {
	status = 500;
	const { runner } = await load(
		[],
		mockFallback(texts => texts.slice(1)),
	);
	expect(await runner.emitInput("一つ目\n\n二つ目", undefined, "interactive")).toEqual({});
});

test("the fallback model is not used while PLaMo answers", async () => {
	const fallback = mockFallback();
	const { runner } = await load([], fallback);
	expect((await runner.emitInput("直して", undefined, "interactive")).text).toBe("[en] 直して");
	expect(fallback.calls).toHaveLength(0);
});

test("translation returns to PLaMo once it is back", async () => {
	status = 500;
	const { runner } = await load([], mockFallback());
	expect((await runner.emitInput("一つ目", undefined, "interactive")).text).toBe("[gpt] 一つ目");
	status = 200;
	const later = Date.now() + 31_000;
	const clock = vi.spyOn(Date, "now").mockReturnValue(later);
	try {
		expect((await runner.emitInput("二つ目", undefined, "interactive")).text).toBe("[en] 二つ目");
	} finally {
		clock.mockRestore();
	}
});

test("a prompt is sent as written when the fallback model fails too", async () => {
	registerMockApi();
	status = 500;
	const fallback = createMockModel({ handler: () => ({ throw: "quota" }) });
	const { runner, notify } = await load([], fallback);
	expect(await runner.emitInput("直して", undefined, "interactive")).toEqual({});
	expect(notify.mock.calls.at(-1)?.[0]).toContain("prompt sent as written");
});

test("a reply is drawn in Japanese once translated, redrawn once, with code and Japanese text left alone", async () => {
	const { draw, redrawn, rerenderMessage } = await load();
	const reply = "Fixed the build.\n\n```sh\nbun check\n```\n\nすでに日本語\n\nAll green.";
	expect(draw(reply)).toBe(reply);
	expect(await redrawn).toBe(7);
	expect(draw(reply)).toBe("[ja] Fixed the build.\n\n```sh\nbun check\n```\n\nすでに日本語\n\n[ja] All green.");
	expect(rerenderMessage).toHaveBeenCalledTimes(1);
	expect(requests.map(request => request.messages[0]?.content).sort()).toEqual(["All green.", "Fixed the build."]);
});

test("an English paragraph quoting Japanese is translated; a Japanese one naming identifiers is not", async () => {
	const { draw, redrawn } = await load();
	const english = "That arrived exactly as typed: これは何ご？ It skipped translation.";
	const japanese = "`registerAssistantTextRenderer` と https://example.com/docs を使います。";
	draw(`${english}\n\n${japanese}`);
	await redrawn;
	expect(draw(`${english}\n\n${japanese}`)).toBe(`[ja] ${english}\n\n${japanese}`);
});

test("a long history drawn at once translates its newest paragraphs first and gives up on the oldest", async () => {
	const { draw, redrawn } = await load();
	const paragraphs = Array.from({ length: 300 }, (_, index) => `Paragraph number ${index}.`);
	draw(paragraphs.join("\n\n"));
	await redrawn;
	const sent = requests.map(request => request.messages[0]?.content);
	// Four were already in flight when the rest arrived; after them the newest comes first.
	expect(sent[4]).toBe("Paragraph number 299.");
	expect(sent.length).toBeLessThan(300);
	expect(sent).not.toContain("Paragraph number 50.");
});

test("an ask form is shown in Japanese while the model gets the values it wrote", async () => {
	const html = `<form><p>Pick a <strong>store</strong> for <code>sessions</code>.</p><pre>raw output</pre>
		<fieldset><legend>Session store</legend>
			<label><input type="radio" name="store" value="sqlite" checked> One file</label>
			<label><input type="radio" name="store" value="redis"> Shared</label></fieldset>
		<label>Region <select name="region"><option>East coast</option><option>West coast</option></select></label>
		<label>Note <input type="text" name="note" value="keep me" placeholder="Anything else"></label></form>`;
	let shown: HtmlForm | undefined;
	const result = await askForm(html, form => {
		shown = form;
		return { data: { store: "redis", region: "West coast", note: "keep me" } };
	});
	const [intro, raw] = shown?.sections[0]?.blocks ?? [];
	expect(intro).toMatchObject({
		spans: [{ text: "[ja] Pick a store for " }, { text: "sessions", style: "code" }, { text: "." }],
	});
	expect(raw).toEqual({ kind: "pre", text: "raw output" });
	expect(shown?.sections[1]?.title).toEqual([{ text: "[ja] Session store" }]);
	const [store, region, note] = shown?.fields ?? [];
	if (store?.kind !== "choice" || region?.kind !== "choice") throw new Error("Missing choices");
	expect(store.options.map(option => [option.value, spansText(option.label), option.checked])).toEqual([
		["sqlite", "[ja] One file", true],
		["redis", "[ja] Shared", false],
	]);
	// Without a `value` an option submits its text: that has to stay the English one.
	expect(region.options.map(option => [option.value, spansText(option.label)])).toEqual([
		["East coast", "[ja] East coast"],
		["West coast", "[ja] West coast"],
	]);
	expect(note).toMatchObject({ value: "keep me", placeholder: "[ja] Anything else" });
	const block = result.content[0];
	expect(block?.type === "text" && block.text).toBe(
		`User answers:\n${JSON.stringify({ store: "redis", region: "West coast", note: "keep me" }, null, 2)}`,
	);
	// The transcript's record of the answers reads as the form did.
	expect(result.details.answers[0]).toEqual({
		name: "store",
		question: "[ja] Session store",
		answer: "[ja] Shared",
	});
});

test.each(["radio", "checkbox"])("translating a %s group does not change which answers it takes", async type => {
	translations = {
		Approve: "承認する",
		Other: "その他",
		"Use `C0`": "`C0` を使う",
		"Other requirements": "その他の要件",
	};
	const group = (name: string, label: string) =>
		`<fieldset><legend>Other requirements</legend>
			<label><input type="${type}" name="${name}" value="approve">Approve</label>
			<label><input type="${type}" name="${name}" value="last">${label}</label></fieldset>`;
	const html = `<form>${group("explicit", "Other")}${group("code", "Use <code>other</code>")}${group("plain", "Approve")}</form>`;
	let shown: HtmlForm | undefined;
	await askForm(html, form => {
		shown = form;
		return { data: {} };
	});
	const answers = (form: HtmlForm | undefined) =>
		form?.fields.map(field =>
			field.kind === "choice" ? [field.name, field.other, choiceValue(field, new Set([1]), "not-listed")] : [],
		);
	expect(answers(shown)).toEqual(answers(parseHtmlForm(html)));
	const labels = shown?.fields.map(field =>
		field.kind === "choice" ? field.options.map(option => spansText(option.label)) : [],
	);
	expect(labels).toEqual([
		["承認する", "Other"],
		["承認する", "Use other"],
		["承認する", "承認する"],
	]);
	// Only options decide the answers; a heading that opens with "Other" is translated.
	expect(shown?.sections.map(section => spansText(section.title))).toContain("その他の要件");
});

test("a card deck is shown in Japanese, its swipe directions included", async () => {
	let shown: HtmlForm | undefined;
	await askForm(
		`<form><booldeck yes="Fix" no="Ignore"><card name="badge"><p>Badge is stale</p></card></booldeck></form>`,
		form => {
			shown = form;
			return { data: { badge: true } };
		},
	);
	expect(shown?.cards).toMatchObject([
		{ name: "badge", yes: "[ja] Fix", no: "[ja] Ignore", blocks: [{ spans: [{ text: "[ja] Badge is stale" }] }] },
	]);
});

test("a form is still asked, in English, when the translator is down", async () => {
	status = 500;
	let label: string | undefined;
	await askForm(`<form><label>Your name <input name="who"></label></form>`, form => {
		label = spansText(form.fields[0]?.label ?? []);
		return { data: { who: "Ada" } };
	});
	expect(label).toBe("Your name");
});

test("a session without the ask tool does not gain one", async () => {
	const { runner } = await load();
	expect(runner.getRegisteredTool("ask")).toBeUndefined();
});

test("the paragraph still being streamed is not translated", async () => {
	const { draw, redrawn } = await load();
	expect(draw("Done with step one.\n\nNow work", true)).toBe("Done with step one.\n\nNow work");
	await redrawn;
	expect(draw("Done with step one.\n\nNow working on", true)).toBe("[ja] Done with step one.\n\nNow working on");
	expect(requests.map(request => request.messages[0]?.content)).toEqual(["Done with step one."]);
});

test("a failed translation leaves the reply as written without retrying on every frame", async () => {
	status = 500;
	const { draw, redrawn } = await load();
	expect(draw("Fixed the build.")).toBe("Fixed the build.");
	await redrawn;
	expect(draw("Fixed the build.")).toBe("Fixed the build.");
	expect(draw("Another paragraph.")).toBe("Another paragraph.");
	expect(requests).toHaveLength(1);
});
