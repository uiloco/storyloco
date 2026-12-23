import { describe, expect, test } from "bun:test"
import { tree, unchanged, type Kept, type Links } from "./links"

const entry = (id: number, slug: string, name = slug) => ({
	id,
	uuid: `uuid-${id}`,
	slug,
	name,
	is_folder: false,
	published: true,
	position: 0,
})

/** Storyblok's `cdn/links`, a page at a time */
const storyblok = (pages: Array<Array<ReturnType<typeof entry>>>, total?: number) => {
	const asked: Array<URL> = []
	const ask = (async (url: URL) => {
		asked.push(url)
		const page = Number(url.searchParams.get("page"))
		const links = Object.fromEntries((pages[page - 1] ?? []).map((link) => [link.uuid, link]))
		return new Response(JSON.stringify({ links }), {
			headers: { total: String(total ?? pages.flat().length) },
		})
	}) as unknown as typeof fetch
	return { ask, asked }
}

/** Somewhere to remember, which says what was done to it */
function memory(value?: unknown) {
	const did: Array<string> = []
	const kept: Kept = {
		get: async () => (did.push("get"), value),
		set: async (next) => void (did.push("set"), (value = next)),
		clear: async () => void (did.push("clear"), (value = undefined)),
	}
	return { kept, did, value: () => value }
}

describe("the link tree as it is now", () => {
	test("every link by id, named for all it says, asked past Storyblok's cache", async () => {
		const { ask, asked } = storyblok([[entry(1, "about"), entry(2, "news/a")]])
		const links = await tree("token", ask)
		expect(Object.keys(links!)).toEqual(["1", "2"])
		expect(asked).toHaveLength(1)
		expect(asked[0]!.searchParams.get("version")).toBe("published")
		expect(asked[0]!.searchParams.get("cv")).toBeTruthy()

		// the same link says the same, whatever order its fields come in; a renamed one doesn't
		const again = await tree("token", storyblok([[{ ...entry(1, "about") }]]).ask)
		expect(again![1]).toBe(links![1]!)
		const renamed = await tree("token", storyblok([[entry(1, "about", "About us")]]).ask)
		expect(renamed![1]).not.toBe(links![1]!)
	})

	test("read a page at a time, and not at all past what's remembered", async () => {
		const two = storyblok([[entry(1, "a")], [entry(2, "b")]], 1500)
		expect(Object.keys((await tree("token", two.ask))!)).toEqual(["1", "2"])
		expect(two.asked).toHaveLength(2)
		expect(await tree("token", storyblok([[entry(1, "a")]], 9000).ask)).toBeUndefined()
	})

	test("nothing without a token, or when Storyblok won't say", async () => {
		expect(await tree(undefined)).toBeUndefined()
		const refused = (async () => new Response("no", { status: 401 })) as unknown as typeof fetch
		expect(await tree("token", refused)).toBeUndefined()
	})
})

describe("whether a publish changed the story's link", () => {
	const now: Links = { 1: "a", 2: "b" }
	const at = 1_000_000
	const later = at + 60_000

	test("unchanged only when it's remembered, settled and the same, and then nothing's written", async () => {
		const { kept, did } = memory({ at, links: { 1: "a", 2: "b" } })
		expect(await unchanged(1, kept, async () => now, later)).toBe(true)
		expect(did).toEqual(["get"])
	})

	test("nothing remembered: changed, and the tree's remembered for the next", async () => {
		const { kept, did, value } = memory()
		expect(await unchanged(1, kept, async () => now, at)).toBe(false)
		expect(did).toEqual(["get", "set"])
		expect(value()).toEqual({ at, links: now })
		expect(await unchanged(1, kept, async () => now, later)).toBe(true)
	})

	test("a tree just remembered isn't gone by: it may hold what another publish on its way changed", async () => {
		// two stories renamed and published together: the first's handling remembers both as renamed
		const { kept, did, value } = memory()
		expect(await unchanged(1, kept, async () => now, at)).toBe(false)
		// the second's finds its link as remembered, and still says changed, leaving the tree to settle
		did.length = 0
		expect(await unchanged(2, kept, async () => now, at + 500)).toBe(false)
		expect(did).toEqual(["get"])
		expect(value()).toEqual({ at, links: now })
		expect(await unchanged(2, kept, async () => now, later)).toBe(true)
	})

	test("a link that differs, or is new: changed, forgotten everywhere, remembered afresh", async () => {
		const renamed = memory({ at, links: { 1: "old", 2: "b" } })
		expect(await unchanged(1, renamed.kept, async () => now, later)).toBe(false)
		expect(renamed.did).toEqual(["get", "clear", "set"])
		expect(renamed.value()).toEqual({ at: later, links: now })

		const added = memory({ at, links: { 2: "b" } })
		expect(await unchanged(1, added.kept, async () => now, later)).toBe(false)
		expect(added.did).toEqual(["get", "clear", "set"])

		// something remembered that isn't a tree is as nothing remembered
		const odd = memory({ 1: "a" })
		expect(await unchanged(1, odd.kept, async () => now, later)).toBe(false)
		expect(odd.did).toEqual(["get", "set"])
	})

	test("a tree that can't be read: changed, and what's remembered is forgotten", async () => {
		const { kept, did, value } = memory({ at, links: { 1: "a" } })
		expect(await unchanged(1, kept, async () => undefined, later)).toBe(false)
		expect(
			await unchanged(1, kept, async () => {
				throw new Error("down")
			})
		).toBe(false)
		expect(did).toEqual(["clear", "clear"])
		expect(value()).toBeUndefined()
	})

	test("somewhere to remember that fails is as nothing remembered", async () => {
		const broken: Kept = {
			get: async () => {
				throw new Error("down")
			},
			set: async () => {
				throw new Error("down")
			},
			clear: async () => {},
		}
		const said = console.error
		console.error = () => {}
		try {
			expect(await unchanged(1, broken, async () => now)).toBe(false)
		} finally {
			console.error = said
		}
	})
})
