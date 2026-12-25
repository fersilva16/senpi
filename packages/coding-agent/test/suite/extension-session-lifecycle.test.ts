import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import type { SessionLifecycleEvent } from "../../src/core/session-lifecycle-types.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

describe("session lifecycle for extensions", () => {
	it("reaches the event bus as the session's own listeners hear it, and the context reads the current one", async () => {
		const heard: SessionLifecycleEvent[] = [];
		let ctx: ExtensionContext | undefined;
		const harness = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.events.on("session_lifecycle", (event) => heard.push(event as SessionLifecycleEvent));
					pi.on("session_start", (_event, started) => {
						ctx = started;
					});
				},
			],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("hello");
		await harness.session.waitForSettledSessionWork();

		expect(heard).toEqual(harness.eventsOfType("session_lifecycle"));
		expect(heard.map((event) => event.lifecycle.state)).toContain("running");
		expect(ctx?.getLifecycle?.()).toEqual(harness.session.lifecycle);
	});
});
