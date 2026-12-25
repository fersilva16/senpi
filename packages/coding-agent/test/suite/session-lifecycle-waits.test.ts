import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import askUserExtension from "../../src/core/extensions/builtin/ask-user/index.ts";
import goalExtension from "../../src/core/extensions/builtin/goal/index.ts";
import terminalExtension from "../../src/core/extensions/builtin/terminal/index.ts";
import todotoolsExtension from "../../src/core/extensions/builtin/todotools/index.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import type { SessionLifecycle } from "../../src/core/session-lifecycle-types.ts";
import { createIdentityHarness } from "./rpc-client-identity-harness.ts";

// What a client that notifies a person reads off the lifecycle: a session waits on them only while something is
// open for them, and is done once.

type Fixture = Awaited<ReturnType<typeof createIdentityHarness>>;
const fixtures: Fixture[] = [];
afterEach(async () => {
	vi.useRealTimers();
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

async function started(extensionFactories: ExtensionFactory[]) {
	const fixture = await createIdentityHarness({ extensionFactories, settings: { askUser: { timeoutMinutes: 1 } } });
	fixtures.push(fixture);
	await fixture.session.bindExtensions({ mode: "rpc" });
	const events: AgentSessionEvent[] = [];
	const waiters = new Set<() => void>();
	fixture.session.subscribe((event) => {
		events.push(event);
		for (const look of [...waiters]) look();
	});
	/** Settles at the event that makes `met` true; the test's own timeout bounds it. */
	const until = (met: () => boolean): Promise<void> =>
		new Promise((resolve) => {
			const look = () => {
				if (!met()) return;
				waiters.delete(look);
				resolve();
			};
			waiters.add(look);
			look();
		});
	const lifecycles = (list = events): SessionLifecycle[] =>
		list.flatMap((event) => (event.type === "session_lifecycle" ? [event.lifecycle] : []));
	return { fixture, events, until, lifecycles };
}

/** Each thing the session owes a person, once: an open wait on them, or a completion. */
function owed(lifecycles: readonly SessionLifecycle[]): string[] {
	const turns = lifecycles.flatMap((lifecycle) => {
		if (lifecycle.state === "done") return [{ name: "finished", id: lifecycle.completionId }];
		const human = lifecycle.state === "waiting_human" ? lifecycle.waitingOn?.human[0] : undefined;
		return human ? [{ name: human.kind, id: human.requestId }] : [];
	});
	return turns.filter((turn, index) => turn.id !== turns[index - 1]?.id).map((turn) => turn.name);
}

describe("a question asked without waiting", () => {
	it.each([
		["answered", "during"],
		["answered", "after"],
		["dismissed", "during"],
		["dismissed", "after"],
		["timed out", "during"],
		["timed out", "after"],
	] as const)(
		"%s %s its turn is one wait, and the session finishes once",
		async (end, when) => {
			if (end === "timed out") vi.useFakeTimers({ shouldAdvanceTime: true });
			const { fixture, events, until, lifecycles } = await started([goalExtension, askUserExtension]);
			const client = fixture.bind({ capabilities: ["interactive_user", "question"] });
			await client.send({ type: "set_client_info", capabilities: ["interactive_user", "question"] });
			const closed = Promise.withResolvers<void>();
			const ask = fauxToolCall("ask_user_question", {
				questions: [
					{
						question: "Which port?",
						header: "Port",
						multiSelect: false,
						options: [{ label: "80" }, { label: "443" }],
					},
				],
				waitForAnswer: false,
			});
			fixture.harness.setResponses([
				fauxAssistantMessage([ask], { stopReason: "toolUse" }),
				async () => {
					if (when === "during") await closed.promise;
					return fauxAssistantMessage("All done.");
				},
				fauxAssistantMessage("All done."),
			]);
			const asked = client.waitFor(
				(record) => record.type === "extension_ui_request" && record.method === "question",
				10_000,
			);

			const turn = fixture.session.prompt("start");
			const { id, questions } = (await asked) as unknown as { id: string; questions: { id: string }[] };
			if (when === "after") await until(() => events.some((event) => event.type === "agent_idle"));
			await until(() => owed(lifecycles()).length > 0);
			expect(owed(lifecycles())).toEqual(["question"]);

			if (end === "timed out") await vi.advanceTimersByTimeAsync(60_000);
			else {
				const response =
					end === "dismissed" ? { cancelled: true } : { answers: { [questions[0].id]: { selected: ["80"] } } };
				await client.handler.handleInputLine(JSON.stringify({ type: "extension_ui_response", id, ...response }));
			}
			closed.resolve();

			// An answer and a timeout reach the model as a message, and a turn follows it; a dismissal sends none.
			const told = () =>
				events.findIndex(
					(event) => event.type === "message_end" && JSON.stringify(event.message).includes("[Answer to question"),
				);
			if (end !== "dismissed") {
				await until(() => told() >= 0);
				expect(owed(lifecycles(events.slice(0, told())))).toEqual(["question"]);
			}
			await until(() => owed(lifecycles(events.slice(Math.max(told(), 0)))).includes("finished"));
			await turn;
			await fixture.session.waitForSettledSessionWork();

			expect(owed(lifecycles())).toEqual(["question", "finished"]);
		},
		20_000,
	);
});

it("a monitor that exits after the turn, with a todo open, is no wait on a person and no completion", async () => {
	const { fixture, events, until, lifecycles } = await started([todotoolsExtension, goalExtension, terminalExtension]);
	const gate = join(fixture.harness.tempDir, "gate");
	fixture.harness.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("todo", { op: "init", items: ["Reply when the job finishes"] }),
				fauxToolCall("monitor", {
					description: "short job",
					command: `until [ -e '${gate}' ]; do sleep 0.05; done; echo finished`,
				}),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("Waiting for the job."),
		fauxAssistantMessage([fauxToolCall("todo", { op: "done", task: "Reply when the job finishes" })], {
			stopReason: "toolUse",
		}),
		fauxAssistantMessage("The job finished."),
	]);

	await fixture.session.prompt("start");
	await until(() => lifecycles().at(-1)?.state === "waiting_background");
	writeFileSync(gate, "");
	await until(() => lifecycles().at(-1)?.state === "done");

	const woken = events.findIndex(
		(event) =>
			event.type === "message_end" &&
			event.message.role === "custom" &&
			event.message.customType === "senpi-monitor:notification",
	);
	expect(woken).toBeGreaterThan(0);
	expect(owed(lifecycles(events.slice(0, woken)))).toEqual([]);
	expect(owed(lifecycles())).toEqual(["finished"]);
}, 20_000);
