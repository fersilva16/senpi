// Turn-end backstop for main sessions without an active goal: a text-only end of turn
// in the middle of the agent's own work, while the todo list still has open tasks, gets one
// hidden nudge, once until the user writes again. Each nudge is a model request and one more
// message for the user to read, so a turn that answered them or reported a result gets none.

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createSessionLogger, type SessionLogger } from "../../../session-log.ts";
import { SettingsManager } from "../../../settings-manager.ts";
import type { AgentEndEvent, ExtensionAPI, ExtensionContext, ExtensionMode } from "../../types.ts";
import { TOOL_NAMES as ASK_USER_TOOL_NAMES } from "../ask-user/family.ts";
import { describeAskNowNext } from "../todotools/state.ts";
import { readGoalBranchFacts } from "./branch-facts.ts";
import { didAgentEndCleanly } from "./continuation.ts";
import { lastAssistantMessage } from "./last-assistant-message.ts";
import { openTodoTaskContents } from "./todo-gate.ts";
import { type Goal, goalDisplayStatus } from "./types.ts";

export const TODO_OWED_CUSTOM_TYPE = "senpi.todo-owed";
export const TODO_OWED_REMINDER_EVENT = "todo_owed_reminder";
const TODO_TOOL_NAME = "todo";

/** One-shot, non-interactive runs; the same set `terminal/notify.ts` never wakes. */
const NON_INTERACTIVE_MODES: ReadonlySet<ExtensionMode> = new Set(["print", "json"]);
const ASK_USER_TOOLS: ReadonlySet<string> = new Set(Object.values(ASK_USER_TOOL_NAMES));
// A `?` that ends a sentence: followed by optional closing quotes/brackets/emphasis, then whitespace or the end.
const QUESTION_SENTENCE_END = /[?\uFF1F]["'`*_)\]}\u2019\u201D]*(?:\s|$)/u;

export type TodoOwedSuppression =
	| "disabled"
	| "subagent"
	| "non-interactive"
	| "not-clean"
	| "length"
	| "no-open-tasks"
	| "waiting"
	| "goal-stopped"
	| "ask-user-call"
	| "question"
	| "answered"
	| "cap";

/** What the backstop did at a turn end: delivered its nudge, stopped after it, or stood down for a reason. */
export type TodoOwedOutcome = "delivered" | "capped" | TodoOwedSuppression;

export type TodoOwedReminderEvent = {
	sessionId: string;
	chainCount: number;
	openTasks: number;
	now: string;
	next: string;
	reason: "delivered" | "capped" | "waiting";
	sources?: readonly string[];
};

export type TodoOwedInput = {
	readonly ctx: ExtensionContext;
	readonly event: AgentEndEvent;
	readonly goal: Goal | null;
	readonly continuationPending: boolean;
	readonly hasActiveWakeSources: boolean;
	readonly wakeSourceNames?: readonly string[];
};

export function collectOnDutySources(input: TodoOwedInput): string[] {
	const sources: string[] = [];
	if (input.hasActiveWakeSources) sources.push(...(input.wakeSourceNames ?? ["wake-source"]));
	// A goal whose continuation stopped will not wake on its own; it is not waiting on anything.
	if (input.goal && goalDisplayStatus(input.goal) === "active") sources.push("active-goal");
	if (input.continuationPending) sources.push("continuation-pending");
	if (input.ctx.hasPendingMessages()) sources.push("pending-messages");
	return [...new Set(sources)];
}

export function buildTodoOwedReminder(anchors: { ask: string; now: string; next: string }): string {
	return `<system-reminder>
The turn ended with open todo work and no question to the user. Ask: ${anchors.ask}. Now: ${anchors.now}. Next: ${anchors.next}. Either continue the next open task now with real tool calls, or mark it done/dropped via the todo tool and tell the user in one sentence why you stopped. Do not restate the plan.
</system-reminder>`;
}

/** The notice left when the agent stopped again after its nudge: what is unfinished, and the action that resumes it. */
export function buildTodoOwedStopNotice(openTasks: number, now: string): string {
	const tasks = openTasks === 1 ? "1 open todo task" : `${openTasks} open todo tasks`;
	return `Agent stopped with ${tasks} (Now: ${now}), after one reminder. Reply to resume it, or close the work with /todo done or /todo drop.`;
}

/** True when the last non-empty paragraph of the text ends any sentence with `?`. */
export function endsWithQuestion(text: string): boolean {
	const paragraphs = text
		.split(/\n\s*\n/)
		.map((paragraph) => paragraph.trim())
		.filter((paragraph) => paragraph !== "");
	const last = paragraphs.at(-1);
	return last !== undefined && QUESTION_SENTENCE_END.test(last);
}

function assistantText(message: Extract<AgentMessage, { role: "assistant" }> | undefined): string {
	if (message === undefined) return "";
	return message.content
		.filter((content) => content.type === "text")
		.map((content) => content.text)
		.join("\n");
}

export function calledAskUser(messages: readonly AgentMessage[]): boolean {
	return messages.some(
		(message) =>
			message.role === "assistant" &&
			message.content.some((content) => content.type === "toolCall" && ASK_USER_TOOLS.has(content.name)),
	);
}

/**
 * Whether the turn ended in the middle of the agent's own work. After a user message that takes a `todo` call: without
 * one the turn answered them. A turn that no user message started (a job's or a child's result) takes any call: a
 * text-only one is the report the user waited for.
 */
export function stoppedInOwnWork(messages: readonly AgentMessage[]): boolean {
	const asked = messages.findLastIndex((message) => message.role === "user");
	const called = messages
		.slice(asked + 1)
		.flatMap((message) => (message.role === "assistant" ? message.content : []))
		.flatMap((content) => (content.type === "toolCall" ? [content.name] : []));
	return asked === -1 ? called.length > 0 : called.includes(TODO_TOOL_NAME);
}

function readTurnEndBackstopSetting(ctx: ExtensionContext): boolean {
	return SettingsManager.create(ctx.cwd, ctx.agentDir, {
		projectTrusted: ctx.isProjectTrusted(),
	}).getTodoTurnEndBackstop();
}

/**
 * The first clause that makes the ended turn NOT owe a nudge, or undefined when every
 * clause holds except the cap of one. Child sessions are untagged today (their header
 * carries no `parentSession`), so they pass the main-session clause and are treated as main.
 */
export async function firstTodoOwedSuppression(
	input: TodoOwedInput,
): Promise<Exclude<TodoOwedSuppression, "cap"> | undefined> {
	const { ctx, event } = input;
	// Optional call: session managers that predate `getHeader` (and the goal test
	// harness fakes) expose no parent tag, which reads as "main session" - the same
	// treatment untagged child sessions get today.
	if (ctx.sessionManager.getHeader?.()?.parentSession !== undefined) return "subagent";
	if (NON_INTERACTIVE_MODES.has(ctx.mode)) return "non-interactive";
	if (event.aborted === true || !didAgentEndCleanly(event.messages)) return "not-clean";
	if (lastAssistantMessage(event.messages)?.stopReason === "length") return "length";
	const { todo } = await readGoalBranchFacts(ctx.sessionManager);
	if (openTodoTaskContents(todo.phases).length === 0) return "no-open-tasks";
	if (collectOnDutySources(input).length > 0) return "waiting";
	// A stopped goal already shows its own stop notice and resume action; a todo nudge or a
	// "waiting" footer on top of it would contradict that notice.
	if (input.goal?.status === "active" && input.goal.continuationStoppedAt !== undefined) return "goal-stopped";
	if (calledAskUser(event.messages)) return "ask-user-call";
	if (endsWithQuestion(assistantText(lastAssistantMessage(event.messages)))) return "question";
	if (!stoppedInOwnWork(event.messages)) return "answered";
	if (!readTurnEndBackstopSetting(ctx)) return "disabled";
	return undefined;
}

/**
 * Per-session chain state, since the last accepted direct user input (or `session_start` / `session_tree`): the
 * first owed turn is nudged, the next one notifies the user, and every later one stays silent until the chain resets.
 */
export class TodoOwedBackstop {
	readonly #pi: ExtensionAPI;
	#remindedThisChain = false;
	#notifiedThisChain = false;
	#logger: SessionLogger | undefined;

	constructor(pi: ExtensionAPI) {
		this.#pi = pi;
	}

	resetChain(): void {
		this.#remindedThisChain = false;
		this.#notifiedThisChain = false;
	}

	async afterAgentEnd(input: TodoOwedInput): Promise<TodoOwedOutcome> {
		const suppression = await firstTodoOwedSuppression(input);
		if (suppression !== undefined) {
			const sources = suppression === "waiting" ? collectOnDutySources(input) : undefined;
			this.#logSuppression(input.ctx, suppression, sources);
			if (sources !== undefined) {
				const { ctx } = input;
				const { todo } = await readGoalBranchFacts(ctx.sessionManager);
				const anchors = describeAskNowNext(todo);
				ctx.ui.setStatus("todo-waiting", `waiting: ${sources.join(", ")}`);
				this.#emit({
					sessionId: ctx.sessionManager.getSessionId(),
					chainCount: this.#remindedThisChain ? 1 : 0,
					openTasks: openTodoTaskContents(todo.phases).length,
					now: anchors.now,
					next: anchors.next,
					reason: "waiting",
					sources,
				});
			}
			return suppression;
		}
		const { ctx } = input;
		const { todo } = await readGoalBranchFacts(ctx.sessionManager);
		const openTasks = openTodoTaskContents(todo.phases).length;
		const anchors = describeAskNowNext(todo);
		const sessionId = ctx.sessionManager.getSessionId();
		if (this.#remindedThisChain) {
			if (this.#notifiedThisChain) {
				this.#logSuppression(ctx, "cap");
				return "cap";
			}
			this.#notifiedThisChain = true;
			ctx.ui.notify(buildTodoOwedStopNotice(openTasks, anchors.now), "warning");
			this.#emit({
				sessionId,
				chainCount: 1,
				openTasks,
				now: anchors.now,
				next: anchors.next,
				reason: "capped",
			});
			return "capped";
		}
		this.#remindedThisChain = true;
		const content = buildTodoOwedReminder(anchors);
		this.#pi.sendMessage(
			{ customType: TODO_OWED_CUSTOM_TYPE, content, display: false },
			{ triggerTurn: true, deliverAs: "followUp" },
		);
		this.#emit({
			sessionId,
			chainCount: 1,
			openTasks,
			now: anchors.now,
			next: anchors.next,
			reason: "delivered",
		});
		return "delivered";
	}

	#emit(event: TodoOwedReminderEvent): void {
		this.#pi.events.emit(TODO_OWED_REMINDER_EVENT, event);
	}

	#logSuppression(ctx: ExtensionContext, reason: TodoOwedSuppression, sources?: readonly string[]): void {
		this.#logger ??= createSessionLogger(ctx.agentDir);
		this.#logger.debug("todo_owed_backstop_suppressed", {
			reason,
			...(sources === undefined ? {} : { source: sources.join(", ") }),
		});
	}
}
