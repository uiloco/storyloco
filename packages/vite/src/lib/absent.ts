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

/** The most pages of links read, a thousand to a page; a space past that is always asked */
const PAGES = 5

/** A language code as either a slug or the space writes it: `pt-br`, `pt_BR` */
const language = (code: string) => code.toLowerCase().replace(/-/g, "_")

const bare = (slug: string) => slug.replace(/^\/+|\/+$/g, "").toLowerCase()

type Known = { slugs: Set<string>; languages: Set<string> }

/** The slugs with a published story at a cache version, and the space's languages */
async function read(token: string, cv: number, ask: typeof fetch): Promise<Known | undefined> {
	const at = (path: string, params: Record<string, string> = {}) => {
		const url = new URL(`https://api.storyblok.com/v2/cdn/${path}`)
		url.search = new URLSearchParams({ token, cv: String(cv), ...params }).toString()
		return ask(url)
	}
	const space = await at("spaces/me")
	if (!space.ok) return
	const codes = ((await space.json()) as { space?: { language_codes?: unknown } }).space
		?.language_codes
	const languages = new Set(
		(Array.isArray(codes) ? codes : []).map((code) => language(String(code)))
	)
	const slugs = new Set<string>()
	for (let page = 1; page <= PAGES; page++) {
		const answer = await at("links", {
			version: "published",
			per_page: "1000",
			page: String(page),
		})
		if (!answer.ok) return
		const links = ((await answer.json()) as { links?: Record<string, unknown> }).links
		if (!links || typeof links !== "object") return
		for (const link of Object.values(links) as Array<Record<string, unknown>>) {
			// a folder is no story, though its start page, whose slug ends in a slash, is
			if (link?.is_folder || typeof link?.slug !== "string") continue
			slugs.add(bare(link.slug))
		}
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
	let have: { cv: number; known: Known | undefined } | undefined
	let reading: number | undefined

	return function missing(path: string, params: unknown, cv: number | undefined): boolean {
		if (!cv) return false
		const slug = /^\/*cdn\/stories\/([^?#]+)$/.exec(path)?.[1]
		if (!slug || /^\d+$/.test(slug)) return false
		const given = (params ?? {}) as Record<string, unknown>
		if ((given.version ?? "published") !== "published") return false
		// asked for another way, or of another place: not what the tree answers
		for (const key of ["find_by", "language", "fallback_lang", "from_release", "token"])
			if (given[key] !== undefined && given[key] !== "") return false

		if (have?.cv !== cv) {
			const key = token()
			if (key && reading !== cv) {
				reading = cv
				read(key, cv, ask)
					.catch(() => undefined)
					.then((known) => {
						// kept even when it couldn't be read, so it isn't tried on every read
						have = { cv, known }
						if (reading === cv) reading = undefined
					})
			}
			return false
		}
		const known = have.known
		if (!known) return false
		const wanted = bare(slug)
		if (!wanted || known.slugs.has(wanted)) return false
		// under a language of the space, a story is found by its slug without it
		if (known.languages.has(language(wanted.split("/")[0]!))) return false
		return true
	}
}
