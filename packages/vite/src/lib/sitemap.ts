import { canonical_url, type Directives } from "./seo.js"

/** The parts of a published story a sitemap reads; a story from the Content Delivery API has them all. */
export interface SitemapStory {
	full_slug: string
	published_at?: string | null
	content: { component?: string }
}

/** One URL in the sitemap: a path on the site, and when its story was last published. */
export interface SitemapEntry {
	path: string
	lastmod?: string
}

export interface SitemapOptions<S extends SitemapStory = SitemapStory> {
	/** The site's production origin, e.g. `https://example.com`: never a preview deployment's */
	origin: string
	/**
	 * The path the site serves a story at, or `null` when no route renders it. Defaults to
	 * `story_path`, the full slug. Give one where routes don't follow the folders, say a
	 * catalogue that serves `products/items/heater` at `/products/heater`.
	 */
	path?: (story: S) => string | null
	/** Whether to list a story the site does serve: `false` for one that's there but thin, like an empty category */
	include?: (story: S) => boolean
	/** Content types that are never a page of their own, like `layout` or a team member's card */
	exclude?: ReadonlyArray<string>
	/** Where the story's SEO field is. Defaults to `content.seo` */
	seo?: (story: S) => Directives | null | undefined
	/** Paths routes serve without a story behind them, like a listing built in code */
	paths?: ReadonlyArray<string>
	/** The homepage's full slug, served at `/`. Defaults to `home` */
	home?: string
}

/**
 * The options, or a function that makes them from every story listed: for a site whose URLs
 * depend on more than the story itself, say a catalogue whose route serves the first of several
 * stories that could claim a path. It's called once, so what it works out is shared by every
 * story's `path` and `include`.
 */
export type SitemapConfig<S extends SitemapStory = SitemapStory> =
	| SitemapOptions<S>
	| ((stories: ReadonlyArray<S>) => SitemapOptions<S>)

/** The options a config gives for these stories. */
export function sitemap_options<S extends SitemapStory>(
	stories: ReadonlyArray<S>,
	config: SitemapConfig<S>
): SitemapOptions<S> {
	return typeof config === "function" ? config(stories) : config
}

/**
 * The path a story is at when its route follows Storyblok's folders: its full slug, without
 * the slash a folder's start page ends with, and `/` for the homepage.
 *
 * Not `real_path`: that's set story by story in Storyblok, so a new story whose editor didn't
 * set it lists a URL the site redirects or 404s.
 */
export function story_path(full_slug: string, home = "home"): string {
	const slug = full_slug.replace(/^\/+|\/+$/g, "")
	return slug === home || slug === "" ? "/" : `/${slug}`
}

const default_seo = (story: SitemapStory) => (story.content as { seo?: Directives | null }).seo

/**
 * Every URL search engines should index, each once and sorted: the URLs the site answers with a
 * 200, each of them the page's own canonical. Left out are excluded content types, stories no
 * route serves (`path` returned `null`), stories `include` turns down, and pages whose SEO field
 * says `noindex` or gives a canonical that's another page. Where two stories claim one path, it's
 * listed once with the later date.
 */
export function sitemap_entries<S extends SitemapStory>(
	stories: ReadonlyArray<S>,
	config: SitemapConfig<S>
): Array<SitemapEntry> {
	const options = sitemap_options(stories, config)
	const { origin, exclude = [], paths = [], home = "home" } = options
	const path_of = options.path ?? ((story: S) => story_path(story.full_slug, home))
	const seo_of = options.seo ?? default_seo
	// the path the page answers on: no query, fragment or trailing slash, as its canonical has it
	const tidy = (path: string) => new URL(canonical_url(origin, path)).pathname
	const entries = new Map<string, SitemapEntry>(
		paths.map((path) => [tidy(path), { path: tidy(path) }])
	)

	for (const story of stories) {
		if (exclude.includes(story.content.component ?? "")) continue
		const own = path_of(story)
		if (own === null || (options.include && !options.include(story))) continue
		const path = tidy(own)
		const seo = seo_of(story)
		if (seo?.noindex === true) continue
		if (canonical_url(origin, path, seo?.canonical) !== canonical_url(origin, path)) continue

		const lastmod = story.published_at || undefined
		const earlier = entries.get(path)?.lastmod
		entries.set(path, {
			path,
			lastmod: earlier && (!lastmod || earlier > lastmod) ? earlier : lastmod,
		})
	}

	return [...entries.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

const ESCAPES: Record<string, string> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&apos;",
}
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ESCAPES[c])

/** The sitemap's XML, for the entries `sitemap_entries` lists. */
export function sitemap_xml(entries: ReadonlyArray<SitemapEntry>, origin: string): string {
	const urls = entries.map(({ path, lastmod }) => {
		const loc = `<loc>${escape(new URL(path, origin).href)}</loc>`
		return `<url>${loc}${lastmod ? `<lastmod>${escape(lastmod)}</lastmod>` : ""}</url>`
	})
	return [
		'<?xml version="1.0" encoding="UTF-8"?>',
		'<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
		...urls,
		"</urlset>",
	].join("\n")
}

/** The sitemap's XML for a set of published stories: `sitemap_entries`, then `sitemap_xml`. */
export function sitemap<S extends SitemapStory>(
	stories: ReadonlyArray<S>,
	config: SitemapConfig<S>
): string {
	const options = sitemap_options(stories, config)
	return sitemap_xml(sitemap_entries(stories, options), options.origin)
}
