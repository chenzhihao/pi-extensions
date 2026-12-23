import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test, { type TestContext } from "node:test";
import { RecapController, type RecapControllerDeps, watchFocus } from "./controller.ts";

const IDLE_MS = 1000;

interface Call {
	signal: AbortSignal;
	resolve(text: string): void;
	reject(error: Error): void;
}

function harness(t: TestContext, overrides: Partial<RecapControllerDeps<string>> = {}, apis: ("setTimeout" | "Date")[] = ["setTimeout", "Date"]) {
	t.mock.timers.enable({ apis });
	const calls: Call[] = [];
	const log: string[] = [];
	const state = { idle: true, leafId: "leaf-1", userMessages: 3, userMessageSinceLastRecap: true };
	const controller = new RecapController<string>({
		auto: true,
		idleMs: IDLE_MS,
		snapshot: () => ({ ...state }),
		generate: (signal) =>
			new Promise<string>((resolve, reject) => {
				calls.push({ signal, resolve, reject });
			}),
		commit: (text, auto) => log.push(`commit ${auto ? "auto" : "manual"} ${text}`),
		notify: (_message, level) => log.push(`notify ${level}`),
		setStatus: (text) => log.push(text === undefined ? "status off" : "status on"),
		...overrides,
	});
	return { controller, calls, log, state, tick: (ms: number) => t.mock.timers.tick(ms) };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test("the user leaves, then the idle time passes: one recap", async (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS - 1);
	assert.equal(h.calls.length, 0);

	h.tick(1);
	h.calls[0].resolve("done");
	await flush();

	assert.deepEqual(h.log, ["commit auto done"]);
});

test("the idle time passes, then the user leaves: one recap", async (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.tick(IDLE_MS * 5);
	assert.equal(h.calls.length, 0);

	h.controller.focus(false);
	h.calls[0].resolve("done");
	await flush();

	assert.deepEqual(h.log, ["commit auto done"]);
});

test("a timer that fires before the clock reaches the idle time waits for the rest of it", (t) => {
	let now = 0;
	t.mock.method(Date, "now", () => now);
	const h = harness(t, {}, ["setTimeout"]);
	h.controller.settled(false);
	h.controller.focus(false);

	now = IDLE_MS - 1;
	h.tick(IDLE_MS);
	assert.equal(h.calls.length, 0);

	now = IDLE_MS;
	h.tick(1);
	assert.equal(h.calls.length, 1);
});

test("the timer and a focus-out at the same moment start one generation", (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS);
	h.controller.focus(true);
	h.controller.focus(false);

	assert.equal(h.calls.length, 1);
});

test("returning to the terminal does not cancel a recap that is being generated", async (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS);
	h.controller.focus(true);
	h.calls[0].resolve("done");
	await flush();

	assert.equal(h.calls[0].signal.aborted, false);
	assert.deepEqual(h.log, ["commit auto done"]);
});

for (const [name, arrange] of [
	["the terminal is focused", (h) => h.controller.focus(true)],
	["Pi is not idle", (h) => void (h.state.idle = false)],
	["the session has fewer than 3 user messages", (h) => void (h.state.userMessages = 2)],
	["no user message followed the last recap", (h) => void (h.state.userMessageSinceLastRecap = false)],
] as [string, (h: ReturnType<typeof harness>) => void][]) {
	test(`no automatic recap when ${name}`, (t) => {
		const h = harness(t);
		h.controller.settled(false);
		h.controller.focus(false);
		arrange(h);
		h.tick(IDLE_MS);

		assert.equal(h.calls.length, 0);
	});
}

test("no automatic recap when automatic recaps are off", (t) => {
	const h = harness(t, { auto: false });
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS);

	assert.equal(h.calls.length, 0);
});

test("an aborted run does not count as a completed turn", (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.settled(true);
	h.controller.focus(false);
	h.tick(IDLE_MS);

	assert.equal(h.calls.length, 0);
});

for (const outcome of ["resolves", "rejects"] as const) {
	test(`the user submits while a recap is generating, and the late call ${outcome}: nothing is shown`, async (t) => {
		const h = harness(t);
		h.controller.settled(false);
		h.controller.focus(false);
		h.tick(IDLE_MS);

		h.controller.activity();
		assert.equal(h.calls[0].signal.aborted, true);
		if (outcome === "resolves") h.calls[0].resolve("stale");
		else h.calls[0].reject(new Error("aborted"));
		await flush();

		assert.deepEqual(h.log, []);
		h.controller.focus(false);
		h.tick(IDLE_MS);
		assert.equal(h.calls.length, 1, "the old completed turn no longer counts");
	});
}

test("a recap for a branch that changed meanwhile is dropped, and tried again at the next focus-out", async (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS);
	h.state.leafId = "leaf-2";
	h.calls[0].resolve("stale");
	await flush();
	assert.deepEqual(h.log, []);

	h.controller.focus(true);
	h.controller.focus(false);
	h.calls[1].resolve("fresh");
	await flush();

	assert.deepEqual(h.log, ["commit auto fresh"]);
});

test("a failed automatic recap is silent and is not retried until the next completed turn", async (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS);
	h.calls[0].reject(new Error("no auth"));
	await flush();

	h.controller.focus(true);
	h.controller.focus(false);
	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.log, []);

	h.controller.settled(false);
	h.tick(IDLE_MS);
	assert.equal(h.calls.length, 2);
});

test("/recap ignores focus, idle time and turn count, and shows a status while it runs", async (t) => {
	const h = harness(t);
	h.state.userMessages = 1;
	h.state.userMessageSinceLastRecap = false;

	const done = h.controller.manual();
	assert.deepEqual(h.log, ["status on"]);
	h.calls[0].resolve("done");
	await done;

	assert.deepEqual(h.log, ["status on", "commit manual done", "status off"]);
});

test("/recap reports a failure and a result that came too late", async (t) => {
	const h = harness(t);
	const failed = h.controller.manual();
	h.calls[0].reject(new Error("boom"));
	await failed;
	assert.deepEqual(h.log, ["status on", "notify error", "status off"]);

	h.log.length = 0;
	const late = h.controller.manual();
	h.state.leafId = "leaf-2";
	h.calls[1].resolve("stale");
	await late;
	assert.deepEqual(h.log, ["status on", "notify warning", "status off"]);
});

test("/recap makes no model call when Pi is busy or there is nothing to recap", async (t) => {
	const h = harness(t);
	h.state.idle = false;
	await h.controller.manual();
	h.state.idle = true;
	h.state.userMessages = 0;
	await h.controller.manual();

	assert.equal(h.calls.length, 0);
	assert.deepEqual(h.log, ["notify warning", "notify info"]);
});

test("a second /recap gets a notice instead of a second model call", async (t) => {
	const h = harness(t);
	void h.controller.manual();
	await h.controller.manual();

	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.log, ["status on", "notify info"]);
});

test("/recap during an automatic recap gets a notice instead of a second model call", async (t) => {
	const h = harness(t);
	h.controller.settled(false);
	h.controller.focus(false);
	h.tick(IDLE_MS);
	await h.controller.manual();

	assert.equal(h.calls.length, 1);
	assert.deepEqual(h.log, ["notify info"]);
});

test("an automatic recap does not start while /recap is running", (t) => {
	const h = harness(t);
	h.controller.settled(false);
	void h.controller.manual();
	h.controller.focus(false);
	h.tick(IDLE_MS);

	assert.equal(h.calls.length, 1);
});

for (const outcome of ["resolves", "rejects"] as const) {
	test(`a cancelled /recap that ${outcome} late cannot disturb the /recap that replaced it`, async (t) => {
		const h = harness(t);
		const first = h.controller.manual();
		h.controller.activity();
		assert.deepEqual(h.log, ["status on", "status off"], "cancelling frees the slot and the status at once");

		const second = h.controller.manual();
		assert.equal(h.calls.length, 2, "the second /recap is not refused as busy");
		if (outcome === "resolves") h.calls[0].resolve("first");
		else h.calls[0].reject(new Error("aborted"));
		await first;
		assert.deepEqual(h.log, ["status on", "status off", "status on"], "the second status is still shown");

		await h.controller.manual();
		assert.equal(h.calls.length, 2, "the second /recap still owns the slot");
		h.calls[1].resolve("second");
		await second;

		assert.deepEqual(h.log, ["status on", "status off", "status on", "notify info", "commit manual second", "status off"]);
	});
}

for (const outcome of ["resolves", "rejects"] as const) {
	test(`after shutdown nothing touches the session, even when the model call ${outcome} late`, async (t) => {
		const h = harness(t);
		h.controller.settled(false);
		const running = h.controller.manual();
		h.log.length = 0;

		h.controller.dispose();
		assert.equal(h.calls[0].signal.aborted, true);
		assert.deepEqual(h.log, ["status off"]);
		h.log.length = 0;
		if (outcome === "resolves") h.calls[0].resolve("stale");
		else h.calls[0].reject(new Error("aborted"));
		await running;
		h.controller.focus(false);
		h.controller.settled(false);
		h.tick(IDLE_MS * 2);
		await h.controller.manual();

		assert.deepEqual(h.log, []);
		assert.equal(h.calls.length, 1);
	});
}

function focusEvents() {
	const stdin = new EventEmitter();
	const seen: boolean[] = [];
	const stop = watchFocus(stdin, (focused) => seen.push(focused));
	return { stdin, seen, stop };
}

test("focus reports are read from stdin, whole or split across chunks", () => {
	const { stdin, seen, stop } = focusEvents();
	stdin.emit("data", "\x1b[O\x1b[I");
	stdin.emit("data", "\x1b");
	stdin.emit("data", "[O");
	stdin.emit("data", "typed text \x1b[A");
	stop();

	assert.deepEqual(seen, [false, true, false]);
});

test("pasted text that contains a focus report is not one", () => {
	const { stdin, seen, stop } = focusEvents();
	stdin.emit("data", "\x1b[200~before \x1b[O after\x1b[201~");
	stop();

	assert.deepEqual(seen, []);
});

test("stopping the focus watcher leaves no listener on stdin", () => {
	const { stdin, seen, stop } = focusEvents();
	assert.equal(stdin.listenerCount("data"), 1);
	stop();
	stdin.emit("data", "\x1b[O");

	assert.equal(stdin.listenerCount("data"), 0);
	assert.deepEqual(seen, []);
});
