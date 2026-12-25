import { type FauxResponseStep, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "./harness.ts";

const INSTRUCTIONS = "List the open parcels, one per line.";
const LONG = "a parcel left the depot ".repeat(1_500);

const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** A session whose model answers a request that ends with `asks` by `summary`, and any other by "ok". */
async function session(options: {
	asks: string;
	summary: () => ReturnType<typeof fauxAssistantMessage>;
	hooks?: (pi: ExtensionAPI) => void;
}) {
	const requests: string[] = [];
	const harness = await createHarness({
		models: [{ id: "one", contextWindow: 40_000, maxTokens: 1_000 }],
		extensionFactories: [compactionExtension, ...(options.hooks ? [options.hooks] : [])],
		settings: { retry: { enabled: false }, compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 4_000 } },
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	const step: FauxResponseStep = (context) => {
		const last = JSON.stringify(context.messages.at(-1)?.content);
		if (!last.includes(options.asks)) return fauxAssistantMessage("ok");
		requests.push(last);
		return options.summary();
	};
	harness.setResponses(Array.from({ length: 40 }, () => step));
	const entries = () => harness.sessionManager.getEntries();
	const saved = async () => (await entries()).flatMap((entry) => (entry.type === "compaction" ? [entry.summary] : []));
	return { harness, requests, saved };
}

const own = (pi: ExtensionAPI) => {
	pi.on("session_before_summary", async () => ({ instructions: INSTRUCTIONS }));
	pi.on("session_summary", async (event) => ({ summary: `${event.summary} (checked)` }));
	pi.on("session_summary", async (event) => ({ summary: `${event.summary} (twice)` }));
};

describe("an extension says what a compaction's summary holds", () => {
	it("by hand: one request for each compaction, with its instructions and the previous summary", async () => {
		let count = 0;
		const { harness, requests, saved } = await session({
			asks: INSTRUCTIONS,
			summary: () => fauxAssistantMessage(`parcel ${++count}`),
			hooks: own,
		});
		await harness.session.prompt("the first parcel");
		await harness.session.prompt("the second parcel");
		await harness.session.compact("mind the red one");
		await harness.session.prompt("the third parcel");
		await harness.session.compact();

		expect(await saved()).toEqual(["parcel 1 (checked) (twice)", "parcel 2 (checked) (twice)"]);
		expect(requests).toHaveLength(2);
		expect(requests[0]).not.toContain("mind the red one");
		expect(requests[0]).not.toContain("<previous-summary>");
		expect(requests[1]).toContain("<previous-summary>\\nparcel 1 (checked) (twice)\\n</previous-summary>");
	});

	it("on its own: a full context makes one request for each compaction too", async () => {
		const { harness, requests, saved } = await session({
			asks: INSTRUCTIONS,
			summary: () => fauxAssistantMessage("parcels"),
			hooks: own,
		});
		for (let turn = 0; turn < 8 && (await saved()).length === 0; turn++)
			await harness.session.prompt(`${turn} ${LONG}`);
		await harness.session.waitForSettledSessionWork();

		const summaries = await saved();
		expect(new Set(summaries)).toEqual(new Set(["parcels (checked) (twice)"]));
		expect(requests).toHaveLength(summaries.length);
	});

	it("sees the fallback too, when the request fails, and the messages stay in the file", async () => {
		const { harness, requests, saved } = await session({
			asks: INSTRUCTIONS,
			summary: () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "no summary today" }),
			hooks: own,
		});
		await harness.session.prompt("the first parcel");
		await harness.session.prompt("the second parcel");
		const before = (await harness.sessionManager.getEntries()).filter((entry) => entry.type === "message");
		await harness.session.compact();

		expect(requests).toHaveLength(1);
		expect(await saved()).toEqual([expect.stringMatching(/did not complete.* \(checked\) \(twice\)$/s)]);
		expect((await harness.sessionManager.getEntries()).filter((entry) => entry.type === "message")).toEqual(before);
	});

	it("without one, the built-in instructions stay", async () => {
		const { harness, requests, saved } = await session({
			asks: "INSTRUCTION: NOT CONVERSATION HISTORY",
			summary: () => fauxAssistantMessage("built-in"),
			hooks: (pi) => void pi.on("session_before_summary", async () => undefined),
		});
		await harness.session.prompt("the first parcel");
		await harness.session.prompt("the second parcel");
		await harness.session.compact("mind the red one");

		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("mind the red one");
		expect(await saved()).toEqual(["built-in"]);
	});
});
