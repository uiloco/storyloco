import type { Handle } from "../kit.js"
import { Logger } from "../shared/logger.js"
import { fetch_redirects, type Redirect } from "./fetch.js"
import { build_rules as build, resolve_in, type Rules } from "./rules.js"

const name = "vite-storyblok-redirects"
const logger = new Logger(name)
const build_rules = (redirects: Array<Redirect>) =>
	build(redirects, (message) => logger.warn(message))

/** How long a fetched list is used before it's refreshed in the background. */
const MAX_AGE = 60_000

let rules: Promise<Rules> | undefined
let refresh: (() => Promise<Array<Redirect>>) | undefined
let fetched_at = 0

/**
 * The current rules. The first request waits for the live datasource, falling back to the list baked
 * in at build; after that, a list older than MAX_AGE keeps serving while a fresh one loads, and a
 * failed refresh keeps the last good list.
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
		return build_rules((await refresh?.().catch(warn)) ?? config.redirects)
	})()

	if (refresh && Date.now() - fetched_at > MAX_AGE) {
		fetched_at = Date.now()
		refresh()
			.then((redirects) => (rules = Promise.resolve(build_rules(redirects))))
			.catch(warn)
	}
	return rules
}

function warn(err: unknown): undefined {
	logger.warn(`Couldn't refresh redirects, keeping the current ones: ${err}`)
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
