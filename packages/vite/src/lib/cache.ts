import type { RequestEvent } from "@sveltejs/kit"
import type { Handle } from "./kit.js"
import { milliseconds, type Duration } from "./duration.js"
import { editor_version } from "./editor/version.js"
import { UNCACHED, type Choice } from "./middleware.js"
import { setting, site_token } from "./settings.js"
import {
	PURGE_PATH,
	TAG,
	purge_with,
	purges_with,
	version_shared,
	type PurgeOptions,
} from "./purge.js"
import { versioned_by } from "./recheck.js"
import { ANY, reads, scoped, tagged, told, type Reads } from "./reads.js"

/**
 * What the `cache` hook sends by default: a CDN keeps the response for an hour, then goes on
 * serving it for up to a day while a fresh one renders behind the request; a browser checks back
 * every time. A publish purges it sooner, where there's a webhook or the publish is storyloco's.
 */
export const SHARED = "max-age=0, s-maxage=3600, stale-while-revalidate=86400"

/** `SHARED`, with the CDN keeping the response for `keep` in place of the hour */
export function shared(keep: Duration) {
	return SHARED.replace("3600", String(Math.round(milliseconds(keep) / 1000)))
}

/**
 * What a page that isn't there is sent with: long enough to take a crawler's run at it, short
 * enough that a 404 a site raised by mistake is gone in a minute
 */
export const MISSING = "max-age=0, s-maxage=60"

// the cache tag every response the `cache` hook shares carries, and where a Storyblok webhook posts
// to purge it, answered by the `editor` and `cache` hooks
export { PURGE_PATH, TAG }
export { CHANGES, purged, purged_after, signed_by_storyblok, type PurgeOptions } from "./purge.js"

/**
 * The endpoint a Storyblok webhook posts to, purging what the `cache` hook shared, so a publish
 * shows in seconds however long the CDN is told to keep pages. The `editor` and `cache` hooks
 * answer it at `/__storyloco/purge` already; this is for a route of the site's own.
 *
 * Storyblok doesn't retry a webhook. Where the purge is held for, one that fails answers 500
 * for Storyblok's log to show; deferred, as on Vercel, it has answered 202 by then, and the
 * failure is in the site's own log.
 *
 * @example
 * ```ts
 * // src/routes/webhooks/purge/+server.ts
 * export const POST = purge()
 * ```
 */
export const purge = purge_with(setting)

/** Says what the `cache` hook decided and why, on every response it saw: `shared`, or `private; <why>` */
export const EXPLAIN = "x-storyloco-cache"

/** Vite's development flag, absent outside a Vite build, like under tests */
const dev = Boolean(import.meta.env?.DEV)

/** What's known of a request, kept against its `locals`, the one object every hook and load shares */
type Seen = {
	/** Why the response is one visitor's, or an answer that shouldn't outlive the moment */
	personal?: string
	/** Content was read through `storyloco/server`, in the request's own version */
	content?: boolean
	/** What it read from Storyblok, where responses are tagged with their stories */
	reads?: Reads
}

const seen = new WeakMap<object, Seen>()
const of = (event: Pick<RequestEvent, "locals">) => {
	let state = seen.get(event.locals)
	if (!state) seen.set(event.locals, (state = {}))
	return state
}

/**
 * Keep this request's response out of shared caches. The `cache` hook sees most reasons for
 * itself; this is for one it can't: a load or remote function that hid a failure (a form left
 * out because its provider was down), which would otherwise be served to everyone long after
 * it's over. `storyloco/server` has one that finds the request itself.
 */
export function uncached(event: Pick<RequestEvent, "locals">, why = "marked uncached") {
	of(event).personal ??= why
}

/** Notes that the request read content, which is what makes a remote function shareable unasked */
export function content_read(event: Pick<RequestEvent, "locals">) {
	of(event).content = true
}

/**
 * Request headers that say who's asking or where from: reading one makes the response theirs.
 * Not `authorization`: a request that carries one is never shared, so reading it says no more.
 */
const PERSONAL =
	/^(cookie|user-agent|accept-language|referer|forwarded|dnt|save-data|downlink|ect|rtt|dpr|width|viewport-width|device-memory|sec-gpc|sec-ch-|x-forwarded-for|x-real-ip|x-client-ip|true-client-ip|fastly-client-ip|fly-client-ip|x-vercel-(ip|forwarded-for|proxied-for|ja)|cf-|cloudfront-viewer-|x-nf-|x-appengine-|x-geo|x-country)/i

/** Says, on a response to the site's own `fetch`, that rendering it read something of the visitor's */
const PERSONAL_TOO = "x-storyloco-personal"

/** Says, on a response to the site's own `fetch`, which stories it read, for the page to carry too */
const READ_TOO = "x-storyloco-read"

/** Says which stories a shared response was tagged with, or why it's purged by any publish */
export const TAGS = "x-storyloco-tags"

type Storage = { run: <T>(store: Reads, work: () => T) => T; getStore: () => Reads | undefined }
let storage: Promise<Storage | undefined> | undefined

/**
 * What ties a read to the request it's for, however many awaits later: Node's, which every
 * host SvelteKit's own `getRequestEvent` works on has. Without it nothing's noted, and every
 * response is purged by any publish, as before.
 */
const noting = () =>
	(storage ??= import("node:async_hooks").then(
		({ AsyncLocalStorage }) => {
			const store = new AsyncLocalStorage<Reads>()
			scoped(() => store.getStore())
			return store
		},
		() => undefined
	))

/** Cookies as they were before `watch`, for `choice`, whose reads are accounted for */
const unwatched = new WeakMap<object, RequestEvent["cookies"]["get"]>()

/**
 * Has the request note anything read from it that only this visitor sent: a cookie, their
 * address, a header like their country. A CDN keys a response by its address alone, so a page
 * that looked at any of them is theirs, whatever it found. Hooks that run before `cache`
 * (`editor`, `version`) have read theirs already and aren't counted.
 *
 * What it can't see is left to `uncached`: `event.platform`, and headers or a request copied
 * whole with `new Headers(…)` or `new Request(…)`, which runtimes do without asking the
 * original. A request that can't be watched at all is never shared.
 */
function watch(event: RequestEvent) {
	const state = of(event)
	const note = (what: string) => void (state.personal ??= `read ${what}`)
	try {
		const { cookies, request } = event
		if (unwatched.has(cookies)) return state

		const get = cookies.get.bind(cookies)
		const all = cookies.getAll.bind(cookies)
		cookies.get = (name, ...rest) => (note(`cookie ${name}`), get(name, ...rest))
		cookies.getAll = (...rest) => (note("cookies"), all(...rest))

		const { headers } = request
		// SvelteKit's own `fetch` passes the visitor's language on to an endpoint of the site's,
		// reading it here once to do so: a read let through while such a fetch is under way. If
		// the endpoint goes by it, its response says so, below
		let passing = 0
		const personal = (name: string) => {
			if (!PERSONAL.test(name)) return
			if (passing > 0 && /^accept-language$/i.test(name)) return void passing--
			note(`header ${name.toLowerCase()}`)
		}
		const header = headers.get.bind(headers)
		headers.get = (name) => (personal(name), header(name))
		// asking whether one is there says as much as reading it
		const has = headers.has.bind(headers)
		headers.has = (name) => (personal(name), has(name))
		// and so does going through them all, or taking a copy to read elsewhere
		for (const method of ["entries", "keys", "values", "forEach", Symbol.iterator] as const) {
			const every = (headers[method] as (...input: Array<unknown>) => unknown).bind(headers)
			;(headers as unknown as Record<PropertyKey, unknown>)[method] = (
				...input: Array<unknown>
			) => (note("every header"), every(...input))
		}
		const clone = request.clone.bind(request)
		request.clone = () => (note("a copy of the request"), clone())

		const address = event.getClientAddress.bind(event)
		;(event as { getClientAddress: () => string }).getClientAddress = () => (
			note("the visitor's address"),
			address()
		)

		// a page built from an endpoint of the site's own is the visitor's if the endpoint's answer was
		const fetch = event.fetch
		;(event as { fetch: unknown }).fetch = async (
			input: Parameters<typeof fetch>[0],
			init?: Parameters<typeof fetch>[1]
		) => {
			let own = false
			try {
				const to = new URL(input instanceof Request ? input.url : String(input), event.url)
				own = to.origin === event.url.origin
			} catch {
				// not an address this could be the site's own
			}
			if (!own) return fetch(input, init)
			passing++
			const before = passing
			try {
				const response = await fetch(input, init)
				const why = response.headers.get(PERSONAL_TOO)
				if (why) state.personal ??= `fetched something that ${why}`
				if (state.reads) told(state.reads, response.headers.get(READ_TOO))
				return response
			} finally {
				// not taken up, a file say: gone, so it can't excuse a read of the site's own later
				if (passing >= before) passing--
			}
		}

		// last, so nothing above is half done when it's set
		unwatched.set(cookies, get)
	} catch {
		// never shared rather than shared unwatched
		state.personal ??= "couldn't watch the request"
	}
	return state
}

export type CacheOptions = {
	/**
	 * How long a CDN keeps a shared response before it's rendered again: `"6 hours"`, `"1 day"`,
	 * `"weekly"`, or milliseconds as a number. An hour by default. Each time one runs out, the page
	 * is rendered again the next time it's asked for, and what it reads is asked of Storyblok again,
	 * which the space's API requests pay for. A publish purges the lot sooner, where there's a
	 * webhook or the publish is storyloco's, so the only thing kept this long is what a publish
	 * doesn't change: something a page reads from elsewhere, or works out from the date. A page that
	 * can't wait gives itself a `cache-control` of its own, with `setHeaders`.
	 */
	keep?: Duration
	/** The whole `Cache-Control` a shared response gets, for more than `keep` says; `SHARED` by default */
	policy?: string
	/**
	 * The site's own say, asked for every response that could be shared: false keeps it out.
	 * Seldom needed: a deployment behind a password isn't cached as it is
	 */
	when?: (event: RequestEvent) => boolean | Promise<boolean>
	/**
	 * Which remote functions are shared. Left out, those that read content through
	 * `storyloco/server` and nothing of the visitor's. Names add ones that read something else
	 * that's the same for everyone (a form's definition); false shares none
	 */
	queries?: Iterable<string> | false
	/**
	 * Share a 404, the answer crawlers ask for most, for `MISSING`'s minute. On by default; off
	 * for a site that can't tell a page that isn't there from a read that failed
	 */
	not_found?: boolean
	/** The cache tag shared responses carry (`Vercel-Cache-Tag`), for a purge; false for none */
	tag?: string | false
	/**
	 * A publish purges only the pages that show the story, rather than every page. Each shared
	 * response is tagged with what it read through the client: the stories, the ones linked and
	 * related to them, and the folders its lists are of. A publish purges those; a page that
	 * reads a list no folder bounds is purged by every publish, and so is one whose reads
	 * couldn't all be seen (it streams, or read nothing through the client). A story moved,
	 * unpublished or deleted, a datasource and a release still purge everything.
	 * `x-storyloco-tags` on a response says what it was given.
	 *
	 * On by default, unless the site purges a CDN of its own (`purge.invalidate`), which was set
	 * up for the one tag. It trusts that what a page shows of Storyblok, it read through the client
	 * while rendering: false for a site that fetches content another way, or keeps it in memory
	 * from one request to the next, whose pages would otherwise outlive a change by `keep`
	 */
	stories?: boolean
	/** Purging, at `PURGE_PATH` and after a publish; false to leave the cache to expire */
	purge?: PurgeOptions | false
}

type Shown = Pick<RequestEvent, "request" | "url" | "locals" | "isDataRequest"> & {
	isRemoteRequest?: boolean
}

const json = (response: Response) =>
	(response.headers.get("content-type") ?? "").startsWith("application/json")
		? (response
				.clone()
				.json()
				.catch(() => null) as Promise<Record<string, unknown> | null>)
		: null

/** The remote function a request is for: the `<name>` of `…/remote/<hash>/<name>` */
export function remote_name(request: Request) {
	return new URL(request.url).pathname.match(/\/remote\/[^/]+\/([^/]+)$/)?.[1]
}

/** Shared, for a page that's there or (`missing`) one that isn't; or why not */
type Verdict = { share: true; missing: boolean } | { share: false; why: string }
const no = (why: string): Verdict => ({ share: false, why })

/**
 * Whether a response is the same for everyone who asks for its address, and an answer worth
 * keeping, and if not, why. What the `cache` hook decides by.
 *
 * A failure hides in two places a status doesn't show: a load that threw answers a data request
 * with a 200, the error inside it, and so does a remote function. Both are read here.
 */
export async function verdict(
	event: Shown,
	response: Response,
	{ queries, not_found = true }: Pick<CacheOptions, "queries" | "not_found"> = {}
): Promise<Verdict> {
	const { request, url, locals } = event
	if (request.method !== "GET" && request.method !== "HEAD") return no(`a ${request.method}`)
	// a CDN won't keep these either; said here so the headers agree with it
	// asked of `Headers` itself: the hook's own look isn't a read `watch` should count
	if (Headers.prototype.has.call(request.headers, "authorization")) return no("behind a password")
	if (response.headers.has("set-cookie")) return no("sets a cookie")
	const state = seen.get(locals)
	if (state?.personal) return no(state.personal)

	// drafts, and whoever sees them: `version` for a site with the `version` hook, and what that
	// hook goes by for one that picks its own
	const { editor, guest, version } = locals as {
		editor?: unknown
		guest?: unknown
		version?: string
	}
	if (editor) return no("an editor's")
	if (guest) return no("a guest's")
	const shown =
		version ?? editor_version(event) ?? (url.searchParams.has("_storyblok") ? "draft" : "published")
	if (shown !== "published") return no("a draft")
	// moved off the cache by the middleware, for a reason this hook needn't know
	const asked = new URL(request.url).searchParams
	if (asked.has(UNCACHED)) return no("moved off the cache")
	// the key the middleware moves every preview onto, and the one that ends it: a visitor's
	// published page kept under either would be what the CDN hands the next preview, before
	// the `version` hook could show a draft or take `?_storyblok=off`
	if (asked.has("_storyblok")) return no("a preview's address")

	if (event.isRemoteRequest) {
		const name = remote_name(request)
		const named = queries !== false && !!name && new Set(queries).has(name)
		const content = queries !== false && !!state?.content
		if (!named && !content) return no("a remote function that read no content, and isn't named")
		if (response.status !== 200) return no(`a ${response.status}`)
		if ((await json(response))?.type !== "result") return no("a remote function that failed")
		return { share: true, missing: false }
	}

	if (event.isDataRequest) {
		if (response.status !== 200) return no(`a ${response.status}`)
		const body = await json(response)
		if (body?.type !== "data" || !Array.isArray(body.nodes)) return no("not page data")
		let missing = false
		type Node = { type?: string; status?: number; error?: { status?: number } } | null
		for (const node of body.nodes as Array<Node>) {
			if (node?.type !== "error") continue
			// SvelteKit 2 puts the status on the node, 3 on the error itself
			if (!not_found || (node.status ?? node.error?.status) !== 404) return no("a load that failed")
			missing = true
		}
		return { share: true, missing }
	}

	if (!(response.headers.get("content-type") ?? "").startsWith("text/html")) return no("not a page")
	if (response.status === 200) return { share: true, missing: false }
	if (response.status === 404 && not_found) return { share: true, missing: true }
	return no(`a ${response.status}`)
}

/** Whether a response may be shared: `verdict`, without the reason */
export async function shareable(...input: Parameters<typeof verdict>) {
	return (await verdict(...input)).share
}

function create({
	keep,
	policy = keep === undefined ? SHARED : shared(keep),
	when,
	queries,
	not_found,
	tag = TAG,
	purge: purging,
	stories = !(purging && purging.invalidate),
}: CacheOptions = {}): Handle {
	const named = queries === false ? false : new Set(queries)
	// the site's way of purging, which a publish through the editor and the webhook both go by
	const fine = stories && !!tag
	purges_with(
		purging === false
			? false
			: { ...(tag && { tags: [tag] }), ...(fine && { stories, token: site_token }), ...purging }
	)
	const webhook = purging === false ? null : purge()
	// a site the webhook tells of a publish needn't ask Storyblok whether there's been one
	versioned_by(purging === false ? undefined : version_shared)

	return async ({ event, resolve }) => {
		// reached here on a site without the `editor` hook, which answers it otherwise
		if (webhook && event.url.pathname === PURGE_PATH && event.request.method === "POST")
			return webhook(event)

		if (!dev) watch(event)
		const store = fine && !dev ? await noting() : undefined
		const read = store && (of(event).reads = reads())
		const response = await (read ? store.run(read, () => resolve(event)) : resolve(event))
		const shown = event as Shown
		const set = (name: string, value: string) => {
			try {
				response.headers.set(name, value)
			} catch {
				// a response passed through from elsewhere has headers of its own
			}
		}

		// asked by the site's own `fetch`, from a page: what it read of the visitor, the page read too
		const mine = seen.get(event.locals)?.personal
		const inner = (event as { isSubRequest?: boolean }).isSubRequest
		if (mine && inner) set(PERSONAL_TOO, mine)
		// stated outright only when it's whole: one that's streaming may yet read more
		const whole = response.headers.has("content-length")
		if (fine && inner && (read?.tags.size || read?.any || read?.pending))
			set(READ_TOO, tagged(read, whole).tags.join(","))

		if (dev) return (set(EXPLAIN, "private; development"), response)
		// a page that set a policy of its own keeps it; data and remote functions only ever carry
		// SvelteKit's `private, no-store`
		if (!shown.isDataRequest && !shown.isRemoteRequest && response.headers.has("cache-control"))
			return (set(EXPLAIN, "own policy"), response)

		let decided = await verdict(shown, response, { queries: named, not_found })
		if (decided.share && when && !(await when(event))) decided = no("the site said no")
		if (!decided.share) return (set(EXPLAIN, `private; ${decided.why}`), response)

		set("cache-control", decided.missing ? MISSING : policy)
		if (tag && fine) {
			const made = tagged(read, whole)
			set("vercel-cache-tag", [tag, ...made.tags.map((part) => `${tag}-${part}`)].join(","))
			set(TAGS, made.why ? `${ANY}; ${made.why}` : made.tags.join(" "))
		} else if (tag) set("vercel-cache-tag", tag)
		set(EXPLAIN, decided.missing ? "shared; not found" : "shared")
		return response
	}
}

const plain = create()

/**
 * Lets a CDN keep what's the same for every visitor, so the site's function runs when content
 * changes rather than on every request: published pages, the `__data.json` a client-side
 * navigation or a hovered link asks for, and remote functions that read content.
 *
 * It works out what's safe by itself. Never an editor's or a guest's response, a draft, one
 * behind a password, one that sets a cookie, or one a load or query failed inside. Nor one whose
 * rendering read anything only this visitor sent, a cookie or their country say: the CDN can't
 * tell visitors apart, so a page that looked is theirs. `choice` is how to read a cookie and
 * stay cached. Every response says what was decided in an `x-storyloco-cache` header.
 *
 * After `editor` and `version` in the sequence, and around the site's own hooks. It needs
 * `storyloco/middleware` in front of the CDN, which answers before any hook runs: that's what
 * keeps editors and previews off the copies this shares. Publishing through storyloco purges
 * them; so does a Storyblok webhook pointed at `/__storyloco/purge`.
 *
 * @example
 * ```ts
 * // hooks.server.ts
 * export const handle = sequence(editor, version, cache, …)
 * ```
 */
export function cache(input: Parameters<Handle>[0]): ReturnType<Handle>
export function cache(options?: CacheOptions): Handle
export function cache(input?: Parameters<Handle>[0] | CacheOptions) {
	return input && "event" in input ? plain(input) : create(input)
}

/**
 * Read a parameter the middleware put on the address, and take it off again: it's there for the
 * CDN's key, so no page, redirect or link built from `event.url` should see it.
 */
export function take(url: URL, param: string) {
	const value = url.searchParams.get(param)
	url.searchParams.delete(param)
	return value
}

export type ChoiceOptions<V extends string> = Choice & {
	/** Every value there is; anything else is ignored */
	values: ReadonlyArray<V>
	/** What a visitor who hasn't chosen gets: the copy everyone shares, with no cookie needed */
	shared: V
	/** What this request asks to change to, from `?location=` say; sets the cookie when it's news */
	asked?: string | null
	/** The cookie's lifetime in seconds; the browser session without */
	max_age?: number
}

/**
 * A visitor's choice that pages are rendered for, a location or a currency say, kept in a cookie
 * without costing the cache: the value for this request, from what it asks for, else the copy
 * the middleware moved it onto, else the cookie. Give `chosen` in the middleware the same object.
 *
 * The CDN keys a page by its address and ignores cookies. So the cookie is only ever set when a
 * visitor chooses, never to give a new one the default, since a response that sets a cookie
 * isn't cached; and a request whose cookie says something its address doesn't, one that came
 * round the middleware, is kept out of the cache.
 *
 * @example
 * ```ts
 * // $lib/location.ts
 * export const LOCATION = { cookie: "location", values: ["all", "woking"], shared: "all" } as const
 *
 * // a hook, inside `cache`
 * event.locals.location = choice(event, { ...LOCATION, asked: event.url.searchParams.get("location") })
 * ```
 */
export function choice<const V extends string>(
	event: Pick<RequestEvent, "url" | "cookies" | "locals">,
	{ cookie, param = `_${cookie}`, values, shared, asked, max_age }: ChoiceOptions<V>
): V {
	const known = (value?: string | null) => values.find((known) => known === value)
	// its own reads don't make the page the visitor's: what the cookie says is settled below
	const read = unwatched.get(event.cookies) ?? event.cookies.get.bind(event.cookies)

	const wanted = known(asked)
	const keyed = known(take(event.url, param)) ?? shared
	const kept = known(read(cookie)) ?? shared

	if (wanted && wanted !== kept)
		event.cookies.set(cookie, wanted, { path: "/", ...(max_age && { maxAge: max_age }) })
	else if (kept !== keyed)
		uncached(event, `cookie ${cookie} without its key: is the middleware running?`)

	return wanted ?? (keyed !== shared ? keyed : kept)
}
