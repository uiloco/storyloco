import { getRequestEvent } from "$app/server"
import { error } from "@sveltejs/kit"
import { content_read, uncached as keep_out } from "./cache.js"
import { sitemap, type SitemapConfig, type SitemapStory } from "./sitemap.js"
import type {
	ISbLink,
	ISbLinks,
	ISbLinksParams,
	ISbStoriesParams,
	ISbStoryParams,
} from "storyblok-js-client"
import {
	type Content,
	type ContentFor,
	type ContentTypeParam,
	type Story,
	type StoryblokClient,
	type Version,
} from "./storyblok.svelte.js"

/**
 * Keep the current request's response out of shared caches, from anywhere on the server: a load,
 * or a remote function that hid a failure behind an answer that shouldn't outlive it. Does
 * nothing outside a request. See `uncached` in `storyloco/hooks`, which takes the event.
 */
export function uncached(why?: string) {
	try {
		keep_out(getRequestEvent(), why)
	} catch {
		// no request, so nothing to cache: a prerender, or a test
	}
}

function is_not_found(err: unknown) {
	return typeof err === "object" && err !== null && "status" in err && err.status === 404
}

/** The content version for the current request, as set by the `version` hook. */
export function version(): Version {
	const event = getRequestEvent()
	// every read below asks, which is how the `cache` hook knows a remote function read content
	content_read(event)
	return event.locals.version
}

/**
 * Bind a client to the current request.
 *
 * Returns a callable: call it for the client and version to reach anything the methods
 * don't cover, or use `.story` / `.stories` for the common reads. Those carry the
 * request's version and the resolve options a Storyblok read almost always wants; the
 * caller's params are spread last, so every default can be overridden. `resolve_links`
 * is on because `href` depends on it.
 *
 * @example
 * ```ts
 * // $lib/storyblok.server.ts
 * export const storyblok = setup(client)
 *
 * // anywhere on the server
 * await storyblok.story("layout")
 * await storyblok.find<Product>(`products/${slug}`) // null when missing
 * await storyblok.find<Product | Category>(slug) // a union of stories; narrow with is_component
 * await storyblok.stories({ content_type: "blog", per_page: 2 }) // typed from the generated schema
 * await storyblok.all<Product>({ content_type: "product" }) // every page
 * await storyblok.sitemap({ origin: "https://example.com", exclude: ["layout"] }) // sitemap.xml
 *
 * const { client, version } = storyblok()
 * await client.get("cdn/links", { version })
 * ```
 */
export function setup(client: StoryblokClient) {
	const context = () => ({ client, version: version() })

	/**
	 * A single story by full slug, or `null` when there isn't one. Resolves the client's
	 * `relations`, unlike `stories`. For slugs that are allowed not to exist — a miss is
	 * routine, so it's neither raised nor logged. `T` is the story's content type.
	 */
	async function find<T = Content>(slug: string, params: ISbStoryParams = {}) {
		const response = await client
			.get(`cdn/stories/${slug}`, {
				version: version(),
				resolve_links: "url",
				resolve_relations: client.relations,
				resolve_assets: 1,
				...params,
			})
			.catch((err: unknown) => {
				if (is_not_found(err)) return null
				return client.handle_error(err)
			})

		return (response?.data.story ?? null) as Story<T> | null
	}

	/** A single story by full slug; a missing one is a 404. `find` for stories that may not exist. */
	async function story<T = Content>(slug: string, params: ISbStoryParams = {}) {
		const found = await find<T>(slug, params)
		if (!found) error(404, client.error(404))
		return found
	}

	type Listing<T> = { stories: Array<Story<T>>; total: number }
	/** List params with `content_type` held to registered names once a schema exists. */
	type ListParams = Omit<ISbStoriesParams, "content_type"> & { content_type?: ContentTypeParam }

	/**
	 * A list of stories. `total` is the unpaged count, for "showing n of m".
	 *
	 * With a `content_type` the generated schema registers, the stories are typed as it —
	 * no type argument needed. Otherwise `T`, defaulting to the SDK's permissive content.
	 */
	function stories<K extends ContentTypeParam>(
		params: ISbStoriesParams & { content_type: K }
	): Promise<Listing<ContentFor<K>>>
	function stories<T = Content>(params?: ListParams): Promise<Listing<T>>
	async function stories(params: ISbStoriesParams = {}) {
		const response = await client
			.get("cdn/stories", {
				version: version(),
				resolve_links: "url",
				resolve_assets: 1,
				...params,
			})
			.catch(client.handle_error)

		return { stories: response.data.stories, total: response.total ?? 0 }
	}

	/**
	 * Every story matching the params, paged through the API's 100-per-page cap.
	 * `stories` for one page with a total; this for the whole set. Typed like `stories`.
	 */
	function all<K extends ContentTypeParam>(
		params: ISbStoriesParams & { content_type: K }
	): Promise<Array<Story<ContentFor<K>>>>
	function all<T = Content>(params?: ListParams): Promise<Array<Story<T>>>
	async function all(params: ISbStoriesParams = {}) {
		return client
			.getAll("cdn/stories", {
				version: version(),
				resolve_links: "url",
				resolve_assets: 1,
				per_page: 100,
				...params,
			})
			.catch(client.handle_error)
	}

	/**
	 * The sitemap as a response, from every published story whatever the request's version, so
	 * a preview never lists a draft. See `sitemap_entries` in `storyloco/sitemap` for what's
	 * listed. `config` is the options, or a function that makes them from every story, for URLs
	 * that depend on more than the story itself. `params` narrows the stories read: pass it
	 * second, or as `params` in the options object. Caching is left to the `cache` hook, or to
	 * the route, which can set headers on the response.
	 */
	async function sitemap_response<S extends SitemapStory = Story<Content>>(
		config: SitemapConfig<S> & { params?: ListParams },
		params?: ListParams
	) {
		const own = typeof config === "function" ? undefined : config.params
		const published = (await all({
			resolve_links: "0",
			resolve_assets: 0,
			...own,
			...params,
			version: "published",
		})) as unknown as Array<S>
		return new Response(sitemap(published, config), {
			headers: { "content-type": "application/xml; charset=utf-8" },
		})
	}

	return Object.assign(context, {
		story,
		find,
		stories,
		all,
		sitemap: sitemap_response,

		/**
		 * The link tree as a flat array — Storyblok returns it keyed by uuid, which is
		 * almost never what you want. Filtering and ordering are left to the caller.
		 */
		async links(params: ISbLinksParams = {}) {
			const response = await client
				.get("cdn/links", { version: version(), per_page: 1000, ...params })
				.catch(client.handle_error)

			return Object.values((response.data as ISbLinks).links ?? {}) as Array<ISbLink>
		},
	})
}
