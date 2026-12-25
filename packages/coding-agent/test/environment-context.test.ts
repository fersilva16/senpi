import { afterEach, describe, expect, test, vi } from "vitest";
import {
	createEnvironmentContextMessage,
	environmentContextMessageIfChanged,
	resolveEnvironmentContext,
} from "../src/core/environment-context.ts";

// senpi#4660: SENPI_TEST_CURRENT_DATE pins the environment context's date so a harness driving the real CLI
// gets the same prompt bytes on every day; unset keeps the date from the clock.

const LATE_UTC = new Date("2026-09-24T23:59:59.000Z");

describe("resolveEnvironmentContext date", () => {
	const localDate = new Intl.DateTimeFormat("sv").format(LATE_UTC);

	test("unset: the machine's calendar date of now", () => {
		vi.stubEnv("SENPI_TEST_CURRENT_DATE", undefined);

		expect(resolveEnvironmentContext("C:\\work\\repo", LATE_UTC)).toEqual({
			cwd: "C:/work/repo",
			currentDate: localDate,
		});
	});

	test("empty counts as unset", () => {
		vi.stubEnv("SENPI_TEST_CURRENT_DATE", "");

		expect(resolveEnvironmentContext("/repo", LATE_UTC).currentDate).toBe(localDate);
	});

	test("set: the pinned date, whatever the clock says", () => {
		vi.stubEnv("SENPI_TEST_CURRENT_DATE", "2030-01-02");

		expect(resolveEnvironmentContext("/repo", LATE_UTC)).toEqual({ cwd: "/repo", currentDate: "2030-01-02" });
		expect(resolveEnvironmentContext("/repo").currentDate).toBe("2030-01-02");
	});

	test.each([
		"2030-1-2",
		"2030-02-30",
		"2030-13-01",
		"2030-00-10",
		"2030-01-32",
		"tomorrow",
		" 2030-01-02",
		"2030-01-02T00:00:00Z",
	])("malformed %j throws naming the variable", (value) => {
		vi.stubEnv("SENPI_TEST_CURRENT_DATE", value);

		expect(() => resolveEnvironmentContext("/repo", LATE_UTC)).toThrow(/SENPI_TEST_CURRENT_DATE/);
	});
});

describe("the host's clock", () => {
	afterEach(() => {
		globalThis.limiClock = undefined;
	});

	test("says the time in place of the machine's date", () => {
		globalThis.limiClock = { now: () => "Friday 09:00", same: () => false };

		expect(resolveEnvironmentContext("/repo", LATE_UTC).currentDate).toBe("Friday 09:00");
	});

	test("decides whether what the session was last told still holds", () => {
		const told = [createEnvironmentContextMessage({ cwd: "/repo", currentDate: "Friday 09:00" })];
		globalThis.limiClock = { now: () => "", same: (_told, now) => now === "Friday 09:30" };

		expect(environmentContextMessageIfChanged(told, { cwd: "/repo", currentDate: "Friday 09:30" })).toBeUndefined();
		expect(environmentContextMessageIfChanged(told, { cwd: "/repo", currentDate: "Friday 11:00" })).toBeDefined();
		expect(environmentContextMessageIfChanged(told, { cwd: "/other", currentDate: "Friday 09:30" })).toBeDefined();
	});
});
