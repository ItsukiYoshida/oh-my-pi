import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import plamoTranslate, { splitMarkdown } from "../examples/extensions/plamo-translate";
import type { ModelRegistry } from "../src/config/model-registry";
import { ExtensionRuntime, loadExtensionFromFactory } from "../src/extensibility/extensions/loader";
import { ExtensionRunner } from "../src/extensibility/extensions/runner";
import type { ExtensionRows, ExtensionTheme } from "../src/extensibility/extensions/render-types";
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
const previousUrl = process.env.PLAMO_TRANSLATE_URL;

beforeEach(() => {
	requests = [];
	status = 200;
	// Stands in for PLaMo: "translates" by tagging the text with the target language.
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const body = (await request.json()) as TranslateRequest;
			requests.push(body);
			const content = `[${body.chat_template_kwargs.target_lang}] ${body.messages[0]?.content}`;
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
		render({ message: { timestamp: 7 } as AssistantMessage, contentIndex: 0, text, streaming }) ?? text;
	const renderThinking = extension.assistantThinkingRenderers[0];
	if (!renderThinking) throw new Error("Missing assistant thinking renderer");
	const theme = { fg: (_color: string, line: string) => line } as ExtensionTheme;
	/** The rows drawn under a thinking block, and a promise for its next redraw request. */
	const think = (text: string) => {
		const { promise, resolve: requestRender } = Promise.withResolvers<void>();
		const rows = renderThinking({ contentIndex: 0, thinkingIndex: 0, text, requestRender }, theme) as
			| ExtensionRows
			| undefined;
		return { rows: rows?.render(80), redraw: promise };
	};
	return { runner, notify, rerenderMessage, redrawn, draw, think };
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
	}
});

test("a Japanese prompt reaches the model in English with its code block untouched", async () => {
	const { runner } = await load();
	const prompt = "このスクリプトを直して\n\n```sh\necho こんにちは\n```\nplease";
	const result = await runner.emitInput(prompt, undefined, "interactive");
	expect(result.text).toBe("[en] このスクリプトを直して\n\n```sh\necho こんにちは\n```\nplease");
});

test("commands and prompts without Japanese are sent as written", async () => {
	const { runner } = await load();
	for (const prompt of ["/model 日本語", "!echo 日本語", "$print('日本語')", "fix the build"]) {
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

test("the paragraph still being streamed is not translated", async () => {
	const { draw, redrawn } = await load();
	expect(draw("Done with step one.\n\nNow work", true)).toBe("Done with step one.\n\nNow work");
	await redrawn;
	expect(draw("Done with step one.\n\nNow working on", true)).toBe("[ja] Done with step one.\n\nNow working on");
	expect(requests.map(request => request.messages[0]?.content)).toEqual(["Done with step one."]);
});

test("thinking gets its Japanese underneath, the last paragraph once it has stopped growing", async () => {
	const { think } = await load();
	const first = think("Check the lockfile first.\n\nThen run the");
	expect(first.rows).toBeUndefined();
	await first.redraw;
	const grown = think("Check the lockfile first.\n\nThen run the build.");
	expect(grown.rows).toEqual(["[ja] Check the lockfile first."]);
	await grown.redraw;
	expect(think("Check the lockfile first.\n\nThen run the build.").rows).toEqual([
		"[ja] Check the lockfile first.",
		"",
		"[ja] Then run the build.",
	]);
	// The half-written paragraph was never sent.
	expect(requests.map(request => request.messages[0]?.content)).toEqual([
		"Check the lockfile first.",
		"Then run the build.",
	]);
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
