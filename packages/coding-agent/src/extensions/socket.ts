/**
 * Lets a program behind a Unix socket extend each session. `SENPI_EXTENSION_SOCKET` is the socket's path;
 * without it nothing loads. One program serves every session, with one connection for each.
 *
 * Both sides write one JSON object per line. The program says what it registers (`register`), senpi sends it
 * the events, tool calls and commands it asked for, and the program calls any method or reads any property of
 * `pi`, `ctx` and the environment by its path (`call`). Nothing here decides anything: a new use needs no
 * change in this file.
 *
 * A session never depends on the program. The load and every answered event wait for a bounded time. When one
 * answer is overdue, events stop waiting until the program has caught up, so a program that hangs costs one
 * wait. When the connection ends, senpi connects again; the program then registers anew and hears of
 * `session_start` again, so it can restart under live sessions. What must hold meanwhile, such as a part of the
 * system prompt, the program leaves here as a standing answer (`stand`).
 */
import { connect, type Socket } from "node:net";
import type { ExtensionAPI, ExtensionContext, RegisteredCommand, ToolDefinition } from "../core/extensions/types.ts";
import { attachJsonlLineReader, serializeJsonLine } from "../modes/rpc/jsonl.ts";

/** The version of the lines below. A program that speaks another one is refused. */
export const SOCKET_PROTOCOL = 1;

export const SOCKET_LIMITS = {
	/** How long the load of a session waits for the program to register. */
	loadMs: 5_000,
	/** How long an answered event waits, unless its registration says otherwise. */
	eventMs: 2_000,
	/** The first wait before connecting again. It doubles up to `retryMaxMs`. */
	retryMs: 500,
	retryMaxMs: 60_000,
	/** How long the program may be away before the user is told. A restart is shorter. */
	awayMs: 15_000,
	/** What a program may leave unread before its connection is dropped. */
	unreadBytes: 64 * 1024 * 1024,
};

type Json = Record<string, unknown>;

/** What senpi writes. `id` names a request of senpi's, which the program answers with `result` or `error`. */
type ToProgram =
	| { type: "hello"; protocol: number; pid: number; cwd: string; sessionKind: string; hostVersion: string }
	| { type: "event"; id?: number; name: string; event: unknown }
	| { type: "channel"; name: string; payload: unknown }
	| { type: "tool"; id: number; name: string; toolCallId: string; params: unknown }
	| { type: "command"; id: number; name: string; args: string }
	| { type: "complete"; id: number; name: string; prefix: string }
	| { type: "cancel"; id: number }
	| { type: "signal"; name: string }
	| { type: "exit"; code: number }
	| Answer;

/** The answer to a request of the other side, by the id that side gave it. */
type Answer = { type: "result"; id: number; value?: unknown } | { type: "error"; id: number; message: string };

type Register = {
	type: "register";
	protocol: number;
	/** Variables to set in this process, or with null to unset, before any shell of the session inherits them. */
	env?: Record<string, string | null>;
	/**
	 * One handler each, which run in this order. An event's line carries `as`, or `name` without it. With `answer`,
	 * senpi waits for the program's result, for `limitMs` at most, and uses it as the handler's. With `fields`, the
	 * line carries only those of the event, each a path such as `message.usage`, so a long message stays here. With
	 * `when`, only the events whose fields have one of these values reach the program.
	 *
	 * An answer may `append` to texts of the event: `{ append: { systemPrompt: "..." } }` answers with the event's own
	 * `systemPrompt` and that text after it.
	 */
	events?: {
		name: string;
		as?: string;
		answer?: boolean;
		limitMs?: number;
		fields?: string[];
		when?: Record<string, unknown[]>;
		options?: Json;
	}[];
	channels?: string[];
	tools?: (Json & { name: string })[];
	commands?: (Json & { name: string; completes?: boolean })[];
	flags?: { name: string; description?: string; type: "boolean" | "string"; default?: boolean | string }[];
	/**
	 * Also say how the process ends, while the session lasts: `signal` as one that stops it arrives, before the
	 * `session_shutdown` it causes, and `exit` with its code when it ends without one.
	 */
	ending?: boolean;
};

/** What the program writes. */
type FromProgram =
	| Register
	/**
	 * Calls (or reads) `path` on `on`. An argument sets a variable of the environment, and null unsets it. `within`
	 * picks the context of a request that still waits.
	 */
	| { type: "call"; id: number; on: "pi" | "ctx" | "env"; path: string[]; args?: unknown[]; within?: number }
	/**
	 * What the answered event `name` takes whenever the program gives no answer in time, because it is away or late.
	 * It lasts until the program sets another, or none, also after a restart.
	 */
	| { type: "stand"; name: string; value?: unknown }
	/** A partial result of the tool call `id`. */
	| { type: "update"; id: number; value: unknown }
	| Answer;

type Waiting = {
	ctx: ExtensionContext | undefined;
	update?: (value: never) => void;
	resolve(value: unknown): void;
	reject(error: Error): void;
};

type Link = {
	socket: Socket;
	waiting: Map<number, Waiting>;
	/** The events senpi stopped waiting for. Their late answers are dropped. */
	overdue: Set<number>;
};

const setVariable = (name: string, value: string | null) => {
	if (value === null) delete process.env[name];
	else process.env[name] = value;
};

/** Copies the values at `paths` of `from`, and leaves out those that are not there. */
function pick(from: unknown, paths: string[]): Json {
	const picked: Json = {};
	for (const path of paths) {
		const keys = path.split(".");
		const last = keys.pop() ?? path;
		let source = from as Json | undefined;
		let target = picked;
		for (const key of keys) {
			source = source?.[key] as Json | undefined;
			target = (target[key] ??= {}) as Json;
		}
		if (source?.[last] !== undefined) target[last] = source[last];
	}
	return picked;
}

/** The answer to `event`, with each text it appends put after the event's own. */
function appended(answer: unknown, event: Json): unknown {
	const { append, ...result } = (answer ?? {}) as Json & { append?: Record<string, string> };
	if (!append) return answer;
	for (const [key, text] of Object.entries(append)) result[key] = `${event[key]}${text}`;
	return result;
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default async function socketExtension(pi: ExtensionAPI, limits = SOCKET_LIMITS): Promise<void> {
	const path = process.env.SENPI_EXTENSION_SOCKET;
	if (!path) return;
	let link: Link | undefined;
	/** The last connection, registered or not. */
	let current: Socket | undefined;
	let lastId = 0;
	let latest: ExtensionContext | undefined;
	let started: unknown;
	let closing = false;
	let retryMs = limits.retryMs;
	let away: ReturnType<typeof setTimeout> | undefined;
	let unsaid: string | undefined;
	const standing = new Map<string, unknown>();
	/** Undoes the handlers of the last registration. */
	let undo: (() => void)[] = [];

	/** Tells the user, once there is a session to tell them in. */
	const say = (message: string) => {
		unsaid = message;
		if (!latest) return;
		try {
			latest.ui.notify(message, "warning");
			unsaid = undefined;
		} catch {
			// The session this context belonged to is gone.
		}
	};

	const send = (to: Link, line: ToProgram) => {
		to.socket.write(serializeJsonLine(line));
		if (to.socket.writableLength > limits.unreadBytes)
			to.socket.destroy(new Error("it stopped reading what the session sends"));
	};

	const ask = (
		line: (id: number) => ToProgram,
		ctx: ExtensionContext | undefined,
		options: { signal?: AbortSignal; update?: Waiting["update"]; limitMs?: number; late?: unknown } = {},
	): Promise<unknown> => {
		const to = link;
		if (!to) return Promise.reject(new Error(`nothing answers on ${path}`));
		const id = ++lastId;
		const { signal, update, limitMs, late } = options;
		const cancel = () => send(to, { type: "cancel", id });
		let limit: ReturnType<typeof setTimeout> | undefined;
		return new Promise<unknown>((resolve, reject) => {
			to.waiting.set(id, { ctx, update, resolve, reject });
			to.socket.ref();
			send(to, line(id));
			if (limitMs !== undefined)
				limit = setTimeout(() => {
					to.overdue.add(id);
					resolve(late);
					say(`The extension on ${path} did not answer within ${limitMs} ms. The session goes on without it.`);
				}, limitMs);
			if (signal?.aborted) cancel();
			else signal?.addEventListener("abort", cancel, { once: true });
		}).finally(() => {
			clearTimeout(limit);
			signal?.removeEventListener("abort", cancel);
			to.waiting.delete(id);
			if (to.waiting.size === 0) to.socket.unref();
		});
	};

	const call = async (
		from: Link,
		{ on, path: keys, args, within }: Extract<FromProgram, { type: "call" }>,
	): Promise<unknown> => {
		if (on === "env" && args?.length) return setVariable(keys[0], args[0] as string | null);
		const ctx = within === undefined ? latest : from.waiting.get(within)?.ctx;
		let owner: unknown;
		let value: unknown = { pi, ctx, env: process.env }[on];
		for (const key of keys) {
			if (value === undefined || value === null) throw new Error(`${on}.${keys.join(".")}: nothing at ${key}`);
			owner = value;
			value = (value as Json)[key];
		}
		return typeof value === "function" ? await value.apply(owner, args ?? []) : value;
	};

	const handle = async (
		{
			name: on,
			as: name = on,
			answer,
			limitMs = limits.eventMs,
			fields,
			when,
		}: NonNullable<Register["events"]>[number],
		whole: Json,
		ctx: ExtensionContext,
	) => {
		latest = ctx;
		if (when && !Object.entries(when).every(([key, values]) => values.includes(whole[key]))) return;
		const to = link;
		const event = fields ? pick(whole, fields) : whole;
		if (!answer) return to && send(to, { type: "event", name, event });
		const late = standing.get(name);
		if (!to) return appended(late, whole);
		if (to.overdue.size > 0) {
			const id = ++lastId;
			to.overdue.add(id);
			send(to, { type: "event", id, name, event });
			return appended(late, whole);
		}
		try {
			return appended(await ask((id) => ({ type: "event", id, name, event }), ctx, { limitMs, late }), whole);
		} catch (error) {
			if (link === to) throw error;
			// A program that went away answers no event: the session goes on without it.
			return appended(late, whole);
		}
	};

	const register = (to: Link, what: Register) => {
		for (const off of undo) off();
		undo = [];
		for (const [name, value] of Object.entries(what.env ?? {})) setVariable(name, value);
		const on = pi.on as (name: string, handler: unknown, options?: Json) => () => void;
		for (const wanted of what.events ?? []) {
			const handler = (event: Json, ctx: ExtensionContext) => handle(wanted, event, ctx);
			undo.push(on(wanted.name, handler, wanted.options));
		}
		for (const name of what.channels ?? [])
			undo.push(pi.events.on(name, (payload) => link && send(link, { type: "channel", name, payload })));
		for (const tool of what.tools ?? []) {
			pi.registerTool({
				...(tool as unknown as ToolDefinition),
				execute: (toolCallId, params, signal, onUpdate, ctx) =>
					ask((id) => ({ type: "tool", id, name: tool.name, toolCallId, params }), ctx, {
						signal,
						update: onUpdate as Waiting["update"],
					}) as ReturnType<ToolDefinition["execute"]>,
			});
		}
		for (const { name, completes, ...options } of what.commands ?? []) {
			pi.registerCommand(name, {
				...options,
				...(completes && {
					getArgumentCompletions: (prefix: string) =>
						ask((id) => ({ type: "complete", id, name, prefix }), latest, {
							limitMs: limits.eventMs,
						}) as ReturnType<NonNullable<RegisteredCommand["getArgumentCompletions"]>>,
				}),
				handler: async (args, ctx) => {
					latest = ctx;
					await ask((id) => ({ type: "command", id, name, args }), ctx);
				},
			});
		}
		for (const { name, ...options } of what.flags ?? [])
			pi.registerFlag(name, options as Parameters<ExtensionAPI["registerFlag"]>[1]);
		if (what.ending) {
			const listen = (name: string, line: (code: number) => ToProgram) => {
				const listener = (code: number) => void (link && send(link, line(code)));
				process.on(name, listener);
				undo.push(() => process.off(name, listener));
			};
			for (const name of ["SIGTERM", "SIGHUP"]) listen(name, () => ({ type: "signal", name }));
			listen("exit", (code) => ({ type: "exit", code }));
		}
		// Last, so the program's own handler of this event has its answer first.
		undo.push(on("session_shutdown", close));
		if (started !== undefined)
			for (const { name, as = name } of what.events ?? [])
				if (name === "session_start") send(to, { type: "event", name: as, event: started });
	};

	const close = () => {
		closing = true;
		for (const off of undo) off();
		undo = [];
		clearTimeout(away);
		current?.end();
	};

	/** Resolves once the program registered, or this connection ended. */
	const open = () =>
		new Promise<void>((settled) => {
			const socket = connect(path);
			// The program holds this process open only while a request waits for it.
			socket.unref();
			current = socket;
			const to: Link = { socket, waiting: new Map(), overdue: new Set() };
			let failure = "it closed the connection";
			const receive = (line: FromProgram) => {
				switch (line.type) {
					case "register":
						if (line.protocol !== SOCKET_PROTOCOL)
							throw new Error(`it speaks protocol ${line.protocol}, and this session speaks ${SOCKET_PROTOCOL}`);
						link = to;
						register(to, line);
						retryMs = limits.retryMs;
						clearTimeout(away);
						away = undefined;
						return settled();
					case "call":
						return void call(to, line)
							.then((value) => send(to, { type: "result", id: line.id, value }))
							.catch((error: unknown) => send(to, { type: "error", id: line.id, message: messageOf(error) }));
					case "stand":
						return void (line.value === undefined
							? standing.delete(line.name)
							: standing.set(line.name, line.value));
					case "update":
						return to.waiting.get(line.id)?.update?.(line.value as never);
					case "result":
					case "error": {
						if (to.overdue.delete(line.id)) return;
						const request = to.waiting.get(line.id);
						if (line.type === "result") return request?.resolve(line.value);
						return request?.reject(new Error(line.message));
					}
				}
			};
			attachJsonlLineReader(socket, (text) => {
				try {
					receive(JSON.parse(text) as FromProgram);
				} catch (error) {
					socket.destroy(error instanceof Error ? error : new Error(String(error)));
				}
			});
			socket.on("error", (error) => {
				failure = error.message;
			});
			socket.on("close", () => {
				if (link === to) link = undefined;
				for (const request of to.waiting.values()) request.reject(new Error(`${path}: ${failure}`));
				settled();
				if (closing) return;
				away ??= setTimeout(() => {
					say(`The extension on ${path} is away, and the session goes on without it: ${failure}`);
				}, limits.awayMs);
				away.unref();
				setTimeout(() => closing || void open(), retryMs).unref();
				retryMs = Math.min(retryMs * 2, limits.retryMaxMs);
			});
			socket.on("connect", () => {
				const { cwd, sessionKind, hostVersion } = pi;
				send(to, { type: "hello", protocol: SOCKET_PROTOCOL, pid: process.pid, cwd, sessionKind, hostVersion });
			});
		});

	pi.on("session_start", (event, ctx) => {
		started = event;
		latest = ctx;
		if (unsaid) say(unsaid);
	});
	pi.on("session_shutdown", () => {
		// A registration's own `close` runs after its handlers; without one, nothing waits.
		if (!link) close();
	});
	let limit: ReturnType<typeof setTimeout> | undefined;
	await Promise.race([
		open(),
		new Promise<void>((resolve) => {
			limit = setTimeout(() => {
				say(
					`The extension on ${path} did not register within ${limits.loadMs} ms. The session goes on without it.`,
				);
				resolve();
			}, limits.loadMs);
		}),
	]);
	clearTimeout(limit);
}
