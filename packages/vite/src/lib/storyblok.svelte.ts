import { onStoryblokEditorEvent, storyblokEditable } from "@storyblok/live-preview"
import Api, { type ISbConfig, type ISbStoryData } from "storyblok-js-client"
import type { Component } from "svelte"
import { SvelteMap } from "svelte/reactivity"
import { createAttachmentKey as attach } from "svelte/attachments"
import { error } from "@sveltejs/kit"
import { in_place, track } from "./editor/client.js"
import Block from "./block.svelte"
import { reading } from "./reads.js"
import { NOT_FOUND, absent } from "./absent.js"
import { remembering } from "./memory.js"
import { learning, rechecked } from "./recheck.js"

// what a site reads and links with, the same in `storyloco/react`
export {
	RECHECK,
	href,
	is_component,
	link_attrs,
	richtext,
	type Content,
	type ContentFor,
	type ContentTypeParam,
	type Known,
	type Registry,
	type Resolved,
	type Richtext,
	type Story,
	type Version,
} from "./core.js"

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
	/**
	 * `false` to ask Storyblok about every story. By default a server answers "not found"
	 * itself for a slug the space's link tree has no published story at, since asking
	 * Storyblok for a story it has never been asked for is a request it counts, and most
	 * such addresses are a crawler's guesses.
	 */
	missing?: boolean
	/**
	 * `false` to have a server ask for everything every time. By default it keeps published
	 * answers in memory for as long as the content version stays the same, so what every page
	 * reads, its layout and shared blocks, is asked for once and not for each.
	 */
	memory?: boolean
}

/** Shapes the body of a 404 (missing story) or 500 (anything else Storyblok threw) */
export type ErrorBody = (status: 404 | 500, cause?: unknown) => App.Error

// `status` too, which SvelteKit 3 has every error carry
const default_error: ErrorBody = (status) =>
	({ status, message: status === 404 ? "Story not found" : "Internal server error" }) as App.Error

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
	/** Whether a server keeps what it reads; see `ClientOptions.memory` */
	#memory: boolean
	/** This client's own `storyblok-js-client`, made by `init` */
	#client: API | undefined
	/** Map of component import functions */
	#component_imports: Record<string, Import>

	/** Every API method below goes through here, so callers never `await init()` first. */
	async #api(): Promise<API> {
		await this.init()
		return this.#client!
	}

	/**
	 * A read at Storyblok's cache version. The SDK pins every read to the first version it saw,
	 * so a warm server never saw a publish; it's forgotten every `RECHECK` rather than by a
	 * publish webhook, which reaches only one server. One read learns the current one and the
	 * rest of a render's wait for it, since a read sent without a version is one Storyblok counts.
	 */
	async #read<T>(run: (api: API) => Promise<T>): Promise<T> {
		const api = await this.#api()
		return this.#rechecked(learning(api), () => run(api))
	}
	#rechecked = rechecked()

	/** A read the `cache` hook is told of, so the response says which stories it's made of */
	#noted<T>(path: string, params: unknown, run: (api: API) => Promise<T>): Promise<T> {
		const done = reading(path, (params ?? {}) as Record<string, unknown>)
		const answer = this.#read(run)
		if (!done) return answer
		return answer.then(
			(given) => (done(given), given),
			(e: unknown) => {
				done(undefined, e ?? null)
				throw e
			}
		)
	}

	/**
	 * Whether a read is for a story that surely isn't there, which a server knows from the
	 * space's link tree: answered here, where asking Storyblok would be a request it counts.
	 * Never in a browser, which would have to read the whole tree to ask after one page.
	 */
	#absent(api: API, path: string, params: unknown) {
		if (!this.#missing || typeof window !== "undefined") return false
		const { region, endpoint } = this.#api_options as { region?: string; endpoint?: string }
		if (endpoint || (region && region !== "eu")) return false
		return this.#missing(path, params, api.cacheVersion())
	}
	#missing: ReturnType<typeof absent> | undefined = absent(
		() => this.#api_options.accessToken || this.#access_token
	)

	/** Fetch a single story or collection of stories */
	get: API["get"] = (...args) =>
		this.#noted(args[0], args[1], (api) =>
			this.#absent(api, args[0], args[1]) ? Promise.reject(NOT_FOUND) : api.get(...args)
		)
	/** Fetch all stories matching criteria (handles pagination automatically) */
	getAll: API["getAll"] = (...args) => this.#noted(args[0], args[1], (api) => api.getAll(...args))
	/** Fetch a specific story by slug */
	getStory: API["getStory"] = (...args) =>
		this.#noted(`cdn/stories/${args[0]}`, args[1], (api) =>
			this.#absent(api, `cdn/stories/${args[0]}`, args[1])
				? Promise.reject(NOT_FOUND)
				: api.getStory(...args)
		)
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
		missing,
		memory = true,
	}: ClientOptions) {
		this.#access_token = token
		this.#api_options = api
		if (missing === false) this.#missing = undefined
		this.#memory = memory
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
		const { fetch: own, endpoint } = this.#api_options
		this.#client = new Api({
			// the SDK holds itself to Storyblok's limits, six long lists a second among them, which
			// isn't who's asked when there's an endpoint: a few pages at once would wait their turn
			...(endpoint && { rateLimit: 1000 }),
			...this.#api_options,
			...(this.#memory && typeof window === "undefined" && { fetch: remembering(own) }),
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
