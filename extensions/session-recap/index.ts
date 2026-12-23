import { type Api, type Model, type Usage, uuidv7 } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { type FocusSource, RecapController, watchFocus } from "./controller.ts";
import {
	buildRecapContext,
	buildTranscript,
	countUserMessages,
	hasUserMessageSinceLastRecap,
	parseModelRef,
	plainLine,
	RECAP_ENTRY_TYPE,
} from "./text.ts";

const DEFAULT_IDLE_MS = 3 * 60_000;
// setTimeout fires after 1 ms when the delay does not fit in 32 bits.
const MAX_IDLE_MS = 2 ** 31 - 1;
// The recap is about 100 tokens. The rest is for models that reason before they answer, even when not asked to:
// Gemini spent up to 1000 tokens on it.
const MAX_OUTPUT_TOKENS = 4096;
const STATUS_KEY = "recap";

interface RecapResult {
	text: string;
	provider: string;
	model: string;
	usage: Usage;
}

interface RecapEntryData {
	text: string;
	auto: boolean;
	model: string;
}

interface RecapConfig {
	auto: boolean;
	idleMs: number;
	modelRef: string | undefined;
}

export interface RecapIo {
	stdin: FocusSource;
	env: Record<string, string | undefined>;
}

export function readConfig(env: RecapIo["env"]): RecapConfig {
	const idleMs = Number(env.PI_RECAP_IDLE_MS);
	return {
		auto: env.PI_RECAP_AUTO !== "0",
		idleMs: Number.isFinite(idleMs) && idleMs > 0 ? Math.min(idleMs, MAX_IDLE_MS) : DEFAULT_IDLE_MS,
		modelRef: env.PI_RECAP_MODEL?.trim() || undefined,
	};
}

/** The session model unless PI_RECAP_MODEL names another; an unusable override is an error, never a fallback. */
function resolveModel(ctx: ExtensionContext, modelRef: string | undefined): Model<Api> | string {
	if (!modelRef) return ctx.model ?? "no model is selected";
	const ref = parseModelRef(modelRef);
	if (!ref) return `PI_RECAP_MODEL must be provider/id, got "${modelRef}"`;
	const model = ctx.modelRegistry.find(ref.provider, ref.id);
	if (!model) return `PI_RECAP_MODEL names an unknown model: ${modelRef}`;
	if (!ctx.modelRegistry.hasConfiguredAuth(model)) return `PI_RECAP_MODEL has no configured authentication: ${modelRef}`;
	return model;
}

async function generateRecap(ctx: ExtensionContext, modelRef: string | undefined, signal: AbortSignal): Promise<RecapResult> {
	const model = resolveModel(ctx, modelRef);
	if (typeof model === "string") throw new Error(model);

	const context = buildRecapContext(buildTranscript(ctx.sessionManager));
	const message = await ctx.modelRegistry
		.streamSimple(model, context, {
			signal,
			maxTokens: MAX_OUTPUT_TOKENS,
			cacheRetention: "none",
			sessionId: uuidv7(),
		})
		.result();
	if (message.stopReason === "error" || message.stopReason === "aborted") {
		throw new Error(message.errorMessage ?? `the model call ended with ${message.stopReason}`);
	}
	// Whatever text there is was cut mid-sentence, and would read as a complete recap.
	if (message.stopReason === "length") throw new Error("the model ran out of output tokens before it finished");

	const text = plainLine(
		message.content
			.filter((part) => part.type === "text")
			.map((part) => part.text)
			.join(" "),
	);
	if (!text) throw new Error("the model returned no text");
	return { text, provider: message.provider, model: message.model, usage: message.usage };
}

/** Notices carry provider errors and configuration values, and Pi draws them as they are. */
function notify(ctx: ExtensionContext, message: string, level: "info" | "warning" | "error"): void {
	ctx.ui.notify(plainLine(message), level);
}

export function createSessionRecap(pi: ExtensionAPI, io: RecapIo = { stdin: process.stdin, env: process.env }): void {
	let controller: RecapController<RecapResult> | undefined;
	let stopWatchingFocus: (() => void) | undefined;
	let overrideToCheck: string | undefined;

	const teardown = () => {
		stopWatchingFocus?.();
		stopWatchingFocus = undefined;
		controller?.dispose();
		controller = undefined;
	};

	pi.on("session_start", (_event, ctx) => {
		teardown();
		const config = readConfig(io.env);
		const auto = config.auto && ctx.mode === "tui";

		controller = new RecapController<RecapResult>({
			auto,
			idleMs: config.idleMs,
			snapshot: () => {
				const branch = ctx.sessionManager.getBranch();
				return {
					idle: ctx.isIdle(),
					leafId: ctx.sessionManager.getLeafId(),
					userMessages: countUserMessages(branch),
					userMessageSinceLastRecap: hasUserMessageSinceLastRecap(branch),
				};
			},
			generate: (signal) => generateRecap(ctx, config.modelRef, signal),
			commit: (result, isAuto) => {
				pi.appendEntry<RecapEntryData>(RECAP_ENTRY_TYPE, {
					text: result.text,
					auto: isAuto,
					model: `${result.provider}/${result.model}`,
				});
				pi.appendUsage({ kind: "recap", provider: result.provider, model: result.model, usage: result.usage });
			},
			notify: (message, level) => notify(ctx, message, level),
			setStatus: (text) => ctx.ui.setStatus(STATUS_KEY, text),
		});

		if (auto) stopWatchingFocus = watchFocus(io.stdin, (focused) => controller?.focus(focused));
		overrideToCheck = config.modelRef;
	});

	pi.on("session_shutdown", teardown);
	pi.on("agent_settled", (event, ctx) => {
		// Checked here, once, and not in session_start: a notice shown there is wiped when a resumed transcript is drawn.
		const problem = overrideToCheck ? resolveModel(ctx, overrideToCheck) : undefined;
		overrideToCheck = undefined;
		if (typeof problem === "string" && ctx.hasUI) notify(ctx, `Session recap: ${problem}`, "warning");
		controller?.settled(event.aborted);
	});
	pi.on("input", (event) => {
		// Typing proves the terminal has focus, which repairs a focus-in report that was missed.
		if (event.source === "interactive") controller?.focus(true);
		controller?.activity();
	});
	pi.on("before_agent_start", () => controller?.activity());
	pi.on("agent_start", () => controller?.activity());
	pi.on("session_tree", () => controller?.activity());

	pi.registerEntryRenderer<RecapEntryData>(RECAP_ENTRY_TYPE, (entry, _options, theme) => {
		// Sanitized again: the session file can be edited, and Text draws terminal sequences as they are.
		const text = plainLine(String(entry.data?.text ?? ""));
		return text ? new Text(theme.fg("dim", `※ recap: ${text}`), 1, 0) : undefined;
	});

	pi.registerCommand("recap", {
		description: "Recap the session so far in one line",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("/recap is available only in the interactive terminal", "warning");
				return;
			}
			// Not awaited: Pi reads the next input only after a command handler returns.
			void controller?.manual();
		},
	});
}

export default function sessionRecap(pi: ExtensionAPI): void {
	createSessionRecap(pi);
}
