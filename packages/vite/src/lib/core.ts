import { renderRichText } from "@storyblok/richtext"
import type { ISbStoryData } from "storyblok-js-client"

/*
 * What a site reads and links with, whatever it's built in: the types of a read, links and rich
 * text. Nothing here knows Svelte or React, so `storyloco` and `storyloco/react` both serve it
 */

/**
 * How long a client reads at the cache version it has before asking Storyblok for the current one.
 * A publish shows within this long, on every server; reads in between come from the CDN's cache,
 * and the asking is one read's to do, not every read's (`recheck.ts`).
 */
export const RECHECK = 5_000

/** The Storyblok content version to read. `event.locals.version` from `storyloco/hooks`. */
export type Version = "draft" | "published"

/**
 * Richtext, with `attrs` typed so an embedded blok's fields are reachable — the CLI types
 * it as `Record<string, unknown>`. `Blocks` is your generated block union.
 */
export interface Richtext<Blocks = unknown> {
	type: string
	text?: string
	attrs?: { body: Blocks }
	content?: Array<Richtext<Blocks>>
	marks?: Array<Richtext<Blocks>>
}

/**
 * Content types by component name, for narrowing reads by `content_type`. Empty here;
 * the schema plugin's generated file merges the space's `ContentTypes` into it, so
 * `storyblok.stories({ content_type: "product" })` is typed as products without a type
 * argument. Until a schema is generated every name falls back to the SDK's content type.
 */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface Registry {}

/** The SDK's permissive content type: any component, any fields. */
export type Content = ISbStoryData["content"]

/** Each name in a comma-separated `content_type`. */
type Names<S extends string> = S extends `${infer A},${infer B}` ? A | Names<B> : S

/** Registered content type names; `never` until a schema has been generated. */
export type Known = keyof Registry & string

/**
 * What a `content_type` param accepts: any string until a schema registers names, then a
 * registered name (autocompleted) or a comma-separated list starting with one.
 */
export type ContentTypeParam = [Known] extends [never] ? string : Known | `${Known},${string}`

/**
 * The content behind a `content_type` param. Registered names map to their generated
 * types (a list to their union); anything else is the permissive `Content`.
 */
export type ContentFor<K extends string> = [Names<K>] extends [Known] ? Registry[Names<K>] : Content

/**
 * A story per member of `T`, so a union of content types is a union of stories —
 * `Story<Product | Category>` is `ISbStoryData<Product> | ISbStoryData<Category>`, which
 * `is_component` can narrow. `ISbStoryData<Product | Category>` can't be.
 */
export type Story<T = Content> = T extends unknown ? ISbStoryData<T> : never

/**
 * Narrow a story (or a union of them) by its content's `component`. TypeScript won't
 * narrow the story through the nested discriminant on its own.
 *
 * @example
 * ```ts
 * const story = await storyblok.find<Product | Category>(`products/${slug}`)
 * if (is_component(story, "product")) story.content.sku // ISbStoryData<Product>
 * ```
 */
export function is_component<S extends ISbStoryData<{ component?: string }>, K extends string>(
	story: S | null | undefined,
	component: K
): story is Extract<S, { content: { component?: K } }> {
	return story?.content.component === component
}

/** Adds the `story.url` that `resolve_links: "url"` injects but the CLI doesn't declare. */
export type Resolved<T extends { story?: unknown }> = T & {
	story?: NonNullable<T["story"]> & { url?: string }
}

/** Structural, so a generated multilink satisfies it: the native generator types unset parts as `null`. */
interface Link {
	linktype?: string
	url?: string | null
	cached_url?: string | null
	anchor?: string | null
	/** The link plugin's query or hash after a story's path, e.g. `?tab=specs` */
	suffix?: string | null
	email?: string | null
	target?: string | null
	rel?: string | null
	// The index signature stops TypeScript rejecting the generated `story` as a weak type
	story?: { url?: string; [key: string]: unknown }
}

/**
 * Resolve a multilink to an href, or `undefined` when the field links nowhere (so an `<a>`
 * renders without one). Story links become root-relative with their anchor (`#section`);
 * email links become `mailto:`; URL and asset links pass through. Prefers `story.url` over
 * `cached_url`, which goes stale when a target moves, so pair with `resolve_links: "url"`.
 *
 * A story link's path loses the slash Storyblok ends a folder's start page with (`about/`),
 * which SvelteKit would redirect away.
 */
export function href(link?: Link): string | undefined {
	if (!link) return undefined
	if (link.linktype === "email") {
		const email = link.email || link.url
		return email ? `mailto:${email.replace(/^mailto:/, "")}` : undefined
	}
	if (link.linktype !== "story") return link.url || link.cached_url || undefined

	const path = link.story?.url || link.cached_url
	const anchor = link.anchor ? `#${link.anchor.replace(/^#/, "")}` : ""
	// a suffix belongs after a path: alone, it'd send the visitor back to the page they're on
	return path
		? `/${path.replace(/^\/+|\/+$/g, "")}${link.suffix ?? ""}${anchor}`
		: anchor || undefined
}

/**
 * A link field's value as the attributes of its `<a>`, to spread: `<a {...link_attrs(link)}>`.
 * `href` is as `href()` resolves it; `target` and `rel` are the editor's own. A link that opens
 * a new window is `noopener` unless its `rel` already cuts the opener off, since only `_blank`
 * gets that from the browser and the page it opens could otherwise navigate this one.
 */
export function link_attrs(link?: Link): { href?: string; target?: string; rel?: string } {
	const target = link?.target || undefined
	const rel = link?.rel || undefined
	const opens = !!target && !["_self", "_parent", "_top"].includes(target)
	const safe = /\bno(opener|referrer)\b/.test(rel ?? "")
	return { href: href(link), target, rel: opens && !safe ? `noopener ${rel ?? ""}`.trim() : rel }
}

export type RichNode = Parameters<typeof renderRichText>[0]
export type Loose = {
	type?: string
	attrs?: Record<string, unknown>
	content?: Array<Loose>
	marks?: Array<Loose>
}

// `resolve_links` hangs the whole `story` on a link mark, which Storyblok would write out as an attribute
export const story_links = (node: Loose): Loose => ({
	...node,
	...(node.content && { content: node.content.map(story_links) }),
	...(node.marks && {
		marks: node.marks.map((mark) => {
			if (mark.type !== "link" || mark.attrs?.linktype !== "story") return mark
			const { story, href: path, ...attrs } = mark.attrs as { story?: Link["story"]; href?: string }
			return {
				...mark,
				attrs: { ...attrs, href: href({ linktype: "story", cached_url: path, story }) ?? "" },
			}
		}),
	}),
})

/**
 * Rich text as HTML, as Storyblok's `renderRichText` renders it, but for its story links: their
 * path comes from `href()`, so a folder's start page (`about/`) links without its slash.
 */
export function richtext(doc: RichNode, options?: Parameters<typeof renderRichText>[1]) {
	return renderRichText(story_links(doc as Loose) as RichNode, options)
}
