import Api, { type ISbConfig, type ISbStoryData } from "storyblok-js-client"
import type { ComponentType } from "react"
import { RECHECK } from "../core.js"
import { env } from "../site.js"

/**
 * A component a blok renders through: it gets the blok as `blok`, beside whatever else `Block`
 * was given. A Server Component, an async one included, or a Client Component
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each component types its own blok
export type BlokComponent = ComponentType<any>

/** Everything a client needs, in one expression */
export interface ClientOptions {
	/**
	 * Your Storyblok access token. Left out, it's read from the environment where the client is
	 * made: `STORYBLOK_ACCESS_TOKEN`, or the `NEXT_PUBLIC_` or `PUBLIC_` one. Only the server
	 * reads content, so a token without a public prefix never reaches the browser
	 */
	token?: string
	/** Passed to `storyblok-js-client`, e.g. `{ region: "us" }`, or `{ endpoint }` to read through a proxy */
	api?: ISbConfig
	/**
	 * The block and template components, by the name of the Storyblok component each renders:
	 * `{ page: Page, hero: Hero }`
	 */
	components?: Record<string, BlokComponent>
	/** Relation fields to resolve on every request, e.g. `["shared.items"]` */
	relations?: Array<string>
	/**
	 * Content types that render through another component, e.g. `{ news: "blog" }` when
	 * news posts reuse the blog template
	 */
	aliases?: Record<string, string>
}

/** The token a site reads content with, by the names an environment may give it */
export const env_token = () =>
	env("STORYBLOK_ACCESS_TOKEN") ||
	// spelled out, so a bundler that only inlines public settings it can see finds them
	(typeof process !== "undefined"
		? process.env.NEXT_PUBLIC_STORYBLOK_ACCESS_TOKEN || process.env.NEXT_PUBLIC_STORYBLOK_TOKEN
		: undefined) ||
	env("PUBLIC_STORYBLOK_ACCESS_TOKEN") ||
	env("PUBLIC_STORYBLOK_TOKEN")

/**
 * A site's Storyblok: the components its bloks render through, and its reads. `Block` renders
 * from the client made last, which a site has one of.
 *
 * @example
 * ```ts
 * // lib/storyblok.ts
 * import { StoryblokClient } from "storyloco/react"
 * import { Page } from "@/blocks/page"
 * import { Hero } from "@/blocks/hero"
 *
 * export const client = new StoryblokClient({
 * 	relations: ["shared.items"],
 * 	components: { page: Page, hero: Hero },
 * })
 * ```
 */
export class StoryblokClient {
	/** The client created last, which `Block` renders from */
	static current: StoryblokClient | undefined

	/** The registered components, by name */
	components: Map<string, BlokComponent>
	/** Relation fields to resolve when fetching stories */
	relations: Array<string>
	/** Content types that render through another component's template */
	aliases: Record<string, string>

	#token: string | undefined
	#options: ISbConfig
	#api: Api | undefined
	/** When the cache version was last forgotten */
	#checked = Date.now()

	constructor({
		token,
		api = {},
		components = {},
		relations = [],
		aliases = {},
	}: ClientOptions = {}) {
		this.#token = token
		this.#options = api
		this.components = new Map(Object.entries(components))
		this.relations = relations
		this.aliases = aliases
		StoryblokClient.current = this
	}

	/** The token this client reads with */
	get token(): string | undefined {
		return this.#token || env_token()
	}

	/** Made on the first read, so making a client costs nothing where nothing is read, like the browser */
	#client(): Api {
		const token = this.#options.accessToken || this.token
		if (!token)
			throw new Error(
				"storyloco: no Storyblok token. Set STORYBLOK_ACCESS_TOKEN, or pass `token` to StoryblokClient"
			)
		const api = (this.#api ??= new Api({ ...this.#options, accessToken: token }))
		// the SDK pins every read to the first cache version it saw, so a warm server never saw a
		// publish. Forgotten here rather than by a publish webhook, which reaches only one server
		if (Date.now() - this.#checked > RECHECK) {
			this.#checked = Date.now()
			api.clearCacheVersion()
		}
		return api
	}

	/** Fetch a single story or collection of stories */
	get: Api["get"] = async (...args) => this.#client().get(...args)
	/** Fetch all stories matching criteria (handles pagination automatically) */
	getAll: Api["getAll"] = async (...args) => this.#client().getAll(...args)
	/** Fetch a specific story by slug */
	getStory: Api["getStory"] = async (...args) => this.#client().getStory(...args)
	/** Make a POST request to the Storyblok API */
	post: Api["post"] = async (...args) => this.#client().post(...args)
	/** Make a PUT request to the Storyblok API */
	put: Api["put"] = async (...args) => this.#client().put(...args)
	/** Make a DELETE request to the Storyblok API */
	delete: Api["delete"] = async (...args) => this.#client().delete(...args)

	/** The component registered under a blok's `component` name, through `aliases` */
	component(name: string | undefined): BlokComponent | undefined {
		return name ? this.components.get(this.aliases[name] ?? name) : undefined
	}

	/**
	 * A story's component, by its content's `component` name.
	 *
	 * Falls back when the name isn't registered, so a content type added in Storyblok before its
	 * component exists renders as a generic page rather than blanking.
	 */
	template(story: ISbStoryData | null, fallback = "page"): BlokComponent | null | undefined {
		if (!story) return null
		return this.component(story.content.component || fallback) ?? this.components.get(fallback)
	}

	/** Whether a URL asks for a Storyblok preview */
	is_preview(url: URL): boolean {
		return url.searchParams.has("_storyblok")
	}
}
