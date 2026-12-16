import { match, compile } from "path-to-regexp"
import type { Redirect } from "./fetch.js"

/*
 * A datasource's redirects as rules, and the one a request matches: whatever the site is built
 * in. SvelteKit's hook (`handle.ts`) and Next's proxy both ask here
 */

/** Told of a redirect that can't be used, or one that replaces another */
type Warn = (message: string) => void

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

export type Rules = {
	/** Exact redirect lookups, keyed by match_key, or by host_key for a key limited to a host. */
	exact: Map<string, string>
	/** Precompiled wildcard rules. */
	wildcards: Array<{
		host: string
		matcher: ReturnType<typeof match>
		builder: ReturnType<typeof compile>
	}>
}

export function build_rules(redirects: Array<Redirect>, warn: Warn = console.warn): Rules {
	const rules: Rules = { exact: new Map(), wildcards: [] }
	for (const [key, value] of redirects) {
		const [host, path] = split_key(key)
		if (host.includes("*")) {
			warn(`Skipping redirect ${key} -> ${value}: a host can't have a wildcard`)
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
				warn(`Skipping redirect ${key} -> ${value}: ${err}`)
			}
		} else {
			const exact_key = host ? host_key(host, match_key(path)) : match_key(path)
			const existing = rules.exact.get(exact_key)
			if (existing !== undefined && existing !== value)
				warn(
					`${key} -> ${value} replaces ${existing}: keys match with or without a trailing slash, and a host with or without www.`
				)
			rules.exact.set(exact_key, value)
		}
	}
	// A rule for this host is tried before one for any host
	rules.wildcards.sort((a, b) => Number(!a.host) - Number(!b.host))
	return rules
}

/**
 * The redirect a request matches in the rules, if any: a path (`/…`), or a URL for one that
 * leaves the site. A redirect to the page it's on is none.
 */
export function resolve_in({ exact, wildcards }: Rules, url: URL): string | null {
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

/** How long a fetched list is used before it's refreshed in the background, unless a site says. */
export const MAX_AGE = 60_000

export type Keeping = {
	/** Reads the list afresh */
	load: () => Promise<Array<Redirect>>
	/** The list to start from when the first read fails: one baked in at build, say */
	baked?: Array<Redirect>
	/** How long a list is used before it's read again, in milliseconds, asked each time */
	max_age?: () => number
	warn?: Warn
}

/**
 * Rules kept fresh from wherever `load` reads them. The first request waits for the list, falling
 * back to `baked`; after that, a list older than `max_age` keeps serving while a fresh one loads,
 * and a failed read keeps the last good list and is tried again within a minute. One read runs at
 * a time.
 */
export function kept_rules({
	load,
	baked = [],
	max_age = () => MAX_AGE,
	warn = console.warn,
}: Keeping) {
	let rules: Promise<Rules> | undefined
	let loaded_at = 0
	/** The last read failed: it's tried again within a minute, however long `max_age` is. */
	let failed = false
	/** A read is under way, so another isn't started beside it. */
	let loading = false
	const failure = (err: unknown) => {
		failed = true
		warn(`Couldn't refresh redirects, keeping the current ones: ${err}`)
		return undefined
	}
	return function current(): Promise<Rules> {
		if (!rules) {
			loaded_at = Date.now()
			loading = true
			rules = load()
				.catch(failure)
				.finally(() => (loading = false))
				.then((redirects) => build_rules(redirects ?? baked, warn))
			return rules
		}
		// a day's wait is for a list that was read: one Storyblok didn't answer for isn't kept that long
		const age = failed ? Math.min(max_age(), MAX_AGE) : max_age()
		if (!loading && Date.now() - loaded_at > age) {
			loaded_at = Date.now()
			loading = true
			load()
				.then((redirects) => {
					rules = Promise.resolve(build_rules(redirects, warn))
					failed = false
				})
				.catch(failure)
				.finally(() => (loading = false))
		}
		return rules
	}
}
