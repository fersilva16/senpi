import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type FauxResponseStep, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import {
	buildTodoOwedReminder,
	buildTodoOwedStopNotice,
	collectOnDutySources,
	firstTodoOwedSuppression,
	TODO_OWED_CUSTOM_TYPE,
	TODO_OWED_REMINDER_EVENT,
	type TodoOwedInput,
	type TodoOwedReminderEvent,
} from "../../src/core/extensions/builtin/goal/todo-owed-backstop.ts";
import type { Goal } from "../../src/core/extensions/builtin/goal/types.ts";
import { WAKE_SOURCE_STATE_EVENT } from "../../src/core/extensions/builtin/monitor-state-event.ts";
import todotoolsExtension from "../../src/core/extensions/builtin/todotools/index.ts";
import type { ExtensionAPI, ExtensionContext, ExtensionMode } from "../../src/core/extensions/types.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "./harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const dir of predicateTempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Notice = { message: string; type: string | undefined };

type BackstopHarness = {
	harness: Harness;
	notices: Notice[];
	events: TodoOwedReminderEvent[];
	statuses: Array<{ key: string; text: string | undefined }>;
	publishWakeSource: (source: string, activeCount: number) => void;
};

const ANCHORS = { ask: "build the parser", now: "Write the parser (Build)", next: "Wire the parser (Build)" };

const askUserTool: AgentTool = {
	name: "ask_user_question",
	label: "Ask user",
	description: "Test stand-in for the ask-user tool",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text", text: "question queued" }], details: {} }),
};

async function createBackstopHarness(
	options: {
		mode?: ExtensionMode;
		turnEndBackstop?: boolean;
		onReminder?: (event: TodoOwedReminderEvent, pi: ExtensionAPI) => void;
	} = {},
): Promise<BackstopHarness> {
	const events: TodoOwedReminderEvent[] = [];
	let extensionApi: ExtensionAPI;
	const probe = (pi: ExtensionAPI): void => {
		extensionApi = pi;
		pi.events.on(TODO_OWED_REMINDER_EVENT, (data) => {
			const event = data as TodoOwedReminderEvent;
			events.push(event);
			options.onReminder?.(event, pi);
		});
	};
	const harness = await createHarness({
		extensionFactories: [todotoolsExtension, goalExtension, probe],
		tools: [askUserTool],
		fileSettings: true,
		settings: {
			todo: {
				firstTurnPlan: "off",
				...(options.turnEndBackstop === undefined ? {} : { turnEndBackstop: options.turnEndBackstop }),
			},
		},
	});
	harnesses.push(harness);
	const notices: Notice[] = [];
	const statuses: BackstopHarness["statuses"] = [];
	const runner = harness.getExtensionRunner();
	runner.setUIContext(
		{
			...runner.getUIContext(),
			notify: (message, type) => notices.push({ message, type }),
			setStatus: (key, text) => statuses.push({ key, text }),
		},
		options.mode ?? "tui",
	);
	return {
		harness,
		notices,
		events,
		statuses,
		publishWakeSource: (source, activeCount) =>
			extensionApi.events.emit(WAKE_SOURCE_STATE_EVENT, {
				source,
				activeCount,
				items: activeCount > 0 ? [{ id: "child-1", description: "Build parser" }] : [],
			}),
	};
}

const OPEN_TODO = fauxToolCall("todo", {
	op: "init",
	list: [{ phase: "Build", items: ["Write the parser", "Wire the parser"] }],
});

const OPEN_PHASES = [{ name: "Build", tasks: [{ content: "Write the parser", status: "in_progress" }] }];

function todoToolResultEntry(): SessionEntry {
	return {
		type: "message",
		id: "todo-entry",
		parentId: null,
		timestamp: "2026-09-25T00:00:00.000Z",
		message: {
			role: "toolResult",
			toolName: "todo",
			toolCallId: "call-1",
			content: [{ type: "text", text: "registered" }],
			details: { op: "init", phases: OPEN_PHASES, storage: "memory" },
		},
	} as unknown as SessionEntry;
}

const predicateTempDirs: string[] = [];

function predicateCtxBase(): ExtensionContext {
	const tempDir = predicateTempDirs.at(-1) ?? mkdtempSync(join(tmpdir(), "todo-owed-backstop-"));
	if (predicateTempDirs.length === 0) predicateTempDirs.push(tempDir);
	return {
		cwd: tempDir,
		agentDir: tempDir,
		isProjectTrusted: () => false,
		mode: "tui",
		sessionManager: {
			getHeader: () => null,
			getSessionId: () => "session-1",
			getBranch: () => [todoToolResultEntry()],
		},
		hasPendingMessages: () => false,
	} as unknown as ExtensionContext;
}

const LOOK = fauxToolCall("todo", { op: "view" });
const OWN_WORK = [
	fauxAssistantMessage([LOOK], { stopReason: "toolUse" }),
	fauxAssistantMessage("Parser plan is ready."),
];

function predicateInput(overrides: Partial<TodoOwedInput> = {}): TodoOwedInput {
	return {
		ctx: predicateCtxBase(),
		event: { type: "agent_end", messages: OWN_WORK },
		goal: null,
		continuationPending: false,
		hasActiveWakeSources: false,
		...overrides,
	};
}

function openTodoThen(...finals: FauxResponseStep[]): FauxResponseStep[] {
	return [fauxAssistantMessage([OPEN_TODO], { stopReason: "toolUse" }), ...finals];
}

async function owedContents(harness: Harness): Promise<string[]> {
	return (await harness.sessionManager.getBranch()).flatMap((entry) =>
		entry.type === "custom_message" && entry.customType === TODO_OWED_CUSTOM_TYPE && entry.display === false
			? [typeof entry.content === "string" ? entry.content : ""]
			: [],
	);
}

describe("firstTodoOwedSuppression", () => {
	it("reports no suppression for an owed main-session turn without a goal", async () => {
		// given / when
		const suppression = await firstTodoOwedSuppression(predicateInput());

		// then
		expect(suppression).toBeUndefined();
	});

	it("suppresses while a goal owns the turn end, even with no continuation pending", async () => {
		// given
		const input = predicateInput({ goal: goalFixture("active") });

		// when
		const suppression = await firstTodoOwedSuppression(input);

		// then
		expect(suppression).toBe("waiting");
		expect(collectOnDutySources(input)).toEqual(["active-goal"]);
	});

	it("suppresses while a wake source (a background child, monitor, eval cell or open question) will wake the turn (#10026)", async () => {
		// given
		const input = predicateInput({ hasActiveWakeSources: true });

		// when
		const suppression = await firstTodoOwedSuppression(input);

		// then: #3163 folds wake sources into the named "waiting" suppression.
		expect(suppression).toBe("waiting");
		expect(collectOnDutySources(input)).toEqual(["wake-source"]);
	});

	it.each(["subagent", "non-interactive", "pending-messages", "continuation-pending"] as const)(
		"suppresses on the %s clause",
		async (clause) => {
			// given
			const input = predicateInput(
				clause === "subagent"
					? { ctx: withHeader("parent-1") }
					: clause === "non-interactive"
						? { ctx: withMode("print") }
						: clause === "pending-messages"
							? { ctx: withPendingMessages() }
							: { continuationPending: true },
			);

			// when
			const suppression = await firstTodoOwedSuppression(input);

			// then
			expect(suppression).toBe(
				clause === "pending-messages" || clause === "continuation-pending" ? "waiting" : clause,
			);
		},
	);

	const asked = (text: string) => ({ role: "user" as const, content: text, timestamp: 1 });
	const ran = (name: string) => fauxAssistantMessage([fauxToolCall(name, {})], { stopReason: "toolUse" });
	const said = fauxAssistantMessage("Half of it is written.");

	it.each([
		["a reply to the user", [asked("how far is it?"), said]],
		["a reply that took a look first", [asked("how far is it?"), ran("read"), said]],
		[
			"a reply to what the user wrote in the middle of the work",
			[asked("build it"), ran("todo"), asked("how far?"), said],
		],
		["the report of a finished job", [said]],
	])("suppresses after %s", async (_name, messages) => {
		expect(await firstTodoOwedSuppression(predicateInput({ event: { type: "agent_end", messages } }))).toBe(
			"answered",
		);
	});

	it.each([
		["work on the list that the user asked for", [asked("build it"), ran("todo"), ran("bash"), said]],
		["work that a finished job started", [ran("bash"), said]],
	])("is owed after %s", async (_name, messages) => {
		expect(
			await firstTodoOwedSuppression(predicateInput({ event: { type: "agent_end", messages } })),
		).toBeUndefined();
	});
});

describe("collectOnDutySources", () => {
	it("names all on-duty owners without duplicates", () => {
		expect(
			collectOnDutySources(
				predicateInput({
					hasActiveWakeSources: true,
					wakeSourceNames: ["eval", "senpi-task", "eval"],
					goal: goalFixture("active"),
					continuationPending: true,
					ctx: withPendingMessages(),
				}),
			),
		).toEqual(["eval", "senpi-task", "active-goal", "continuation-pending", "pending-messages"]);
	});

	it("does not count a goal whose continuation stopped as on duty", async () => {
		// given
		const input = predicateInput({ goal: { ...goalFixture("active"), continuationStoppedAt: 5 } });

		// when / then
		expect(collectOnDutySources(input)).toEqual([]);
		expect(await firstTodoOwedSuppression(input)).toBe("goal-stopped");
	});

	it("ignores inactive wake sources and stopped goals", () => {
		expect(
			collectOnDutySources(predicateInput({ wakeSourceNames: ["senpi-task"], goal: goalFixture("blocked") })),
		).toEqual([]);
	});
});

describe("todo-owed backstop through the real AgentSession", () => {
	// senpi#3163: on-duty work must show a quiet wait, including after the nudge cap.
	it("reports waiting for a named wake source without nudges or notices", async () => {
		const { harness, notices, events, statuses, publishWakeSource } = await createBackstopHarness();
		publishWakeSource("senpi-task", 1);
		harness.setResponses(openTodoThen(fauxAssistantMessage("Parser work is running.")));

		await harness.session.prompt("build the parser");

		expect(await owedContents(harness)).toEqual([]);
		expect(notices).toEqual([]);
		expect(statuses).toContainEqual({ key: "todo-waiting", text: "waiting: senpi-task" });
		expect(events).toEqual([
			expect.objectContaining({ reason: "waiting", sources: ["senpi-task"], chainCount: 0, openTasks: 2 }),
		]);
		expect(await firstTodoOwedSuppression(predicateInput({ hasActiveWakeSources: true }))).toBe("waiting");
		const log = readFileSync(join(harness.tempDir, "agent", "logs", "session.log"), "utf8");
		expect(
			log
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line)),
		).toContainEqual(
			expect.objectContaining({
				level: "debug",
				event: "todo_owed_backstop_suppressed",
				reason: "waiting",
				source: "senpi-task",
			}),
		);
	}, 20_000);

	it("keeps the capped turn quiet when a wake source takes duty after the nudge", async () => {
		const { harness, notices, events, statuses } = await createBackstopHarness({
			onReminder: (event, pi) => {
				if (event.reason === "delivered" && event.chainCount === 1) {
					pi.events.emit(WAKE_SOURCE_STATE_EVENT, { source: "senpi-task", activeCount: 1 });
				}
			},
		});
		harness.setResponses(
			openTodoThen(fauxAssistantMessage("Parser plan is ready."), fauxAssistantMessage("Parser work is running.")),
		);

		await harness.session.prompt("build the parser");

		expect(await owedContents(harness)).toEqual([buildTodoOwedReminder(ANCHORS)]);
		expect(notices).toEqual([]);
		expect(events.at(-1)).toMatchObject({ reason: "waiting", chainCount: 1, sources: ["senpi-task"] });
		expect(statuses).toContainEqual({ key: "todo-waiting", text: "waiting: senpi-task" });
	}, 20_000);

	it("clears the waiting footer on the next agent_start", async () => {
		const { harness, statuses, publishWakeSource } = await createBackstopHarness();
		publishWakeSource("senpi-task", 1);
		harness.setResponses(openTodoThen(fauxAssistantMessage("Parser work is running.")));
		await harness.session.prompt("build the parser");
		expect(statuses).toContainEqual({ key: "todo-waiting", text: "waiting: senpi-task" });

		await harness.getExtensionRunner().emit({ type: "agent_start" });

		expect(statuses.filter(({ key }) => key === "todo-waiting").at(-1)).toEqual({
			key: "todo-waiting",
			text: undefined,
		});
	}, 20_000);

	it("names only live sources and resumes nudges after the sources drain", async () => {
		const { harness, notices, events, statuses, publishWakeSource } = await createBackstopHarness();
		publishWakeSource("senpi-task", 1);
		publishWakeSource("eval", 2);
		publishWakeSource("finished", 0);
		harness.setResponses(openTodoThen(fauxAssistantMessage("Parser work is running.")));
		await harness.session.prompt("build the parser");
		expect(statuses).toContainEqual({ key: "todo-waiting", text: "waiting: eval, senpi-task" });
		expect(events.at(-1)).toMatchObject({ reason: "waiting", sources: ["eval", "senpi-task"] });

		publishWakeSource("eval", 0);
		publishWakeSource("senpi-task", 0);
		harness.setResponses([
			fauxAssistantMessage([LOOK], { stopReason: "toolUse" }),
			fauxAssistantMessage("Continue parser work."),
			fauxAssistantMessage("What input should the parser accept?"),
		]);
		await harness.session.prompt("continue");

		expect(await owedContents(harness)).toHaveLength(1);
		expect(events.at(-1)?.reason).toBe("delivered");
		expect(notices).toEqual([]);
	}, 20_000);

	it("queues one hidden followUp that runs a second turn after a text-only end with open todos", async () => {
		// given
		const { harness, events } = await createBackstopHarness();
		harness.setResponses(
			openTodoThen(
				fauxAssistantMessage("Parser plan is ready."),
				fauxAssistantMessage(
					[
						fauxToolCall("todo", { op: "done", task: "Write the parser" }),
						fauxToolCall("todo", { op: "done", task: "Wire the parser" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Parser is written and wired."),
			),
		);

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([buildTodoOwedReminder(ANCHORS)]);
		expect(harness.faux.state.callCount).toBe(4);
		expect(events).toEqual([
			{
				sessionId: harness.sessionManager.getSessionId(),
				chainCount: 1,
				openTasks: 2,
				...pick(ANCHORS),
				reason: "delivered",
			},
		]);
	}, 20_000);

	it("stays silent when every todo is closed", async () => {
		// given
		const { harness } = await createBackstopHarness();
		harness.setResponses(
			openTodoThen(
				fauxAssistantMessage(
					[
						fauxToolCall("todo", { op: "done", task: "Write the parser" }),
						fauxToolCall("todo", { op: "drop", task: "Wire the parser" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Parser is written."),
			),
		);

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(3);
	}, 20_000);

	it("stays silent when the final paragraph asks the user a question", async () => {
		// given
		const { harness } = await createBackstopHarness();
		harness.setResponses(
			openTodoThen(
				fauxAssistantMessage("The plan is set.\n\nShould the parser accept trailing commas? Tell me first."),
			),
		);

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(2);
	}, 20_000);

	it("stays silent when the run called the ask-user tool", async () => {
		// given
		const { harness } = await createBackstopHarness();
		harness.setResponses(
			openTodoThen(
				fauxAssistantMessage([fauxToolCall("ask_user_question", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("Waiting on your answer."),
			),
		);

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(3);
	}, 20_000);

	it("stays silent while a goal is active, leaving the turn end to the goal path", async () => {
		// given
		const { harness, events } = await createBackstopHarness();
		harness.setResponses([
			fauxAssistantMessage([fauxToolCall("create_goal", { objective: "Ship the parser" }), OPEN_TODO], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Parser plan is ready."),
		]);

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([]);
		expect(events).toEqual([
			expect.objectContaining({
				reason: "waiting",
				sources: ["active-goal", "continuation-pending"],
				openTasks: 2,
			}),
		]);
	}, 20_000);

	it("reminds once, then notifies once, however much the nudged turn closed", async () => {
		// given
		const { harness, notices, events } = await createBackstopHarness();
		harness.setResponses(
			openTodoThen(
				fauxAssistantMessage("Parser plan is ready."),
				fauxAssistantMessage([fauxToolCall("todo", { op: "done", task: "Write the parser" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Parser written."),
			),
		);

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([buildTodoOwedReminder(ANCHORS)]);
		expect(harness.faux.state.callCount).toBe(4);
		expect(notices).toEqual([{ type: "warning", message: buildTodoOwedStopNotice(1, "Wire the parser (Build)") }]);
		expect(events.map((event) => [event.reason, event.chainCount, event.openTasks])).toEqual([
			["delivered", 1, 2],
			["capped", 1, 1],
		]);
	}, 20_000);

	it("costs a question about open work one request, and leaves no notice", async () => {
		// given
		const { harness, notices, events } = await createBackstopHarness();
		harness.setResponses(openTodoThen(fauxAssistantMessage("Which grammar should it take?")));
		await harness.session.prompt("build the parser");
		harness.setResponses([fauxAssistantMessage("It is planned, and nothing is written yet.")]);
		const before = harness.faux.state.callCount;

		// when
		await harness.session.prompt("how far is it?");

		// then
		expect(harness.faux.state.callCount).toBe(before + 1);
		expect(await owedContents(harness)).toEqual([]);
		expect([notices, events]).toEqual([[], []]);
	}, 20_000);

	it("stays silent through the real session while a wake source is live (#10026)", async () => {
		// given - a background child registered as a wake source when the turn ends.
		const { harness, notices, events } = await createBackstopHarness();
		harness.getExtensionRunner().emitBusEvent("wake_source_state", { source: "senpi-task", activeCount: 1 });
		harness.setResponses(openTodoThen(fauxAssistantMessage("Waiting for the review child.")));

		// when
		await harness.session.prompt("build the parser");

		// then: no nudge or notice; #3163 reports the quiet wait as a "waiting" event.
		expect(events).toEqual([expect.objectContaining({ reason: "waiting", sources: ["senpi-task"] })]);
		expect(notices).toEqual([]);
		expect(await owedContents(harness)).toEqual([]);
	}, 20_000);

	it("starts a new chain after a new user message", async () => {
		// given
		const { harness, notices } = await createBackstopHarness();
		harness.setResponses(
			openTodoThen(
				fauxAssistantMessage("Parser plan is ready."),
				fauxAssistantMessage("I need the grammar first."),
				fauxAssistantMessage([LOOK], { stopReason: "toolUse" }),
				fauxAssistantMessage("Starting over."),
				fauxAssistantMessage("I still need the grammar."),
			),
		);
		await harness.session.prompt("build the parser");

		// when
		await harness.session.prompt("keep going");

		// then
		expect(await owedContents(harness)).toEqual([buildTodoOwedReminder(ANCHORS), buildTodoOwedReminder(ANCHORS)]);
		expect(notices).toEqual([]);
	}, 20_000);

	it("stays silent when todo.turnEndBackstop is false", async () => {
		// given
		const { harness } = await createBackstopHarness({ turnEndBackstop: false });
		harness.setResponses(openTodoThen(fauxAssistantMessage("Parser plan is ready.")));

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([]);
		expect(harness.faux.state.callCount).toBe(2);
	}, 20_000);

	it("stays silent after a length stop", async () => {
		// given
		const { harness, events } = await createBackstopHarness();
		harness.setResponses(openTodoThen(fauxAssistantMessage("Parser plan is", { stopReason: "length" })));

		// when
		await harness.session.prompt("build the parser");

		// then
		expect(await owedContents(harness)).toEqual([]);
		expect(events).toEqual([]);
	}, 20_000);

	it.each(["print", "json"] as const)(
		"stays silent in %s mode",
		async (mode) => {
			// given
			const { harness } = await createBackstopHarness({ mode });
			harness.setResponses(openTodoThen(fauxAssistantMessage("Parser plan is ready.")));

			// when
			await harness.session.prompt("build the parser");

			// then
			expect(await owedContents(harness)).toEqual([]);
			expect(harness.faux.state.callCount).toBe(2);
		},
		20_000,
	);
});

function pick(anchors: typeof ANCHORS): { now: string; next: string } {
	return { now: anchors.now, next: anchors.next };
}

function goalFixture(status: Goal["status"]): Goal {
	return {
		id: "goal-1",
		threadId: "session-1",
		objective: "Ship the parser",
		status,
		tokensUsed: 0,
		timeUsedSeconds: 0,
		createdAt: 1,
		updatedAt: 1,
	};
}

function withHeader(parentSession: string): ExtensionContext {
	return {
		...predicateCtxBase(),
		sessionManager: { getHeader: () => ({ parentSession }) },
		isProjectTrusted: () => true,
	} as unknown as ExtensionContext;
}

function withMode(mode: ExtensionMode): ExtensionContext {
	return { ...predicateCtxBase(), mode } as unknown as ExtensionContext;
}

function withPendingMessages(): ExtensionContext {
	return { ...predicateCtxBase(), hasPendingMessages: () => true } as unknown as ExtensionContext;
}
