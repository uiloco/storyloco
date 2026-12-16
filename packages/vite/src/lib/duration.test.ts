import { expect, test } from "bun:test"
import { milliseconds, type Duration } from "./duration.js"

test("a number is milliseconds", () => {
	expect(milliseconds(60_000)).toBe(60_000)
	expect(milliseconds(0)).toBe(0)
})

test("a count and a unit, with or without a space, in any of a unit's spellings", () => {
	const written: Array<[Duration, number]> = [
		["30s", 30_000],
		["45 seconds", 45_000],
		["15 min", 900_000],
		["90m", 5_400_000],
		["2hr", 7_200_000],
		["1 hour", 3_600_000],
		["1.5h", 5_400_000],
		[".5h", 1_800_000],
		["2.h", 7_200_000],
		["+5 min", 300_000],
		["1e3s", 1_000_000],
		["1 day", 86_400_000],
		["2 days", 172_800_000],
		["1w", 604_800_000],
		["2 weeks", 1_209_600_000],
	]
	for (const [duration, ms] of written) expect(milliseconds(duration)).toBe(ms)
})

test("hourly, daily and weekly", () => {
	expect(milliseconds("hourly")).toBe(3_600_000)
	expect(milliseconds("daily")).toBe(86_400_000)
	expect(milliseconds("weekly")).toBe(604_800_000)
})

test("case and extra spaces don't matter", () => {
	expect(milliseconds(" 2HR " as Duration)).toBe(7_200_000)
	expect(milliseconds("2  hr" as Duration)).toBe(7_200_000)
})

test("what it can't read throws, rather than refreshing at a guess", () => {
	for (const wrong of ["soon", "2 fortnights", "hr", "", "-5 min", -1, NaN])
		expect(() => milliseconds(wrong as Duration)).toThrow("isn't a length of time")
})

// the type refuses what the function would throw on
// @ts-expect-error not a unit
const _unit: Duration = "2 fortnights"
// @ts-expect-error no count
const _count: Duration = "hr"
void _unit
void _count
