import { describe, expect, it } from "bun:test"
import { absent } from "./absent"

/** Storyblok, as far as this asks it: the space, and its links a page at a time */
function storyblok(
	links: Array<{ slug: string; is_folder?: boolean }>,
	{ languages = [] as Array<string>, total = links.length, fails = false } = {}
) {
	const asked: Array<string> = []
	const ask = (async (input: URL | RequestInfo) => {
		const url = new URL(String(input))
		asked.push(`${url.pathname.split("/cdn/")[1]} cv=${url.searchParams.get("cv")}`)
		if (fails) return new Response("no", { status: 500 })
		if (url.pathname.endsWith("spaces/me"))
			return Response.json({ space: { language_codes: languages } })
		return Response.json(
			{ links: Object.fromEntries(links.map((link, at) => [`uuid-${at}`, link])) },
			{ headers: { total: String(total) } }
		)
	}) as typeof fetch
	return { asked, ask }
}

const tick = () => new Promise((done) => setTimeout(done, 5))

const site = [
	{ slug: "home" },
	{ slug: "about" },
	{ slug: "news", is_folder: true },
	{ slug: "news/" },
	{ slug: "news/First-Post" },
	{ slug: "drafts", is_folder: true },
]

describe("absent", () => {
	it("answers nothing until the tree is read, then only for slugs with no story", async () => {
		const api = storyblok(site)
		const missing = absent(() => "token", api.ask)
		// the first read at a version has the tree read, and is asked of Storyblok itself
		expect(missing("cdn/stories/nothing-here", {}, 100)).toBe(false)
		expect(missing("cdn/stories/wp-login.php", {}, 100)).toBe(false)
		await tick()
		expect(api.asked).toEqual(["spaces/me cv=100", "links cv=100"])

		expect(missing("cdn/stories/nothing-here", {}, 100)).toBe(true)
		expect(missing("cdn/stories/wp-login.php", undefined, 100)).toBe(true)
		expect(missing("/cdn/stories/news/second", { version: "published" }, 100)).toBe(true)
		// a folder with no start page has no story at it
		expect(missing("cdn/stories/drafts", {}, 100)).toBe(true)

		for (const slug of ["home", "about", "About/", "news", "news/", "news/first-post"])
			expect(missing(`cdn/stories/${slug}`, {}, 100)).toBe(false)
		expect(api.asked.length).toBe(2)
	})

	it("reads the tree again at a new version, answering nothing meanwhile", async () => {
		const api = storyblok(site)
		const missing = absent(() => "token", api.ask)
		missing("cdn/stories/nothing", {}, 100)
		await tick()
		expect(missing("cdn/stories/nothing", {}, 100)).toBe(true)
		expect(missing("cdn/stories/nothing", {}, 101)).toBe(false)
		expect(missing("cdn/stories/nothing", {}, 101)).toBe(false)
		await tick()
		expect(missing("cdn/stories/nothing", {}, 101)).toBe(true)
		expect(api.asked.slice(2)).toEqual(["spaces/me cv=101", "links cv=101"])
	})

	it("leaves to Storyblok whatever the tree doesn't answer", async () => {
		const api = storyblok(site, { languages: ["de", "pt-br"] })
		const missing = absent(() => "token", api.ask)
		missing("cdn/stories/nothing", {}, 100)
		await tick()
		expect(missing("cdn/stories/nothing", {}, 100)).toBe(true)
		// no version in hand: the read that learns it
		expect(missing("cdn/stories/nothing", {}, undefined)).toBe(false)
		expect(missing("cdn/stories/nothing", {}, 0)).toBe(false)
		// by id or uuid, a draft, a release, a language
		expect(missing("cdn/stories/12345", {}, 100)).toBe(false)
		expect(missing("cdn/stories/an-uuid", { find_by: "uuid" }, 100)).toBe(false)
		expect(missing("cdn/stories/nothing", { version: "draft" }, 100)).toBe(false)
		expect(missing("cdn/stories/nothing", { from_release: "7" }, 100)).toBe(false)
		expect(missing("cdn/stories/nothing", { language: "de" }, 100)).toBe(false)
		// under one of the space's languages
		expect(missing("cdn/stories/de/ueber-uns", {}, 100)).toBe(false)
		expect(missing("cdn/stories/pt_br/sobre", {}, 100)).toBe(false)
		expect(missing("cdn/stories/PT-BR", {}, 100)).toBe(false)
		expect(missing("cdn/stories/fr/a-propos", {}, 100)).toBe(true)
		// lists, links and the rest
		expect(missing("cdn/stories", { starts_with: "nothing/" }, 100)).toBe(false)
		expect(missing("cdn/links", {}, 100)).toBe(false)
		expect(missing("cdn/datasource_entries", {}, 100)).toBe(false)
	})

	it("never answers when the tree couldn't be read whole, and doesn't keep trying", async () => {
		for (const api of [
			storyblok(site, { fails: true }),
			storyblok(site, { total: 5001 }),
			storyblok(site, { total: NaN }),
		]) {
			const missing = absent(() => "token", api.ask)
			missing("cdn/stories/nothing", {}, 100)
			await tick()
			const asked = api.asked.length
			expect(missing("cdn/stories/nothing", {}, 100)).toBe(false)
			expect(missing("cdn/stories/nothing", {}, 100)).toBe(false)
			await tick()
			expect(api.asked.length).toBe(asked)
		}
	})

	it("reads nothing without a token", async () => {
		const api = storyblok(site)
		const missing = absent(() => undefined, api.ask)
		expect(missing("cdn/stories/nothing", {}, 100)).toBe(false)
		await tick()
		expect(api.asked).toEqual([])
	})
})
