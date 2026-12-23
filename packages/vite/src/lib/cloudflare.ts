/**
 * A site on Cloudflare Workers, with the Worker's own cache in front of it. Workers Cache keeps
 * what a Worker's entrypoint answers, under a key the Worker that calls it can choose, and
 * honours `Cache-Control` as the `cache` hook sets it. So the Worker is two entrypoints: a
 * gateway every request reaches, never cached itself, and the site behind the cache. The
 * `cached` adapter (`storyloco/vite`) writes the Worker's entry from this; a site doesn't
 * import it.
 */
// @ts-expect-error only there is in a Worker; typed by hand below
import { WorkerEntrypoint, cache } from "cloudflare:workers"
import { gateway, type GatewayOptions } from "./gateway.js"
import type { Key } from "./middleware.js"

export { EDITORS, PREVIEW, TRACKING, chosen } from "./middleware.js"

/** The header the `cache` hook tags what it shares with, and the one Cloudflare reads */
const TAGGED = "vercel-cache-tag"
const CLOUDFLARE_TAG = "cache-tag"

/**
 * What says how long a response is kept. Workers Cache keeps one that says nothing anyway, a
 * 200 for two hours, and the `cache` hook says nothing on what it didn't share: a visitor's own
 * page, kept under the key everyone is answered from. So one that says nothing is told not to
 * be kept, in the header only Cloudflare's cache reads.
 */
const STATED = ["cache-control", "cdn-cache-control", "cloudflare-cdn-cache-control", "expires"]
const CLOUDFLARE_POLICY = "cloudflare-cdn-cache-control"

/** Where `purge.ts` finds a host's own way to purge, with nothing to set up */
const PURGE = Symbol.for("storyloco/purge")

/** Where `purge.ts` finds a host's own way to keep work going past the response */
const DEFER = Symbol.for("storyloco/defer")

type Purging = { purge: (how: { tags: Array<string> }) => Promise<unknown> }
type Context = {
	exports: Record<string, { fetch: (request: Request, init?: object) => Promise<Response> }>
}
type Site = {
	fetch: (request: Request, env: unknown, ctx: unknown) => Response | Promise<Response>
}

/**
 * The Worker's two entrypoints around `site`, the Worker the adapter built: `Site`, which
 * Cloudflare caches, and `gateway`, the default export, which it doesn't.
 */
export function cached(site: Site, keys?: Array<Key>, options?: GatewayOptions) {
	// a purge empties the cache of the entrypoint it's called in, and the webhook is answered in
	// `Site`, so this reaches what `Site` kept
	;(globalThis as Record<symbol, unknown>)[PURGE] = (tags: Array<string>) =>
		(cache as Purging).purge({ tags })

	class Site extends (WorkerEntrypoint as new (...args: Array<unknown>) => {
		env: unknown
		ctx: unknown
	}) {
		async fetch(request: Request) {
			// the latest request's, which is this one or one as live: a purge begun in a request
			// that has since answered, an editor's publish say, is held by it
			const ctx = this.ctx as { waitUntil?: (work: Promise<unknown>) => void }
			;(globalThis as Record<symbol, unknown>)[DEFER] = (work: Promise<unknown>) => {
				try {
					ctx.waitUntil?.(work)
				} catch {
					// a request already over can't hold it, and nothing else here can
				}
			}
			const response = await site.fetch(request, this.env, this.ctx)
			const tag = response.headers.get(TAGGED)
			const stated = STATED.some((name) => response.headers.has(name))
			// a socket's answer is handed on as it is: there's nothing of it to keep
			if ((!tag && stated) || response.status === 101) return response
			const answer = new Response(response.body, response)
			if (tag) answer.headers.set(CLOUDFLARE_TAG, tag)
			if (!stated) answer.headers.set(CLOUDFLARE_POLICY, "no-store")
			return answer
		}
	}

	return {
		Site,
		gateway: {
			fetch(request: Request, _env: unknown, ctx: Context) {
				return gateway(
					(asked, through) =>
						ctx.exports.Site.fetch(
							asked,
							"key" in through ? { cf: { cacheKey: through.key } } : { cache: "no-store" }
						),
					keys,
					options
				)(request)
			},
		},
	}
}
