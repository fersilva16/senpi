import type { Message, Tool } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	getBinding,
	keepBindingThenClose,
	rememberBinding,
} from "../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	blocks,
	claudeCodeExecutable,
	cleanupLanes,
	lane,
	type WireRequest,
} from "../helpers/anthropic-subscription-fake-messages-api.ts";

// A changed prompt writes the whole conversation to the cache once. A tool that comes after it must not do that again.

const OPUS = "claude-opus-5-6";
const PREFIX = "mcp__custom-tools__";

type SentTool = { name: string; defer_loading?: boolean };

const tool = (name: string): Tool => ({ name, description: `${name} description`, parameters: Type.Object({}) });
const uncached = (value: unknown) => JSON.stringify(value, (key, item) => (key === "cache_control" ? undefined : item));
/** What the prompt cache compares in front of the messages. A deferred tool is not part of it. */
const front = (request: WireRequest) =>
	uncached([
		(request.tools as SentTool[]).filter((sent) => sent.defer_loading !== true),
		(request.system as { text: string }[]).filter(({ text }) => !text.startsWith("x-anthropic-billing-header")),
	]);

const messageTexts = (request: WireRequest) =>
	request.messages.map((message) => uncached([message.role, blocks(message)]));

async function conversation(sessionId: string) {
	const { requests, send, claudeConfigDir } = await lane({}, { gatedMarker: "off", modelId: OPUS });
	// The check of a restored transcript runs in this process, not in Claude Code.
	vi.stubEnv("CLAUDE_CONFIG_DIR", claudeConfigDir);
	const messages: Message[] = [];
	const turn = async (tools: Tool[], systemPrompt: string): Promise<WireRequest> => {
		messages.push({ role: "user", content: `U${messages.length}`, timestamp: messages.length + 1 });
		const answer = await send({ systemPrompt, messages: [...messages], tools }, sessionId, OPUS);
		expect(answer.errorMessage).toBeUndefined();
		messages.push(answer);
		return requests.at(-1) as WireRequest;
	};
	/** A new process, and with `withoutRecord` one that opens a session of a version that kept no record. */
	const restart = (withoutRecord = false): void => {
		keepBindingThenClose(sessionId, "test_restart");
		const binding = getBinding(sessionId);
		if (binding === undefined) throw new Error("the session has no binding");
		if (withoutRecord) rememberBinding({ ...binding, promptRecord: undefined });
	};
	return { turn, restart };
}

function expectKept(before: WireRequest, after: WireRequest): void {
	expect(front(after)).toBe(front(before));
	expect(messageTexts(after).slice(0, before.messages.length)).toEqual(messageTexts(before));
	expect(after.tools).toContainEqual(expect.objectContaining({ name: `${PREFIX}later`, defer_loading: true }));
}

afterEach(async () => {
	await cleanupLanes();
	vi.unstubAllEnvs();
});

describe.runIf(claudeCodeExecutable !== undefined)("a tool added after a change that was written whole", () => {
	it.each(["live", "restarted"])("keeps the conversation after the system prompt changed (%s)", async (session) => {
		const { turn, restart } = await conversation(`record-restart-${session}`);
		await turn([tool("first")], "Rule one.");
		if (session === "restarted") restart();
		const changed = await turn([tool("first")], "Rule two.");
		expect(uncached(changed.system)).toContain("Rule two.");
		expect(uncached(changed.system)).not.toContain("Rule one.");
		expect(uncached(changed.messages)).toContain("U0");
		if (session === "restarted") restart();
		expectKept(changed, await turn([tool("first"), tool("later")], "Rule two."));
	});

	it("keeps the conversation in a session of a version without a record, from its second change on", async () => {
		const { turn, restart } = await conversation("record-restart-older");
		await turn([tool("first")], "Rule one.");
		restart(true);
		const written = await turn([tool("first"), tool("second")], "Rule one.");
		expectKept(written, await turn([tool("first"), tool("second"), tool("later")], "Rule one."));
	});
});
