import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import plamoTranslate, { splitMarkdown } from "../examples/extensions/plamo-translate";
import type { ModelRegistry } from "../src/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { ExtensionUIContext } from "../src/extensibility/extensions/types";
import { SessionManager } from "../src/session/session-manager";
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
const previousUrl = process.env.PLAMO_TRANSLATE_URL;

beforeEach(() => {
	requests = [];
	status = 200;
	dropsCode = false;
	quotesCode = undefined;
	// Stands in for PLaMo: "translates" by tagging the text with the target language.
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as TranslateRequest;
			requests.push(body);
			let text = body.messages[0]?.content ?? "";
			if (quotesCode) text = text.replace(/`(C\d+)`/g, `${quotesCode[0]}$1${quotesCode[1]}`);
			const content = `[${body.chat_template_kwargs.target_lang}] ${dropsCode ? text.replaceAll("`", "") : text}`;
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

async function load() {
	const runtime = new ExtensionRuntime();
	const extension = await loadExtensionFromFactory(plamoTranslate, process.cwd(), new EventBus(), runtime);
	const runner = new ExtensionRunner(
		[extension],
		runtime,
		process.cwd(),
		SessionManager.inMemory(process.cwd()),
		{} as ModelRegistry,
	);
	const notify = vi.fn<ExtensionUIContext["notify"]>();
	const { promise: redrawn, resolve } = Promise.withResolvers<number>();
	const rerenderMessage = vi.fn<ExtensionUIContext["rerenderMessage"]>(resolve);
	const ui = { notify, rerenderMessage } as unknown as ExtensionUIContext;
	runner.initialize(noopExtensionActions(), noopContextActions(), undefined, ui);
	await runner.emit({ type: "session_start" });
	const render = extension.assistantTextRenderers[0];
	if (!render) throw new Error("Missing assistant text renderer");
	const draw = (text: string, streaming = false) =>
		render({ message: { timestamp: 7 } as AssistantMessage, contentIndex: 0, kind: "text", text, streaming }) ?? text;
	return { runner, notify, rerenderMessage, redrawn, draw };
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
