import { revalidateTag } from "next/cache"
import { cookies, draftMode, headers } from "next/headers"
import { notFound } from "next/navigation"
import { after } from "next/server"
import { cache, createElement, Fragment, type ReactNode } from "react"
import type {
	ISbLink,
	ISbLinks,
	ISbLinksParams,
	ISbStoriesParams,
	ISbStoryData,
	ISbStoryParams,
} from "storyblok-js-client"
import type { Content, ContentFor, ContentTypeParam, Story, Version } from "../core.js"
import type { Editor } from "../editor/ops.js"
import {
	PREFIX,
	cookie as session_cookie,
	identify,
	local,
	own_space,
	route,
	shared_with,
	wiring,
	type Cookies,
	type Guest,
	type Host,
	type Injected,
	type Visit,
} from "../editor/routes.js"
import { LIVE } from "../editor/version.js"
import { DEV_PUBLISHED, PREVIEW_COOKIE, previewed } from "../preview.js"
import { TAG, purge_with, purged, purges_with, type PurgeOptions } from "../purge.js"
import { Block } from "../react/block.js"
import type { StoryblokClient } from "../react/client.js"
import { ConnectStory } from "../react/editor.js"
import { sitemap, type SitemapConfig, type SitemapStory } from "../sitemap.js"
import { staging_deployed } from "../site.js"
import { EditBarClient } from "./edit_bar.js"
import {
	DRAFT,
	DRAFT_COOKIE,
	LIVE_HEADER,
	MARK,
	dev,
	kept,
	origin_of,
	serialize,
	setting,
} from "./shared.js"

export type { Content, Story, Version, Editor, Guest, PurgeOptions }
export { TAG }

/*
 * storyloco in a Next site, App Router: the server's reads, at the version a request is owed, and
 * the editor's side of it. A site's pages are built ahead and shared, so nothing here asks who a
 * request is from unless Next's draft mode says it's somebody's: the proxy
 * (`storyloco/next/proxy`) turns that on for editors, guests and previews, and off again
 */

export interface Options {
	/** Another moxy; `STORYLOCO_MOXY` does the same without code */
	moxy?: string
	/** The site's Storyblok space; `STORYBLOK_SPACE_ID`, or else the one its token reads from */
	space?: string
	/**
	 * Where the editor app's files come from: storyloco's releases, at the one moxy names, so a
	 * change to the editor reaches the site without a release of its own; another base URL; or
	 * `false` for this package's own copy. `STORYLOCO_EDITOR` does the same, with `local` for
	 * this package's
	 */
	app?: string | false
	/**
	 * How a publish reaches what the site has cached: the tags every published read carries are
	 * revalidated, by Storyblok's webhook and after a publish made in place. `false` for never
	 */
	purge?: Pick<PurgeOptions, "secret" | "tags" | "actions" | "settle"> | false
}

/** Thrown through the editor's routes to send the visitor on, as they expect of a framework */
class Leave {
	constructor(readonly location: string) {}
}

type Who = {
	editor?: Editor
	guest?: Guest
	space: string | null
	version: Version
	url: URL
}

/** What a read's `fetch` is given, which is where Next takes a cache tag */
type ReadOptions = Parameters<StoryblokClient["get"]>[2]

function is_not_found(err: unknown) {
	return typeof err === "object" && err !== null && "status" in err && err.status === 404
}

/** A Storyblok failure as an error: the SDK rejects with what it was answered, which isn't one */
function fail(what: string) {
	return (err: unknown): never => {
		const status = typeof err === "object" && err !== null && "status" in err ? err.status : null
		throw new Error(
			`storyloco: Storyblok didn't answer for ${what}${status ? ` (${status})` : ""}`,
			{
				cause: err,
			}
		)
	}
}

/**
 * Bind a client to Next's requests.
 *
 * Returns a callable: call it for the client and version to reach anything the methods don't
 * cover, or use `.story` / `.stories` for the common reads. Those carry the request's version and
 * the resolve options a Storyblok read almost always wants; the caller's params are spread last,
 * so every default can be overridden. `resolve_links` is on because `href` depends on it.
 *
 * A published read carries the `storyloco` cache tag, which a publish revalidates; a draft is
 * never kept.
 *
 * @example
 * ```ts
 * // lib/storyblok.server.ts
 * import { setup } from "storyloco/next"
 * import { client } from "./storyblok"
 *
 * export const storyblok = setup(client)
 *
 * // in a Server Component, a route handler or `generateMetadata`
 * await storyblok.story("layout")
 * await storyblok.find<Product>(`products/${slug}`) // null when missing
 * await storyblok.stories({ content_type: "blog", per_page: 2 }) // typed from the generated schema
 * await storyblok.all<Product>({ content_type: "product" }) // every page
 *
 * const { client, version } = await storyblok()
 * await client.get("cdn/datasource_entries", { version, datasource: "colours" })
 * ```
 */
export function setup(client: StoryblokClient, options: Options = {}) {
	const { moxy, space: configured, app: chosen, purge: purging = {} } = options
	const tags = (purging && purging.tags) || [TAG]

	// --- what the site has cached

	const invalidate = (stale: Array<string>) => {
		// gone at once: a webhook has nobody to show the old page to while a new one is made
		for (const tag of stale) revalidateTag(tag, { expire: 0 })
	}
	// after the response, so Storyblok, and the editor who published, are answered at once
	const defer = (work: Promise<unknown>) => {
		try {
			after(() => work)
		} catch {
			// outside a request there's nothing to wait after
		}
	}
	purges_with(purging === false ? false : { ...purging, tags, invalidate, defer })

	// --- who's asking

	/** Next, as the editor's routes ask it */
	const host: Host = {
		setting,
		site_token: async () => client.token,
		redirect: (location) => {
			throw new Leave(String(location))
		},
		webhook: purge_with(setting)(),
		purged: () => purged(),
		// read, and dropped, by the page: a Server Component can't change a cookie
		edit_on: { httpOnly: false },
	}

	/** A request's cookies, as a page may read them; only a route handler may change them */
	const jar = (store: Awaited<ReturnType<typeof cookies>>, url: URL, writes: boolean): Cookies => ({
		get: (name) => store.get(name)?.value,
		set: (name, value, given) => {
			if (writes) store.set(name, value, kept(given, url))
		},
		delete: (name, given) => {
			if (writes) store.set(name, "", { ...given, maxAge: 0 })
		},
		serialize: (name, value, given) => serialize(name, value, kept(given, url)),
	})

	const token = () => client.token

	/** Whether the request carries a preview the Visual Editor signed, or staging started */
	async function previewing(store: Awaited<ReturnType<typeof cookies>>, url: URL) {
		const { preview } = await previewed({
			query: url.searchParams,
			kept: store.get(PREVIEW_COOKIE)?.value,
			token,
			staging: staging_deployed,
		})
		return preview
	}

	/**
	 * Who a request is from and the version they're owed, asked once for all of a page. Only
	 * ever in draft mode: asking is what keeps a page from being shared
	 */
	const asked = cache(async (): Promise<Who> => {
		const [store, head] = await Promise.all([cookies(), headers()])
		const url = new URL(origin_of(head))
		// the live page beside the draft is a visitor's, whoever's asking: the proxy says, as only it sees the address
		if (head.get(LIVE_HEADER)) url.searchParams.set(LIVE, "1")
		const visit: Visit = {
			url,
			request: new Request(url),
			cookies: jar(store, url, false),
			locals: {},
		}
		const { broker } = wiring({ moxy, app: chosen })
		const { space } = await identify(host, visit, { broker, space: configured, share: false })
		const { editor, guest } = visit.locals as { editor?: Editor; guest?: Guest }

		let version: Version = "published"
		if (url.searchParams.has(LIVE)) version = "published"
		else if (editor || guest) version = "draft"
		else if (await previewing(store, url)) version = "draft"
		// development shows drafts, until the edit bar's switch asks for what's live
		else if (dev() && !store.get(DEV_PUBLISHED)) version = "draft"
		return { editor, guest, space, version, url }
	})

	/** Whether Next is rendering this for whoever's asking, rather than for everyone */
	async function personal() {
		try {
			return (await draftMode()).isEnabled
		} catch (e) {
			// outside a request, like a script, or as `generateStaticParams` lists the pages to
			// build: nobody's asking
			if (
				e instanceof Error &&
				/outside a request scope|runs at build time without an HTTP request/.test(e.message)
			)
				return false
			throw e
		}
	}

	/**
	 * The content version this request is owed: draft for someone signed in to edit, a guest a
	 * draft is shared with, a preview the Visual Editor signed, and in development; published
	 * for everyone else, and for every page built ahead of time.
	 */
	async function version(): Promise<Version> {
		if (!(await personal())) return dev() ? "draft" : "published"
		return (await asked()).version
	}

	/**
	 * Who's signed in to edit, on a request of theirs; nobody otherwise. For a page that shows
	 * an editor something of their own.
	 */
	async function editor(): Promise<Editor | null> {
		if (!(await personal())) return null
		return (await asked()).editor ?? null
	}

	const read_options = (asked_for: unknown): ReadOptions =>
		asked_for === "draft" ? { cache: "no-store" } : ({ next: { tags } } as ReadOptions)

	const context = async () => ({ client, version: await version() })

	// --- reads

	/**
	 * A single story by full slug, or `null` when there isn't one. Resolves the client's
	 * `relations`, unlike `stories`. For slugs that are allowed not to exist: a miss is routine,
	 * so it's neither raised nor logged. `T` is the story's content type.
	 */
	async function find<T = Content>(slug: string, params: ISbStoryParams = {}) {
		const at = params.version ?? (await version())
		const response = await client
			.get(
				`cdn/stories/${slug}`,
				{
					resolve_links: "url",
					resolve_relations: client.relations,
					resolve_assets: 1,
					...params,
					version: at,
				},
				read_options(at)
			)
			.catch((err: unknown) => (is_not_found(err) ? null : fail(`the story ${slug}`)(err)))

		return (response?.data.story ?? null) as Story<T> | null
	}

	/** A single story by full slug; a missing one is Next's `notFound()`. `find` for stories that may not exist. */
	async function story<T = Content>(slug: string, params: ISbStoryParams = {}) {
		const found = await find<T>(slug, params)
		if (!found) notFound()
		return found
	}

	type Listing<T> = { stories: Array<Story<T>>; total: number }
	/** List params with `content_type` held to registered names once a schema exists. */
	type ListParams = Omit<ISbStoriesParams, "content_type"> & { content_type?: ContentTypeParam }

	/**
	 * A list of stories. `total` is the unpaged count, for "showing n of m".
	 *
	 * With a `content_type` the generated schema registers, the stories are typed as it, with no
	 * type argument needed. Otherwise `T`, defaulting to the SDK's permissive content.
	 */
	function stories<K extends ContentTypeParam>(
		params: ISbStoriesParams & { content_type: K }
	): Promise<Listing<ContentFor<K>>>
	function stories<T = Content>(params?: ListParams): Promise<Listing<T>>
	async function stories(params: ISbStoriesParams = {}) {
		const at = params.version ?? (await version())
		const response = await client
			.get(
				"cdn/stories",
				{ resolve_links: "url", resolve_assets: 1, ...params, version: at },
				read_options(at)
			)
			.catch(fail("its stories"))

		return { stories: response.data.stories, total: response.total ?? 0 }
	}

	/**
	 * Every story matching the params, paged through the API's 100-per-page cap. `stories` for
	 * one page with a total; this for the whole set. Typed like `stories`.
	 */
	function all<K extends ContentTypeParam>(
		params: ISbStoriesParams & { content_type: K }
	): Promise<Array<Story<ContentFor<K>>>>
	function all<T = Content>(params?: ListParams): Promise<Array<Story<T>>>
	async function all(params: ISbStoriesParams = {}) {
		const at = params.version ?? (await version())
		return client
			.getAll(
				"cdn/stories",
				{ resolve_links: "url", resolve_assets: 1, per_page: 100, ...params, version: at },
				undefined,
				read_options(at)
			)
			.catch(fail("its stories"))
	}

	/**
	 * The link tree as a flat array: Storyblok returns it keyed by uuid, which is almost never
	 * what you want. Filtering and ordering are left to the caller.
	 */
	async function links(params: ISbLinksParams = {}) {
		const at = params.version ?? (await version())
		const response = await client
			.get("cdn/links", { per_page: 1000, ...params, version: at }, read_options(at))
			.catch(fail("its links"))

		return Object.values((response.data as ISbLinks).links ?? {}) as Array<ISbLink>
	}

	/**
	 * The sitemap as a response, from every published story whatever the request's version, so
	 * a preview never lists a draft. See `sitemap_entries` in `storyloco/sitemap` for what's
	 * listed. `params` narrows the stories read: pass it second, or as `params` in the options.
	 *
	 * @example
	 * ```ts
	 * // app/sitemap.xml/route.ts
	 * export const GET = () => storyblok.sitemap({ origin: "https://example.com", exclude: ["layout"] })
	 * ```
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

	// --- the editor

	/** What the page's edit bar is told of whoever's asking; nothing for a visitor */
	async function injected(): Promise<Injected | null> {
		const { app } = wiring({ moxy, app: chosen })
		if (!(await personal())) {
			// development, where the badge is always there to sign in from
			if (!dev()) return null
			const space = await own_space(host, configured).catch(() => null)
			return { user: null, space, draft: true, staging: true, guest: null, app }
		}
		const who = await asked()
		const draft = who.version === "draft"
		// staging gets it too, published or not, so a visitor can switch between the two
		const staged = !who.editor && (dev() || staging_deployed())
		if (!who.editor && !who.guest && !draft && !staged) return null
		return {
			user: who.editor?.user ?? null,
			space: who.space,
			draft,
			staging: staged,
			guest: shared_with(who.guest),
			app,
		}
	}

	/**
	 * The badge previews and signed-in editors see in a corner, with the publish status, signing
	 * in and out, and editing in place. Renders nothing for visitors, or inside Storyblok's own
	 * editor. On the live site ⌘⇧E (Ctrl+Shift+E) signs in, and turns edit mode on and off once
	 * signed in.
	 *
	 * Once, in the root layout. Match it to a site with `--editor-bg`, `-ink`, `-muted`, `-line`,
	 * `-shadow`, `-font` and `-offset`, `--editor-badge`, and `--editor-accent`, `-good` and
	 * `-danger`; or pass `accent`.
	 *
	 * @example
	 * ```tsx
	 * // app/layout.tsx
	 * <body>
	 * 	{children}
	 * 	<storyblok.EditBar accent="var(--brand)" />
	 * </body>
	 * ```
	 */
	async function EditBar(props: { accent?: string; accent_ink?: string }): Promise<ReactNode> {
		return createElement(EditBarClient, { ...props, injected: await injected() })
	}

	/**
	 * Tells the editor which story a page shows: beside the page's blocks, in a page rendered on
	 * the server. The edit bar's status and Publish are then that story's, and a block clicked
	 * is found in it without asking Storyblok again. Renders nothing, and for visitors sends
	 * nothing. A Client Component that renders its story through `useStory` has said already.
	 *
	 * @example
	 * ```tsx
	 * const story = await storyblok.story(slug)
	 * return (
	 * 	<>
	 * 		<Block blok={story.content} />
	 * 		<storyblok.Connect story={story} />
	 * 	</>
	 * )
	 * ```
	 */
	async function Connect({
		story,
	}: {
		story: ISbStoryData | null | undefined
	}): Promise<ReactNode> {
		if (!story || !((await personal()) || dev())) return null
		return createElement(ConnectStory, { story })
	}

	/**
	 * A story, rendered: its content through the component its content type is registered to, and
	 * the editor told which story the page shows. The whole of a page that's one story; `Block`
	 * and `Connect` are its two halves, for a page that lays its story out some other way. Other
	 * props go to the story's component, beside its `blok`.
	 *
	 * @example
	 * ```tsx
	 * export default async function Page({ params }: Props) {
	 * 	const { slug } = await params
	 * 	return <Story story={await storyblok.story(slug?.join("/") || "home")} />
	 * }
	 * ```
	 */
	function Story({
		story,
		...rest
	}: { story: ISbStoryData | null | undefined } & Record<string, unknown>): ReactNode {
		if (!story) return null
		// a content type with no component of its own yet renders as a page, as `template` has it
		const Component = client.template(story)
		return createElement(
			Fragment,
			null,
			Component
				? createElement(Component, { ...rest, blok: story.content })
				: createElement(Block, { ...rest, blok: story.content }),
			createElement(Connect, { story })
		)
	}

	/** Draft mode on, and noted as storyloco's own, so the proxy may turn it off once nobody's owed it */
	async function draft_on(store: Awaited<ReturnType<typeof cookies>>, url: URL) {
		;(await draftMode()).enable()
		store.set(DRAFT, "1", kept(DRAFT_COOKIE, url))
	}

	/**
	 * Everything under `/__storyloco`, which the proxy sends here: signing in and out, a shared
	 * draft's link, what the editor's page asks for, the editor app's files, and Storyblok's
	 * webhook, which revalidates what the site has cached.
	 *
	 * @example
	 * ```ts
	 * // app/api/storyloco/[...path]/route.ts
	 * import { storyblok } from "@/lib/storyblok.server"
	 *
	 * export const { GET, POST } = storyblok.handlers
	 * ```
	 */
	async function handle(
		request: Request,
		context: { params: Promise<{ path?: Array<string> }> }
	): Promise<Response> {
		const { path = [] } = await context.params
		const store = await cookies()
		const url = new URL(
			`${PREFIX}/${path.join("/")}${new URL(request.url).search}`,
			origin_of(request.headers, request.url)
		)
		const visit: Visit = { url, request, cookies: jar(store, url, true), locals: {} }
		const { broker, files } = wiring({ moxy, app: chosen })
		const at = url.pathname.slice(PREFIX.length)

		try {
			const { name } = await identify(host, visit, { broker, space: configured, share: false })
			const { editor, guest } = visit.locals as { editor?: Editor; guest?: Guest }

			// the proxy, for a page that's somebody's: draft mode on, if it is, and back to the page
			if (at === "/draft" && request.method === "GET") {
				const back = new URL(local(url.searchParams.get("to")), url)
				const owed =
					!!editor ||
					!!guest ||
					!!(await previewing(store, back)) ||
					(dev() ? !!store.get(DEV_PUBLISHED) : staging_deployed())
				if (owed) await draft_on(store, url)
				// said no: not asked again for a minute, by which time moxy may be answering
				else store.set(DRAFT, "0", { ...kept(DRAFT_COOKIE, url), maxAge: 60 })
				back.searchParams.set(MARK, "1")
				return new Response(null, {
					status: 307,
					headers: {
						location: back.pathname + back.search + back.hash,
						"cache-control": "no-store",
					},
				})
			}

			const response = await route(host, visit, broker, configured, name, files)
			// signed out: nobody's page any more, unless the proxy finds it's still a preview's
			if (at === "/signout" && request.method === "POST" && response.status === 204) {
				;(await draftMode()).disable()
				store.set(DRAFT, "", { ...kept(DRAFT_COOKIE, url), maxAge: 0 })
			}
			return response
		} catch (e) {
			if (!(e instanceof Leave)) throw e
			// signed in, or let in to a shared draft: theirs from the page they land on
			if (at === "/callback" || /^\/(share|guest)\//.test(at)) await draft_on(store, url)
			return new Response(null, {
				status: 303,
				headers: { location: e.location, "cache-control": "no-store" },
			})
		}
	}

	return Object.assign(context, {
		story,
		find,
		stories,
		all,
		links,
		sitemap: sitemap_response,
		version,
		editor,
		EditBar,
		Connect,
		Story,
		handlers: { GET: handle, POST: handle },
		/**
		 * Revalidate what the site has cached, once warm servers have had time to see the change.
		 * Done already for a publish made through storyloco, and by the webhook; for a site to
		 * call, from a route handler or a Server Action, after changing anything else visitors see.
		 */
		purged: () => purged(),
		/** The cache tags every published read carries: for a `"use cache"` function's `cacheTag` */
		tags,
	})
}

// kept for the session cookie's shape, which a site reading it by hand goes by
export { session_cookie }
