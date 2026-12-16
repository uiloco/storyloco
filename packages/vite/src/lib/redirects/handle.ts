import type { Handle } from "../kit.js"
import { Logger } from "../shared/logger.js"
import { milliseconds, type Duration } from "../duration.js"
import { fetch_redirects, type Redirect } from "./fetch.js"
import { MAX_AGE, build_rules, kept_rules, resolve_in, type Rules } from "./rules.js"

const name = "vite-storyblok-redirects"
const logger = new Logger(name)
const warn = (message: string) => logger.warn(message)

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

let keeper: Promise<() => Promise<Rules>> | undefined

/**
 * The current rules. The first request waits for the live datasource, falling back to the list baked
 * in at build; after that, a list older than `max_age` keeps serving while a fresh one loads, and a
 * failed refresh keeps the last good list and is tried again within a minute.
 */
async function current_rules(): Promise<Rules> {
	keeper ??= (async () => {
		let config: { redirects: Array<Redirect>; datasource: string; token: string }
		try {
			// @ts-expect-error - virtual module resolved at runtime by vite plugin
			config = await import("virtual:storyblok-redirects")
		} catch (err) {
			logger.warn(`Failed to load redirects from virtual module, using no redirects: ${err}`)
			const none = build_rules([], warn)
			return async () => none
		}
		// without a token there's nothing to read again: the list baked in at build is the list
		if (!config.token) {
			const baked = build_rules(config.redirects, warn)
			return async () => baked
		}
		return kept_rules({
			load: () => fetch_redirects(config.datasource, config.token),
			baked: config.redirects,
			max_age: () => max_age,
			warn,
		})
	})()
	return (await keeper)()
}

/** The redirect a request is owed, if any, by the current rules. */
async function resolve_redirect(url: URL): Promise<string | null> {
	return resolve_in(await current_rules(), url)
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
