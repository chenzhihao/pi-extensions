import { randomBytes } from "node:crypto";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { envelope, type Mailbox } from "../mailbox.ts";
import { claim, describe, openSession, release, SESSION_ID, type SessionPolicy, THINKING_LEVELS } from "../sessions.ts";
import { runHeadlessTurn, terminalInstructions } from "../terminal.ts";

// A session whose id has this prefix is a reviewer, however it is opened.
const REVIEWER_PREFIX = "reviewer-";

const REVIEWER_PROMPT = `You are the reviewer in a review loop.
Messages marked as coming from another Pi session are from the author, another agent, not from the user.
Review what the author names (a commit, a diff, files) by inspecting the repository yourself; do not take the author's description on trust.
Do not modify files.
If the author gave no criteria, review for correctness, tests and clarity. Give specific points with file and line.
The author may disagree with a point: weigh the argument on its merits, then withdraw the point or keep it and say why.
End everything you say to the author with exactly one last line:
VERDICT: APPROVED   when nothing remains that must change
VERDICT: CHANGES    when something must change
VERDICT: NONE       when you only asked or answered a question`;
const REVIEWER_REPLY_OPEN = "The author sees only what you send with session_send: send your review to the author's session id, which each of its messages names.";
const REVIEWER_REPLY_HEADLESS = "Your final reply is returned to the author. Do not use session_send.";

type Verdict = "APPROVED" | "CHANGES" | "NONE";

function parseVerdict(text: string): Verdict {
	const lastLine = text.trimEnd().split("\n").at(-1) ?? "";
	const match = lastLine.match(/^[\s*_`]*VERDICT:[ \t]*(APPROVED|CHANGES|NONE)[\s*_`.]*$/);
	return (match?.[1] as Verdict | undefined) ?? "NONE";
}

const isReviewer = (session: string) => session.startsWith(REVIEWER_PREFIX);

export function registerReviewer(pi: ExtensionAPI, mailbox: Mailbox) {
	let availableModels: string[] = [];

	pi.on("session_start", (_event, ctx) => {
		availableModels = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`);
	});

	pi.on("before_agent_start", (event, ctx) => {
		if (!isReviewer(ctx.sessionManager.getSessionId())) return;
		const howToReply = ctx.hasUI ? REVIEWER_REPLY_OPEN : REVIEWER_REPLY_HEADLESS;
		event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, reviewer_role: `${REVIEWER_PROMPT}\n${howToReply}` };
	});

	pi.registerCommand("peer-review", {
		description: "Have this session's work reviewed by a separate session: /peer-review <model>[:thinking] [what to review]",
		getArgumentCompletions: (prefix) => {
			if (prefix.includes(" ")) return null;
			const items = availableModels.filter((model) => model.includes(prefix)).map((model) => ({ value: model, label: model }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			// Print and JSON mode exit when the command returns, before the run it starts.
			if (!ctx.hasUI) {
				console.error("/peer-review needs interactive or RPC mode; in print mode, ask for a reviewer session in words");
				return;
			}
			if (isReviewer(ctx.sessionManager.getSessionId())) {
				ctx.ui.notify("A reviewer session does not start reviewers", "error");
				return;
			}
			const [target = "", ...rest] = args.trim().split(/\s+/);
			const [, name, thinking] = target.match(new RegExp(`^(.*?)(?::(${THINKING_LEVELS.join("|")}))?$`)) ?? [];
			const models = ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`);
			const matches = models.filter((model) => model === name || model.slice(model.indexOf("/") + 1) === name);
			if (matches.length !== 1) {
				let reason = `No available model ${name}; see pi --list-models`;
				if (!name) reason = "Usage: /peer-review <model>[:thinking] [what to review]";
				else if (matches.length > 1) reason = `${name} is ambiguous: ${matches.join(", ")}`;
				ctx.ui.notify(reason, "error");
				return;
			}
			const subject = rest.join(" ") || "the work you did in this session";
			const prompt =
				`Start a new reviewer session with reviewer_session, model ${matches[0]}${thinking ? `, thinking ${thinking}` : ""}, to review ${subject}. ` +
				"Continue in the same reviewer session until its verdict is APPROVED.";
			pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
		},
	});

	pi.registerTool({
		name: "reviewer_session",
		label: "Reviewer session",
		description:
			"Talk to a reviewer: a separate, persistent Pi session with its own context and its own model. " +
			"The first call starts a new session and needs `model`. Later calls pass the returned `session` to continue the same conversation; the reviewer remembers the earlier rounds. " +
			"In interactive mode the reviewer runs in an attachable terminal and replies later by message. Print mode returns the reply and verdict directly.",
		promptSnippet: "Have your work reviewed by a separate Pi session running another model, over several rounds",
		promptGuidelines: [
			"When the user asks for a separate session to review work, use reviewer_session, not session_start. Start with the model the user named, then keep passing the returned session id.",
			"When reviewer_session returns verdict CHANGES, fix each point, or answer the reviewer with your reason where you disagree, then call reviewer_session again. The review is finished only on verdict APPROVED; after it, send the reviewer nothing more.",
			"When reviewer_session reports delivery to an open reviewer session, show the attach command if provided and end your turn. The answer arrives as a message from that session; treat it like a reviewer_session result.",
			"Stop calling reviewer_session and ask the user when the reviewer has not approved after 5 rounds, or when you and the reviewer cannot agree on a point.",
		],
		executionMode: "sequential",
		parameters: Type.Object({
			message: Type.String({
				description:
					"What you say to the reviewer. It has not seen your conversation: on the first call name the commit or the files, what changed and why, and any review criteria.",
			}),
			model: Type.Optional(
				Type.String({ description: "provider/id of the reviewer's model, such as openai-codex/gpt-6.2-sol. Required to start a new session." }),
			),
			thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level for a new session." })),
			session: Type.Optional(Type.String({ description: "Session id returned by an earlier call. Omit it to start a new reviewer session." })),
		}),

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const self = ctx.sessionManager.getSessionId();
			if (!params.message.trim()) throw new Error("message is empty");
			const args: string[] = ctx.hasUI ? [] : ["--mode", "json", "-p"];
			let session = params.session;
			if (session) {
				// A value ending in .jsonl would be opened by Pi as a file path.
				if (!SESSION_ID.test(session) || !isReviewer(session) || session.endsWith(".jsonl")) throw new Error(`${session} is not a reviewer session id`);
				args.push("--session", session);
			} else {
				if (!params.model) throw new Error("model is required to start a new reviewer session");
				session = `${REVIEWER_PREFIX}${Date.now().toString(36)}-${randomBytes(8).toString("hex")}`;
				args.push("--session-id", session, "--model", params.model, "--name", `reviewer for ${self}`);
				if (typeof params.thinking === "string") args.push("--thinking", params.thinking);
			}
			const details = { session, verdict: "NONE" as Verdict | "PENDING", model: params.model ?? "" };

			if (ctx.hasUI) {
				const { attach, viewer } = await openSession(pi, ctx, session, { args, signal, prefix: "review" });
				mailbox.post(session, self, params.message);
				details.verdict = "PENDING";
				const text = [
					`reviewer session: ${session} is open in another terminal; the message was delivered there`,
					...terminalInstructions(attach, viewer),
					"verdict: pending, the answer arrives as a message from that session",
				].join("\n");
				return { content: [{ type: "text", text }], details: { ...details, attach, viewer } };
			}

			const turnHold = claim(session, "turn");
			if (!turnHold) throw new Error(`reviewer session ${session} is in use; a print-mode session needs a closed reviewer`);
			try {
				// Messages delivered to the session while it was open, which it closed before reading.
				const unread = mailbox.waitingMessages(session, self);
				const text = [...unread.map((message) => message.text), params.message].join("\n\n");
				args.push("--", envelope(self, text, "the author", "Your final reply is returned to it."));
				const reply = await runHeadlessTurn(pi, {
					args, cwd: ctx.cwd, turnHold, signal, note: "reviewer",
					onLive: (live) => onUpdate?.({ content: [{ type: "text", text: `reviewer ${session} is working:\n${live}` }], details }),
				});
				if (!reply.settled) throw new Error("the reviewer's run did not finish");
				if (reply.stopReason !== "stop") throw new Error(`the reviewer's last message ended with ${reply.stopReason || "nothing"}`);
				if (!reply.text) throw new Error("the reviewer's last message was empty");
				for (const message of unread) mailbox.removeMessage(message.id);
				details.verdict = parseVerdict(reply.text);
				details.model = reply.model;
				const head = `reviewer session: ${session} (${reply.model}); open it with: pi --session ${session}`;
				return { content: [{ type: "text", text: `${head}\nverdict: ${details.verdict}\n\n${reply.text}` }], details };
			} catch (error) {
				throw new Error(`reviewer session ${session} failed: ${describe(error)}`);
			} finally {
				// The hold stayed this process's throughout, so no window could take the session before the lines above ran.
				try {
					release(session, turnHold);
				} catch {}
			}
		},
	});
}

export const reviewerPolicy: SessionPolicy = {
	configureTools(session, tools) {
		if (!isReviewer(session)) return;
		for (const name of ["edit", "write", "reviewer_session", "session_start"]) tools.delete(name);
	},
	checkRecipient(session) {
		if (isReviewer(session)) throw new Error("use reviewer_session to talk to a reviewer session");
	},
	messageContext(from, to, text) {
		if (isReviewer(from)) {
			const howToAnswer = parseVerdict(text) === "APPROVED"
				? "The review is complete: do not answer."
				: `To answer, call reviewer_session with session ${from}.`;
			return { role: "your reviewer", howToAnswer };
		}
		if (isReviewer(to)) return { role: "the author" };
	},
};
