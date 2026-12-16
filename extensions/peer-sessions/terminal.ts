import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

// An interactive child takes over its launcher's reservation; a print child only borrows it.
export const HOLD_ENV = "PI_PEER_HOLD";
const LIVE_UPDATE_MS = 200;

export function currentTerminal(): string | undefined {
	const id = process.env.HC_TERMINAL_ID;
	if (id && /^t[a-z0-9]+$/.test(id)) return `hc attach ${id}`;
	if (!process.env.TMUX || !process.env.TMUX_PANE) return;
	const result = spawnSync("tmux", ["display-message", "-p", "-t", process.env.TMUX_PANE, "#{session_name}"], { encoding: "utf8", timeout: 2000 });
	const name = result.stdout?.trim();
	if (result.status === 0 && name && /^[a-zA-Z0-9_][a-zA-Z0-9_-]*$/.test(name)) return `tmux attach -t ${name}`;
}

export function terminalInstructions(attach?: string, viewer?: string): string[] {
	const lines = viewer ? [`Herdr viewer: ${viewer}. Close the View tab, not the worker.`] : [];
	if (attach) lines.push(`Attach from a separate shell: ${attach}`);
	return lines;
}

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	const bunVirtual = script !== undefined && (script.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(script));
	if (script && !bunVirtual && fs.existsSync(script)) return { command: process.execPath, args: [script, ...args] };
	const generic = /^(node|bun)(\.exe)?$/.test(path.basename(process.execPath).toLowerCase());
	return generic ? { command: "pi", args } : { command: process.execPath, args };
}

async function viewerSpace(pi: ExtensionAPI): Promise<string | undefined> {
	const parent = process.env.HC_TERMINAL_ID;
	if (!parent) return;
	try {
		const result = await pi.exec("hc", ["get", "--json", parent], { timeout: 3000 });
		const labels = JSON.parse(result.stdout).labels;
		return labels?.["herdr.space"] ?? labels?.["pi.viewer-space"];
	} catch {
		return undefined;
	}
}

// Closing a Herdr pane kills its terminal, even with --outlive-parent. Only the viewer gets a pane.
async function showViewer(pi: ExtensionAPI, space: string, cwd: string, worker: string, title: string, ctx: ExtensionContext): Promise<string | undefined> {
	try {
		const tab = { space, folder: cwd, name: `View: ${title}`, argv: ["hc", "attach", worker], focus: false };
		const result = await pi.exec("herdr-app", ["do", "tab.new", JSON.stringify(tab)], { timeout: 5000 });
		const viewer = result.code === 0 && JSON.parse(result.stdout).terminal;
		if (viewer) return viewer;
	} catch {}
	ctx.ui.notify(`Could not open a Herdr viewer. Run in a separate shell: hc attach ${worker}`, "warning");
}

export interface LaunchOptions {
	args: readonly string[];
	signal?: AbortSignal;
	cwd?: string;
	title?: string;
	prefix?: string;
}

export async function launchTerminal(pi: ExtensionAPI, ctx: ExtensionContext, reservation: string, options: LaunchOptions) {
	const { signal, cwd = ctx.cwd, title, prefix = "pi" } = options;
	const herdr = !!process.env.HC_TERMINAL_ID;
	const name = `${prefix}-${herdr ? "worker-" : ""}${randomBytes(6).toString("hex")}`;
	const attach = herdr ? `hc attach ${name}` : `tmux attach -t ${name}`;
	signal?.throwIfAborted();
	const args = ["--agent-dir", getAgentDir(), ...options.args];
	const dir = ctx.sessionManager.getSessionDir();
	if (dir && cwd === ctx.cwd) args.push("--session-dir", dir);
	const invocation = piInvocation(args);
	// A long-lived tmux server may have inherited a different terminal's Herdr identity.
	const command = ["/usr/bin/env", ...(herdr ? [] : ["-u", "HC_TERMINAL_ID"]), `${HOLD_ENV}=${reservation}`, invocation.command, ...invocation.args];
	const launcher = herdr ? "hc" : "tmux";
	const space = await viewerSpace(pi);
	const labels = space ? ["--label", `pi.viewer-space=${space}`] : [];
	const flags = herdr
		? ["run", "--bg", "--no-parent", ...labels, "--name", name, "--cwd", cwd, "--"]
		: ["new-session", "-d", "-s", name, "-c", cwd, "--"];
	const result = await pi.exec(launcher, [...flags, ...command], { cwd, signal, timeout: 15000 });
	if (result.code !== 0) throw new Error(`${launcher} launch failed: ${result.stderr.trim() || result.stdout.trim() || result.code}`);

	const viewer = space ? await showViewer(pi, space, cwd, name, title || name, ctx) : undefined;
	return { attach, viewer };
}

// What a headless turn ended with. Only the last assistant message of a settled run is a reply.
interface Reply {
	text: string;
	model: string;
	stopReason: string;
	settled: boolean;
}

interface HeadlessOptions {
	args: string[];
	cwd: string;
	turnHold: string;
	signal?: AbortSignal;
	note: string;
	onLive: (text: string) => void;
}

export function runHeadlessTurn(pi: ExtensionAPI, options: HeadlessOptions): Promise<Reply> {
	const { args, cwd, turnHold, signal, note, onLive } = options;
	return new Promise((resolve, reject) => {
		const { command, args: fullArgs } = piInvocation(args);
		const proc = spawn(command, fullArgs, { cwd, env: { ...process.env, [HOLD_ENV]: turnHold }, stdio: ["ignore", "pipe", "pipe"] });
		const reply: Reply = { text: "", model: "", stopReason: "", settled: false };
		const decoder = new StringDecoder("utf8");
		let buffer = "";
		let stderr = "";
		let unreadable = "";
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const done: string[] = [];
		let thinking = "";
		let writing = "";
		// Tools of one assistant message run in parallel, so their output is kept per call.
		const toolOutput = new Map<string, string>();
		const resultText = (result: any) =>
			(result?.content ?? [])
				.filter((block: any) => block.type === "text")
				.map((block: any) => block.text)
				.join("\n")
				.trim();
		let liveTimer: ReturnType<typeof setTimeout> | undefined;

		const showLive = () => {
			liveTimer ??= setTimeout(() => {
				liveTimer = undefined;
				const parts = [...done.slice(-12)];
				for (const output of toolOutput.values()) if (output) parts.push(output.slice(-600));
				if (thinking.trim()) parts.push(`(thinking) ${thinking.trim().slice(-600)}`);
				if (writing.trim()) parts.push(writing.trim().slice(-1500));
				// The live view is a convenience: a failure to draw it must not reach the process.
				try {
					onLive(parts.join("\n"));
				} catch {}
			}, LIVE_UPDATE_MS);
		};

		const onAssistantMessage = (message: any) => {
			try {
				pi.appendUsage({ kind: "subagent", provider: message.provider, model: message.model, usage: message.usage, note });
			} catch {}
			// Every assistant message replaces the reply, an empty one too: text written before a
			// tool call must not be taken for the answer.
			reply.text = resultText(message);
			reply.model = `${message.provider}/${message.model}`;
			reply.stopReason = message.errorMessage ? `${message.stopReason}: ${message.errorMessage}` : message.stopReason;
			if (reply.text) done.push(reply.text.slice(0, 400));
			thinking = "";
			writing = "";
		};
		const onLine = (line: string) => {
			let event: any;
			try {
				event = JSON.parse(line);
			} catch (error) {
				// A damaged record could be the reply itself. Other text is something an extension printed.
				if (line.trimStart().startsWith("{")) throw error;
				return;
			}
			if (event.type === "message_update") {
				const delta = event.assistantMessageEvent;
				if (delta?.type === "text_delta") writing += delta.delta;
				else if (delta?.type === "thinking_delta") thinking += delta.delta;
				else return;
			} else if (event.type === "message_end" && event.message?.role === "assistant") {
				onAssistantMessage(event.message);
			} else if (event.type === "tool_execution_start") {
				done.push(`> ${event.toolName} ${JSON.stringify(event.args ?? {}).slice(0, 160)}`);
			} else if (event.type === "tool_execution_update") {
				toolOutput.set(event.toolCallId, resultText(event.partialResult));
			} else if (event.type === "tool_execution_end") {
				toolOutput.delete(event.toolCallId);
				const lines = resultText(event.result).split("\n");
				done.push(`  ${event.isError ? "failed" : "done"}, ${lines.length} lines: ${lines.at(-1)?.slice(0, 160) ?? ""}`);
			} else if (event.type === "agent_settled") {
				reply.settled = !event.aborted;
				return;
			} else {
				return;
			}
			showLive();
		};
		const feed = (text: string) => {
			const lines = (buffer + text).split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				try {
					if (line.trim()) onLine(line);
				} catch (error) {
					// Better a failed round than an earlier message returned as the reply.
					unreadable = `could not read the child session's output: ${String(error)}`;
				}
			}
		};
		const abort = () => {
			proc.kill("SIGTERM");
			killTimer = setTimeout(() => proc.kill("SIGKILL"), 5000);
		};
		const finish = () => {
			clearTimeout(killTimer);
			clearTimeout(liveTimer);
			signal?.removeEventListener("abort", abort);
		};

		proc.stdout.on("data", (chunk) => feed(decoder.write(chunk)));
		proc.stderr.on("data", (chunk) => {
			stderr = (stderr + chunk.toString()).slice(-4000);
		});
		proc.on("error", (error) => {
			finish();
			reject(error);
		});
		proc.on("close", (code, killedBy) => {
			feed(`${decoder.end()}\n`);
			finish();
			if (unreadable) reject(new Error(unreadable));
			else if (code === 0) resolve(reply);
			else reject(new Error(`${killedBy ? `stopped by ${killedBy}` : `exit code ${code}`}: ${stderr.trim().slice(-2000)}`));
		});
		if (signal?.aborted) abort();
		else signal?.addEventListener("abort", abort, { once: true });
	});
}
