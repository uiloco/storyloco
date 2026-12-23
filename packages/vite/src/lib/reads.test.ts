import { afterAll, describe, expect, test } from "bun:test"
import {
	ANY,
	LINKS,
	LISTS,
	folder_of,
	published,
	reading,
	reads,
	scoped,
	short,
	tagged,
	told,
} from "./reads"

/** One request's reads, each given as the client would report it */
function request() {
	const into = reads()
	const read = (
		path: string,
		params: Record<string, unknown>,
		answer: unknown,
		failed?: unknown
	) => {
		scoped(() => into)
		reading(path, params)!(answer, failed)
	}
	return { into, read, tags: (whole = true) => tagged(into, whole) }
}

afterAll(() => scoped(undefined))

const story = (id: number, full_slug: string, content: Record<string, unknown> = {}) => ({
	id,
	uuid: `uuid-${id}`,
	full_slug,
	content: { component: "page", ...content },
})
const link = (id: number, slug: string) => ({ id, uuid: `uuid-${id}`, slug, name: slug })

describe("what a read is tagged with", () => {
	test("a story, and the stories resolved into it as links and relations", () => {
		const { read, tags } = request()
		read(
			"cdn/stories/about",
			{ resolve_links: "url", resolve_relations: "page.author" },
			{
				data: {
					story: story(1, "about", {
						author: story(2, "people/ada"),
						cta: {
							fieldtype: "multilink",
							linktype: "story",
							id: "uuid-3",
							story: link(3, "contact"),
						},
					}),
				},
			}
		)
		// the relation with its content; the link by name and address alone
		expect(tags().tags.sort()).toEqual(["n3", "s1", "s2"])
	})

	test("the stories a story is grouped with, as links to them", () => {
		const { read, tags } = request()
		const alternates = [{ id: 9, name: "Über uns", slug: "ueber-uns", full_slug: "de/ueber-uns" }]
		read("cdn/stories/about", {}, { data: { story: { ...story(1, "about"), alternates } } })
		expect(tags().tags.sort()).toEqual(["n9", "s1"])
	})

	test("a link or relation to a story that isn't published is purged by any publish", () => {
		const linked = request()
		linked.read(
			"cdn/stories/about",
			{ resolve_links: "url" },
			{
				data: {
					story: story(1, "about", {
						cta: { fieldtype: "multilink", linktype: "story", id: "uuid-9" },
					}),
				},
			}
		)
		expect(linked.tags().tags.sort()).toEqual(["s1", `u${short("uuid-9")}`].sort())
		expect(published(9, "uuid-9", "contact")).toContain(`u${short("uuid-9")}`)

		const related = request()
		related.read(
			"cdn/stories/about",
			{ resolve_relations: ["page.author"] },
			{ data: { story: story(1, "about", { author: "uuid-9", other: "uuid-8" }) } }
		)
		expect(related.tags().tags.sort()).toEqual(["s1", `u${short("uuid-9")}`].sort())

		// links that were never asked to be resolved are only what the story itself says
		const plain = request()
		plain.read(
			"cdn/stories/about",
			{},
			{
				data: {
					story: story(1, "about", {
						cta: { fieldtype: "multilink", linktype: "story", id: "uuid-9" },
					}),
				},
			}
		)
		expect(plain.tags().tags).toEqual(["s1"])
	})

	test("a story that isn't there, by the slug it was asked for at", () => {
		const { read, tags } = request()
		read("cdn/stories/shared/banner", {}, undefined, { status: 404 })
		expect(tags().tags).toEqual([`f${short("shared/banner")}`])
		expect(published(5, "u", "shared/banner")).toContain(`f${short("shared/banner")}`)

		const failed = request()
		failed.read("cdn/stories/about", {}, undefined, { status: 500 })
		expect(failed.tags().why).toBe("a read that failed")
		const by_id = request()
		by_id.read("cdn/stories/123", {}, undefined, { status: 404 })
		expect(by_id.tags().tags).toEqual([ANY])
	})

	test("a list under a folder by the folder, and what its stories link to elsewhere", () => {
		const { read, tags } = request()
		read(
			"cdn/stories",
			{ starts_with: "news/", resolve_relations: "page.author" },
			{
				data: {
					stories: [story(1, "news/a", { author: story(7, "people/ada") }), story(2, "news/b")],
				},
			}
		)
		expect(tags().tags.sort()).toEqual(["s7", `w${short("news/")}`].sort())
	})

	test("a list no folder bounds by `lists`", () => {
		for (const params of [
			{ content_type: "post" },
			{ starts_with: "news" },
			{ by_slugs: "news/*" },
			{},
		]) {
			const { read, tags } = request()
			read("cdn/stories", params, { data: { stories: [story(1, "news/a")] } })
			expect(tags().tags).toEqual([LISTS])
		}
		const all = request()
		all.read("cdn/stories", { content_type: "post" }, [story(1, "news/a")])
		expect(all.tags().tags).toEqual([LISTS])
	})

	test("a list of named stories by each, brought or not", () => {
		const { read, tags } = request()
		read("cdn/stories", { by_ids: "1,2" }, { data: { stories: [story(1, "a")] } })
		read("cdn/stories", { by_slugs: "a,b" }, { data: { stories: [story(1, "a")] } })
		expect(tags().tags.sort()).toEqual(["s1", "s2", `f${short("a")}`, `f${short("b")}`].sort())

		// by uuid, one it wasn't given is placed by a read that named it, a layout's links say
		const known = request()
		known.read(
			"cdn/stories/layout",
			{ resolve_links: "url" },
			{
				data: {
					story: story(1, "layout", {
						nav: {
							fieldtype: "multilink",
							linktype: "story",
							id: "uuid-4",
							story: link(4, "about"),
						},
					}),
				},
			}
		)
		known.read("cdn/stories", { by_uuids: "uuid-4", filter_query: {} }, { data: { stories: [] } })
		expect(known.tags().tags.sort()).toEqual(["s1", "s4"])

		const unknown = request()
		unknown.read("cdn/stories", { by_uuids: "uuid-4" }, { data: { stories: [] } })
		expect(unknown.tags().tags).toEqual([`u${short("uuid-4")}`])
	})

	test("the link tree: a folder's children by the folder, what's under one by it, the rest by `links`", () => {
		const children = request()
		children.read(
			"cdn/links",
			{ with_parent: 12 },
			{
				data: {
					links: { a: link(1, "events/"), b: link(2, "events/summer"), c: link(3, "events/past") },
				},
			}
		)
		expect(children.tags().tags).toEqual([`d${short("events")}`])
		expect(published(2, "u", "events/summer")).toContain(`d${short("events")}`)
		expect(published(1, "u", "events/")).toContain(`d${short("events")}`)

		const root = request()
		root.read("cdn/links", { with_parent: 0 }, { data: { links: {} } })
		expect(root.tags().tags).toEqual([`d${short("")}`])
		expect(published(9, "u", "home")).toContain(`d${short("")}`)

		const under = request()
		under.read(
			"cdn/links",
			{ starts_with: "events/" },
			{ data: { links: [link(2, "events/summer")] } }
		)
		expect(under.tags().tags).toEqual([`v${short("events/")}`])

		const whole = request()
		whole.read("cdn/links", { per_page: 1000 }, { data: { links: [link(2, "events/summer")] } })
		expect(whole.tags().tags).toEqual([LINKS])
		const empty = request()
		empty.read("cdn/links", { with_parent: 12 }, { data: { links: {} } })
		expect(empty.tags().tags).toEqual([LINKS])
	})

	test("a datasource adds nothing, which leaves a page that read only that to any publish", () => {
		const { read, tags } = request()
		read(
			"cdn/datasource_entries",
			{ datasource: "redirects" },
			{ data: { datasource_entries: [] } }
		)
		expect(tags()).toEqual({ tags: [ANY], why: "nothing read from Storyblok" })
		read("cdn/tags", {}, { data: { tags: [] } })
		expect(tags().tags).toEqual([LISTS])
	})
})

describe("a list in another language", () => {
	test("is any publish's: its slugs may be that language's, and a publish says the default's", () => {
		const asked = request()
		asked.read("cdn/stories", { starts_with: "news/", language: "de" }, { data: { stories: [] } })
		expect(asked.tags().tags).toEqual([LISTS])

		const answered = request()
		answered.read(
			"cdn/stories",
			{ starts_with: "de/news/" },
			{ data: { stories: [{ ...story(4, "de/news/a"), lang: "de" }] } }
		)
		expect(answered.tags().tags).toEqual([LISTS])

		const links = request()
		links.read("cdn/links", { starts_with: "news/", language: "de" }, { data: { links: {} } })
		expect(links.tags().tags).toEqual([LINKS])

		// the default language's is the folder's, as ever
		const plain = request()
		plain.read(
			"cdn/stories",
			{ starts_with: "news/", language: "default" },
			{ data: { stories: [{ ...story(4, "news/a"), lang: "default" }] } }
		)
		expect(plain.tags().tags).toEqual([`w${short("news/")}`])
	})
})

describe("tags another already covers are left off", () => {
	test("a link to a story under a folder the page read the links of", () => {
		const { read, tags } = request()
		const menu = (id: number, slug: string) => ({
			fieldtype: "multilink",
			linktype: "story",
			id: `uuid-${id}`,
			story: link(id, slug),
		})
		// the layout's menu links to a page in the folder, and one outside it
		read(
			"cdn/stories/layout",
			{ resolve_links: "url" },
			{ data: { story: story(1, "layout", { nav: [menu(2, "projects/a"), menu(3, "about")] }) } }
		)
		expect(tags().tags.sort()).toEqual(["n2", "n3", "s1"])
		// and the footer lists the folder's links: a link changed under it reaches the page by that
		read(
			"cdn/links",
			{ starts_with: "projects/" },
			{ data: { links: { a: link(2, "projects/a") } } }
		)
		expect(tags().tags.sort()).toEqual(["n3", "s1", `v${short("projects/")}`].sort())
		expect(published(2, "uuid-2", "projects/a")).toContain(`v${short("projects/")}`)
		// which a publish that changed no link doesn't, nor need it: the page shows none of the story
		expect(
			published(2, "uuid-2", "projects/a", false).some((tag) => tags().tags.includes(tag))
		).toBe(false)
	})

	test("a story's content isn't covered by a list of links, only by a list of stories", () => {
		const { read, tags } = request()
		read("cdn/stories/projects/a", {}, { data: { story: story(2, "projects/a") } })
		read(
			"cdn/links",
			{ starts_with: "projects/" },
			{ data: { links: { a: link(2, "projects/a") } } }
		)
		expect(tags().tags.sort()).toEqual(["s2", `v${short("projects/")}`].sort())
		read(
			"cdn/stories",
			{ starts_with: "projects/" },
			{ data: { stories: [story(2, "projects/a")] } }
		)
		expect(tags().tags.sort()).toEqual([`v${short("projects/")}`, `w${short("projects/")}`].sort())
	})

	test("a link to a story the page also shows, and any link once the whole tree's read", () => {
		const both = request()
		both.read(
			"cdn/stories/about",
			{ resolve_links: "url" },
			{
				data: {
					story: story(1, "about", {
						self: {
							fieldtype: "multilink",
							linktype: "story",
							id: "uuid-1",
							story: link(1, "about"),
						},
					}),
				},
			}
		)
		expect(both.tags().tags).toEqual(["s1"])

		const tree = request()
		tree.read(
			"cdn/stories/layout",
			{ resolve_links: "url" },
			{
				data: {
					story: story(1, "layout", {
						cta: {
							fieldtype: "multilink",
							linktype: "story",
							id: "uuid-3",
							story: link(3, "about"),
						},
					}),
				},
			}
		)
		tree.read("cdn/links", { starts_with: "projects/" }, { data: { links: {} } })
		tree.read("cdn/links", {}, { data: { links: { a: link(3, "about") } } })
		expect(tree.tags().tags.sort()).toEqual([LINKS, "s1"].sort())
	})

	test("a folder whose name another begins isn't taken for it", () => {
		const { read, tags } = request()
		read("cdn/stories/projects-archive/a", {}, { data: { story: story(4, "projects-archive/a") } })
		read("cdn/stories", { starts_with: "projects/" }, { data: { stories: [] } })
		expect(tags().tags).toContain("s4")
	})

	test("everything, once a list no folder bounds was read: every publish reaches that", () => {
		const { read, tags } = request()
		read("cdn/stories/home", {}, { data: { story: story(5, "home") } })
		read("cdn/stories", { content_type: "post" }, { data: { stories: [story(6, "news/a")] } })
		expect(tags().tags).toEqual([LISTS])
		expect(published(7, "uuid-7", "anywhere")).toContain(LISTS)
	})

	test("more than the CDN takes is still any publish's", () => {
		const { read, tags } = request()
		for (let id = 1; id <= 121; id++)
			read(`cdn/stories/p${id}`, {}, { data: { story: story(id, `p${id}`) } })
		expect(tags()).toEqual({ tags: [ANY], why: "too many stories" })
	})
})

describe("when a response's reads can't all be known", () => {
	const one = () => {
		const made = request()
		made.read("cdn/stories/about", {}, { data: { story: story(1, "about") } })
		return made
	}

	test("it's still streaming, or a read hasn't been answered", () => {
		expect(one().tags(false)).toEqual({ tags: [ANY], why: "still streaming" })
		const { into, tags } = one()
		scoped(() => into)
		const done = reading("cdn/stories/late", {})!
		expect(tags().why).toBe("a read hadn't been answered")
		done({ data: { story: story(2, "late") } })
		expect(tags().tags.sort()).toEqual(["s1", "s2"])
	})

	test("a read was made that no request could be found for", () => {
		const { into, tags } = one()
		scoped(() => undefined)
		expect(reading("cdn/stories/stray", {})).toBeUndefined()
		expect(tagged(into, true).why).toBe("a read no request could be found for")
		expect(tags().tags).toEqual([ANY])
		// one that began afterwards is none the worse for it
		expect(one().tags().tags).toEqual(["s1"])
	})

	test("nothing's noted at all without a `cache` hook asking", () => {
		scoped(undefined)
		expect(reading("cdn/stories/about", {})).toBeUndefined()
		expect(tagged(undefined, true).tags).toEqual([ANY])
	})

	test("more stories than a response can carry tags for", () => {
		const { read, tags } = request()
		read(
			"cdn/stories",
			{ by_ids: "1" },
			{
				data: { stories: Array.from({ length: 150 }, (_, i) => story(i + 1, `s/${i}`)) },
			}
		)
		expect(tags()).toEqual({ tags: [ANY], why: "too many stories" })
	})

	test("what a page fetched from the site itself, it carries too", () => {
		const { into, tags } = one()
		told(into, "s5,w123")
		expect(tags().tags.sort()).toEqual(["s1", "s5", "w123"])
		told(into, ANY)
		expect(tags().tags).toEqual([ANY])
	})
})

describe("what a publish reaches", () => {
	test("the story, its slug, its folder and every folder above it", () => {
		expect(published(7, "uuid-7", "events/2026/summer").sort()).toEqual(
			[
				ANY,
				LISTS,
				LINKS,
				"s7",
				"n7",
				`u${short("uuid-7")}`,
				`f${short("events/2026/summer")}`,
				`d${short("events/2026")}`,
				`w${short("events/")}`,
				`w${short("events/2026/")}`,
				`v${short("events/")}`,
				`v${short("events/2026/")}`,
			].sort()
		)
		// its name and address known not to have changed: what shows the story, and no more
		expect(published(7, "uuid-7", "events/2026/summer", false).sort()).toEqual(
			[
				ANY,
				LISTS,
				"s7",
				`u${short("uuid-7")}`,
				`f${short("events/2026/summer")}`,
				`w${short("events/")}`,
				`w${short("events/2026/")}`,
			].sort()
		)
		// a start page is read without its slash, and sits in its own folder
		const start = published(8, "u", "events/")
		expect(start).toContain(`f${short("events")}`)
		expect(start).toContain(`w${short("events/")}`)
		expect(folder_of("events/")).toBe("events")
		expect(folder_of("home")).toBe("")
	})
})
