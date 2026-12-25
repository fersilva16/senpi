import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import { SessionManager } from "../../src/core/session-manager.ts";

const root = () => makeTempDir(join(tmpdir(), "copy-to-"));
const say = (session: SessionManager, text: string) => {
	const id = session.appendMessage({ role: "user", content: text, timestamp: 1 });
	session.appendMessage(fauxAssistantMessage(`re: ${text}`));
	return id;
};
const lines = (file: string) =>
	readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
const texts = (file: string) =>
	lines(file).flatMap(({ message }) =>
		message ? [typeof message.content === "string" ? message.content : message.content[0].text] : [],
	);

describe("SessionManager.copyTo", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("copies the session into another folder and leaves it as it was", async () => {
		vi.stubEnv("SENPI_CODING_AGENT_DIR", root());
		const [from, to] = [root(), root()];
		const session = SessionManager.create(from);
		expect(await session.copyTo(to)).toBeUndefined();
		say(session, "one");
		const file = session.getSessionFile();
		assert(file);
		const before = readFileSync(file, "utf8");

		const copy = await session.copyTo(to, { parent: false });
		assert(copy);

		const [header] = lines(copy);
		expect(header.cwd).toBe(to);
		expect(header.id).not.toBe(session.getSessionId());
		expect(header).not.toHaveProperty("parentSession");
		expect(dirname(copy)).not.toBe(dirname(file));
		expect(texts(copy)).toEqual(["one", "re: one"]);
		expect(readFileSync(file, "utf8")).toBe(before);
	});

	it("ends the copy at an entry, beside the session it names as its parent", async () => {
		const [cwd, dir] = [root(), root()];
		const session = SessionManager.create(cwd, dir);
		say(session, "one");
		const second = say(session, "two");
		const file = session.getSessionFile();
		assert(file);

		const leafId = (await session.getEntry(second))?.parentId;
		assert(leafId);
		const copy = await session.copyTo(cwd, { leafId });
		assert(copy);

		expect(texts(copy)).toEqual(["one", "re: one"]);
		expect(lines(copy)[0]).toMatchObject({ cwd, parentSession: file });
		expect(readdirSync(dir).filter((name) => name.endsWith(".jsonl"))).toHaveLength(2);
		expect(existsSync(file)).toBe(true);
		expect(texts(file)).toEqual(["one", "re: one", "two", "re: two"]);
	});
});
