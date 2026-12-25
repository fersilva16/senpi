import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { ContinuedRun, ExtensionCommandContext } from "../../src/core/extensions/types.ts";
import { createHarness, getAssistantTexts, getUserTexts, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** A session whose `/go-on` command continues the run, and what each call of it said. */
async function session() {
	const said: (ContinuedRun | undefined)[] = [];
	const harness = await createHarness({
		settings: { retry: { enabled: false } },
		extensionFactories: [
			(pi) => {
				const handler = async (_args: string, ctx: ExtensionCommandContext) => void said.push(ctx.continueRun?.());
				pi.registerCommand("go-on", { description: "Continues the run", handler });
			},
		],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	const goOn = async () => {
		await harness.session.prompt("/go-on");
		await harness.session.waitForIdle();
		return said.at(-1);
	};
	return { harness, goOn };
}

describe("an extension continues a run that stopped early", () => {
	it.each(["error", "aborted"] as const)(
		"goes on after a reply that ended in %s, without it and with no new message",
		async (stopReason) => {
			const { harness, goOn } = await session();
			harness.setResponses([fauxAssistantMessage("half", { stopReason, errorMessage: "it broke" })]);
			await harness.session.prompt("hello");
			const sent: string[] = [];
			harness.setResponses([
				(context) => {
					sent.push(...context.messages.map((message) => message.role));
					return fauxAssistantMessage("whole");
				},
			]);

			expect(await goOn()).toBe("started");

			expect(sent.filter((role) => role === "user" || role === "assistant")).toEqual(["user"]);
			expect(getUserTexts(harness)).toEqual(["hello"]);
			expect(getAssistantTexts(harness)).toEqual(["whole"]);
			const entries = await harness.sessionManager.getEntries();
			const kept = entries.flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
			expect(kept.map((message) => message.role)).toEqual(["user", "assistant", "assistant"]);
			expect(harness.eventsOfType("agent_settled")).toHaveLength(2);
		},
	);

	it("starts nothing after a run that ended with a reply, or before any", async () => {
		const { harness, goOn } = await session();
		expect(await goOn()).toBe("finished");
		harness.setResponses([fauxAssistantMessage("done")]);
		await harness.session.prompt("hello");

		expect(await goOn()).toBe("finished");
		expect(harness.faux.state.callCount).toBe(1);
	});

	it("starts nothing while a run is active", async () => {
		const { harness } = await session();
		let during: ContinuedRun | undefined;
		harness.setResponses([
			() => {
				during = harness.session.continueRun();
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		expect(during).toBe("running");
		expect(harness.faux.state.callCount).toBe(1);
	});
});
