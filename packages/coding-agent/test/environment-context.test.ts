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

describe("the host's time", () => {
	const NOW = new Date("2026-12-25T11:49:00.000Z");
	const at = (iso: string) => resolveEnvironmentContext("/repo", new Date(iso));

	afterEach(() => vi.unstubAllEnvs());

	test("is said in the zone the host names, with the host's note", () => {
		vi.stubEnv("SENPI_CLOCK_NOTE", ", the user's time");
		vi.stubEnv("SENPI_CLOCK_ZONE", "America/Sao_Paulo");
		expect(resolveEnvironmentContext("/repo", NOW).currentDate).toBe(
			"Friday 2026-12-25, 08:49 in America/Sao_Paulo (UTC-03:00), the user's time",
		);

		vi.stubEnv("SENPI_CLOCK_ZONE", "Asia/Tokyo");
		expect(resolveEnvironmentContext("/repo", NOW).currentDate).toMatch(/^Friday 2026-12-25, 20:49 in Asia\/Tokyo/);
	});

	test("is the machine's without a zone, and the machine's date without a note", () => {
		vi.stubEnv("SENPI_CLOCK_ZONE", undefined);
		vi.stubEnv("SENPI_CLOCK_NOTE", ", this machine's time");
		const { timeZone } = new Intl.DateTimeFormat().resolvedOptions();
		expect(resolveEnvironmentContext("/repo", NOW).currentDate).toContain(` in ${timeZone} (UTC`);

		vi.stubEnv("SENPI_CLOCK_NOTE", undefined);
		expect(resolveEnvironmentContext("/repo", NOW).currentDate).toMatch(/^\d{4}-\d\d-\d\d$/);
	});

	test("is said again after an hour, on another day, in another zone and in another folder", () => {
		vi.stubEnv("SENPI_CLOCK_NOTE", "");
		vi.stubEnv("SENPI_CLOCK_ZONE", "UTC");
		const told = [createEnvironmentContextMessage(at("2026-12-25T11:49:00Z"))];
		const said = (current: ReturnType<typeof at>) => environmentContextMessageIfChanged(told, current) !== undefined;

		expect(said(at("2026-12-25T12:48:59Z"))).toBe(false);
		expect(said(at("2026-12-25T12:49:00Z"))).toBe(true);
		expect(said(at("2026-12-26T11:49:00Z"))).toBe(true);
		expect(said({ ...at("2026-12-25T11:49:00Z"), cwd: "/other" })).toBe(true);
		vi.stubEnv("SENPI_CLOCK_ZONE", "Europe/Lisbon");
		expect(said(at("2026-12-25T11:49:00Z"))).toBe(true);
	});
});
