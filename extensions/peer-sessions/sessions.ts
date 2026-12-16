import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { currentTerminal, HOLD_ENV, type LaunchOptions, launchTerminal, terminalInstructions } from "./terminal.ts";

export const SESSION_ID = /^[A-Za-z0-9]([A-Za-z0-9._-]*[A-Za-z0-9])?$/;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const describe = (error: unknown) => (error instanceof Error ? error.message : String(error));

export interface SessionPolicy {
	configureTools?(session: string, tools: Set<string>): void;
	checkRecipient?(session: string): void;
	messageContext?(from: string, to: string, text: string): { role: string; howToAnswer?: string } | undefined;
}

interface SessionMailbox {
	start(ctx: ExtensionContext): void;
	post(to: string, from: string, text: string): void;
}

// Who may write a session's file: the process that has it open, or the one running a headless turn on it.
interface Owner {
	pid: number;
	kind: "open" | "turn";
	token: string;
	attach?: string;
}

const storePath = () => path.join(getAgentDir(), "peer-sessions.db");

// Holds and messages live in one SQLite file, so that taking a session, also from a holder that
// died, and handing a message over are each a single transaction between processes.
let sqlite: typeof import("node:sqlite") | undefined;
let database: DatabaseSync | undefined;

export async function initializeStorage(pi: ExtensionAPI): Promise<boolean> {
	try {
		sqlite = await import("node:sqlite");
		return true;
	} catch {
		pi.on("session_start", (_event, ctx) => {
			if (ctx.hasUI) ctx.ui.notify("The peer sessions extension is off: it needs Node 22.5 or later.", "warning");
		});
		return false;
	}
}

export function store(): DatabaseSync {
	if (database) return database;
	// It holds the text of messages.
	fs.closeSync(fs.openSync(storePath(), "a", 0o600));
	database = new sqlite!.DatabaseSync(storePath());
	database.exec("PRAGMA busy_timeout = 2000");
	// A headless turn is held by its caller and written by the child process: the row names both,
	// so the session stays taken while either lives, whatever happens to the other.
	database.exec(
		"CREATE TABLE IF NOT EXISTS hold (session TEXT PRIMARY KEY, pid INTEGER NOT NULL, started TEXT NOT NULL, kind TEXT NOT NULL, token TEXT NOT NULL, writer_pid INTEGER, writer_started TEXT)",
	);
	database.exec("CREATE TABLE IF NOT EXISTS terminal (session TEXT PRIMARY KEY, token TEXT NOT NULL, attach TEXT NOT NULL)");
	database.exec("CREATE TABLE IF NOT EXISTS message (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, recipient TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL)");
	// Sessions that were opened interactively: a message for one of them waits while it is closed.
	database.exec("CREATE TABLE IF NOT EXISTS endpoint (session TEXT PRIMARY KEY)");
	return database;
}

// A pid is given to another process after its owner ends, so a holder is known by its pid together
// with the time it started. The locale and time zone are fixed because they change how ps prints it.
// Returns "" only when the process is certainly gone: a lookup that merely failed must not free a session.
function processStart(pid: number): string {
	// Bounded because it runs inside the transaction that takes a hold.
	const result = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
	if (result.error) throw result.error;
	const started = result.stdout.trim();
	if (result.status === 0 && started) return started;
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ESRCH") return "";
	}
	throw new Error(`ps could not tell when process ${pid} started (status ${result.status})`);
}

let ownStart: string | undefined;

// The live holder. A holder is live for as long as its process exists, however long it is silent:
// a process that is only suspended still has the session.
export function readOwner(session: string): Owner | undefined {
	const row = store().prepare("SELECT pid, started, kind, token, writer_pid, writer_started FROM hold WHERE session = ?").get(session) as
		| (Owner & { started: string; writer_pid: number | null; writer_started: string | null })
		| undefined;
	if (!row) return undefined;
	const writing = row.writer_pid !== null && processStart(row.writer_pid) === row.writer_started;
	if (!writing && processStart(row.pid) !== row.started) return undefined;
	const attach = store().prepare("SELECT attach FROM terminal WHERE session = ? AND token = ?").get(session, row.token)?.attach as string | undefined;
	return { pid: writing ? row.writer_pid! : row.pid, kind: row.kind, token: row.token, attach };
}

export function claim(session: string, kind: Owner["kind"], grant?: string): string | undefined {
	const db = store();
	const attach = kind === "open" ? currentTerminal() : undefined;
	ownStart ??= processStart(process.pid);
	db.exec("BEGIN IMMEDIATE");
	try {
		const owner = readOwner(session);
		const allowed = grant ? owner?.kind === "turn" && owner.token === grant : !owner;
		const token = allowed ? randomUUID() : undefined;
		if (token) {
			db.prepare("INSERT OR REPLACE INTO hold (session, pid, started, kind, token) VALUES (?, ?, ?, ?, ?)").run(session, process.pid, ownStart, kind, token);
			if (attach) db.prepare("INSERT OR REPLACE INTO terminal (session, token, attach) VALUES (?, ?, ?)").run(session, token, attach);
		}
		db.exec("COMMIT");
		return token;
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {}
		throw error;
	}
}

// Names, or with null clears, the process that writes a session under another process's hold.
// False when the hold is not there, which for a headless turn means Pi opened another session
// than the caller holds.
function setWriter(session: string, token: string, pid: number | null, started: string | null): boolean {
	return store().prepare("UPDATE hold SET writer_pid = ?, writer_started = ? WHERE session = ? AND token = ?").run(pid, started, session, token).changes === 1;
}

export function release(session: string, token: string) {
	store().prepare("DELETE FROM hold WHERE session = ? AND token = ?").run(session, token);
	store().prepare("DELETE FROM terminal WHERE session = ? AND token = ?").run(session, token);
}

function sessionIdOf(file: string): string {
	const fd = fs.openSync(file, "r");
	try {
		const chunk = Buffer.alloc(65_536);
		let header = "";
		for (;;) {
			const size = fs.readSync(fd, chunk, 0, chunk.length, null);
			header += chunk.subarray(0, size).toString("latin1");
			if (size === 0 || header.includes("\n")) break;
			if (header.length > 1_048_576) throw new Error("the session file has no header line");
		}
		return JSON.parse(Buffer.from(header.split("\n")[0], "latin1").toString("utf8")).id;
	} finally {
		fs.closeSync(fd);
	}
}

export async function openSession(pi: ExtensionAPI, ctx: ExtensionContext, session: string, options: LaunchOptions): Promise<{ attach?: string; viewer?: string }> {
	const reservation = claim(session, "turn");
	if (!reservation) {
		const owner = readOwner(session);
		if (owner?.kind === "open") return { attach: owner.attach };
		throw new Error(`session ${session} is busy; try again later`);
	}
	try {
		const { attach, viewer } = await launchTerminal(pi, ctx, reservation, options);
		// A detached launcher can succeed even when Pi exits during startup or is waiting for trust.
		const ready = store().prepare("SELECT 1 FROM hold WHERE session = ? AND kind = 'open'");
		const started = Date.now();
		let notified = false;
		while (Date.now() - started < 30000) {
			await delay(100, undefined, { signal: options.signal });
			if (!notified && Date.now() - started > 3000) {
				notified = true;
				ctx.ui.notify(`Waiting for Pi startup. Check for a prompt: ${attach}`, "info");
			}
			if (ready.get(session)) {
				const owner = readOwner(session);
				if (owner?.kind === "open") return { attach: owner.attach ?? attach, viewer };
				break;
			}
		}
		throw new Error(`Pi did not open session ${session}. No message sent. Check ${attach}`);
	} finally {
		// A child that took over now holds a different token.
		release(session, reservation);
	}
}

export function registerSessions(pi: ExtensionAPI, mailbox: SessionMailbox, policy: SessionPolicy = {}) {
	let self = "";
	// Token of the hold this process has on its own session.
	let hold: string | undefined;
	// This process writes the session under the hold of the parent process that started it.
	let guest = false;
	// This process may not write the session: nothing may run here.
	let blocked = false;

	// Every process that writes a session holds it; one that cannot get it is shut out.
	function shutOut(ctx: ExtensionContext, notice: string) {
		blocked = true;
		hold = undefined;
		if (!ctx.hasUI) {
			// Print and JSON mode cannot be asked to shut down, and would print the session's last reply.
			console.error(notice);
			process.exit(1);
		}
		ctx.ui.notify(notice, "error");
		// The interactive screen is cleared on exit, so the reason is printed after it.
		process.once("exit", () => {
			console.error(notice);
			process.exitCode = 1;
		});
		ctx.shutdown();
	}

	const heldNotice = (holder: Owner | undefined) =>
		`Session ${self} is in use by ${holder?.kind === "turn" ? "a background turn" : "another window"}${holder ? ` (process ${holder.pid})` : ""}. ` +
		(holder?.attach ? `Attach instead: ${holder.attach}` : "It is not opened here: try again when the other has finished.");
	// Without the store nobody can tell whether the session is in use, so it is refused like a held one.
	const storeNotice = (error: unknown) =>
		`Who holds session ${self} could not be checked (${describe(error)}), so it is not opened here. ` +
		`If ${storePath()} is damaged, close every Pi window first, then move the file aside: it also holds messages that were not delivered yet. pi -ne starts Pi without extensions.`;

	pi.on("session_start", (_event, ctx) => {
		self = ctx.sessionManager.getSessionId();

		const persisted = ctx.sessionManager.getSessionFile() !== undefined;
		// Known limit: Pi opens the session before any extension runs, so a second process can still
		// write what Pi writes at startup (--name, a migration) before it is refused here.
		try {
			const grant = process.env[HOLD_ENV];
			delete process.env[HOLD_ENV];
			if (grant && ctx.mode === "tui") {
				hold = claim(self, "open", grant);
				if (!hold) {
					shutOut(ctx, `Launch reservation for ${self} expired or belongs to a different session.`);
					return;
				}
			} else if (grant) {
				ownStart ??= processStart(process.pid);
				// Pi resolves --session by prefix or path, so the session it opened need not be the one
				// the caller holds.
				if (!setWriter(self, grant, process.pid, ownStart)) {
					shutOut(ctx, `No matching reservation for ${self}. Retry with the exact session id returned by the tool, not a prefix.`);
					return;
				}
				hold = grant;
				guest = true;
			} else if (ctx.hasUI || persisted) {
				hold = claim(self, ctx.hasUI ? "open" : "turn");
				if (!hold) {
					shutOut(ctx, heldNotice(readOwner(self)));
					return;
				}
			}
			if (ctx.hasUI && persisted) store().prepare("INSERT OR IGNORE INTO endpoint (session) VALUES (?)").run(self);
		} catch (error) {
			shutOut(ctx, storeNotice(error));
			return;
		}

		// Tool choices are stored in the session, so they are touched only by the process that holds it.
		const active = pi.getActiveTools();
		const wanted = new Set(active);
		if (ctx.hasUI) {
			wanted.add("session_send");
			wanted.add("session_start");
		}
		policy.configureTools?.(self, wanted);
		if (wanted.size !== active.length || active.some((name) => !wanted.has(name))) pi.setActiveTools([...wanted]);
		if (ctx.hasUI && hold) mailbox.start(ctx);
	});

	pi.on("session_shutdown", () => {
		try {
			// The hold is the caller's to give up. If this fails, the row names a process that is gone.
			if (hold && guest) setWriter(self, hold, null, null);
			else if (hold) release(self, hold);
		} catch {}
		hold = undefined;
	});

	pi.on("session_before_switch", (event, ctx) => {
		if (event.reason !== "resume" || !event.targetSessionFile) return;
		let reason: string;
		try {
			const holder = readOwner(sessionIdOf(event.targetSessionFile));
			if (!holder) return;
			reason = `That session is in use by ${holder.kind === "turn" ? "a background turn" : "another window"} (process ${holder.pid}).`;
			if (holder.attach) reason += ` Attach instead: ${holder.attach}`;
		} catch (error) {
			reason = `Who holds that session could not be checked (${describe(error)}), so it is not opened.`;
		}
		ctx.ui.notify(reason, "error");
		return { cancel: true };
	});

	pi.on("input", () => {
		if (blocked) return { action: "handled" };
	});

	pi.registerTool({
		name: "session_start",
		label: "Start Pi session",
		defaultActive: false,
		description: "Start a separate interactive Pi session in Herdr or tmux. Returns the session id for session_send and a command to attach to the live terminal.",
		promptSnippet: "Start an attachable Pi session with an optional initial task",
		promptGuidelines: [
			"Use session_start when the user asks to start a separate Pi session, unless a dedicated workflow applies. Show the user the returned attach command.",
		],
		parameters: Type.Object({
			name: Type.Optional(Type.String({ description: "Pi display name" })),
			message: Type.Optional(Type.String({ description: "Initial task. Omit to leave the terminal idle." })),
			cwd: Type.Optional(Type.String({ description: "Working directory, defaults to this session's directory" })),
			model: Type.Optional(Type.String({ description: "provider/id, defaults to the current model" })),
			thinking: Type.Optional(StringEnum(THINKING_LEVELS)),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const session = randomUUID();
			const cwd = path.resolve(ctx.cwd, params.cwd ?? ".");
			const args = ["--session-id", session];
			const model = params.model ?? (ctx.model && `${ctx.model.provider}/${ctx.model.id}`);
			if (model) args.push("--model", model);
			if (typeof params.thinking === "string") args.push("--thinking", params.thinking);
			if (params.name) args.push("--name", params.name);
			const { attach, viewer } = await openSession(pi, ctx, session, { args, signal, cwd, title: params.name });
			if (params.message?.trim()) mailbox.post(session, self, params.message);
			const text = [`Pi session: ${session}`, ...terminalInstructions(attach, viewer)].join("\n");
			return { content: [{ type: "text", text }], details: { session, attach, viewer } };
		},
	});
}
