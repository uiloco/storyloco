/**
 * For a site's Routing Middleware (Vercel's, or any that sees the request ahead of the CDN):
 * requests from someone signed in to edit, or a guest a draft is shared with, onto a cache key
 * of their own.
 *
 * A CDN answers a cached page before any of the site's own code runs, and doesn't vary it on
 * cookies, so an editor would be handed the page visitors see. Middleware runs first, and moving
 * the request onto `?_storyloco=1` puts it on a key nothing is ever cached under, and a Storyblok
 * preview onto `?_storyblok=1`. A link with tracking parameters (`?gclid=…`, `?utm_source=…`) is
 * answered with the copy everyone shares, not rendered afresh. Nothing here imports anything, so
 * it bundles into middleware as it is.
 *
 * @example
 * ```ts
 * // middleware.ts
 * export { default } from "storyloco/middleware"
 * export const config = { matcher: "/((?!_app/(?!remote/)|.*\\.(?!json$)\\w+$).*)", runtime: "nodejs" }
 * ```
 *
 * Vercel reads `config` from the file itself, so that stays the site's own. Middleware is a
 * function call of its own on every request it matches, cached answer or not, so the matcher
 * above keeps to what a cache key matters for: pages, their `__data.json` and remote functions,
 * not built assets or anything else that ends in a file extension.
 */

/** The editor's cookies: `sl_editor`, or `sl_editor_<space>`, and a guest's `sl_guest_<space>` */
export const EDITOR_COOKIE = /^sl_(editor|guest)(_\w+)?$/

/** The parameter an editor's request moves onto; a response for it must never be cached */
export const UNCACHED = "_storyloco"

const pairs = (request: Request) =>
	(request.headers.get("cookie") ?? "").split(";").map((cookie) => {
		const [name, ...value] = cookie.trim().split("=")
		return [name, value.join("=")] as const
	})

const names = (request: Request) => pairs(request).map(([name]) => name)

/** Whether the request is from someone signed in to edit, or a guest of a shared draft */
export const editing = (request: Request) => names(request).some((name) => EDITOR_COOKIE.test(name))

/**
 * Cookies, and the parameter a request carrying any of them moves onto: `?<param>=1`, or with
 * `value`, `?<param>=<what it returns for the cookie's value>`, so each value has a cached copy
 * of its own. A value it returns nothing for stays on the copy every visitor shares.
 */
export type Key = {
	cookies: Array<RegExp>
	param: string
	value?: (value: string) => string | null | undefined | false
}

/** What a request's cookies put on `key`: "1", a `value` key's value, or nothing when it has none of them */
function carried(request: Request, { cookies, value }: Pick<Key, "cookies" | "value">) {
	for (const [name, held] of pairs(request)) {
		if (!cookies.some((cookie) => cookie.test(name))) continue
		if (!value) return "1"
		const kept = value(held)
		if (kept) return kept
	}
	return null
}

/**
 * The URL to serve the request from instead, or null to serve it as it is. A read with any of
 * `cookies`, the editor's by default, moves onto `?<param>=1`; one already there passes straight
 * through, as does every other. A `value` key always carries the cookie's own value, whatever
 * the address said: which copy a visitor gets isn't theirs to type.
 *
 * Only reads: nothing else is cached, and a SvelteKit form post moved onto its own key loses its
 * action (`?/name`) on the way, so it finds none. The `version` hook reads the cookie on a post
 * itself.
 */
export function own_key(
	request: Request,
	{ cookies = [EDITOR_COOKIE], param = UNCACHED, value }: Partial<Key> = {}
): URL | null {
	if (request.method !== "GET" && request.method !== "HEAD") return null
	const on = carried(request, { cookies, value })
	if (!on) return null
	const url = new URL(request.url)
	if (value ? url.searchParams.get(param) === on : url.searchParams.has(param)) return null
	url.searchParams.set(param, on)
	return url
}

/** Someone signed in to edit, or a guest of a shared draft */
export const EDITORS: Key = { cookies: [EDITOR_COOKIE], param: UNCACHED }

/**
 * A Storyblok preview, onto `?_storyblok`, which the `version` hook reads as it does inside the
 * visual editor; kept in step with its `PREVIEW_COOKIE`. One already there passes through, which
 * is what lets `?_storyblok=off` reach the hook and end it.
 */
export const PREVIEW: Key = { cookies: [/^storyblok_preview$/], param: "_storyblok" }

/** A visitor's choice kept in a cookie, as `chosen` here and `choice` in `storyloco/hooks` both take it */
export type Choice = {
	/** The cookie the choice is kept in */
	cookie: string
	/** The parameter each value is moved onto; `_<cookie>` unless said */
	param?: string
	/** What a visitor who hasn't chosen gets, which stays on the copy everyone shares */
	shared?: string
}

/**
 * A visitor's choice kept in a cookie, a location or a currency say, that pages are rendered
 * for: each value onto a cached copy of its own, `?_<cookie>=<value>`. The `choice` helper
 * (`storyloco/hooks`) reads it on the other side, from the same object.
 *
 * @example
 * ```ts
 * export default middleware([PREVIEW, EDITORS, chosen({ cookie: "location", shared: "all" })])
 * ```
 */
export function chosen({ cookie, param = `_${cookie}`, shared }: Choice): Key {
	return {
		cookies: [new RegExp(`^${cookie.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)],
		param,
		// short and plain, so a cookie can't be used to fill the cache with copies
		value: (value) => /^[\w-]{1,64}$/.test(value) && value !== shared && value,
	}
}

/**
 * Whether a remote function is being asked from a preview's page. Its own address doesn't carry
 * the page's `?_storyblok…`, which is how the visual editor asks for drafts. SvelteKit 2 sends
 * the page's in a header; 3 sends nothing for a query, so the browser's `referer` is read, which
 * names the page in full for a request to its own site. A browser that blocks third-party
 * cookies keeps no preview cookie inside the editor's frame, so nothing else tells such a
 * request from a visitor's.
 */
const from_preview = (request: Request) => {
	const asked = (search?: string | null) => !!search && /[?&]_storyblok(?!=off(&|$))/.test(search)
	if (asked(request.headers.get("x-sveltekit-search"))) return true
	if (!/\/remote\//.test(new URL(request.url).pathname)) return false
	try {
		const from = new URL(request.headers.get("referer") ?? "")
		return from.origin === new URL(request.url).origin && asked(from.search)
	} catch {
		return false
	}
}

/**
 * Parameters ad platforms, email tools and analytics put on a link to say who clicked it, by
 * name or by the start of one (`utm_`): Google's, Meta's, Microsoft's, LinkedIn's, TikTok's, X's,
 * HubSpot's, Mailchimp's and Marketo's. No page is rendered any differently for them, yet each
 * click's own value is a cache key nothing was ever cached under, so the page is rendered again
 * for it.
 */
export const TRACKING: Array<string | RegExp> = [
	/^utm_/,
	"gclid",
	"gclsrc",
	"gbraid",
	"wbraid",
	/^gad_/,
	"dclid",
	"srsltid",
	"_gl",
	"_ga",
	"fbclid",
	"igshid",
	"msclkid",
	"li_fat_id",
	"ttclid",
	"twclid",
	"yclid",
	"_hsenc",
	"_hsmi",
	/^__hs/,
	"hsCtaTracking",
	/^hsa_/,
	"mc_cid",
	"mc_eid",
	"mkt_tok",
]

/**
 * The URL without any of `names`' parameters, or null when it has none of them. A read only, as
 * `own_key` is. The browser's own address keeps them, so analytics on the page reads them as ever;
 * it's the site's server that no longer sees them.
 */
export function untracked(
	request: Request,
	names: Array<string | RegExp> = TRACKING,
	from?: URL
): URL | null {
	if (request.method !== "GET" && request.method !== "HEAD") return null
	const url = new URL(from ?? request.url)
	const found = [...new Set(url.searchParams.keys())].filter((key) =>
		names.some((name) => (typeof name === "string" ? name === key : name.test(key)))
	)
	for (const key of found) url.searchParams.delete(key)
	return found.length ? url : null
}

/**
 * Says what the `cache` hook decided for a response: `shared…` for one the CDN keeps. Kept in
 * step with `EXPLAIN` in `cache.ts`, which this file can't import.
 */
const DECIDED = "x-storyloco-cache"

/** On the middleware's own request for a page, so it's never answered by asking again */
const FETCHING = "x-storyloco-fetching"

/**
 * What of a visitor's request is passed on when the middleware asks for the page itself: what a
 * CDN keeps a copy under beside its address, and the cookies a key is read from. Nothing that
 * says where they are: a page that goes by that isn't shared, and is rendered for them instead.
 * Nor `accept-encoding`: the body is decoded here, so it's the runtime's `fetch` that says what
 * it can decode, not the visitor's browser, whose `zstd` it may not.
 */
const PASSED_ON = ["accept", "cookie"]

/** What a middleware does beyond its keys */
export type Options = {
	/**
	 * Parameters taken off a request before it's answered, so every ad click and campaign link
	 * gets the copy everyone shares: `TRACKING` unless said, or `false` to leave every address as
	 * it came, for a site whose server reads them.
	 */
	tracking?: Array<string | RegExp> | false
	/**
	 * How a link with tracking parameters is answered once they're off.
	 *
	 * `"fetch"`, the default, is for a CDN that keeps a response under the address the visitor
	 * asked for whatever a rewrite says, as Vercel's does: the page is asked for here by its clean
	 * address, a request the CDN answers from its cache, and that answer is handed back. Only a
	 * response the `cache` hook shared is; anything else is rendered for the visitor as before.
	 *
	 * `"rewrite"` only moves the request onto the clean address, for a CDN that keys on where a
	 * request was rewritten to. On Vercel that saves nothing: each link is still rendered afresh.
	 */
	answer?: "fetch" | "rewrite"
	/** The `fetch` a page is asked for with; the runtime's own unless said */
	fetch?: typeof globalThis.fetch
}

const next = (url?: URL | null) =>
	new Response(null, {
		headers: url ? { "x-middleware-rewrite": String(url) } : { "x-middleware-next": "1" },
	})

/**
 * The shared copy of `clean`, asked for through the CDN on the visitor's behalf, or null when
 * what came back isn't one: a page that's theirs alone, one the site gave a policy of its own, a
 * redirect, a failure. The caller renders those for the visitor instead.
 */
async function shared_copy(request: Request, clean: URL, fetch: typeof globalThis.fetch) {
	const headers = new Headers({ [FETCHING]: "1" })
	for (const name of PASSED_ON) {
		const value = request.headers.get(name)
		if (value) headers.set(name, value)
	}
	let response: Response
	try {
		response = await fetch(clean, { method: request.method, headers, redirect: "manual" })
	} catch {
		return null
	}
	if (!(response.headers.get(DECIDED) ?? "").startsWith("shared")) {
		// not read, so let go of
		await response.body?.cancel().catch(() => {})
		return null
	}
	const answer = new Headers(response.headers)
	// `fetch` has decoded the body, so what it came as no longer describes it
	for (const name of ["content-encoding", "content-length", "transfer-encoding"])
		answer.delete(name)
	return new Response(response.body, { status: response.status, headers: answer })
}

/**
 * Where a request is answered from, for anything standing ahead of a cache: the URL to serve it
 * from in place of its own (null for its own), whether tracking parameters came off to get
 * there, and whether what comes back is the asker's alone, an editor's page or a preview's, so
 * never one to keep or to hand to anyone else. The first of `keys` whose cookie the request
 * carries moves it onto that key's parameter.
 */
export function routed(
	request: Request,
	keys: Array<Key> = [PREVIEW, EDITORS],
	tracking: Array<string | RegExp> | false = TRACKING
): { url: URL | null; untracked: boolean; own: boolean } {
	const key = keys.find((key) => carried(request, key))
	let url = key && own_key(request, key)
	const previewing =
		!key && from_preview(request) && (request.method === "GET" || request.method === "HEAD")
	if (previewing) {
		url = new URL(request.url)
		url.searchParams.set(UNCACHED, "1")
	}
	const clean = tracking && untracked(request, tracking, url ?? undefined)
	const at = clean || url || new URL(request.url)
	const own =
		previewing ||
		(!!key && !key.value) ||
		at.searchParams.has(UNCACHED) ||
		// an address that names such a key itself, a preview's link say
		keys.some((key) => !key.value && at.searchParams.has(key.param))
	return { url: clean || url || null, untracked: !!clean, own }
}

/**
 * A whole middleware: the first of `keys` whose cookie a request carries moves it onto its
 * parameter, a link with tracking parameters is answered with the page's shared copy, and every
 * other request passes through. It answers the way Vercel's `rewrite` and `next` do, without
 * needing them.
 *
 * @example
 * ```ts
 * // a shop's signed-in customers too, on one key with the editors
 * export default middleware([
 * 	{ cookies: [/^session$/, EDITOR_COOKIE], param: "_signed_in" },
 * ])
 *
 * // the site's own campaign parameter as well
 * export default middleware(undefined, { tracking: [...TRACKING, "campaign"] })
 * ```
 */
export function middleware(
	keys: Array<Key> = [PREVIEW, EDITORS],
	{ tracking = TRACKING, answer = "fetch", fetch = globalThis.fetch }: Options = {}
) {
	return (request: Request): Response | Promise<Response> => {
		const { url, untracked, own } = routed(request, keys, tracking)
		// someone's own key, an editor's or a preview's, is never shared, so there's no copy to ask
		// for; nor is there for the middleware's own request, were it ever to carry the parameters
		if (!url || !untracked || answer === "rewrite" || own || request.headers.has(FETCHING))
			return next(url)

		return shared_copy(request, url, fetch).then((copy) => copy ?? next(url))
	}
}

export default middleware()
