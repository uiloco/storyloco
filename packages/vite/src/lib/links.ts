import { short } from "./reads.js"

/*
 * What a site remembers of its link tree, so a publish that changes neither a story's name nor
 * where it is can leave alone the pages that only link to it: every page, for a story in the
 * menu. One value, and nothing a visitor's request reads or writes: only a publish does.
 *
 * It's safe to lose. With nothing remembered a publish purges as if the link had changed. What
 * it mustn't do is outlive a change it didn't see, so it's cleared, everywhere it's kept,
 * whenever a link is found changed and whenever everything is purged.
 */

/** Where the remembered link tree is kept */
export type Kept = {
	get: () => Promise<unknown>
	set: (value: unknown) => Promise<unknown>
	/** Forgets it everywhere: in every region, where it's kept by region */
	clear: () => Promise<unknown>
}

/** Every link by story id, as a short name for all it says: name, slugs, place, position */
export type Links = Record<string, string>

/** What's remembered: the tree, and when it was read */
type Remembered = { at: number; links: Links }

/**
 * How long a tree just remembered goes untrusted. It was read as one story's publish was
 * handled, and may already hold what another's changed, whose own publish is still on its way:
 * that one must find its link changed, not as remembered.
 */
const SETTLING = 60_000

/** The most pages of links read, a thousand to a page; a space past that isn't remembered */
const PAGES = 5

const stable = (value: unknown): unknown =>
	Array.isArray(value)
		? value.map(stable)
		: value && typeof value === "object"
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((key) => [key, stable((value as Record<string, unknown>)[key])])
				)
			: value

/**
 * The space's published link tree as it is now, asked of Storyblok past its cache. Nothing when
 * it can't be read whole, which is taken as every link having changed.
 */
export async function tree(
	token: string | undefined,
	ask: typeof fetch = fetch
): Promise<Links | undefined> {
	if (!token) return
	const links: Links = {}
	// a version no cache holds, which Storyblok answers with the newest
	const cv = Date.now()
	for (let page = 1; page <= PAGES; page++) {
		const url = new URL("https://api.storyblok.com/v2/cdn/links")
		url.search = new URLSearchParams({
			token,
			version: "published",
			per_page: "1000",
			page: String(page),
			cv: String(cv),
		}).toString()
		const answer = await ask(url)
		if (!answer.ok) return
		const entries = Object.values(
			((await answer.json()) as { links?: Record<string, unknown> }).links ?? {}
		) as Array<{ id?: unknown }>
		for (const entry of entries)
			if (typeof entry?.id === "number") links[entry.id] = short(JSON.stringify(stable(entry)))
		const total = Number(answer.headers.get("total"))
		if (!(total > page * 1000)) return links
	}
}

/**
 * Whether the story's link is as it was when the tree was last remembered. Only then is a
 * publish kept from the pages that link to it; anything unknown, unreadable or new says changed.
 * Remembers the tree as it is now when it isn't already.
 */
export async function unchanged(
	id: number,
	kept: Kept,
	read: () => Promise<Links | undefined>,
	now = Date.now()
) {
	const fresh = await read().catch(() => undefined)
	if (!fresh) {
		await kept.clear().catch(() => {})
		return false
	}
	const before = (await kept.get().catch(() => undefined)) as Partial<Remembered> | undefined
	const known =
		!!before && typeof before.at === "number" && !!before.links && typeof before.links === "object"
	const settled = known && now - before.at! >= SETTLING
	const was = settled ? before.links![id] : undefined
	if (typeof was === "string" && was === fresh[id]) return true
	// one still settling is left as it is, so a run of publishes doesn't keep it from settling
	if (known && !settled && before.links![id] === fresh[id]) return false
	try {
		// elsewhere it may still say what this publish just changed
		if (known) await kept.clear()
		await kept.set({ at: now, links: fresh } satisfies Remembered)
	} catch (e) {
		console.error("storyloco: the link tree couldn't be remembered", e)
	}
	return false
}
