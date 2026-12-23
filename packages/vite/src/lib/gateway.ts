/**
 * For a host whose cache a site's own code stands ahead of and chooses the key for, as a
 * Cloudflare Worker does: every request answered through the cache under the key it should
 * share. A link with tracking parameters under its page's, a visitor's choice under that
 * choice's, and an editor's or a preview's past the cache altogether. Nothing here knows the
 * host; `cloudflare.ts` hands it Cloudflare's.
 */
import { EDITORS, PREVIEW, TRACKING, routed, type Key } from "./middleware.js"

/** How a request is put to the site behind the cache: kept under `key`, or never kept */
export type Through = { key: string } | { kept: false }

/** The site behind its cache */
export type Behind = (request: Request, through: Through) => Response | Promise<Response>

/** What a gateway does beyond its keys */
export type GatewayOptions = {
	/** Parameters left out of a cache key; `TRACKING` unless said, or `false` for none */
	tracking?: Array<string | RegExp> | false
}

/**
 * Answers a request from `behind`. A read is kept under its address once tracking parameters
 * are off and a key's parameter is on, which is the address the site is asked for too, so the
 * `cache` hook decides what's shared exactly as it does behind any CDN. Whatever is someone's
 * own, and every write, reaches the site without the cache being looked in or added to.
 */
export function gateway(
	behind: Behind,
	keys: Array<Key> = [PREVIEW, EDITORS],
	{ tracking = TRACKING }: GatewayOptions = {}
) {
	return (request: Request) => {
		if (request.method !== "GET" && request.method !== "HEAD")
			return behind(request, { kept: false })
		const { url, own } = routed(request, keys, tracking)
		const asked = url ? new Request(url, request) : request
		if (own) return behind(asked, { kept: false })
		const at = url ?? new URL(request.url)
		// the host too: a Worker answering for more than one keeps a copy for each
		return behind(asked, { key: at.host + at.pathname + at.search })
	}
}
