import { StdinBuffer } from "@earendil-works/pi-tui";

export const MIN_USER_MESSAGES = 3;

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

export interface RecapSnapshot {
	idle: boolean;
	leafId: string | null;
	userMessages: number;
	userMessageSinceLastRecap: boolean;
}

/** Everything the controller may do to the session. It holds no Pi object itself. */
export interface RecapControllerDeps<R> {
	auto: boolean;
	idleMs: number;
	snapshot(): RecapSnapshot;
	generate(signal: AbortSignal): Promise<R>;
	commit(result: R, auto: boolean): void;
	notify(message: string, level: "info" | "warning" | "error"): void;
	setStatus(text: string | undefined): void;
}

interface Slot {
	abort: AbortController;
	auto: boolean;
}

export class RecapController<R> {
	private readonly deps: RecapControllerDeps<R>;
	private focused = true;
	private settledAt: number | undefined;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private slot: Slot | undefined;
	private disposed = false;

	constructor(deps: RecapControllerDeps<R>) {
		this.deps = deps;
	}

	settled(aborted: boolean): void {
		if (this.disposed || !this.deps.auto) return;
		this.clearTimer();
		this.settledAt = aborted ? undefined : Date.now();
		if (!aborted) this.arm(this.deps.idleMs);
	}

	/** The user or the agent moved on: whatever is being generated is for a conversation that no longer exists. */
	activity(): void {
		if (this.disposed) return;
		this.clearTimer();
		this.settledAt = undefined;
		const slot = this.slot;
		if (!slot) return;
		// Released here, not by the aborted generation: its continuation finds itself replaced and does nothing.
		this.slot = undefined;
		slot.abort.abort();
		if (!slot.auto) this.deps.setStatus(undefined);
	}

	focus(focused: boolean): void {
		if (this.disposed) return;
		this.focused = focused;
		if (!focused) this.tryAuto();
	}

	/** Never rejects: /recap starts it without awaiting. */
	async manual(): Promise<void> {
		if (this.disposed) return;
		const snapshot = this.deps.snapshot();
		if (!snapshot.idle) {
			this.deps.notify("Pi is busy, run /recap when it is idle", "warning");
		} else if (this.slot) {
			this.deps.notify("A recap is already being generated", "info");
		} else if (snapshot.userMessages === 0) {
			this.deps.notify("Nothing to recap yet", "info");
		} else {
			await this.run(false, snapshot.leafId);
		}
	}

	dispose(): void {
		this.activity();
		this.disposed = true;
	}

	private tryAuto(): void {
		if (this.disposed || !this.deps.auto || this.focused || this.slot) return;
		if (this.settledAt === undefined || Date.now() - this.settledAt < this.deps.idleMs) return;
		const snapshot = this.deps.snapshot();
		if (!snapshot.idle || snapshot.userMessages < MIN_USER_MESSAGES || !snapshot.userMessageSinceLastRecap) return;
		void this.run(true, snapshot.leafId);
	}

	private async run(auto: boolean, leafId: string | null): Promise<void> {
		const slot: Slot = { abort: new AbortController(), auto };
		this.slot = slot;
		if (!auto) this.deps.setStatus("recap…");
		try {
			const result = await this.deps.generate(slot.abort.signal);
			if (this.slot !== slot) return;
			const now = this.deps.snapshot();
			if (now.idle && now.leafId === leafId) {
				this.deps.commit(result, auto);
			} else if (!auto) {
				this.deps.notify("The session changed while the recap was generated, run /recap again", "warning");
			}
		} catch (error) {
			if (this.slot !== slot) return;
			if (auto) {
				// One attempt per completed turn, so a failing model is not called again on every focus-out.
				this.settledAt = undefined;
			} else {
				this.deps.notify(`Recap failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		} finally {
			if (this.slot === slot) {
				this.slot = undefined;
				if (!auto) this.deps.setStatus(undefined);
			}
		}
	}

	private arm(delay: number): void {
		this.timer = setTimeout(() => {
			this.timer = undefined;
			// A timer can fire a little before the clock says the delay has passed; nothing else would retry then.
			const remaining = this.settledAt === undefined ? 0 : this.settledAt + this.deps.idleMs - Date.now();
			if (remaining > 0) this.arm(remaining);
			else this.tryAuto();
		}, delay);
	}

	private clearTimer(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}

export interface FocusSource {
	on(event: "data", listener: (chunk: string | Buffer) => void): unknown;
	off(event: "data", listener: (chunk: string | Buffer) => void): unknown;
}

/**
 * Reports terminal focus changes read from stdin, without consuming anything.
 * Pi's fullscreen viewport swallows the focus sequences before extension input listeners run,
 * so this reads the stream next to Pi. It never asks the terminal for focus reports.
 */
export function watchFocus(stdin: FocusSource, onFocus: (focused: boolean) => void): () => void {
	const buffer = new StdinBuffer();
	buffer.on("data", (sequence) => {
		if (sequence === FOCUS_OUT) onFocus(false);
		else if (sequence === FOCUS_IN) onFocus(true);
	});
	const onData = (chunk: string | Buffer) => buffer.process(chunk);
	stdin.on("data", onData);
	return () => {
		stdin.off("data", onData);
		buffer.destroy();
	};
}
