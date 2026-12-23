import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { type ExtensionAPI, SessionManager } from "@earendil-works/pi-coding-agent";
import { createSessionRecap, readConfig } from "./index.ts";

const IDLE_MS = 1000;
const FOCUS_OUT = "\x1b[O";
const sessionModel = { provider: "test", id: "session-model" };
const smallModel = { provider: "test", id: "small" };
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15 };

interface ModelCall {
	model: unknown;
	transcript: string;
	signal: AbortSignal;
	resolve(message: unknown): void;
}

const reply = (text: string, stopReason = "stop", errorMessage?: string) => ({
	stopReason,
	errorMessage,
	content: [{ type: "text", text }],
	provider: "test",
	model: "session-model",
	usage,
});

function setup(t: TestContext, options: { mode?: string; env?: Record<string, string>; userMessages?: number } = {}) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
	const mode = options.mode ?? "tui";
	const handlers = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
	const commands = new Map<string, { handler(args: string, ctx: unknown): Promise<void> }>();
	const renderers = new Map<string, (entry: unknown, options: unknown, theme: unknown) => { render(width: number): string[] }>();
	const entries: { type: string; data: unknown }[] = [];
	const usages: { kind: string }[] = [];
	const calls: ModelCall[] = [];
	const notices: string[] = [];
	const statuses: (string | undefined)[] = [];
	const stdin = new EventEmitter();

	const session = SessionManager.inMemory();
	for (let i = 1; i <= (options.userMessages ?? 3); i++) {
		session.appendMessage({ role: "user", content: [{ type: "text", text: `REQUEST-${i}` }], timestamp: i });
	}

	const pi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) =>
			handlers.set(event, [...(handlers.get(event) ?? []), handler]),
		registerCommand: (name: string, command: { handler(args: string, ctx: unknown): Promise<void> }) => commands.set(name, command),
		registerEntryRenderer: (type: string, renderer: never) => renderers.set(type, renderer),
		appendEntry: (type: string, data: unknown) => entries.push({ type, data }),
		appendUsage: (record: { kind: string }) => usages.push(record),
	};
	const ctx = {
		mode,
		hasUI: mode === "tui" || mode === "rpc",
		isIdle: () => true,
		sessionManager: session,
		model: sessionModel,
		modelRegistry: {
			find: (provider: string, id: string) => (provider === "test" && id === "small" ? smallModel : undefined),
			hasConfiguredAuth: () => true,
			streamSimple: (model: unknown, context: { messages: { content: { text: string }[] }[] }, opts: { signal: AbortSignal }) => ({
				result: () =>
					new Promise((resolve) => {
						calls.push({ model, transcript: context.messages[0].content[0].text, signal: opts.signal, resolve });
					}),
			}),
		},
		ui: {
			notify: (message: string, level: string) => notices.push(`${level}: ${message}`),
			setStatus: (_key: string, text: string | undefined) => statuses.push(text),
		},
	};

	createSessionRecap(pi as unknown as ExtensionAPI, {
		stdin,
		env: { PI_RECAP_IDLE_MS: String(IDLE_MS), ...options.env },
	});
	const emit = (event: string, payload: object = {}) => {
		for (const handler of handlers.get(event) ?? []) handler({ type: event, ...payload }, ctx);
	};
	return {
		emit,
		recap: () => commands.get("recap")!.handler("", ctx),
		render: (data: unknown) =>
			renderers.get("recap")!({ type: "custom", customType: "recap", data }, { expanded: false }, { fg: (_color: string, text: string) => text }),
		tick: (ms: number) => t.mock.timers.tick(ms),
		stdin,
		entries,
		usages,
		calls,
		notices,
		statuses,
	};
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("stepping away after a completed turn appends one recap entry and records its cost", async (t) => {
	const h = setup(t);
	h.emit("session_start");
	h.emit("agent_settled", { aborted: false });
	h.stdin.emit("data", FOCUS_OUT);
	h.tick(IDLE_MS);
	assert.match(h.calls[0].transcript, /REQUEST-1[\s\S]*REQUEST-3/);
	assert.equal(h.calls[0].model, sessionModel);

	h.calls[0].resolve(reply("  Fixed the parser;\n\x1b[31mtests pass\x1b[0m. "));
	await flush();

	assert.deepEqual(h.entries, [
		{ type: "recap", data: { text: "Fixed the parser; tests pass.", auto: true, model: "test/session-model" } },
	]);
	assert.deepEqual(h.usages, [{ kind: "recap", provider: "test", model: "session-model", usage }]);
});

test("/recap returns before the model answers, so a second /recap is answered with a notice", async (t) => {
	const h = setup(t);
	h.emit("session_start");

	const returned = await Promise.race([h.recap().then(() => true), flush().then(() => false)]);
	assert.equal(returned, true, "the handler returns while the model call is pending");
	assert.equal(h.calls.length, 1);
	void h.recap();
	await flush();
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.notices, ["info: A recap is already being generated"]);

	h.emit("input", { source: "interactive", text: "next request" });
	assert.equal(h.calls[0].signal.aborted, true);
	h.calls[0].resolve(reply("stale"));
	await flush();
	assert.deepEqual(h.entries, []);
	assert.deepEqual(h.statuses, ["recap…", undefined]);
});

for (const [name, message] of [
	["fails", reply("", "error")],
	["returns no text", reply(" \n ")],
	["is cut off by the output limit", reply("The fix is written and next is", "length")],
] as const) {
	test(`/recap reports a model call that ${name}`, async (t) => {
		const h = setup(t);
		h.emit("session_start");
		await h.recap();
		h.calls[0].resolve(message);
		await flush();

		assert.deepEqual(h.entries, []);
		assert.equal(h.notices.length, 1);
		assert.match(h.notices[0], /^error: Recap failed/);
	});
}

test("a provider error is shown as one line without the terminal sequences it contains", async (t) => {
	const h = setup(t);
	h.emit("session_start");
	await h.recap();
	h.calls[0].resolve(reply("", "error", "provider\x1b[?1004h\x07\nnext line"));
	await flush();

	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0], /^error: Recap failed: provider.*next line$/);
	assert.doesNotMatch(h.notices[0], /[\u0000-\u001f\u007f-\u009f]/);
});

test("the warning about an unusable override does not carry its control characters to the terminal", (t) => {
	const h = setup(t, { env: { PI_RECAP_MODEL: "bad\x1b[?1049h\x07/\nmodel" } });
	h.emit("session_start");
	h.emit("agent_settled", { aborted: false });

	assert.equal(h.notices.length, 1);
	assert.match(h.notices[0], /^warning: Session recap: PI_RECAP_MODEL/);
	assert.doesNotMatch(h.notices[0], /[\u0000-\u001f\u007f-\u009f]/);
});

test("the idle time falls back to 3 minutes when unusable and stays within what a timer can hold", () => {
	assert.equal(readConfig({}).idleMs, 180_000);
	for (const unusable of ["abc", "0", "-5", ""]) assert.equal(readConfig({ PI_RECAP_IDLE_MS: unusable }).idleMs, 180_000, unusable);
	assert.equal(readConfig({ PI_RECAP_IDLE_MS: "5000" }).idleMs, 5000);
	assert.equal(readConfig({ PI_RECAP_IDLE_MS: "99999999999999" }).idleMs, 2 ** 31 - 1);
});

for (const [name, options] of [
	["automatic recaps are off", { env: { PI_RECAP_AUTO: "0" } }],
	["Pi runs in RPC mode", { mode: "rpc" }],
	["Pi runs in JSON mode", { mode: "json" }],
	["Pi runs in print mode", { mode: "print" }],
] as const) {
	test(`nothing listens and nothing is generated when ${name}`, (t) => {
		const h = setup(t, options);
		h.emit("session_start");
		assert.equal(h.stdin.listenerCount("data"), 0);

		h.emit("agent_settled", { aborted: false });
		h.stdin.emit("data", FOCUS_OUT);
		h.tick(IDLE_MS * 2);

		assert.equal(h.calls.length, 0);
	});
}

test("/recap still works with automatic recaps off", async (t) => {
	const h = setup(t, { env: { PI_RECAP_AUTO: "0" } });
	h.emit("session_start");
	await h.recap();

	assert.equal(h.calls.length, 1);
});

test("/recap outside the terminal UI makes no model call", async (t) => {
	const rpc = setup(t, { mode: "rpc" });
	rpc.emit("session_start");
	await rpc.recap();

	assert.equal(rpc.calls.length, 0);
	assert.deepEqual(rpc.notices, ["warning: /recap is available only in the interactive terminal"]);
});

test("a session that ends leaves no listener, and the next one adds exactly one", (t) => {
	const h = setup(t);
	h.emit("session_start");
	h.emit("session_shutdown", { reason: "reload" });
	assert.equal(h.stdin.listenerCount("data"), 0);

	h.emit("session_start");
	h.emit("session_start");
	assert.equal(h.stdin.listenerCount("data"), 1);
});

test("PI_RECAP_MODEL sends the recap to the named model", async (t) => {
	const h = setup(t, { env: { PI_RECAP_MODEL: "test/small" } });
	h.emit("session_start");
	await h.recap();

	assert.equal(h.calls[0].model, smallModel);
	assert.deepEqual(h.notices, []);
});

for (const override of ["small", "test/unknown"]) {
	test(`an unusable PI_RECAP_MODEL (${override}) is reported and never replaced by the session model`, async (t) => {
		const h = setup(t, { env: { PI_RECAP_MODEL: override } });
		h.emit("session_start");
		h.emit("agent_settled", { aborted: false });
		h.emit("agent_settled", { aborted: false });
		assert.equal(h.notices.length, 1, "warned once, after the first run");
		assert.match(h.notices[0], /^warning: Session recap: PI_RECAP_MODEL/);

		h.stdin.emit("data", FOCUS_OUT);
		h.tick(IDLE_MS);
		await flush();
		await h.recap();
		await flush();

		assert.equal(h.calls.length, 0);
		assert.equal(h.notices.length, 2);
		assert.match(h.notices[1], /^error: Recap failed: PI_RECAP_MODEL/);
	});
}

test("a stored recap is drawn without the terminal sequences it may contain", (t) => {
	const h = setup(t);
	const lines = h.render({ text: "safe \x1b]8;;https://evil.example\x07text\x1b]8;;\x07\x1b[?1049h\nmore" }).render(80);

	assert.doesNotMatch(lines.join("\n"), /[\u0000-\u001f\u007f-\u009f]/);
	assert.match(lines.join(" "), /※ recap: safe text/);
});
