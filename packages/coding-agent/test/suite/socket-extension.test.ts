// The program in these tests is a real server on the other end of the socket. It registers what its case needs
// and answers each request with the case's `answer`.
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";
import type {
	ContextEvent,
	ExtensionAPI,
	InputEvent,
	SessionBeforeCompactEvent,
	SessionStartEvent,
} from "../../src/core/extensions/types.ts";
import socketExtension, { SOCKET_LIMITS, SOCKET_PROTOCOL } from "../../src/extensions/socket.ts";
import { waitForSessionName } from "../agent-session-auto-title-helpers.ts";
import {
	createHarness,
	createTestUiContext,
	getAssistantTexts,
	getToolResult,
	getUserTexts,
	type Harness,
} from "./harness.ts";

/** What senpi asks or tells the program. A case names the lines that its registration brings. */
type EventLine<E> = { type: "event"; id?: number; name: string; event: E };
type ToolLine = { type: "tool"; id: number; name: string; params: { text: string } };
type CommandLine = { type: "command"; id: number; name: string; args: string };
type CancelLine = { type: "cancel"; id: number };
type EndLine = { type: "signal"; name: string } | { type: "exit"; code: number };
type Asked = EventLine<unknown> | ToolLine | CommandLine | CancelLine | EndLine;
/** The rest of what senpi writes: its greeting, and its answers to the program's calls. */
type Line =
	| { type: "hello"; protocol: number }
	| { type: "result"; id: number; value?: unknown }
	| { type: "error"; id: number; message: string }
	| Asked;
type Call = (on: string, path: string[], args?: unknown[], within?: number) => Promise<unknown>;
type Program = { path: string; server: Server; connections: Socket[]; stop(): Promise<void> };

const harnesses: Harness[] = [];
const programs: Program[] = [];
afterEach(async () => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	while (programs.length > 0) await programs.pop()?.stop();
	vi.unstubAllEnvs();
});

const NEVER = () => new Promise<never>(() => {});

/** Listens on a socket, registers `register` for each session (or never, for null), and answers with `answer`. */
async function program<L extends Asked>(
	register: Record<string, unknown> | null,
	answer: (line: L, call: Call, socket: Socket) => unknown = () => undefined,
	path = join(makeTempDir(join(tmpdir(), "ext-")), "s"),
): Promise<Program> {
	const connections: Socket[] = [];
	const server = createServer((socket) => {
		connections.push(socket);
		const calls = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
		const send = (line: Record<string, unknown>) => socket.writable && socket.write(`${JSON.stringify(line)}\n`);
		let last = 0;
		const call: Call = (on, keys, args, within) =>
			new Promise((resolve, reject) => {
				calls.set(++last, { resolve, reject });
				send({ type: "call", id: last, on, path: keys, args, within });
			});
		const receive = (line: Line) => {
			if (line.type === "hello") return register && send({ type: "register", protocol: line.protocol, ...register });
			if (line.type === "result") return calls.get(line.id)?.resolve(line.value);
			if (line.type === "error") return calls.get(line.id)?.reject(new Error(line.message));
			const id = "id" in line ? line.id : undefined;
			Promise.resolve()
				.then(() => answer(line as L, call, socket))
				.then(
					(value) => id !== undefined && send({ type: "result", id, value }),
					(error: Error) => id !== undefined && send({ type: "error", id, message: error.message }),
				);
		};
		let buffer = "";
		socket.setEncoding("utf8");
		socket.on("error", () => {});
		socket.on("data", (chunk: string) => {
			const lines = (buffer + chunk).split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) receive(JSON.parse(line));
		});
	});
	await new Promise<void>((resolve) => server.listen(path, resolve));
	const stop = () =>
		new Promise<void>((resolve) => {
			for (const socket of connections) socket.destroy();
			server.close(() => resolve());
		});
	const running = { path, server, connections, stop };
	programs.push(running);
	vi.stubEnv("SENPI_EXTENSION_SOCKET", path);
	return running;
}

async function harnessOf(
	limits: Partial<typeof SOCKET_LIMITS> = {},
	options: Parameters<typeof createHarness>[0] = {},
): Promise<Harness & { notices: string[] }> {
	const notices: string[] = [];
	const all = { ...SOCKET_LIMITS, retryMs: 1, ...limits };
	const harness = await createHarness({ ...options, extensionFactories: [(pi) => socketExtension(pi, all)] });
	harnesses.push(harness);
	const uiContext = createTestUiContext({ notify: (message) => void notices.push(message) });
	await harness.session.bindExtensions({ uiContext });
	return Object.assign(harness, { notices });
}

const echo = {
	name: "echo",
	label: "Echo",
	description: "Echoes",
	parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
};
const answeredInput = { events: [{ name: "input", answer: true }] };

describe("socket extension", () => {
	it("registers nothing without a socket", async () => {
		vi.stubEnv("SENPI_EXTENSION_SOCKET", undefined);
		const on = vi.fn();

		await socketExtension({ on } as unknown as ExtensionAPI);

		expect(on).not.toHaveBeenCalled();
	});

	it("runs a tool of the program, which reads the session while it runs", async () => {
		await program({ tools: [echo] }, async (line: ToolLine, call, socket) => {
			const half = { content: [{ type: "text", text: "half" }], details: {} };
			socket.write(`${JSON.stringify({ type: "update", id: line.id, value: half })}\n`);
			const id = await call("ctx", ["sessionManager", "getSessionId"], [], line.id);
			return { content: [{ type: "text", text: `${line.params.text} in ${id}` }], details: {} };
		});
		const harness = await harnessOf();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "one\u2028two" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getToolResult(harness, "echo").content).toEqual([
			{ type: "text", text: `one\u2028two in ${harness.session.sessionId}` },
		]);
		expect(harness.eventsOfType("tool_execution_update").map((event) => event.partialResult.content)).toEqual([
			[{ type: "text", text: "half" }],
		]);
		expect(getAssistantTexts(harness)).toContain("done");
	});

	it("tells the program that its running tool call is cancelled", async () => {
		await program({ tools: [echo] }, async (line: ToolLine | CancelLine, call) => {
			if (line.type === "cancel") return call("pi", ["setSessionName"], ["cancelled"]);
			await call("ctx", ["abort"], [], line.id);
			return NEVER();
		});
		const harness = await harnessOf();
		harness.setResponses([fauxAssistantMessage(fauxToolCall("echo", { text: "a" }), { stopReason: "toolUse" })]);

		const named = waitForSessionName(harness);

		await harness.session.prompt("go");

		await expect(named).resolves.toBe("cancelled");
	});

	it("shows a tool's failure to the model and goes on", async () => {
		await program({ tools: [echo] }, async () => {
			throw new Error("no echo here");
		});
		const harness = await harnessOf();
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("echo", { text: "a" }), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(getToolResult(harness, "echo")).toMatchObject({
			isError: true,
			content: [{ type: "text", text: "no echo here" }],
		});
	});

	it("uses the program's answer to an event as the handler's, in order", async () => {
		await program(
			{
				events: [
					{ name: "input", answer: true },
					{ name: "context", answer: true },
				],
			},
			async ({ event }: EventLine<InputEvent | ContextEvent>) => {
				if (event.type === "input") return { action: "transform", text: `${event.text}!` };
				return {
					messages: event.messages.map((m) =>
						m.role === "user" ? { ...m, content: [{ type: "text", text: "seen" }] } : m,
					),
				};
			},
		);
		const harness = await harnessOf();
		const seen: string[] = [];
		harness.setResponses([
			(context) => {
				seen.push(JSON.stringify(context.messages.filter((message) => message.role === "user")));
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		expect(getUserTexts(harness)).toEqual(["hello!"]);
		expect(seen[0]).toContain("seen");
		expect(seen[0]).not.toContain("hello");
	});

	it("chains two handlers of one event by the names the program gave them", async () => {
		await program(
			{
				events: [
					{ name: "input", as: "first", answer: true },
					{ name: "input", as: "second", answer: true },
				],
			},
			async (line: EventLine<InputEvent>) => {
				return { action: "transform", text: `${line.event.text} ${line.name}` };
			},
		);
		const harness = await harnessOf();
		harness.setResponses([fauxAssistantMessage("done")]);

		await harness.session.prompt("hello");

		expect(getUserTexts(harness)).toEqual(["hello first second"]);
	});

	it("sends only the fields of an event that the program asked for", async () => {
		const heard: unknown[] = [];
		const fields = ["message.role", "message.usage.output", "message.nothing", "missing"];
		await program(
			{
				events: [
					{ name: "message_end", fields },
					{ name: "agent_settled", fields: [] },
				],
			},
			(line) => {
				if (line.type === "event") heard.push(line.event);
			},
		);
		const harness = await harnessOf();
		harness.setResponses([fauxAssistantMessage("a long answer")]);

		await harness.session.prompt("hello");

		await vi.waitFor(() => expect(heard).toHaveLength(3));
		expect(heard).toEqual([
			{ message: { role: "user", usage: {} } },
			{ message: { role: "assistant", usage: { output: expect.any(Number) } } },
			{},
		]);
	});

	it("sends only the events whose fields have the values the program asked for", async () => {
		const heard: unknown[] = [];
		const events = [
			{ name: "tool_call", answer: true, fields: ["input.text"], when: { toolName: ["echo", "other"] } },
		];
		await program(
			{ events, tools: [echo, { ...echo, name: "quiet" }] },
			async (line: EventLine<unknown> | ToolLine) => {
				if (line.type === "tool") return { content: [{ type: "text", text: "ran" }], details: {} };
				heard.push(line.event);
				return { block: true, reason: "not now" };
			},
		);
		const harness = await harnessOf();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("echo", { text: "a" }), fauxToolCall("quiet", { text: "b" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("done"),
		]);

		await harness.session.prompt("go");

		expect(heard).toEqual([{ input: { text: "a" } }]);
		expect(getToolResult(harness, "echo")).toMatchObject({ isError: true, content: [{ text: "not now" }] });
		expect(getToolResult(harness, "quiet").content).toEqual([{ type: "text", text: "ran" }]);
	});

	it("appends the program's text to the event's own", async () => {
		const note = (as: string) => ({ name: "before_agent_start", as, answer: true, fields: [] });
		await program({ events: [note("one"), note("two")] }, async (line: EventLine<unknown>) => {
			expect(line.event).toEqual({});
			return { append: { systemPrompt: `\n\n${line.name}` } };
		});
		const harness = await harnessOf();
		const prompts: string[] = [];
		harness.setResponses([
			() => {
				prompts.push(harness.session.agent.state.systemPrompt);
				return fauxAssistantMessage("done");
			},
		]);

		await harness.session.prompt("hello");

		expect(prompts).toEqual([expect.stringMatching(/.\n\none\n\ntwo$/s)]);
	});

	it("takes a compaction from the program", async () => {
		const events = [{ name: "session_before_compact", answer: true }];
		await program({ events }, async (line: EventLine<SessionBeforeCompactEvent>) => {
			const { firstKeptEntryId, tokensBefore } = line.event.preparation;
			return { compaction: { summary: "the program's summary", firstKeptEntryId, tokensBefore } };
		});
		const harness = await harnessOf({}, { settings: { compaction: { keepRecentTokens: 1 } } });
		harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);
		await harness.session.prompt("first");
		await harness.session.prompt("second");

		const result = await harness.session.compact();

		expect(result.summary).toBe("the program's summary");
	});

	it("runs a command, which calls the extension API", async () => {
		await program(
			{ commands: [{ name: "name", description: "Names the session" }] },
			async (line: CommandLine, call) => {
				await call("pi", ["setSessionName"], [line.args]);
			},
		);
		const harness = await harnessOf();

		await harness.session.prompt("/name Block selection");

		expect(harness.sessionManager.getSessionName()).toBe("Block selection");
	});

	it("sets and unsets variables before the session's shells inherit them", async () => {
		vi.stubEnv("EXTENSION_ONCE", "only for the program");
		vi.stubEnv("EXTENSION_SET", undefined);
		await program({ env: { EXTENSION_ONCE: null, EXTENSION_SET: "yes" } });

		await harnessOf();

		expect(process.env.EXTENSION_ONCE).toBeUndefined();
		expect(process.env.EXTENSION_SET).toBe("yes");
	});

	it("lets the program set and unset a variable while the session runs", async () => {
		vi.stubEnv("EXTENSION_SET", undefined);
		vi.stubEnv("EXTENSION_ONCE", "before");
		await program({ commands: [{ name: "set" }] }, async (_line: CommandLine, call) => {
			await call("env", ["EXTENSION_SET"], [await call("env", ["EXTENSION_ONCE"])]);
			await call("env", ["EXTENSION_ONCE"], [null]);
		});
		const harness = await harnessOf();

		await harness.session.prompt("/set");

		expect([process.env.EXTENSION_SET, process.env.EXTENSION_ONCE]).toEqual(["before", undefined]);
	});

	it("says how the process ends while the session lasts, and leaves no listener behind", async () => {
		const names = ["SIGTERM", "SIGHUP", "exit"];
		const before = names.map((name) => process.listeners(name as "exit"));
		const heard: EndLine[] = [];
		await program({ ending: true }, (line: EndLine) => void heard.push(line));
		const harness = await harnessOf();
		const added = names.map((name, i) => process.listeners(name as "exit").filter((l) => !before[i]?.includes(l)));
		for (const [i, listeners] of added.entries()) for (const listener of listeners) listener(i);

		await vi.waitFor(() => expect(heard).toHaveLength(3));
		expect(heard).toEqual([
			{ type: "signal", name: "SIGTERM" },
			{ type: "signal", name: "SIGHUP" },
			{ type: "exit", code: 2 },
		]);
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		expect(names.map((name) => process.listeners(name as "exit"))).toEqual(before);
	});

	describe("a program that hangs or dies", () => {
		const hello = async (harness: Harness) => {
			harness.setResponses([fauxAssistantMessage("done")]);
			await harness.session.prompt("hello");
			return [getUserTexts(harness).at(-1), getAssistantTexts(harness).at(-1)];
		};

		it("hangs at the load: the session waits for a bounded time, says so and goes on", async () => {
			await program(null);

			const harness = await harnessOf({ loadMs: 30 });

			expect(harness.notices).toEqual([expect.stringContaining("did not register within 30 ms")]);
			expect(await hello(harness)).toEqual(["hello", "done"]);
		});

		it("dies at the load: the session goes on, and says so when it stays away", async () => {
			const { server } = await program(null);
			server.removeAllListeners("connection");
			server.on("connection", (socket) => socket.destroy());
			const harness = await harnessOf({ awayMs: 30 });

			expect(await hello(harness)).toEqual(["hello", "done"]);
			await vi.waitUntil(() => harness.notices.length > 0);
			expect(harness.notices[0]).toContain("is away");
		});

		it("hangs in an event: one bounded wait and one notice, however many events follow", async () => {
			const seen: string[] = [];
			await program(answeredInput, (line: EventLine<InputEvent>) => {
				seen.push(line.event.text);
				return NEVER();
			});
			const harness = await harnessOf({ eventMs: 30 });

			for (const text of ["one", "two", "three"]) {
				harness.setResponses([fauxAssistantMessage(`after ${text}`)]);
				await harness.session.prompt(text);
			}

			expect(getUserTexts(harness)).toEqual(["one", "two", "three"]);
			expect(getAssistantTexts(harness)).toEqual(["after one", "after two", "after three"]);
			expect(harness.notices).toEqual([expect.stringContaining("did not answer within 30 ms")]);
			await vi.waitUntil(() => seen.length === 3);
		});

		it("dies in an event: the session goes on at once", async () => {
			await program({ ...answeredInput, tools: [echo] }, (_line, _call, socket) => {
				socket.destroy();
				return NEVER();
			});
			const harness = await harnessOf({ retryMs: 60_000 });
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("echo", { text: "a" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);

			await harness.session.prompt("hello");

			expect(getUserTexts(harness)).toEqual(["hello"]);
			expect(getToolResult(harness, "echo")).toMatchObject({ isError: true });
			expect(getAssistantTexts(harness)).toContain("done");
		});

		it("drops a late answer, and waits for answers again once the program caught up", async () => {
			const release: (() => void)[] = [];
			await program(answeredInput, (line: EventLine<InputEvent>) => {
				const answer = { action: "transform", text: `${line.event.text}!` };
				if (line.event.text !== "slow") return answer;
				return new Promise((resolve) => release.push(() => resolve(answer)));
			});
			const harness = await harnessOf({ eventMs: 30 });
			harness.setResponses([fauxAssistantMessage("one"), fauxAssistantMessage("two")]);

			await harness.session.prompt("slow");
			release[0]();
			await vi.waitUntil(async () => {
				harness.appendResponses([fauxAssistantMessage("more")]);
				await harness.session.prompt("quick");
				return getUserTexts(harness).includes("quick!");
			});

			expect(getUserTexts(harness)).not.toContain("slow!");
		});

		it("lets an event ask for a longer wait", async () => {
			const answer = async (line: EventLine<InputEvent>, call: Call) => {
				for (let i = 0; i < 200; i++) await call("pi", ["cwd"]);
				return { action: "transform", text: `${line.event.text}!` };
			};
			await program({ events: [{ name: "input", answer: true, limitMs: 60_000 }] }, answer);
			const harness = await harnessOf({ eventMs: 0 });

			expect(await hello(harness)).toEqual(["hello!", "done"]);
			expect(harness.notices).toEqual([]);
		});

		it("leaves a standing answer for while it is late or away, until it sets another", async () => {
			const events = [{ name: "input", answer: true }];
			const stand = (socket: Socket, text?: string) => {
				const value = text && { action: "transform", append: { text: ` ${text}` } };
				socket.write(`${JSON.stringify({ type: "stand", name: "input", value })}\n`);
			};
			const first = await program({ events }, (line: EventLine<InputEvent>, _call, socket) => {
				if (line.event.text === "late") return NEVER();
				stand(socket, "stood");
				return { action: "transform", append: { text: " answered" } };
			});
			const harness = await harnessOf({ eventMs: 30 });
			const said = async (text: string) => {
				harness.setResponses([fauxAssistantMessage("done")]);
				await harness.session.prompt(text);
				return getUserTexts(harness).at(-1);
			};

			expect(await said("one")).toBe("one answered");
			expect(await said("late")).toBe("late stood");
			expect(await said("behind")).toBe("behind stood");
			await first.stop();
			expect(await said("away")).toBe("away stood");

			let heard = 0;
			const second = await program(
				{ events },
				(_line, _call, socket) => {
					heard++;
					stand(socket);
					return undefined;
				},
				first.path,
			);
			await vi.waitUntil(async () => {
				await said("back");
				return heard > 0;
			});
			expect(getUserTexts(harness).at(-1)).toBe("back");
			await second.stop();
			expect(await said("gone")).toBe("gone");
		});

		it("restarts: it registers anew once, and hears of the session's start again", async () => {
			const heard: string[] = [];
			const events = [{ name: "session_start" }, { name: "input", answer: true }];
			const run = (tag: string, path?: string) =>
				program(
					{ events },
					({ name, event }: EventLine<SessionStartEvent | InputEvent>) => {
						heard.push(`${tag} ${name}`);
						return event.type === "input" ? { action: "transform", text: `${event.text} ${tag}` } : undefined;
					},
					path,
				);
			const first = await run("one");
			const harness = await harnessOf();
			await vi.waitUntil(() => heard.length === 1);
			await first.stop();
			await run("two", first.path);
			await vi.waitUntil(() => heard.length === 2);

			expect(await hello(harness)).toEqual(["hello two", "done"]);
			expect(heard).toEqual(["one session_start", "two session_start", "two input"]);
			expect(harness.notices).toEqual([]);
		});

		it("restarts with the same tools: the request's tools, their order and the prompt stay as they were", async () => {
			const tool = (name: string) => ({
				name,
				label: name,
				description: `The ${name}`,
				promptSnippet: `${name}: a tool`,
				promptGuidelines: [`Use ${name} well.`],
				parameters: { type: "object", properties: {} },
			});
			const same = { events: [{ name: "session_start" }], tools: [tool("one"), tool("two")] };
			const heard: string[] = [];
			const first = await program(same);
			const harness = await harnessOf();
			const prefix = () =>
				JSON.stringify([
					harness.session.agent.state.tools.map(({ name, description, parameters }) => [
						name,
						description,
						parameters,
					]),
					harness.session.agent.state.systemPrompt,
				]);
			const before = prefix();
			expect(before).toContain("Use two well.");

			await first.stop();
			await program(same, (line) => void heard.push(line.type), first.path);
			await vi.waitFor(() => expect(heard).toEqual(["event"]));
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("two", {}), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("go");

			expect(heard).toEqual(["event", "tool"]);
			expect(prefix()).toBe(before);
		});

		it("speaks another protocol: it is refused and the session goes on", async () => {
			await program({ protocol: SOCKET_PROTOCOL + 1 });
			const harness = await harnessOf({ awayMs: 1 });

			expect(await hello(harness)).toEqual(["hello", "done"]);
			await vi.waitUntil(() => harness.notices.length > 0);
			expect(harness.notices[0]).toContain(`it speaks protocol ${SOCKET_PROTOCOL + 1}`);
		});
	});
});
