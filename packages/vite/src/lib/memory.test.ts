import { describe, expect, test } from "bun:test"

import { AT, SAID, remembering } from "./memory.js"

type Read = { cv?: number; story: { made: number | string } }

const BASE = "https://api.test/v2/cdn/"

/** Something to read from, whose content is at `cv`; `cached` when it's a read cache */
function source({ cached = false } = {}) {
	const state = { cv: 10, asked: [] as Array<string>, status: 200, body: undefined as unknown }
	const ask = async (input: string | URL | Request) => {
		const url = new URL(String(input))
		state.asked.push(url.pathname.split("/").pop()!)
		const body = state.body ?? { story: { made: state.asked.length }, cv: cached ? 1 : state.cv }
		return Response.json(body, {
			status: state.status,
			headers: { total: "3", ...(cached && { [SAID]: "hit", [AT]: String(state.cv) }) },
		})
	}
	return { state, ask }
}

function memory(options?: Parameters<typeof source>[0], more?: Parameters<typeof remembering>[1]) {
	const from = source(options)
	const fetched = remembering(from.ask, more)
	const read = async (path: string, params: Record<string, string | number> = {}) => {
		const query = new URLSearchParams({ version: "published", token: "t" })
		for (const [name, value] of Object.entries(params)) query.set(name, String(value))
		const answer = await fetched(`${BASE}${path}?${query}`)
		return { status: answer.status, headers: answer.headers, data: (await answer.json()) as Read }
	}
	return { ...from, fetched, read }
}

describe.each([{ cached: false }, { cached: true }])("answers kept in memory %o", (options) => {
	test("are given again at the version they were read at", async () => {
		const { read, state } = memory(options)
		const first = await read("a", { cv: 10 })
		const again = await read("a", { cv: 10 })
		expect(again.data).toEqual(first.data)
		expect([again.status, again.headers.get("total"), again.data.cv]).toEqual([200, "3", 10])
		expect(state.asked).toEqual(["a"])
	})

	test("are gone once a newer version's heard of, and an old read isn't answered or kept", async () => {
		const { read, state } = memory(options)
		await read("a", { cv: 10 })
		state.cv = 11
		expect((await read("a", { cv: 11 })).data.story.made).toBe(2)
		// sent before the publish, and back after it
		state.cv = 10
		await read("a", { cv: 10 })
		expect(state.asked).toHaveLength(3)
		expect((await read("a", { cv: 11 })).data.story.made).toBe(2)
	})

	test("aren't kept from a read that came back at an older version than's known", async () => {
		const { read, state } = memory(options)
		state.cv = 9
		await read("a", { cv: 10 })
		await read("a", { cv: 10 })
		expect(state.asked).toHaveLength(2)
	})

	test("are each reader's own to change", async () => {
		const { read } = memory(options)
		await read("a", { cv: 10 })
		;(await read("a", { cv: 10 })).data.story.made = "changed"
		expect((await read("a", { cv: 10 })).data.story.made).toBe(1)
	})
})

describe("what's never answered from memory", () => {
	test("a draft, a release, a search, another space, and a read sent without a version", async () => {
		const { read, state } = memory()
		await read("a", { cv: 10 })
		const never: Array<Record<string, string | number>> = [
			{ version: "draft" },
			{ from_release: 1 },
			{ search_term: "x" },
			{ token: "other" },
			{ at: 1 },
		]
		for (const params of never) {
			state.asked.length = 0
			await read("a", { cv: 10, ...params })
			await read("a", { cv: 10, ...params })
			expect(state.asked).toHaveLength(2)
		}
		state.asked.length = 0
		await read("a")
		expect(state.asked).toHaveLength(1)
	})

	test("a story that isn't there, or a refusal", async () => {
		const { read, state } = memory()
		for (const status of [404, 429]) {
			state.status = status
			state.asked.length = 0
			await read("gone", { cv: 10 })
			expect((await read("gone", { cv: 10 })).status).toBe(status)
			expect(state.asked).toHaveLength(2)
		}
	})

	test("what a read cache can't say the version of", async () => {
		const { read, state } = memory({ cached: true })
		state.cv = 0
		await read("a", { cv: 10 })
		const { data } = await read("a", { cv: 10 })
		expect(state.asked).toHaveLength(2)
		expect(data.cv).toBe(10)
	})
})

test("Storyblok's own answer that names no version is taken for the one it was asked at", async () => {
	const { read, state } = memory()
	state.body = { links: {} }
	await read("links", { cv: 10 })
	expect((await read("links", { cv: 10 })).data as unknown).toEqual({ links: {} })
	expect(state.asked).toHaveLength(1)
})

test("the least lately used go when there's no more room, and all within the hour", async () => {
	let time = 0
	const { read, state } = memory(undefined, { most: 800, now: () => time })
	await read("a", { cv: 10 })
	await read("b", { cv: 10 })
	await read("a", { cv: 10 })
	await read("c", { cv: 10 })
	await read("a", { cv: 10 })
	expect(state.asked).toEqual(["a", "b", "c"])
	await read("b", { cv: 10 })
	expect(state.asked).toHaveLength(4)
	time = 60 * 60 * 1000
	await read("b", { cv: 10 })
	expect(state.asked).toHaveLength(5)
})

test("a draft read with another token first doesn't stop answers being kept", async () => {
	const { read, state } = memory()
	await read("a", { version: "draft", token: "preview" })
	await read("a", { cv: 10 })
	await read("a", { cv: 10 })
	expect(state.asked).toHaveLength(2)
})

test("a version of the caller's own isn't taken for the content's", async () => {
	const { read, state } = memory(undefined, { current: () => 10 })
	await read("a", { cv: 10 })
	await read("a", { cv: 1_700_000_000_000 })
	expect(state.asked).toHaveLength(2)
	expect((await read("a", { cv: 10 })).data.cv).toBe(10)
	expect(state.asked).toHaveLength(2)
})

test("a read sent to learn the version isn't told an old one by a cache that can't say", async () => {
	const { read, state } = memory({ cached: true })
	await read("a", { cv: 10 })
	state.cv = 0
	expect((await read("a")).data.cv).toBeUndefined()
})

test("what an answer's address takes counts toward the room there is", async () => {
	const { read, state } = memory(undefined, { most: 2000 })
	await read("a", { cv: 10 })
	await read("b", { cv: 10, by_uuids: "x".repeat(1500) })
	await read("a", { cv: 10 })
	expect(state.asked).toEqual(["a", "b", "a"])
})
