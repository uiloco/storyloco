import { afterAll, expect, setSystemTime, test } from "bun:test"
import type { Redirect } from "./fetch.js"
import { MAX_AGE, build_rules, kept_rules, resolve_in } from "./rules.js"

afterAll(() => setSystemTime())

const to = (rules: ReturnType<typeof build_rules>, path: string, origin = "https://example.com") =>
	resolve_in(rules, new URL(path, origin))

test("exact entries win over wildcards, a host's over any host's, and a page never redirects to itself", () => {
	const warned: Array<string> = []
	const rules = build_rules(
		[
			["/old/", "/new"],
			["/blog/*", "/articles/*"],
			["/blog/pinned", "/pinned"],
			["https://old.example/blog/*", "/news/*"],
			["/same", "/same/"],
			["https://*.old.example/x", "/never"],
		],
		(message) => warned.push(message)
	)
	expect(to(rules, "/old")).toBe("/new")
	expect(to(rules, "/blog/hello")).toBe("/articles/hello")
	expect(to(rules, "/blog/pinned")).toBe("/pinned")
	expect(to(rules, "/blog/hello", "https://www.old.example")).toBe("/news/hello")
	expect(to(rules, "/same")).toBeNull()
	expect(to(rules, "/elsewhere")).toBeNull()
	expect(warned).toHaveLength(1)
})

test("kept rules wait for the first list, refresh behind a stale one, and survive a failed read", async () => {
	let list: Array<Redirect> | "down" = [["/a", "/first"]]
	let loads = 0
	const warned: Array<string> = []
	const current = kept_rules({
		load: async () => {
			loads++
			if (list === "down") throw new Error("down")
			return list
		},
		warn: (message) => warned.push(message),
	})
	setSystemTime(new Date("2026-01-01T00:00:00Z"))
	expect(to(await current(), "/a")).toBe("/first")
	expect(to(await current(), "/a")).toBe("/first")
	expect(loads).toBe(1)

	// stale: the old list answers while the new one loads
	list = [["/a", "/second"]]
	setSystemTime(new Date(Date.now() + MAX_AGE + 1))
	expect(to(await current(), "/a")).toBe("/first")
	await Bun.sleep(0)
	expect(to(await current(), "/a")).toBe("/second")
	expect(loads).toBe(2)

	// down: the last good list stays
	list = "down"
	setSystemTime(new Date(Date.now() + MAX_AGE + 1))
	await current()
	await Bun.sleep(0)
	expect(to(await current(), "/a")).toBe("/second")
	expect(warned).toHaveLength(1)
})

test("a first read that fails falls back to the baked list, and is tried again within a minute", async () => {
	let down = true
	const current = kept_rules({
		load: async () => {
			if (down) throw new Error("down")
			return [["/a", "/b"]] as Array<Redirect>
		},
		baked: [["/a", "/baked"]],
		max_age: () => 24 * 60 * 60_000,
		warn: () => {},
	})
	setSystemTime(new Date("2026-01-01T00:00:00Z"))
	// the list baked in stands in, and a day's wait isn't kept for a read that failed
	expect(to(await current(), "/a")).toBe("/baked")
	down = false
	setSystemTime(new Date(Date.now() + MAX_AGE + 1))
	await current()
	await Bun.sleep(0)
	expect(to(await current(), "/a")).toBe("/b")
})

test("a list is kept as long as the site says, and one read runs at a time", async () => {
	let loads = 0
	let release = () => {}
	const current = kept_rules({
		load: async () => {
			if (++loads > 1) await new Promise<void>((done) => (release = done))
			return [["/a", `/${loads}`]] as Array<Redirect>
		},
		max_age: () => 2 * 60 * 60_000,
	})
	setSystemTime(new Date("2026-01-01T00:00:00Z"))
	expect(to(await current(), "/a")).toBe("/1")
	setSystemTime(new Date(Date.now() + 60 * 60_000))
	await current()
	expect(loads).toBe(1)

	// two hours on, the next request starts one read, and those beside it start no more
	setSystemTime(new Date(Date.now() + 61 * 60_000))
	await current()
	setSystemTime(new Date(Date.now() + 3 * 60 * 60_000))
	await current()
	expect(loads).toBe(2)
	release()
})
