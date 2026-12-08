import { onStoryblokEditorEvent, storyblokEditable } from "@storyblok/live-preview"
import { renderRichText } from "@storyblok/richtext"
import Api, { type ISbConfig, type ISbStoryData } from "storyblok-js-client"
import type { Component } from "svelte"
import { SvelteMap } from "svelte/reactivity"
import { createAttachmentKey as attach } from "svelte/attachments"
import { error } from "@sveltejs/kit"
import { in_place, track } from "./editor/client.js"
import Block from "./block.svelte"

/**
 * Wrapper interface for storyblok stories with reactive state management
 * @template T - The story data type extending ISbStoryData
 *
 * @example
 * ```typescript
 * // In a page component (+page.svelte)
 * let { data: _data } = $props()
 *
 * const data = $derived(client.connect(_data.story))
 *
 * // Now you have full type safety for the story content
 * if (data.story?.content.title) {
 *   // TypeScript knows this is a string
 *   console.log(data.story.content.title)
 * }
 * ```
 */
export interface Storyblok<T extends ISbStoryData> {
	/** The current story data, can be null */
	story: T | null
}

/** Type for dynamic component imports */
type Import<T = unknown> = () => Promise<T>

/** Everything a client needs, so a project doesn't have to subclass to configure one. */
export interface ClientOptions {
	/** Your Storyblok access token */
	token: string
	/** Passed to `storyblok-js-client`, e.g. `{ endpoint }` to read through a proxy */
	api?: ISbConfig
	/**
	 * The block and template components to register.
	 *
	 * Call `import.meta.glob` at your own call site and pass the result — Vite has to see
	 * the literal pattern to rewrite it, so the glob can't live in here.
	 */
	components?: Record<string, Import>
	/** Relation fields to resolve on every request, e.g. `["shared.items"]` */
	relations?: Array<string>
	/**
	 * Content types that render through another component, e.g. `{ news: "blog" }` when
	 * news posts reuse the blog template. Applied by `template`.
	 */
	aliases?: Record<string, string>
	/**
	 * The body of the errors storyloco raises, for projects whose `App.Error` needs more
	 * than a message — e.g. `(status) => ({ message: "Not found", code: "NOT_FOUND" })`.
	 * `cause` is the Storyblok error, when there was one.
	 */
	error?: ErrorBody
}

/** Shapes the body of a 404 (missing story) or 500 (anything else Storyblok threw) */
export type ErrorBody = (status: 404 | 500, cause?: unknown) => App.Error

// `status` too, which SvelteKit 3 has every error carry
const default_error: ErrorBody = (status) =>
	({ status, message: status === 404 ? "Story not found" : "Internal server error" }) as App.Error

/**
 * How long a client reads at the cache version it has before asking Storyblok for the current one.
 * A publish shows within this long, on every server; reads in between come from the CDN's cache.
 */
export const RECHECK = 5_000

/** Type alias for the storyblok api instance */
type API = Api

/**
 * Main Storyblok client class that handles component registration, API calls, and story bridging
 * Provides a unified interface for working with Storyblok in Svelte applications
 */
export class StoryblokClient {
	/** Map of registered Svelte components by name */
	components = new SvelteMap<string, Component>()
	/** The in-flight or settled setup, shared by every caller of `init` */
	#ready: Promise<void> | undefined
	/** Array of relation field names to resolve when fetching stories */
	relations: Array<string> = []
	/** Content types that render through another component's template */
	aliases: Record<string, string> = {}

	/**
	 * Check if the current URL is in Storyblok preview mode
	 * @param url - The URL to check
	 * @returns True if in preview mode
	 */
	is_preview(url: URL): boolean {
		return url.searchParams.has("_storyblok")
	}

	/**
	 * Resolve a story to its component by `component` name.
	 *
	 * Falls back when the name isn't registered, so a content type added in Storyblok
	 * before its component exists renders as a generic page rather than blanking.
	 */
	template(story: ISbStoryData | null, fallback = "page"): Component | null | undefined {
		if (!story) return null

		const name = story.content.component || fallback

		return this.components.get(this.aliases[name] ?? name) ?? this.components.get(fallback)
	}

	/** The client created last, which the editor hook reads the site's token from */
	static current: StoryblokClient | undefined

	/** Storyblok access token for API authentication */
	#access_token: string

	/** The public token this client reads with */
	get token(): string {
		return this.#access_token
	}
	/** Passed to `storyblok-js-client` */
	#api_options: ISbConfig
	/** This client's own `storyblok-js-client`, made by `init` */
	#client: API | undefined
	/** Map of component import functions */
	#component_imports: Record<string, Import>

	/** Every API method below goes through here, so callers never `await init()` first. */
	async #api(): Promise<API> {
		await this.init()
		const api = this.#client!
		// the SDK pins every read to the first cache version it saw, so a warm server never saw a
		// publish. Forgotten here rather than by a publish webhook, which reaches only one server
		if (Date.now() - this.#checked > RECHECK) {
			this.#checked = Date.now()
			api.clearCacheVersion()
		}
		return api
	}

	/** When the cache version was last forgotten */
	#checked = Date.now()

	/** Fetch a single story or collection of stories */
	get: API["get"] = async (...args) => (await this.#api()).get(...args)
	/** Fetch all stories matching criteria (handles pagination automatically) */
	getAll: API["getAll"] = async (...args) => (await this.#api()).getAll(...args)
	/** Fetch a specific story by slug */
	getStory: API["getStory"] = async (...args) => (await this.#api()).getStory(...args)
	/** Make a POST request to the Storyblok API */
	post: API["post"] = async (...args) => (await this.#api()).post(...args)
	/** Make a PUT request to the Storyblok API */
	put: API["put"] = async (...args) => (await this.#api()).put(...args)
	/** Make a DELETE request to the Storyblok API */
	delete: API["delete"] = async (...args) => (await this.#api()).delete(...args)

	/** Shapes the body of every error storyloco raises; see `ClientOptions.error` */
	error: ErrorBody = default_error

	/** `handle_error` with this client's `error` shape, bound so `.catch(client.handle_error)` works */
	handle_error = (err: unknown): never => handle_error(err, this.error)

	/**
	 * Configured here rather than by subclassing, so setup is one expression.
	 *
	 * @example
	 * ```typescript
	 * export const client = new StoryblokClient({
	 * 	token: PUBLIC_STORYBLOK_ACCESS_TOKEN,
	 * 	relations: ["shared.items"],
	 * 	components: import.meta.glob(["$blocks/**\/*.svelte", "$templates/*.svelte"]),
	 * })
	 * ```
	 */
	constructor({
		token,
		api = {},
		components = {},
		relations = [],
		aliases = {},
		error = default_error,
	}: ClientOptions) {
		this.#access_token = token
		this.#api_options = api
		this.#component_imports = components
		this.relations = relations
		this.aliases = aliases
		this.error = error
		StoryblokClient.current = this

		// Eager, but handled so a failure surfaces to whoever awaits `init` rather than
		// as an unhandled rejection
		this.init().catch(() => {})
	}

	/**
	 * Load the components and set up the SDK.
	 *
	 * Safe to call any number of times, including concurrently — the first call starts the
	 * work and every later one awaits that same promise. Server callers never need it; the
	 * API methods await it themselves. The browser does, since `components` must be
	 * populated before the first render.
	 */
	init(): Promise<void> {
		return (this.#ready ??= this.#setup())
	}

	async #setup(): Promise<void> {
		// Load all components from the provided imports
		for (const [path, fn] of Object.entries(this.#component_imports)) {
			const name = path.split("/").pop()?.replace(".svelte", "") ?? ""
			if (name) {
				const component = (await fn()) as { default: Component }
				this.components.set(name, component.default)
			}
		}

		// `Block` renders from `components`; the API client is this client's own
		this.#client = new Api({
			...this.#api_options,
			accessToken: this.#api_options.accessToken || this.#access_token,
		})
	}

	/** The `editable` action, for making content editable in preview mode */
	editable = editable

	/**
	 * Connect a story to Storyblok's live preview system for real-time updates
	 * @param current - The current story data
	 * @returns A reactive wrapper with the story data
	 * @template T - The story data type
	 *
	 * @example
	 * ```typescript
	 * const data = $derived(client.connect(story))
	 * // data.story will update automatically when content changes in Storyblok
	 * ```
	 */
	connect<T extends ISbStoryData>(current: T): Storyblok<T> {
		let story = $state<T | null>(current)
		// an earlier version, while the editor's history shows it in place
		let shown = $state<T | null>(null)

		const view = {
			get story() {
				return shown ?? story
			},
			show(content: unknown) {
				shown = content && story ? { ...story, content } : null
			},
		}

		$effect(() => {
			if (!current) return

			// the Visual Editor sends every story it has open, so only this one's edits are taken
			const off = onStoryblokEditorEvent(
				(updated) => {
					if (updated.id === current.id) story = updated as unknown as T
				},
				{ resolveLinks: "url", resolveRelations: this.relations, onChange: refresh }
			)

			// the edit bar shows this story's status and links while its page is open
			const untrack = track(view)

			return () => {
				off()
				untrack()
			}
		})

		return view
	}
}

/**
 * A save or publish in the Visual Editor: the page's data is read again in place, where the bridge
 * would otherwise reload the whole preview. `refreshAll` on SvelteKit 3, `invalidateAll` on 2, and
 * the reload after all if neither can be reached
 */
function refresh() {
	import("$app/navigation")
		.then((navigation) => {
			const kit = navigation as typeof navigation & { refreshAll?: () => Promise<void> }
			return (kit.refreshAll ?? navigation.invalidateAll)()
		})
		.catch(() => window.location.reload())
}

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
export type Story<T> = T extends unknown ? ISbStoryData<T> : never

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

type RichNode = Parameters<typeof renderRichText>[0]
type Loose = {
	type?: string
	attrs?: Record<string, unknown>
	content?: Array<Loose>
	marks?: Array<Loose>
}

// `resolve_links` hangs the whole `story` on a link mark, which Storyblok would write out as an attribute
const story_links = (node: Loose): Loose => ({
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

/**
 * Turn a Storyblok error into a SvelteKit one, for `.catch(handle_error)`.
 *
 * A missing story is a 404; anything else is a 500, since the CMS being unreachable isn't
 * something to show a visitor a Storyblok status code for. `body` shapes the error; prefer
 * `client.handle_error`, which passes the client's own.
 */
export function handle_error(err: unknown, body: ErrorBody = default_error): never {
	console.error(err)

	const status = typeof err === "object" && err !== null && "status" in err ? err.status : undefined

	fail(status === 404 ? 404 : 500, body(status === 404 ? 404 : 500, err))
}

/**
 * SvelteKit's `error`, as the installed version takes it: 3 a message and the rest beside it, 2 the
 * whole body. Either way the page gets the same error.
 */
function fail(status: number, body: App.Error): never {
	if (error.length > 2) {
		const { message, ...rest } = body
		return (error as unknown as (s: number, m: string, p: object) => never)(status, message, rest)
	}
	return (error as unknown as (s: number, b: App.Error) => never)(status, body)
}

/** Declaring these keeps `SbBlokData`'s index signature from widening every access. */
interface BlokFields {
	anchor?: string
}

/**
 * Spread onto a block's root element to wire it up for the visual editor.
 *
 * Prefer this to `use:editable`: being an attachment it spreads, so the element keeps its
 * own attributes and a project can wrap it. Also sets a stable `id` from the block's
 * `anchor`, falling back to `_uid`.
 *
 * @example
 * ```svelte
 * <script lang="ts">
 * 	import { attrs } from "storyloco"
 * 	import type { Blok, Hero } from "$lib/components.schema.js"
 *
 * 	let { blok }: { blok: Blok<Hero> } = $props()
 * </script>
 *
 * <section {...attrs(blok)}>
 * 	<h1>{blok.headline}</h1>
 * </section>
 * ```
 */
export function attrs<T extends BlokFields>(blok: T & { _uid?: string; _editable?: string }) {
	return {
		[attach()](node: HTMLElement) {
			editable(node, blok)
		},
		// in-place editing for someone signed in through the `editor` hook; nothing otherwise
		[attach()]: in_place(blok),
		// only a chosen anchor: a blok can show more than once, like a menu item in a header and a drawer
		id: blok.anchor || undefined,
	}
}

// Map section fields onto CSS custom properties by wrapping `attrs`, rather than reaching
// past it — the field names and design tokens are yours:
//
// interface SectionFields extends BlokFields {
// 	theme?: number | string
// 	pad_top?: number | string
// }
//
// export function section<T extends SectionFields>(blok: Blok<T>) {
// 	let style = ""
// 	if (blok.theme) style += `--theme: var(--c-${blok.theme});`
// 	if (blok.pad_top) style += `--pt: var(--s-${blok.pad_top});`
// 	return { ...attrs(blok), style }
// }

/**
 * A Svelte action that marks a block's root element for the visual editor:
 * `<section use:editable={blok}>`. Storyblok's own `storyblokEditable` returns the attributes
 * instead, to spread; this sets them, and `attrs` is the one to prefer over either.
 */
export function editable(node: HTMLElement, blok?: { _editable?: string }) {
	const mark = (blok?: { _editable?: string }) => {
		for (const [name, value] of Object.entries(storyblokEditable(blok))) {
			if (value) node.setAttribute(name, value)
		}
	}
	mark(blok)
	return { update: mark }
}

/**
 * Renders a blok through the component the client registered for its `component`, which gets it
 * as `blok` beside any other props: `<Block {blok} />`.
 */
export { Block }

/** Storyblok image attributes: see `image.ts` */
export { image, type Asset } from "./image.js"
