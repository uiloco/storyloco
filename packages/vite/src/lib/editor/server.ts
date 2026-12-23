import { redirect } from "@sveltejs/kit"
import type { Handle } from "../kit.js"
import { setting, site_token, staging } from "../settings.js"
import { editor_version } from "./version.js"
import { purge, purged_after } from "../cache.js"
import { allowed } from "./content.js"
import type { Editor } from "./ops.js"
import {
	EDIT_ON,
	PREFIX,
	UNCACHED,
	cookie,
	identify,
	own_space,
	route,
	script,
	shared_with,
	trim,
	wiring,
	type Guest,
	type Host,
} from "./routes.js"

export { allowed }
export { Editor, EditorError, input_of, normalise, video_of } from "./ops.js"
export type { Asset, EditorUser } from "./ops.js"
export type { Guest }
// the version, for a site that picks its own, without the redirects hook `storyloco/hooks` brings
export { editor_version }
/**
 * In-place editing on the site itself, for people signed in with their own Storyblok account.
 *
 * Sign-in runs through moxy, which holds each person's Storyblok tokens and hands the site an
 * opaque handle for a cookie, so a site needs no secrets and any origin a space allows (a
 * Vercel preview, localhost) can sign in. Saves go straight to Storyblok as that person, so
 * their role in the space applies.
 *
 * @example
 * ```ts
 * // hooks.server.ts
 * import { editor } from "storyloco/editor/server"
 *
 * export const handle = sequence(editor, version, ...)
 * ```
 */

// what the `editor` hook sets, typed for every site that imports it: nothing to add to app.d.ts
declare global {
	// eslint-disable-next-line @typescript-eslint/no-namespace -- how SvelteKit's `App.Locals` is added to
	namespace App {
		interface Locals {
			editor?: Editor
			guest?: Guest
		}
	}
}

/** SvelteKit 3 only redirects to another origin when told it's meant to; SvelteKit 2 ignores the option */
const leave = redirect as (
	status: 303,
	location: string | URL,
	options?: { external: true }
) => never

/** SvelteKit, as the editor's routes ask it */
const host: Host = {
	setting,
	site_token,
	redirect: (location, external) =>
		external ? leave(303, location, { external: true }) : leave(303, String(location)),
	// Storyblok's webhook, answered under the editor's own prefix so a site needs no route for it
	webhook: purge(),
	purged: purged_after,
}

/** Vite's development flag, absent outside a Vite build, like under tests */
const dev = Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV)

export interface EditorOptions {
	/** Another moxy; `STORYLOCO_MOXY` does the same without code */
	moxy?: string
	space?: string
	/** Ways in to edit mode: a path, taken only where the site has no page of its own, or a `?param` on any page */
	entry?: string | Array<string>
	/**
	 * Where the editor app's files come from: storyloco's releases, at the one moxy names, so a change
	 * to the editor reaches the site without a release of its own; another base URL, like a local
	 * build's; or `false` for this package's own copy. `STORYLOCO_EDITOR` does the same, with `local`
	 * for this package's
	 */
	app?: string | false
}

function create({
	moxy,
	space: configured,
	entry = ["/admin", "/a"],
	app: chosen,
}: EditorOptions = {}): Handle {
	const ways = [entry].flat()
	const params = ways.filter((way) => way.startsWith("?")).map((way) => way.slice(1).split("=")[0])
	const paths = ways.filter((way) => !way.startsWith("?")).map(trim)
	return async ({ event, resolve }) => {
		// the middleware's key is for the CDN: no page, link or `og:url` built from the address sees it
		event.url.searchParams.delete(UNCACHED)

		const { broker, files, app } = wiring({ moxy, app: chosen })
		const { space, name } = await identify(host, event, { broker, space: configured })

		if (event.url.pathname.startsWith(`${PREFIX}/`))
			return route(host, event, broker, configured, name, files)

		const editor = (event.locals as { editor?: Editor }).editor
		const guest = (event.locals as { guest?: Guest }).guest

		// a `?param` way in, on any page, signs in to edit that page
		const param = params.find((name) => event.url.searchParams.has(name))
		if (param && event.request.method === "GET") {
			const back = new URL(event.url)
			back.searchParams.delete(param)
			const path = back.pathname + back.search
			event.cookies.set(EDIT_ON, "1", { ...cookie, maxAge: 600 })
			if (editor) redirect(303, path)
			redirect(303, `${PREFIX}/signin?return=${encodeURIComponent(path)}`)
		}
		// edit mode on as the page lands, once, after a sign-in that asked for it
		const edit =
			!!editor &&
			event.request.method === "GET" &&
			!!event.request.headers.get("accept")?.includes("text/html") &&
			!!event.cookies.get(EDIT_ON)
		if (edit) event.cookies.delete(EDIT_ON, { path: "/" })
		const response = await resolve(event, {
			// after `resolve`, so a later hook has set the version: previews get the bar too, signed in or not
			transformPageChunk: async ({ html }) => {
				const { version, switchable } = event.locals as { version?: string; switchable?: boolean }
				const draft = version === "draft"
				// staging gets it too, published or not, so a visitor can switch between the two, where the
				// site's version is storyloco's `version` hook, which follows the switch; development is
				// staging wherever it's served
				const staged = !editor && !!switchable && (dev || (await staging(event.url)))
				// development, where the badge is always there to sign in from
				if (!editor && !draft && !staged && !dev) return html
				// the site's client may only have been made while this request rendered
				const known = space ?? (await own_space(host, configured).catch(() => null))
				return html.replace(
					"</head>",
					`${script({ user: editor?.user ?? null, space: known, draft, staging: staged, guest: shared_with(guest), edit, app })}</head>`
				)
			},
		})
		// a path way in, where the site has no page of its own, is the home page in edit mode, signed in first
		if (
			response.status === 404 &&
			event.request.method === "GET" &&
			paths.includes(trim(event.url.pathname))
		)
			return new Response(null, {
				status: 303,
				headers: {
					location: editor ? "/" : `${PREFIX}/signin?return=%2F`,
					"set-cookie": event.cookies.serialize(EDIT_ON, "1", { ...cookie, maxAge: 600 }),
					"cache-control": "no-store",
				},
			})
		// an editor's or guest's page is theirs, drafts and all: kept out of caches, whatever key
		// the site's middleware moved them onto, and out of search engines
		if (guest || editor)
			try {
				response.headers.set("cache-control", "private, no-store")
				response.headers.set("x-robots-tag", "noindex, nofollow")
			} catch {
				// a response passed through from elsewhere has headers of its own
			}
		return response
	}
}

const plain = create()

/** The hook as it is, `sequence(editor, …)`, or set up, `sequence(editor({ entry: "/cms" }), …)` */
export function editor(input: Parameters<Handle>[0]): ReturnType<Handle>
export function editor(options?: EditorOptions): Handle
export function editor(input?: Parameters<Handle>[0] | EditorOptions) {
	return input && "event" in input ? plain(input) : create(input)
}
