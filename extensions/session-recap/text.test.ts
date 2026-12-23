import assert from "node:assert/strict";
import test from "node:test";
import { type SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import {
	buildTranscript,
	countUserMessages,
	plainLine,
	hasUserMessageSinceLastRecap,
	parseModelRef,
	tailTranscript,
} from "./text.ts";

const user = { type: "message", message: { role: "user" } } as SessionEntry;
const assistant = { type: "message", message: { role: "assistant" } } as SessionEntry;
const recap = { type: "custom", customType: "recap" } as SessionEntry;
const otherCustom = { type: "custom", customType: "other" } as SessionEntry;
const usage = { type: "usage", kind: "recap" } as SessionEntry;

const userMessage = (text: string) => ({ role: "user" as const, content: [{ type: "text" as const, text }], timestamp: 1 });

test("user messages are counted, other entries are not", () => {
	assert.equal(countUserMessages([user, assistant, recap, usage, user, otherCustom]), 2);
});

test("a recap is due only when a user message follows the last one", () => {
	assert.equal(hasUserMessageSinceLastRecap([user, assistant]), true);
	assert.equal(hasUserMessageSinceLastRecap([user, assistant, recap, usage, otherCustom]), false);
	assert.equal(hasUserMessageSinceLastRecap([user, recap, usage, user, assistant]), true);
	assert.equal(hasUserMessageSinceLastRecap([user, recap, user, assistant, recap, assistant]), false);
	assert.equal(hasUserMessageSinceLastRecap([]), false);
});

test("a recap is flattened to one line without styling or links", () => {
	const link = "\x1b]8;;https://evil.example\x07click\x1b]8;;\x07";
	const raw = `  fixed\tthe \x1b[31mparser\x1b[0m\n\nsee ${link} \x07now\x9b `;
	assert.equal(plainLine(raw), "fixed the parser see click now");
});

test("no control character survives, so a recap cannot change terminal modes", () => {
	const result = plainLine("before \x1b[?1004h\x1b[?1049h\x1bc\x00\x7f after");
	assert.doesNotMatch(result, /[\u0000-\u001f\u007f-\u009f]/);
	assert.match(result, /^before .*after$/);
});

test("a long recap is cut at a word boundary within the cap", () => {
	const result = plainLine("word ".repeat(200));
	assert.equal(result.length <= 400, true);
	assert.equal(result.endsWith("word…"), true);
});

test("one unbroken string is cut hard at the cap", () => {
	const result = plainLine("x".repeat(1000));
	assert.equal(result, `${"x".repeat(399)}…`);
});

test("the cap counts graphemes and never splits one", () => {
	const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
	const accented = "e\u0301";
	assert.equal(plainLine(family.repeat(5), 5), family.repeat(5));
	assert.equal(plainLine(family.repeat(6), 5), `${family.repeat(4)}…`);
	assert.equal(plainLine(accented.repeat(6), 5), `${accented.repeat(4)}…`);
});

test("only the end of a long transcript is kept, and it is marked as cut", () => {
	assert.equal(tailTranscript("short", 10), "short");
	assert.equal(tailTranscript("0123456789abc", 5), "[earlier conversation omitted]\n89abc");
	assert.equal(tailTranscript("ab\u{1F600}cd", 3), "[earlier conversation omitted]\ncd");
});

test("the transcript leaves out what context edits removed from the model's view", () => {
	const session = SessionManager.inMemory();
	session.appendMessage(userMessage("KEPT-REQUEST"));
	const omitted = session.appendMessage(userMessage("OMITTED-SECRET"));
	const replaced = session.appendMessage(userMessage("ORIGINAL-TEXT"));
	session.appendContextEdit(omitted, null);
	session.appendContextEdit(replaced, { content: [{ type: "text", text: "REPLACEMENT-TEXT" }] });
	session.appendCustomEntry("recap", { text: "EARLIER-RECAP" });

	const transcript = buildTranscript(session);

	assert.match(transcript, /KEPT-REQUEST/);
	assert.match(transcript, /REPLACEMENT-TEXT/);
	assert.doesNotMatch(transcript, /OMITTED-SECRET|ORIGINAL-TEXT|EARLIER-RECAP/);
});

test("the transcript carries the compaction summary instead of the compacted messages", () => {
	const session = SessionManager.inMemory();
	session.appendMessage(userMessage("COMPACTED-AWAY"));
	const kept = session.appendMessage(userMessage("KEPT-AFTER-COMPACTION"));
	session.appendCompaction("SUMMARY-OF-EARLIER-WORK", kept, 1000);

	const transcript = buildTranscript(session);

	assert.match(transcript, /SUMMARY-OF-EARLIER-WORK/);
	assert.match(transcript, /KEPT-AFTER-COMPACTION/);
	assert.doesNotMatch(transcript, /COMPACTED-AWAY/);
});

test("a model override must be provider/id", () => {
	assert.deepEqual(parseModelRef("anthropic/claude-haiku-5-5"), { provider: "anthropic", id: "claude-haiku-5-5" });
	assert.deepEqual(parseModelRef("router/vendor/model"), { provider: "router", id: "vendor/model" });
	for (const malformed of ["haiku", "/haiku", "anthropic/", "", " / "]) {
		assert.equal(parseModelRef(malformed), undefined, malformed);
	}
});
