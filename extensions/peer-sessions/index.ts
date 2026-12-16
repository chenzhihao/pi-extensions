import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMailbox } from "./mailbox.ts";
import { initializeStorage, registerSessions } from "./sessions.ts";
import { registerReviewer, reviewerPolicy } from "./workflows/reviewer.ts";

export default async function (pi: ExtensionAPI) {
	if (!(await initializeStorage(pi))) return;
	const mailbox = registerMailbox(pi, reviewerPolicy);
	registerReviewer(pi, mailbox);
	registerSessions(pi, mailbox, reviewerPolicy);
}
