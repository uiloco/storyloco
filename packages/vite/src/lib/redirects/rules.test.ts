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
	const current = kept_rules(
		async () => {
			loads++
			if (list === "down") throw new Error("down")
			return list
		},
		(message) => warned.push(message)
	)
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

test("a first read that fails is no redirects, tried again once it's stale", async () => {
	let down = true
	const current = kept_rules(
		async () => {
			if (down) throw new Error("down")
			return [["/a", "/b"]] as Array<Redirect>
		},
		() => {}
	)
	setSystemTime(new Date("2026-01-01T00:00:00Z"))
	expect(to(await current(), "/a")).toBeNull()
	down = false
	setSystemTime(new Date(Date.now() + MAX_AGE + 1))
	await current()
	await Bun.sleep(0)
	expect(to(await current(), "/a")).toBe("/b")
})
