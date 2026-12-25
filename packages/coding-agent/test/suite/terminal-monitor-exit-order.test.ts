import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TerminalManager } from "../../src/core/extensions/builtin/terminal/manager.ts";
import { MonitorRegistry } from "../../src/core/extensions/builtin/terminal/monitor-registry.ts";

// A monitor's wake source holds the session. Its exit summary goes out before that source closes, because the
// summary's delivery is what holds the session next: in the other order nothing does for a moment.
describe("a monitor's summary goes out before its wake source closes", () => {
	let root: string;
	let heard: string[];
	let registry: MonitorRegistry;
	let closed: Promise<void>;

	beforeEach(async () => {
		root = await mkdtemp(join(process.cwd(), ".monitor-order-"));
		heard = [];
		closed = new Promise((resolve) => {
			registry = new MonitorRegistry((event) => heard.push(event.type), {
				onChange: (snapshot) => {
					heard.push(`${snapshot.length} active`);
					if (snapshot.length === 0) resolve();
				},
			});
		});
	});
	afterEach(async () => {
		registry.dispose();
		await rm(root, { recursive: true, force: true });
	});

	it("for a command", async () => {
		const manager = new TerminalManager();
		try {
			const { id, runtime } = await manager.create("cat", { cwd: root, cols: 80, rows: 24 });
			registry.register({ id, description: "order", runtime });
			await manager.stop(id);
			await closed;
		} finally {
			await manager.teardown();
		}
		expect(heard).toEqual(["1 active", "summary", "0 active"]);
	});

	it("for a file", async () => {
		const path = join(root, "artifact");
		await registry.registerFile({ description: "order", path, event: "create", timeoutMs: 5000, cwd: root });
		await writeFile(path, "made");
		await closed;
		expect(heard).toEqual(["1 active", "line", "summary", "0 active"]);
	});

	it("for an rpc watch", async () => {
		const { id } = await registry.registerRpc({
			description: "order",
			target: { kind: "all" },
			targetText: "all",
			events: ["session_status"],
			exclude: [],
			persistent: true,
			agentDir: root,
			endpoints: async () => [],
		});
		expect(registry.stopRpc(id)).toBe(true);
		expect(heard).toEqual(["1 active", "summary", "0 active"]);
	});
});
