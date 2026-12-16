import type { Handle } from "../kit.js"
import { match, compile } from "path-to-regexp"
import { Logger } from "../shared/logger.js"
import { milliseconds, type Duration } from "../duration.js"
import { fetch_redirects, type Redirect } from "./fetch.js"

const name = "vite-storyblok-redirects"
const logger = new Logger(name)

/**
 * Resolve a pathname to a redirect target using a generated redirects map.
 *
 * The redirects map supports two forms:
 * - Exact keys: 'foo' or '/foo' -> direct lookup
 * - Glob keys with '*' like '/foo/* /bar' -> single-segment wildcards
 *
 * A key written as a full URL ('https://old.example/foo', or '//old.example/foo') only matches requests
 * to that host. 'www.' is ignored on both sides. Order: the host's exact keys, plain exact keys, the
 * host's wildcards, plain wildcards.
 *
 * How wildcards are handled (via path-to-regexp translation):
 * - Source: '*' becomes ':wN([^/]+)' (captures one path segment per '*')
 * - Target: '*' becomes ':wN' (substitutes the corresponding capture)
 */

/** A pathname with a leading slash. */
type Pathname = `/${string}`

/** Normalise to a leading-slash path. Empty → '/' */
function normalize_path(pathname: string): Pathname {
	if (!pathname) return "/"
	return pathname.startsWith("/") ? (pathname as Pathname) : `/${pathname}`
}

/**
 * How paths are compared: leading slash, no trailing slash, query kept. SvelteKit strips a trailing
 * slash before hooks run, so `/old/` has to match a request for `/old`.
 */
function match_key(path: string): string {
	const i = path.indexOf("?")
	const [pathname, query] = i < 0 ? [path, ""] : [path.slice(0, i), path.slice(i)]
	return normalize_path(pathname).replace(/(.)\/+$/, "$1") + query
}

/** A hostname as hosts are compared: as a request's `url.hostname` spells it, without `www.`. */
function bare_host(host: string): string {
	// A key's host can be typed any way; a request's is lower case, punycode and has no port
	const hostname = URL.canParse(`http://${host}`) ? new URL(`http://${host}`).hostname : host
	return hostname.replace(/^www\./, "")
}

/** Split a key into the host it's limited to ('' for any host) and its path. */
function split_key(key: string): [host: string, path: string] {
	const m = /^(?:https?:)?\/\/([^/?]+)(.*)$/i.exec(key)
	return m ? [bare_host(m[1]), m[2]] : ["", key]
}

/** A host-limited key in the exact map. A space can't appear in a request's path, so it can't collide. */
const host_key = (host: string, path: string) => `${host} ${path}`

/** Absolute URL check (e.g. https://..., http://..., //cdn...) */
function is_absolute_url(value: string): boolean {
	return /^https?:\/\//i.test(value) || value.startsWith("//")
}

/** Translate a glob source pattern to a path-to-regexp pattern. */
function to_src_pattern(glob: string): string {
	let i = 1
	// path-to-regexp v8 defaults tokens to a single segment ([^/]+), so no custom regex needed
	return normalize_path(glob).replaceAll("*", () => `:w${i++}`)
}

/** Translate a glob target pattern to a path-to-regexp compile template. */
function to_dst_pattern(glob: string): string {
	let i = 1
	return normalize_path(glob).replaceAll("*", () => `:w${i++}`)
}

type Rules = {
	/** Exact redirect lookups, keyed by match_key, or by host_key for a key limited to a host. */
	exact: Map<string, string>
	/** Precompiled wildcard rules. */
	wildcards: Array<{
		host: string
		matcher: ReturnType<typeof match>
		builder: ReturnType<typeof compile>
	}>
}

function build_rules(redirects: Array<Redirect>): Rules {
	const rules: Rules = { exact: new Map(), wildcards: [] }
	for (const [key, value] of redirects) {
		const [host, path] = split_key(key)
		if (host.includes("*")) {
			logger.warn(`Skipping redirect ${key} -> ${value}: a host can't have a wildcard`)
		} else if (path.includes("*")) {
			try {
				rules.wildcards.push({
					host,
					matcher: match(to_src_pattern(match_key(path)), {
						decode: decodeURIComponent,
						end: true,
					}),
					builder: compile(to_dst_pattern(value), { encode: (x) => x }),
				})
			} catch (err) {
				logger.warn(`Skipping redirect ${key} -> ${value}: ${err}`)
			}
		} else {
			const exact_key = host ? host_key(host, match_key(path)) : match_key(path)
			const existing = rules.exact.get(exact_key)
			if (existing !== undefined && existing !== value)
				logger.warn(
					`${key} -> ${value} replaces ${existing}: keys match with or without a trailing slash, and a host with or without www.`
				)
			rules.exact.set(exact_key, value)
		}
	}
	// A rule for this host is tried before one for any host
	rules.wildcards.sort((a, b) => Number(!a.host) - Number(!b.host))
	return rules
}

/** How long a fetched list is used before it's refreshed in the background, unless a site says. */
const MAX_AGE = 60_000

export type RedirectsOptions = {
	/**
	 * How long a fetched list is used before it's read again from Storyblok: `"15 min"`, `"2hr"`,
	 * `"1 day"`, `"weekly"`, or milliseconds as a number. A minute by default. A new redirect shows
	 * within this long. Each refresh is a request to Storyblok per hundred redirects, on every server
	 * that's running, and each counts against the space's API requests: a minute apart, two hundred
	 * redirects are up to 2,880 requests a day on one server.
	 */
	refresh_every?: Duration
}

let max_age = MAX_AGE

let rules: Promise<Rules> | undefined
let refresh: (() => Promise<Array<Redirect>>) | undefined
let fetched_at = 0
/** The last fetch failed: it's tried again within a minute, however long `max_age` is. */
let failed = false
/** A fetch is under way, so another isn't started beside it. */
let refreshing = false

function failure(err: unknown): undefined {
	failed = true
	return warn(err)
}

/**
 * The current rules. The first request waits for the live datasource, falling back to the list baked
 * in at build; after that, a list older than `max_age` keeps serving while a fresh one loads, and a
 * failed refresh keeps the last good list and is tried again within a minute.
 */
async function current_rules(): Promise<Rules> {
	rules ??= (async () => {
		let config: { redirects: Array<Redirect>; datasource: string; token: string }
		try {
			// @ts-expect-error - virtual module resolved at runtime by vite plugin
			config = await import("virtual:storyblok-redirects")
		} catch (err) {
			logger.warn(`Failed to load redirects from virtual module, using no redirects: ${err}`)
			return build_rules([])
		}
		refresh = config.token ? () => fetch_redirects(config.datasource, config.token) : undefined
		fetched_at = Date.now()
		if (!refresh) return build_rules(config.redirects)
		refreshing = true
		const live = await refresh()
			.catch(failure)
			.finally(() => (refreshing = false))
		return build_rules(live ?? config.redirects)
	})()

	// a day's wait is for a list that was read: one Storyblok didn't answer for isn't kept that long
	const age = failed ? Math.min(max_age, MAX_AGE) : max_age
	if (refresh && !refreshing && Date.now() - fetched_at > age) {
		fetched_at = Date.now()
		refreshing = true
		refresh()
			.then((redirects) => {
				rules = Promise.resolve(build_rules(redirects))
				failed = false
			})
			.catch(failure)
			.finally(() => (refreshing = false))
	}
	return rules
}

function warn(err: unknown): undefined {
	logger.warn(`Couldn't refresh redirects, keeping the current ones: ${err}`)
}

/**
 * Resolve a redirect for the given pathname.
 *
 * Returns a normalised absolute path ('/…') if a redirect applies, else null.
 * Self-redirects are ignored.
 */
async function resolve_redirect(url: URL): Promise<string | null> {
	const { exact, wildcards } = await current_rules()
	try {
		const source = match_key(url.pathname + url.search)
		const source_plain = match_key(url.pathname)

		const host = bare_host(url.hostname)

		// Prefer this host's rules, then exact including query, then plain path
		let target =
			exact.get(host_key(host, source)) ??
			exact.get(host_key(host, source_plain)) ??
			exact.get(source) ??
			exact.get(source_plain) ??
			null

		if (!target) {
			for (const { host: only, matcher, builder } of wildcards) {
				if (only && only !== host) continue
				const m = matcher(source_plain)
				if (!m) continue
				// names are w1, w2, ... so we can pass matcher params directly to builder
				target = builder(m.params as Record<string, string>)
				break
			}
		}

		if (target) {
			const result = is_absolute_url(target) ? target : normalize_path(target)
			// If source included a query and the target is a relative path without its own query,
			// we do NOT automatically forward the original query. The map should specify it.
			const result_key = match_key(result)
			if (result_key !== source && result_key !== source_plain) return result
		}

		return null
	} catch (err) {
		console.error(err)
		return null
	}
}

export const handle_redirects: Handle = async ({ event, resolve }) => {
	const target = await resolve_redirect(event.url)
	if (!target) return await resolve(event)

	logger.info(`Redirecting ${event.url.pathname}${event.url.search || ""} -> ${target}`)

	return new Response(null, { status: 308, headers: { Location: target } })
}

/**
 * `handle_redirects`, reading its list again as often as `refresh_every` says. The list is the
 * server's one, so this sets it for `handle_redirects` wherever else it's used too.
 *
 * @example
 * ```ts
 * // for a site whose redirects rarely change
 * export const handle = sequence(redirects_with({ refresh_every: "2hr" }), my_hook)
 * ```
 */
export function redirects_with({ refresh_every = MAX_AGE }: RedirectsOptions = {}): Handle {
	max_age = milliseconds(refresh_every)
	return handle_redirects
}
