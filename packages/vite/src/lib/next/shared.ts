import { env } from "../site.js"
import type { CookieOptions } from "../editor/routes.js"
import { PREVIEW_COOKIE_OPTIONS } from "../preview.js"

/*
 * What Next's server and its proxy both go by. A site's settings are its environment's, in Next;
 * the proxy is bundled apart from the pages, so neither can ask the other anything, and what one
 * tells the other goes in the request, by the names here
 */

/** A setting of the site's, as the editor's routes ask for one */
export const setting = async (name: string) => env(name)

export const dev = () => env("NODE_ENV") === "development"

/** Next's own cookie for draft mode, which has a request rendered for whoever's asking */
export const BYPASS = "__prerender_bypass"

/**
 * Whose draft mode it is: `1` when storyloco turned it on, so storyloco may turn it off again,
 * and `0`, for a minute, when it was asked and said no, so it isn't asked on every page
 */
export const DRAFT = "sl_draft"

/** On the address of a page come back from having draft mode turned on, so it's asked for once */
export const MARK = "_storyloco_draft"

/** Set on the request by the proxy, for the editor's view of the live page beside the draft */
export const LIVE_HEADER = "x-storyloco-live"

/** Set by the proxy on its own request for a page, to see whether the site has one */
export const PROBE = "x-storyloco-probe"

/** Where the proxy sends everything under `/__storyloco`, which no folder of Next's can be named */
export const HANDLERS = "/api/storyloco"

/** The request's own address, as the visitor's browser has it: behind a host's proxy, by what it forwards */
export function origin_of(headers: Headers, fallback?: string) {
	const host = headers.get("x-forwarded-host")?.split(",")[0].trim() || headers.get("host")
	if (!host) return fallback ? new URL(fallback).origin : "http://localhost"
	const said = headers.get("x-forwarded-proto")?.split(",")[0].trim()
	const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)
	return `${said || (local ? "http" : "https")}://${host}`
}

/**
 * A cookie's options as this address can keep them: a browser other than Chrome refuses a
 * `Secure` cookie from `http://localhost`, where a site is developed
 */
export function kept<T extends Partial<CookieOptions> & { partitioned?: boolean }>(
	options: T,
	url: URL
): T {
	if (url.protocol !== "http:" || !options.secure) return options
	return {
		...options,
		secure: false,
		// a browser takes a partitioned cookie only as a secure one
		...(options.partitioned ? { partitioned: false } : {}),
		sameSite: options.sameSite === "none" ? "lax" : options.sameSite,
	}
}

/** `Set-Cookie`'s value, for the responses the editor's routes write by hand */
export function serialize(name: string, value: string, options: CookieOptions) {
	const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${options.path}`]
	if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`)
	// said both ways: Next writes a route's cookies out again, and loses an age of nothing
	if (options.maxAge === 0) parts.push("Expires=Thu, 01 Jan 1970 00:00:00 GMT")
	if (options.httpOnly) parts.push("HttpOnly")
	if (options.secure) parts.push("Secure")
	if (options.sameSite)
		parts.push(`SameSite=${options.sameSite[0].toUpperCase()}${options.sameSite.slice(1)}`)
	return parts.join("; ")
}

/**
 * The preview cookie in a Next site: partitioned as well, so a browser that blocks cross-site
 * cookies still keeps it inside the Visual Editor's frame, one for the site as Storyblok shows it
 * and apart from the site's own
 */
export const PREVIEW_OPTIONS = { ...PREVIEW_COOKIE_OPTIONS, partitioned: true } as const

/** The marker's own options: kept through the Visual Editor's frame, as Next's draft cookie is */
export const DRAFT_COOKIE = { path: "/", httpOnly: true, secure: true, sameSite: "none" } as const
