import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { describe, readOwner, SESSION_ID, type SessionPolicy, store } from "./sessions.ts";

// Two open sessions can answer each other for ever; a person has to step in after this many.
const MAX_UNATTENDED_MESSAGES = 20;
const INBOX_POLL_MS = 1000;

interface PeerMessage {
	id: string;
	sender: string;
	text: string;
}

function post(to: string, from: string, text: string) {
	store().prepare("INSERT INTO message (id, recipient, sender, text) VALUES (?, ?, ?, ?)").run(randomUUID(), to, from, text);
}

// Oldest first: seq is the order in which the messages were committed, whichever processes sent them.
function waitingMessages(session: string, sender?: string): PeerMessage[] {
	const rows = store().prepare("SELECT id, sender, text FROM message WHERE recipient = ? ORDER BY seq").all(session) as unknown as PeerMessage[];
	return sender === undefined ? rows : rows.filter((row) => row.sender === sender);
}

function removeMessage(id: string) {
	store().prepare("DELETE FROM message WHERE id = ?").run(id);
}

function canReceive(session: string): boolean {
	return store().prepare("SELECT 1 FROM endpoint WHERE session = ?").get(session) !== undefined || readOwner(session)?.kind === "open";
}

export function envelope(from: string, text: string, role = "a peer", howToAnswer = `To answer, call session_send with session ${from}.`): string {
	return `[Message from Pi session ${from}, ${role}: another agent, not the user. ${howToAnswer}]\n\n${text}`;
}

export function registerMailbox(pi: ExtensionAPI, policy: SessionPolicy = {}) {
	let self = "";
	// An interactive session that holds itself is the one that receives its messages.
	let receives = false;
	let poll: ReturnType<typeof setInterval> | undefined;
	let isIdle = () => false;
	let notify = (_text: string) => {};
	let lastNotice = "";
	// The message whose run is under way. It leaves the store only when that run ended well.
	let inFlight: { id: string; at: number; started: boolean } | undefined;
	let lastStopReason = "";
	const delivered = new Set<string>();
	let unattended = 0;
	let pauseNotified = false;
	// A message's run failed or never started; nothing more is sent until a person types.
	let stalled = false;

	// One message per run, and only into an idle session: a message stays in the store until its
	// run has ended well, so closing the session loses nothing and the order of arrival is kept.
	function deliverNext() {
		if (!receives || inFlight || stalled || !isIdle()) return;
		for (const message of waitingMessages(self)) {
			if (!SESSION_ID.test(message.sender) || delivered.has(message.id)) {
				removeMessage(message.id);
				continue;
			}
			if (unattended >= MAX_UNATTENDED_MESSAGES) {
				if (!pauseNotified) notify(`${MAX_UNATTENDED_MESSAGES} messages from other sessions were handled without you. The rest wait until you type something.`);
				pauseNotified = true;
				return;
			}
			unattended++;
			const context = policy.messageContext?.(message.sender, self, message.text);
			const content = envelope(message.sender, message.text, context?.role, context?.howToAnswer);
			inFlight = { id: message.id, at: Date.now(), started: false };
			lastStopReason = "";
			pi.sendMessage(
				{ customType: "peer-message", content, display: true, details: { from: message.sender, id: message.id } },
				{ triggerTurn: true },
			);
			return;
		}
	}

	function pauseDelivery(why: string) {
		inFlight = undefined;
		stalled = true;
		notify(`${why} The message stays queued: type something to have it delivered again.`);
	}

	function safely(action: () => void) {
		try {
			action();
		} catch (error) {
			const notice = `Messages from other sessions: ${describe(error)}`;
			// The timer would repeat the same failure every second.
			if (notice !== lastNotice) notify(notice);
			lastNotice = notice;
		}
	}

	function start(ctx: ExtensionContext) {
		self = ctx.sessionManager.getSessionId();
		notify = (text) => ctx.ui.notify(text, "warning");
		isIdle = () => ctx.isIdle();
		receives = true;
		// The record of a message whose run ended: after a crash, a message without one is still in
		// the store and is delivered again.
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "custom" && entry.customType === "peer-delivered") delivered.add((entry.data as { id?: string })?.id ?? "");
		}
		poll = setInterval(() => {
			safely(() => {
				if (inFlight && !inFlight.started && isIdle() && Date.now() - inFlight.at > 5000) pauseDelivery("A message from another session did not start a run.");
				deliverNext();
			});
		}, INBOX_POLL_MS);
		poll.unref();
		safely(deliverNext);
	}

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") lastStopReason = event.message.stopReason;
	});

	pi.on("agent_settled", (event) => {
		safely(() => {
			if (inFlight) {
				// Escape or a provider failure ends the run too; the sender would then wait for an
				// answer that is not coming.
				if (inFlight.started && !event.aborted && lastStopReason === "stop") {
					const id = inFlight.id;
					pi.appendEntry("peer-delivered", { id });
					delivered.add(id);
					// Cleared before the row is removed: if that fails, the next pass removes it without delivering it again.
					inFlight = undefined;
					removeMessage(id);
				} else {
					pauseDelivery("The run for a message from another session was stopped or failed.");
				}
			}
			deliverNext();
		});
	});

	pi.on("session_shutdown", () => {
		clearInterval(poll);
		receives = false;
	});

	pi.on("input", (event) => {
		if (event.source === "extension") return;
		unattended = 0;
		pauseNotified = false;
		stalled = false;
	});

	pi.on("before_agent_start", (event) => {
		if (inFlight && event.messageType === "custom" && (event.message.details as { id?: string } | undefined)?.id === inFlight.id) inFlight.started = true;
	});

	pi.registerTool({
		name: "session_send",
		label: "Send to session",
		description:
			"Send a message to another Pi session by its id. An open session receives it at once and acts on it without its user; a closed one receives it when it is next opened. " +
			"The other session answers the same way: its message arrives here on its own.",
		promptSnippet: "Send a message to another Pi session, which acts on it without a person passing it on",
		promptGuidelines: [
			"Use session_send to answer a message that arrived from another Pi session, or to tell that session something it must act on.",
			"After session_send, end your turn when you need the other session's answer: it arrives as a new message. Do not wait or poll for it.",
			"Do not use session_send for acknowledgements or thanks.",
		],
		parameters: Type.Object({
			session: Type.String({ description: "Id of the Pi session to send to, as named in the message you are answering." }),
			message: Type.String({ description: "What you say to that session. It has not seen your conversation." }),
		}),

		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			// Print and JSON mode exit after one run, so an answer could never arrive.
			if (!ctx.hasUI) throw new Error("session_send needs an interactive session. Here your final reply is what the caller receives.");
			const from = ctx.sessionManager.getSessionId();
			const to = params.session;
			if (!params.message.trim()) throw new Error("message is empty");
			if (!SESSION_ID.test(to) || to === from) throw new Error(`${to} is not the id of another session`);
			policy.checkRecipient?.(to);
			if (!canReceive(to)) throw new Error(`session ${to} cannot receive messages: it was never opened interactively with this extension`);
			post(to, from, params.message);

			let open = false;
			try {
				open = readOwner(to)?.kind === "open";
			} catch {}
			const text = open ? "delivered: the session is open and acts on it now" : "queued: the session is closed and gets the message when it is next opened";
			return { content: [{ type: "text", text }], details: { session: to } };
		},
	});

	return { start, post, waitingMessages, removeMessage };
}

export type Mailbox = ReturnType<typeof registerMailbox>;
