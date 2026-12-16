const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const WEEK = 7 * DAY

const UNITS = {
	s: SECOND,
	sec: SECOND,
	secs: SECOND,
	second: SECOND,
	seconds: SECOND,
	m: MINUTE,
	min: MINUTE,
	mins: MINUTE,
	minute: MINUTE,
	minutes: MINUTE,
	h: HOUR,
	hr: HOUR,
	hrs: HOUR,
	hour: HOUR,
	hours: HOUR,
	d: DAY,
	day: DAY,
	days: DAY,
	w: WEEK,
	wk: WEEK,
	wks: WEEK,
	week: WEEK,
	weeks: WEEK,
} as const

const NAMED = { hourly: HOUR, daily: DAY, weekly: WEEK } as const

type Unit = keyof typeof UNITS

/**
 * A length of time: milliseconds as a number, or written out, a count and a unit with or without a
 * space between them (`"30s"`, `"15 min"`, `"2hr"`, `"1 day"`, `"2 weeks"`), or `"hourly"`,
 * `"daily"` or `"weekly"`.
 */
export type Duration = number | `${number}${Unit}` | `${number} ${Unit}` | keyof typeof NAMED

/**
 * A `Duration` in milliseconds. Throws on one it can't read, which is a negative count or what only
 * untyped code can pass: the alternative is a guess, and a refresh that silently runs a thousand
 * times too often.
 */
export function milliseconds(duration: Duration): number {
	if (typeof duration === "number" && duration >= 0) return duration

	const written = String(duration).trim().toLowerCase()
	if (written in NAMED) return NAMED[written as keyof typeof NAMED]

	// every spelling of a count the type lets through, but a negative one: `.5`, `5.`, `+5`, `1e3`
	const [, count, unit] = /^(\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([a-z]+)$/.exec(written) ?? []
	if (count && unit in UNITS) return Number(count) * UNITS[unit as Unit]

	throw new TypeError(
		`storyloco: "${duration}" isn't a length of time. Write milliseconds as a number, or "30s", "15 min", "2hr", "1 day", "weekly".`
	)
}
