import { describe, expect, test } from "bun:test"
import {
	sitemap,
	sitemap_entries,
	sitemap_options,
	sitemap_xml,
	story_path,
	type SitemapStory,
} from "./sitemap.js"

const origin = "https://example.com"

type Story = SitemapStory & {
	uuid: string
	content: {
		component?: string
		seo?: { noindex?: boolean; canonical?: string }
		metatags?: { noindex?: boolean }
	}
}

let n = 0
const story = (
	full_slug: string,
	content: Story["content"] = { component: "page" },
	published_at?: string
): Story => ({
	uuid: `uuid-${++n}`,
	full_slug,
	published_at,
	content,
})
const paths = (
	stories: Array<Story>,
	options: Partial<Parameters<typeof sitemap_entries<Story>>[1]> = {}
) => sitemap_entries(stories, { origin, ...options }).map((entry) => entry.path)

describe("story_path", () => {
	test("the full slug, without a start page's slash, and / for the homepage", () => {
		expect(story_path("home")).toBe("/")
		expect(story_path("about")).toBe("/about")
		expect(story_path("projects/")).toBe("/projects")
		expect(story_path("projects/school")).toBe("/projects/school")
		expect(story_path("start", "start")).toBe("/")
		expect(story_path("home", "start")).toBe("/home")
	})
})

describe("sitemap_entries", () => {
	test("every page at its full slug, sorted, never real_path", () => {
		const stories = [
			story("projects/school"),
			story("home"),
			story("projects/"),
			// Storyblok's real_path is set by hand; the sitemap doesn't read it
			{ ...story("news/opening"), real_path: "/opening" },
		]
		expect(paths(stories)).toEqual(["/", "/news/opening", "/projects", "/projects/school"])
	})

	test("excluded content types aren't pages", () => {
		const stories = [
			story("home"),
			story("layout", { component: "layout" }),
			story("team/jo", { component: "member" }),
		]
		expect(paths(stories, { exclude: ["layout", "member"] })).toEqual(["/"])
	})

	test("a page the SEO field hides, or points elsewhere, is left out", () => {
		const stories = [
			story("home"),
			story("hidden", { component: "page", seo: { noindex: true } }),
			story("copy", { component: "page", seo: { canonical: `${origin}/original/` } }),
			story("original", { component: "page", seo: { canonical: "/original" } }),
			story("kept", { component: "page", seo: { canonical: " " } }),
		]
		expect(paths(stories)).toEqual(["/", "/kept", "/original"])
	})

	test("the SEO field can be read from elsewhere", () => {
		const stories = [
			story("home"),
			story("hidden", { component: "page", metatags: { noindex: true } }),
		]
		expect(paths(stories)).toEqual(["/", "/hidden"])
		expect(paths(stories, { seo: (s) => s.content.metatags })).toEqual(["/"])
	})

	test("a site's own routing, filter and code-only paths", () => {
		const stories = [
			story("home"),
			story("products/items/heater", { component: "product" }),
			story("products/categories/empty/", { component: "category" }),
			story("products/notes", { component: "page" }),
		]
		const entries = paths(stories, {
			path: (s) =>
				s.full_slug.startsWith("products/")
					? s.content.component === "page"
						? null
						: `/products/${s.full_slug.split("/").filter(Boolean).at(-1)}`
					: story_path(s.full_slug),
			include: (s) => s.content.component !== "category",
			paths: ["/products"],
		})
		expect(entries).toEqual(["/", "/products", "/products/heater"])
	})

	test("a path listed twice keeps the later date", () => {
		const stories = [
			story("a", undefined, "2026-01-01T00:00:00.000Z"),
			story("a/", undefined, "2026-03-01T00:00:00.000Z"),
			story("a", undefined),
		]
		expect(sitemap_entries(stories, { origin })).toEqual([
			{ path: "/a", lastmod: "2026-03-01T00:00:00.000Z" },
		])
		expect(sitemap_entries([story("b")], { origin, paths: ["/b"] })).toEqual([
			{ path: "/b", lastmod: undefined },
		])
	})

	test("paths are listed as the page's canonical has them, so one page is listed once", () => {
		const stories = [story("home"), story("products/items/heater", { component: "product" })]
		const entries = paths(stories, {
			path: (s) => (s.full_slug === "home" ? "/" : "/products/heater/?ref=x"),
			paths: ["/products/", "/products"],
		})
		expect(entries).toEqual(["/", "/products", "/products/heater"])
	})

	test("another homepage slug", () => {
		expect(paths([story("start"), story("home")], { home: "start" })).toEqual(["/", "/home"])
	})
})

describe("options made from every story", () => {
	// A catalogue whose route serves the first story that can claim a path: a product shadows a
	// category of the same slug, which only the whole set can tell.
	const config = (stories: ReadonlyArray<Story>) => {
		calls++
		const products = new Set(
			stories
				.filter((s) => s.content.component === "product")
				.map((s) => s.full_slug.split("/").at(-1))
		)
		return {
			origin,
			path: (s: Story) => {
				const name = s.full_slug.replace(/\/$/, "").split("/").at(-1)
				if (!s.full_slug.startsWith("catalogue/")) return story_path(s.full_slug)
				if (s.content.component === "category" && products.has(name)) return null
				return `/catalogue/${name}`
			},
		}
	}
	let calls = 0
	const stories = [
		story("home"),
		story("catalogue/categories/heater/", { component: "category" }),
		story("catalogue/categories/panels/", { component: "category" }),
		story("catalogue/products/heater", { component: "product" }),
	]

	test("are made once, from all of them", () => {
		calls = 0
		expect(sitemap_entries(stories, config).map((e) => e.path)).toEqual([
			"/",
			"/catalogue/heater",
			"/catalogue/panels",
		])
		expect(calls).toBe(1)
	})

	test("sitemap takes them too", () => {
		calls = 0
		const xml = sitemap(stories, config)
		expect(xml).toContain(`<loc>${origin}/catalogue/panels</loc>`)
		expect(xml.match(/catalogue\/heater/g)).toHaveLength(1)
		expect(calls).toBe(1)
	})

	test("an options object is used as it is", () => {
		const options = { origin, exclude: ["layout"] }
		expect(sitemap_options(stories, options)).toBe(options)
	})
})

describe("sitemap_xml", () => {
	test("absolute, escaped addresses with their dates", () => {
		const xml = sitemap_xml(
			[{ path: "/" }, { path: "/a&b", lastmod: "2026-12-10T09:00:00.000Z" }],
			`${origin}/`
		)
		expect(xml).toBe(
			[
				'<?xml version="1.0" encoding="UTF-8"?>',
				'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
				`<url><loc>${origin}/</loc></url>`,
				`<url><loc>${origin}/a&amp;b</loc><lastmod>2026-12-10T09:00:00.000Z</lastmod></url>`,
				"</urlset>",
			].join("\n")
		)
	})

	test("sitemap is the two together", () => {
		expect(sitemap([story("home"), story("about")], { origin })).toContain(
			`<loc>${origin}/about</loc>`
		)
	})
})
