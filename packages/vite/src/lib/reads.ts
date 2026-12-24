/*
 * What a response read from Storyblok, so a publish purges the pages that show the story and
 * leaves the rest cached. Nothing here knows a framework or a host: the client reports each
 * read, the `cache` hook says which request it was for, and the purge works out which tags a
 * publish reaches.
 *
 * Every rule is the same one: a tag is given for a condition a publish has to meet to change
 * what was read, and the publish purges every tag whose condition it meets. Where no such
 * condition can be named, the response is tagged `any`, which every publish purges, as all of
 * them did before this.
 *
 *   s<id>        a story that was read, linked to or related: purged by that story's publish
 *   u<uuid>      a story linked or related to that isn't published: purged when it is
 *   f<slug>      a story asked for by slug that wasn't there: purged when one is published there
 *   w<prefix>    a list of what's under a folder: purged by a publish anywhere under it
 *   d<folder>    a folder's own children, in the link tree: purged by a publish of one of them
 *   lists        a list no folder bounds: purged by every publish
 *   any          anything that couldn't be placed: purged by every publish
 */

/** Purged by every publish: what was read couldn't be tied to stories or folders */
export const ANY = "any"
/** Purged by every publish: a list that a newly published story could join from anywhere */
export const LISTS = "lists"
/** Purged by a publish that changes a story's name or address: the whole link tree was read */
export const LINKS = "links"

/** The most tags a response carries before it's simply tagged `any`; Vercel takes 128, the site's own among them */
const MOST = 120

/** What one request read */
export type Reads = {
	tags: Set<string>
	/** Why the response is `any`, once something couldn't be placed */
	any?: string
	/** Reads begun and not yet answered */
	pending: number
	/** The stories seen, by uuid, for a list that asks for some by uuid and isn't given them all */
	ids: Map<string, number>
	/** Stories referred to by uuid that a read should have brought; whether one did is seen last */
	wanted: Set<string>
	/** The folders a list of stories was read of: a publish under one reaches the page by the folder's tag */
	under: Set<string>
	/** The folders a list of links was read of: a publish under one that changes a link does */
	linked: Set<string>
	/** Where each story seen is, by id, to drop the tags a folder's tag already covers */
	slugs: Map<number, string>
	/** `strays` as the request began */
	strays: number
}

/** Reads that no request could be found for, which a response rendered meanwhile may have made */
let strays = 0

export const reads = (): Reads => ({
	tags: new Set(),
	pending: 0,
	ids: new Map(),
	wanted: new Set(),
	under: new Set(),
	linked: new Set(),
	slugs: new Map(),
	strays,
})

let scope: (() => Reads | undefined) | undefined

/** Set by the `cache` hook: how to find what the request under way has read. Unset, nothing's noted */
export function scoped(find: typeof scope) {
	scope = find
}

/** A short, stable name for a slug or a folder. Two that share one are only ever purged together */
export function short(text: string) {
	let hash = 0x811c9dc5
	for (let i = 0; i < text.length; i++) {
		hash ^= text.charCodeAt(i)
		hash = Math.imul(hash, 0x01000193)
	}
	return (hash >>> 0).toString(36)
}

/** The folder a story or a link sits in, by full slug: a folder's start page sits in the folder */
export const folder_of = (slug: string) => slug.slice(0, Math.max(0, slug.lastIndexOf("/")))

const listed = (value: unknown) =>
	(Array.isArray(value) ? value.map(String) : typeof value === "string" ? value.split(",") : [])
		.map((item) => item.trim())
		.filter(Boolean)

type Params = Record<string, unknown>

/**
 * Called by the client as a read goes out. Returns what to call with its answer, or with the
 * error it failed with; nothing when no `cache` hook is noting reads.
 */
export function reading(path: string, params: Params = {}) {
	if (!scope) return
	const into = scope()
	if (!into) return void strays++
	into.pending++
	return (answer: unknown, failed?: unknown) => {
		into.pending--
		try {
			note(into, path.replace(/^\/+/, ""), params, answer, failed)
		} catch {
			into.any ??= "a read that couldn't be gone through"
		}
	}
}

function note(into: Reads, path: string, params: Params, answer: unknown, failed: unknown) {
	const data = Array.isArray(answer) ? answer : (answer as { data?: unknown } | undefined)?.data
	const one = /^cdn\/stories\/(.+)$/.exec(path)?.[1]

	if (failed !== undefined) {
		const missing = (failed as { status?: unknown } | null)?.status === 404
		// one that isn't there, asked for by slug: the page changes when one's published there
		if (missing && one && !/^\d+$/.test(one) && params.find_by !== "uuid")
			return void into.tags.add(`f${short(one)}`)
		return void (into.any ??= "a read that failed")
	}

	if (one) return void stories(into, data, params)

	if (path === "cdn/stories") {
		const uuids = [...listed(params.by_uuids), ...listed(params.by_uuids_ordered)]
		const ids = listed(params.by_ids)
		const slugs = listed(params.by_slugs)
		if (uuids.length || ids.length || slugs.length) {
			// a list of named stories: those it brought, and those it would if they were published
			if (slugs.some((slug) => slug.includes("*"))) return void into.tags.add(LISTS)
			stories(into, data, params)
			for (const uuid of uuids) into.wanted.add(uuid)
			for (const id of ids) if (/^\d+$/.test(id)) into.tags.add(`s${id}`)
			for (const slug of slugs) into.tags.add(`f${short(slug)}`)
			return
		}
		const under = typeof params.starts_with === "string" ? params.starts_with : ""
		if (!under.endsWith("/")) return void into.tags.add(LISTS)
		// in another language the slugs asked by and answered with may be that language's, and a
		// publish says the default one's: such a list is any publish's
		const stories_read = (data as { stories?: unknown } | undefined)?.stories
		const translated =
			(typeof params.language === "string" && params.language !== "default") ||
			(Array.isArray(stories_read) &&
				stories_read.some((story: { lang?: unknown } | null) => {
					const lang = story?.lang
					return typeof lang === "string" && lang !== "default"
				}))
		if (translated) return void into.tags.add(LISTS)
		into.tags.add(`w${short(under)}`)
		into.under.add(under)
		// what's under the folder is covered; what those stories link to elsewhere isn't
		return void stories(into, data, params)
	}

	if (path === "cdn/links") {
		const links = (data as { links?: unknown } | undefined)?.links
		const entries = (
			Array.isArray(links) ? links : links && typeof links === "object" ? Object.values(links) : []
		) as Array<{ id?: unknown; uuid?: unknown; slug?: unknown }>
		for (const { id, uuid, slug } of entries)
			if (typeof id === "number" && typeof uuid === "string") {
				into.ids.set(uuid, id)
				if (typeof slug === "string") into.slugs.set(id, slug)
			}

		const under = typeof params.starts_with === "string" ? params.starts_with : ""
		if (typeof params.language === "string" && params.language !== "default")
			return void into.tags.add(LINKS)
		// links say a story's name and where it is, not what's in it: `v`, `d` and `links` are
		// reached only by a publish that changes one of those
		if (under.endsWith("/")) {
			into.linked.add(under)
			return void into.tags.add(`v${short(under)}`)
		}
		if (params.with_parent === undefined || under) return void into.tags.add(LINKS)
		// a folder's children: named by the folder they share, which a publish's slug gives too
		const folders = new Set(
			entries.map(({ slug }) => (typeof slug === "string" ? folder_of(slug) : null))
		)
		if (!entries.length && String(params.with_parent) === "0") folders.add("")
		const [folder] = folders
		if (folders.size !== 1 || folder == null) return void into.tags.add(LINKS)
		return void into.tags.add(`d${short(folder)}`)
	}

	// changed by what purges everything, or by nothing a visitor sees
	if (/^cdn\/(datasources|datasource_entries|spaces\/me)\b/.test(path)) return
	// tags, and anything newer than this
	if (path.startsWith("cdn/")) into.tags.add(LISTS)
}

/**
 * Goes through what a read brought for every story in it: the ones asked for, and the ones
 * resolved into them as links and relations. A link or relation that should have been resolved
 * and wasn't is to a story that isn't published, and is wanted.
 */
function stories(into: Reads, data: unknown, params: Params) {
	const links = !!params.resolve_links && !["0", "false"].includes(String(params.resolve_links))
	const relations = new Set(listed(params.resolve_relations))
	const stack: Array<unknown> = [data]
	let seen = 0
	while (stack.length) {
		const value = stack.pop()
		if (!value || typeof value !== "object") continue
		// far more than any page reads; past it, give up rather than hold a request up
		if (++seen > 200_000) return void (into.any ??= "more than could be gone through")
		if (Array.isArray(value)) {
			for (const item of value) if (item && typeof item === "object") stack.push(item)
			continue
		}
		const node = value as Record<string, unknown>
		if (typeof node.id === "number" && typeof node.uuid === "string") {
			into.ids.set(node.uuid, node.id)
			const slug = node.full_slug ?? node.slug
			// with its content, the story; without, a link resolved to it: its name and address
			into.tags.add(`${node.content && typeof node.content === "object" ? "s" : "n"}${node.id}`)
			if (typeof slug === "string") into.slugs.set(node.id, slug)
			// the stories it's grouped with, another language's say, come by name and address
			// alone and with no uuid: links to them, for a page that shows where the others are
			if (Array.isArray(node.alternates))
				for (const other of node.alternates as Array<{ id?: unknown; full_slug?: unknown }>)
					if (typeof other?.id === "number") {
						into.tags.add(`n${other.id}`)
						if (typeof other.full_slug === "string") into.slugs.set(other.id, other.full_slug)
					}
		}
		if (
			links &&
			node.fieldtype === "multilink" &&
			node.linktype === "story" &&
			typeof node.id === "string" &&
			node.id &&
			!node.story
		)
			into.wanted.add(node.id)
		const component = typeof node.component === "string" ? node.component : null
		for (const key in node) {
			const child = node[key]
			if (component && relations.has(`${component}.${key}`)) {
				for (const item of Array.isArray(child) ? child : [child])
					if (typeof item === "string" && item) into.wanted.add(item)
			}
			if (child && typeof child === "object") stack.push(child)
		}
	}
}

/** What a sub-request's response tells the page that asked for it, and the page takes in */
export function told(into: Reads, header: string | null) {
	if (!header) return
	for (const tag of header.split(",")) {
		if (tag === ANY) into.any ??= "something it fetched couldn't be placed"
		else if (tag) into.tags.add(tag)
	}
}

/**
 * The tags for a response that's about to be shared, without the site's own in front. `whole`
 * is whether all of it has been rendered: a response still streaming may yet read more.
 */
export function tagged(
	read: Reads | undefined,
	whole: boolean,
	most = MOST
): { tags: Array<string>; why?: string } {
	const any = (why: string) => ({ tags: [ANY], why })
	if (!read) return any("reads weren't noted")
	if (read.any) return any(read.any)
	if (!whole) return any("still streaming")
	if (read.pending > 0) return any("a read hadn't been answered")
	if (read.strays !== strays) return any("a read no request could be found for")
	for (const uuid of read.wanted) {
		const id = read.ids.get(uuid)
		// one that isn't published has no id to go by yet; a publish says its uuid too
		read.tags.add(id === undefined ? `u${short(uuid)}` : `s${id}`)
	}
	if (!read.tags.size) return any("nothing read from Storyblok")
	// every publish reaches a list no folder bounds, so nothing else it read tells a publish more
	if (read.tags.has(LISTS)) return { tags: [LISTS] }
	// a tag another of the page's already covers is left off: a story under a folder the page
	// read a list of is reached by the folder's tag, whichever read brought it, so a menu of
	// forty pages in four folders is four tags, not forty
	const links = read.tags.has(LINKS)
	const within = (id: number, folders: Array<Set<string>>) => {
		const slug = read.slugs.get(id)
		return slug !== undefined && folders.some((set) => [...set].some((at) => slug.startsWith(at)))
	}
	for (const tag of [...read.tags]) {
		const [, kind, number] = /^([sn])(\d+)$/.exec(tag) ?? []
		const id = Number(number)
		const covered = kind
			? kind === "s"
				? within(id, [read.under])
				: links || read.tags.has(`s${id}`) || within(id, [read.under, read.linked])
			: // the whole tree's links cover a folder's
				links && /^[vd]/.test(tag)
		if (covered) read.tags.delete(tag)
	}
	if (read.tags.size > most) return any("too many stories")
	return { tags: [...read.tags] }
}

/**
 * The tags one read's answer is reached by, for keeping the answer itself where a page isn't
 * what's kept: `answer` as the SDK gives it, with what Storyblok sent under `data`, or `failed`
 * as it rejects. However many there are: nothing here sends them in a header.
 */
export function tags_of(path: string, params: Params, answer: unknown, failed?: unknown) {
	const into = reads()
	try {
		note(into, path.replace(/^\/+/, ""), params, answer, failed)
	} catch {
		return [ANY]
	}
	return tagged(into, true, Infinity).tags
}

/**
 * The tags a publish of this story reaches, without the site's own in front. `links` is whether
 * its name or address may have changed: when they're known not to have, the pages that only
 * link to it are left alone.
 */
export function published(id: number, uuid: string, full_slug: string, links = true) {
	const tags = [ANY, LISTS, `s${id}`, `u${short(uuid)}`, `f${short(full_slug)}`]
	if (links) tags.push(LINKS, `n${id}`, `d${short(folder_of(full_slug))}`)
	// the path `cdn/stories/<slug>` is read by, which leaves a start page's slash off
	const bare = full_slug.replace(/\/+$/, "")
	if (bare !== full_slug) tags.push(`f${short(bare)}`)
	for (let at = full_slug.indexOf("/"); at !== -1; at = full_slug.indexOf("/", at + 1)) {
		const folder = short(full_slug.slice(0, at + 1))
		tags.push(`w${folder}`)
		if (links) tags.push(`v${folder}`)
	}
	return tags
}
