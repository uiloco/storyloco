/*
 * Knowing a story isn't there without asking Storyblok.
 *
 * A read for a story Storyblok has never been asked for reaches its backend, and is counted,
 * whatever cache version it carries. Most such reads are for addresses nothing links to: a
 * crawler's guesses. The space's link tree says which slugs have a published story, and read at
 * the cache version a server already holds it's one address, counted once a publish and
 * answered from Storyblok's CDN after. So a server reads it once for each version, and a slug
 * that isn't in it is answered here as Storyblok would: not found.
 *
 * It only ever says so when it's sure. With no tree for the version in hand, a tree too long
 * to read whole, a read by id or uuid, in a language, of a draft or a release, the read goes to
 * Storyblok as before.
 */

/** What Storyblok's SDK rejects with for a story that isn't there */
export const NOT_FOUND = Object.freeze({
	message: "Not Found",
	status: 404,
	response: "This record could not be found",
})

/** How long before a tree that couldn't be read is read again */
const AGAIN = 30_000

/** The most pages of links read, a thousand to a page; a space past that is always asked */
const PAGES = 5

/** A language code as either a slug or the space writes it: `pt-br`, `pt_BR` */
const language = (code: string) => code.toLowerCase().replace(/-/g, "_")

const bare = (slug: string) => slug.replace(/^\/+|\/+$/g, "").toLowerCase()

export type Known = { slugs: Set<string>; languages: Set<string> }

/** The space's languages, from what `cdn/spaces/me` answers */
export function languages_of(answer: unknown) {
	const codes = (answer as { space?: { language_codes?: unknown } } | undefined)?.space
		?.language_codes
	return new Set((Array.isArray(codes) ? codes : []).map((code) => language(String(code))))
}

/** Adds the slugs with a story from one page of `cdn/links`; false when it isn't one */
export function slugs_from(answer: unknown, slugs: Set<string>) {
	const links = (answer as { links?: unknown } | undefined)?.links
	if (!links || typeof links !== "object") return false
	for (const link of Object.values(links) as Array<Record<string, unknown>>) {
		// a folder is no story, though its start page, whose slug ends in a slash, is
		if (link?.is_folder || typeof link?.slug !== "string") continue
		slugs.add(bare(link.slug))
	}
	return true
}

/**
 * The slug a read asks for, when it's one story by its slug as published: what a link tree can
 * answer for. Nothing for a read by id or uuid, in a language, of a draft or of a release.
 */
export function asked(path: string, params: unknown) {
	const slug = /^\/*cdn\/stories\/([^?#]+)$/.exec(path)?.[1]
	if (!slug || /^\d+$/.test(slug)) return
	const given = (params ?? {}) as Record<string, unknown>
	if ((given.version ?? "published") !== "published") return
	// asked for another way, or of another place: not what the tree answers
	for (const key of ["find_by", "language", "fallback_lang", "from_release"])
		if (given[key] !== undefined && given[key] !== "") return
	return bare(slug) || undefined
}

/** Whether a slug surely has no published story, by what's known of the space */
export function nowhere(known: Known, wanted: string) {
	if (known.slugs.has(wanted)) return false
	// under a language of the space, a story is found by its slug without it
	return !known.languages.has(language(wanted.split("/")[0]!))
}

/** The slugs with a published story at a cache version, and the space's languages */
async function read(token: string, cv: number, ask: typeof fetch): Promise<Known | undefined> {
	const at = (path: string, params: Record<string, string> = {}) => {
		const url = new URL(`https://api.storyblok.com/v2/cdn/${path}`)
		url.search = new URLSearchParams({ token, cv: String(cv), ...params }).toString()
		return ask(url)
	}
	// both asked at once: the request that started this may be answered before a second would be
	const first = at("links", { version: "published", per_page: "1000", page: "1" })
	first.catch(() => {})
	const space = await at("spaces/me")
	if (!space.ok) return
	const languages = languages_of(await space.json())
	const slugs = new Set<string>()
	for (let page = 1; page <= PAGES; page++) {
		const answer = await (page === 1
			? first
			: at("links", { version: "published", per_page: "1000", page: String(page) }))
		if (!answer.ok) return
		if (!slugs_from(await answer.json(), slugs)) return
		const total = Number(answer.headers.get("total"))
		if (!(total >= 0)) return
		if (total <= page * 1000) return { slugs, languages }
	}
}

/**
 * Whether a read is for a story that surely isn't there, by the link tree at the cache version
 * the read would carry. The first read at a version starts the tree being read and is not
 * answered; nor is any read until it has been.
 */
export function absent(token: () => string | undefined, ask: typeof fetch = fetch) {
	let have: { cv: number; known: Known | undefined; at: number } | undefined
	let reading: number | undefined

	return function missing(path: string, params: unknown, cv: number | undefined): boolean {
		if (!cv) return false
		const wanted = asked(path, params)
		const other = (params as { token?: unknown } | undefined)?.token
		if (!wanted || (other !== undefined && other !== "")) return false

		// one that couldn't be read is tried again, but not on every read
		const stale = have?.cv === cv && !have.known && Date.now() - have.at > AGAIN
		if (have?.cv !== cv || stale) {
			const key = token()
			if (key && reading !== cv) {
				reading = cv
				const work = read(key, cv, ask)
					.catch(() => undefined)
					.then((known) => {
						have = { cv, known, at: Date.now() }
						if (reading === cv) reading = undefined
					})
				// it outlasts the request that started it, where a host would stop it there
				try {
					const hosts = globalThis as unknown as Record<symbol, unknown>
					const vercel = (
						hosts[Symbol.for("@vercel/request-context")] as
							| { get?: () => { waitUntil?: (work: Promise<unknown>) => void } | undefined }
							| undefined
					)?.get?.()
					// called on what it belongs to, which it's nothing without
					vercel?.waitUntil?.(work)
					;(
						hosts[Symbol.for("storyloco/defer")] as ((work: Promise<unknown>) => void) | undefined
					)?.(work)
				} catch {
					// a host that won't take it leaves it to finish by itself
				}
			}
			if (have?.cv !== cv) return false
		}
		return have.known ? nowhere(have.known, wanted) : false
	}
}
