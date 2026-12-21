import type { Handle } from "./kit.js"
import type { RequestEvent } from "@sveltejs/kit"
import { editor_version } from "./editor/version.js"
import { site_token, staging } from "./settings.js"
import { sequence } from "@sveltejs/kit/hooks"
import { cache, type CacheOptions } from "./cache.js"
import { editor, type EditorOptions } from "./editor/server.js"
import { redirects_with, type RedirectsOptions } from "./redirects/handle.js"
import {
	DEV_PUBLISHED,
	PREVIEW_COOKIE,
	PREVIEW_COOKIE_OPTIONS,
	previewed,
	type Preview,
} from "./preview.js"

export {
	handle_redirects as redirects,
	redirects_with,
	type RedirectsOptions,
} from "./redirects/handle.js"
export {
	CHANGES,
	EXPLAIN,
	MISSING,
	PURGE_PATH,
	SHARED,
	shared,
	TAG,
	cache,
	choice,
	purge,
	purged,
	remote_name,
	shareable,
	signed_by_storyblok,
	take,
	uncached,
	verdict,
	type CacheOptions,
	type ChoiceOptions,
	type PurgeOptions,
} from "./cache.js"
export { milliseconds, type Duration } from "./duration.js"
export { editor_version }

export { PREVIEW_COOKIE, type Preview } from "./preview.js"

// what the `version` hook sets, typed for every site that imports it: nothing to add to app.d.ts
declare global {
	// eslint-disable-next-line @typescript-eslint/no-namespace -- how SvelteKit's `App.Locals` is added to
	namespace App {
		interface Locals {
			version: import("./storyblok.svelte.js").Version
			preview?: Preview
		}
	}
}

/**
 * Put the Storyblok content version on `event.locals.version`: draft while developing, in a
 * Storyblok preview and whenever `editor_version` says so; published everywhere else. Goes after
 * `editor` in `sequence`.
 *
 * A preview is only one the visual editor signed: Storyblok adds `_storyblok_tk[space_id]`,
 * `[timestamp]` and `[token]` to the URL, the token a SHA-1 of `space:preview token:timestamp`
 * that's good for an hour. A bare `?_storyblok` shows the published site.
 *
 * On staging (see `staging`), anyone may look at the drafts: a bare `?_storyblok` starts the same
 * session, as it did before previews were signed, and the edit bar there switches between them.
 *
 * `?_storyblok` only reaches the document request: client-side navigations fetch
 * `__data.json`, and remote functions POST to `/_app/remote/…`, without it. So a preview is kept
 * on a cookie signed the same way, renewed on each request and ending 12 hours after the last;
 * it's also what keeps a preview opened from the editor in a tab of its own. `?_storyblok=off`
 * ends it.
 *
 * Declare it on `App.Locals` as `version: import("storyloco").Version`.
 *
 * As it is, `sequence(version, …)`, it checks a preview with the site's token. A site serving several
 * spaces sets up which: `sequence(version({ token: (event) => token_for(event) }), …)`.
 */
export function version(input: Parameters<Handle>[0]): ReturnType<Handle>
export function version(options?: VersionOptions): Handle
export function version(input?: Parameters<Handle>[0] | VersionOptions) {
	return input && "event" in input ? plain(input) : versioned(input)
}

interface VersionOptions {
	/** The preview token the space this request shows was signed with; the site's own by default */
	token?: (event: RequestEvent) => string | undefined | Promise<string | undefined>
}

/**
 * The query a preview is asked for by: the address's own, or for a remote function, the page's
 * it was asked from. SvelteKit 2 makes that `event.url`; 3 leaves a query's as the function's
 * own address, so the page's is read from the `referer`, where it's the same site's. What it
 * carries is still checked against the token, as it is on the page.
 */
function asked_from(event: RequestEvent) {
	const { searchParams } = event.url
	if (!(event as { isRemoteRequest?: boolean }).isRemoteRequest) return searchParams
	if (searchParams.has("_storyblok") || searchParams.has("_storyblok_tk[token]"))
		return searchParams
	try {
		const from = new URL(event.request.headers.get("referer") ?? "")
		if (from.origin === event.url.origin) return from.searchParams
	} catch {
		// no page to go by
	}
	return searchParams
}

const versioned =
	({ token: token_of = () => site_token() }: VersionOptions = {}): Handle =>
	async ({ event, resolve }) => {
		const query = asked_from(event)
		const kept = event.cookies.get(PREVIEW_COOKIE)
		const { preview, renewed, dropped, off } = await previewed({
			query,
			kept,
			token: () => token_of(event),
			staging: () => staging(event.url),
		})

		if (renewed) event.cookies.set(PREVIEW_COOKIE, renewed, PREVIEW_COOKIE_OPTIONS)
		else if (dropped) event.cookies.delete(PREVIEW_COOKIE, { path: "/" })
		// development shows drafts, until the edit bar's switch asks for what's live
		let dev_draft = false
		if (import.meta.env.DEV) {
			if (off) event.cookies.set(DEV_PUBLISHED, "1", { path: "/", httpOnly: true, sameSite: "lax" })
			else if (query.has("_storyblok")) event.cookies.delete(DEV_PUBLISHED, { path: "/" })
			dev_draft = !event.cookies.get(DEV_PUBLISHED)
		}
		event.locals.version = editor_version(event) ?? (dev_draft || preview ? "draft" : "published")
		// so the edit bar knows its switch is heard here: a site deciding the version itself won't follow it
		;(event.locals as { switchable?: boolean }).switchable = true
		// how a preview's drafts came: a site that keeps staging behind a password lets the visual
		// editor's signed preview through, but not anyone who asked with `?_storyblok`
		if (preview) (event.locals as { preview?: Preview }).preview = preview

		return await resolve(event)
	}

const plain = versioned()

export type StorylocoOptions = {
	/** The `editor` hook's options; false for a site nobody edits in place */
	editor?: EditorOptions | false
	/** The `cache` hook's options; false to render every request */
	cache?: CacheOptions | false
	/** The `version` hook's options */
	version?: Parameters<typeof versioned>[0]
	/**
	 * The redirects hook, for a site with the `redirects()` Vite plugin; false without. Its options
	 * say how often the list is read again from Storyblok: `{ refresh_every: "2hr" }`
	 */
	redirects?: RedirectsOptions | boolean
}

/**
 * Everything a storyloco site's server needs, in the order it needs it: redirects, in-place
 * editing, the content version, and caching. The site's own hooks go after it.
 *
 * @example
 * ```ts
 * // hooks.server.ts
 * import { storyloco } from "storyloco/hooks"
 *
 * export const handle = sequence(storyloco(), my_hook)
 * ```
 */
export function storyloco({
	editor: editing,
	cache: caching,
	version: versioning,
	redirects = true,
}: StorylocoOptions = {}) {
	const hooks = [
		redirects && redirects_with(redirects === true ? undefined : redirects),
		editing !== false && editor(editing),
		versioned(versioning),
		caching !== false && cache(caching),
	].filter((hook) => !!hook)

	return sequence(...(hooks as unknown as Parameters<typeof sequence>)) as unknown as Handle
}
