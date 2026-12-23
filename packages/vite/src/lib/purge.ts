import { RECHECK } from "./core.js"
import { tree, unchanged, type Kept } from "./links.js"
import { published } from "./reads.js"
import { MOXY, env, env_token } from "./site.js"

/*
 * Purging what a site shares when its content changes: after a publish made through storyloco,
 * and for Storyblok's webhook. Nothing here knows a framework: SvelteKit's `cache` hook and
 * Next's handlers both say how their own cache is invalidated, and purge through here
 */

/** The cache tag everything a site shares carries, which a purge invalidates */
export const TAG = "storyloco"

/** Where a Storyblok webhook posts to purge the cache */
export const PURGE_PATH = "/__storyloco/purge"

/** How the site purges, as it was set up; false when it said not to */
let site_purge: PurgeOptions | false = {}

/** Set by the site's own cache as it's set up: how it purges, or false for never */
export function purges_with(how: PurgeOptions | false) {
	site_purge = how
}

/** What Storyblok says happened, in a webhook's `action`, that changes what visitors see */
export const CHANGES = [
	// stories
	"published",
	"unpublished",
	"deleted",
	"moved",
	// datasources, where redirects and options live
	"entries_updated",
	"entries_deleted",
	// an asset swapped under the same address
	"replaced",
	// releases and pipelines, which publish many stories at once
	"merged",
	"deployed",
] as const

export type PurgeOptions = {
	/**
	 * Marks everything carrying these tags stale at the CDN. Vercel's own by default, or a
	 * Cloudflare Worker's behind the `cached` adapter, with nothing to install; for another CDN,
	 * a function that does the same
	 */
	invalidate?: (tags: Array<string>) => unknown
	/**
	 * The webhook's secret. Storyblok signs each request with it on plans that have webhook
	 * secrets; on the others it goes in the webhook's address, as `?key=<secret>`.
	 * `STORYBLOK_WEBHOOK_SECRET` by default. Without one anyone can ask for a purge, which costs
	 * a re-render of each page, no more than asking for pages with made-up queries does
	 */
	secret?: string
	/** The tags to invalidate; the one the `cache` hook sets by default */
	tags?: Array<string>
	/**
	 * Set by the `cache` hook when it tags each response with the stories it read (`stories`):
	 * a publish then purges the tags that story reaches, under the first of `tags`, and leaves
	 * the rest. Everything else Storyblok reports still purges the lot
	 */
	stories?: boolean
	/**
	 * Where the link tree is remembered between publishes, so one that changes neither a story's
	 * name nor where it is leaves alone the pages that only link to it. Vercel's Runtime Cache
	 * by default, with nothing to set up; elsewhere a `get`, `set` and `clear` over one value,
	 * a KV key say. `false` for never, and without one a publish purges those pages too
	 */
	remember?: Kept | false
	/** Set by the `cache` hook: the token the link tree is read with; the environment's otherwise */
	token?: () => Promise<string | undefined>
	/** The webhook actions that purge; `CHANGES` by default */
	actions?: ReadonlyArray<string>
	/**
	 * How long to wait first, in milliseconds. A warm server reads at the cache version it last
	 * saw for up to `RECHECK`, so a page rendered the instant a publish lands could be the old
	 * one, cached anew. A second past that by default
	 */
	settle?: number
	/**
	 * Runs the wait and the purge after the response, so Storyblok is answered at once. Vercel's
	 * `waitUntil` by default; elsewhere the request is held until the purge is done
	 */
	defer?: (work: Promise<unknown>) => void
}

/** What Vercel gives a function for the request it's handling, which `@vercel/functions` wraps */
type Vercel = {
	purge?: { invalidateByTag: (tags: string | Array<string>) => Promise<unknown> }
	cache?: {
		get: (key: string) => Promise<unknown>
		set: (
			key: string,
			value: unknown,
			options?: { name?: string; tags?: Array<string>; ttl?: number }
		) => Promise<unknown>
		delete: (key: string) => Promise<unknown>
		expireTag: (tag: string | Array<string>) => Promise<unknown>
	}
	waitUntil?: (work: Promise<unknown>) => void
}
const vercel = () =>
	(globalThis as unknown as Record<symbol, { get?: () => Vercel | undefined } | undefined>)[
		Symbol.for("@vercel/request-context")
	]?.get?.()

/**
 * A host's own way to purge, left here by what runs the site on it: `cloudflare.ts` does for a
 * Worker's cache. Read when a site names none and the request isn't on Vercel.
 */
const host = () =>
	(globalThis as unknown as Record<symbol, PurgeOptions["invalidate"]>)[
		Symbol.for("storyloco/purge")
	]

/**
 * Where the link tree is remembered: the site's own, or Vercel's Runtime Cache. That's kept by
 * region and not for certain, which suits: it's tagged, and expiring the tag forgets it in
 * every region. Taken while the request is being handled, as Vercel's are that request's.
 */
function remembered(tag: string): Kept | undefined {
	if (site_purge === false || site_purge.remember === false) return
	if (site_purge.remember) return site_purge.remember
	const cache = vercel()?.cache
	if (!cache) return
	const key = `storyloco/links/${tag}`
	const kept = `${tag}-kept`
	return {
		get: () => cache.get(key),
		// a month, so one nothing has cleared is read afresh now and then
		set: (value) => cache.set(key, value, { name: key, tags: [kept], ttl: 30 * 24 * 60 * 60 }),
		clear: async () => {
			await cache.expireTag(kept)
			await cache.delete(key)
		},
	}
}

/**
 * The purge for an event, with the tags a publish reaches worked out first where responses
 * carry the stories they read: the link tree is read, to tell whether the story's link changed.
 * Everything else forgets the tree and purges the lot. What Vercel gives the request is taken
 * before any of that, while it's still the request's.
 */
function purged_for(
	event: Webhook,
	how: Pick<PurgeOptions, "invalidate" | "tags" | "settle" | "defer">,
	stories: boolean | undefined
) {
	if (site_purge === false) return Promise.resolve(false)
	const tag = how.tags?.[0] ?? site_purge.tags?.[0] ?? TAG
	const kept = stories ? remembered(tag) : undefined
	const id = Number(event.story_id)
	// everything, which forgets the tree as it goes
	if (!stories || !reached(event, tag)) return purged(how)
	if (!kept) return purged({ ...how, tags: reached(event, tag) })
	const context = vercel()
	const invalidate =
		how.invalidate ??
		site_purge.invalidate ??
		context?.purge?.invalidateByTag.bind(context.purge) ??
		host()
	const token = site_purge.token ?? (async () => env_token())
	const work = (async () => {
		const same = await unchanged(id, kept, async () => tree(await token()))
		// deferred by this, as a whole, below: the purge within it isn't to defer itself
		return purged({ ...how, invalidate, defer: () => {}, tags: reached(event, tag, !same) })
	})()
	const later = how.defer ?? site_purge.defer ?? context?.waitUntil?.bind(context) ?? held()
	later?.(work.catch((e) => console.error("storyloco: purge failed", e)))
	return work
}

/**
 * A host's own way to keep work going once the request is answered, left here as `host` is:
 * a Worker's `waitUntil`, without which a purge begun as a response is sent is dropped.
 */
const held = () =>
	(globalThis as unknown as Record<symbol, PurgeOptions["defer"]>)[Symbol.for("storyloco/defer")]

/** The most tags one call to invalidate is given */
const MOST = 16

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))

/** The purge that's waiting, which a later one joins, pushing it back, rather than repeating */
let waiting: { due: number; latest: number; tags: Set<string>; done: Promise<void> } | undefined

/**
 * Purge what the `cache` hook shared, once warm servers have had time to see the change. Called
 * for a publish made through storyloco, and by the webhook; a site calls it after changing
 * anything else visitors see. Resolves to whether there was a way to purge here.
 */
export function purged(
	how: Pick<PurgeOptions, "invalidate" | "tags" | "settle" | "defer"> = {}
): Promise<boolean> {
	if (site_purge === false) return Promise.resolve(false)
	const { invalidate, tags = [TAG], settle = RECHECK + 1000, defer } = { ...site_purge, ...how }
	// taken now: Vercel's are the current request's, gone once it's answered
	const context = vercel()
	const run = invalidate ?? context?.purge?.invalidateByTag.bind(context.purge) ?? host()
	if (!run) return Promise.resolve(false)
	// everything purged, the pages that link to a story among it: the tree's remembered afresh
	const whole = site_purge.tags?.[0] ?? TAG
	// part of the work below, so whatever holds the request for the purge holds it for this too
	const forgotten =
		site_purge.stories && tags.includes(whole)
			? remembered(whole)
					?.clear()
					.catch((e) => console.error("storyloco: forgetting the links failed", e))
			: undefined

	const due = Date.now() + settle
	let entry = waiting
	// joined only while that doesn't hold it long past its start: a run of publishes, a release
	// say, would otherwise push one purge back until the request that owns it had ended
	if (entry && due > entry.latest) entry = undefined
	if (entry) {
		entry.due = Math.max(entry.due, due)
		for (const tag of tags) entry.tags.add(tag)
	} else {
		const mine =
			(entry =
			waiting =
				{
					due,
					latest: due + 3 * settle,
					tags: new Set(tags),
					done: Promise.resolve(),
				})
		mine.done = (async () => {
			try {
				// at least a turn, so `mine` is in place before anything joins or follows it
				do await sleep(Math.max(0, mine.due - Date.now()))
				while (Date.now() < mine.due)
			} finally {
				// whatever comes next starts a wait of its own
				if (waiting === mine) waiting = undefined
			}
			// a few at a time: Vercel takes 16 a call
			const tags = [...mine.tags]
			for (let at = 0; at < tags.length; at += MOST) await run(tags.slice(at, at + MOST))
		})()
	}
	const work = Promise.all([entry.done, forgotten]).then(() => true)
	const later = defer ?? context?.waitUntil?.bind(context) ?? held()
	later?.(work.catch((e) => console.error("storyloco: purge failed", e)))
	return work
}

/**
 * The purge for a publish made through storyloco's editor, which knows the story: where responses
 * carry the stories they read, only what that story reaches, as Storyblok's webhook would.
 * Without the story said in full, everything.
 */
export function purged_after(story?: { id?: unknown; uuid?: unknown; full_slug?: unknown }) {
	if (site_purge === false) return Promise.resolve(false)
	return purged_for(
		story
			? {
					action: "published",
					story_id: story.id,
					story_uuid: story.uuid,
					full_slug: story.full_slug,
				}
			: {},
		{},
		site_purge.stories
	)
}

const hex = (bytes: ArrayBuffer) =>
	Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("")

/** Whether `signature` is Storyblok's for `body`: the hex HMAC-SHA1 of the raw body under the secret */
export async function signed_by_storyblok(body: string, signature: string | null, secret: string) {
	if (!signature) return false
	const encode = new TextEncoder()
	const key = await crypto.subtle.importKey(
		"raw",
		encode.encode(secret),
		{ name: "HMAC", hash: "SHA-1" },
		false,
		["sign"]
	)
	const expected = hex(await crypto.subtle.sign("HMAC", key, encode.encode(body)))
	return same(signature.trim().toLowerCase(), expected)
}

/** Every character compared, so the time taken says nothing about where they differ */
function same(given: string, expected: string) {
	if (given.length !== expected.length) return false
	let differs = 0
	for (let i = 0; i < expected.length; i++) differs |= expected.charCodeAt(i) ^ given.charCodeAt(i)
	return differs === 0
}

export type Webhook = {
	action?: unknown
	space_id?: unknown
	story_id?: unknown
	story_uuid?: unknown
	full_slug?: unknown
	asset_id?: unknown
}

/**
 * The tags a webhook's event purges where responses carry the stories they read: for a publish
 * that says which story (its id and uuid) and where it lives, the ones that story reaches. Nothing for anything
 * else, which purges the lot: a story moved, unpublished or deleted can break a link anywhere,
 * and a release or a datasource changes more than one story.
 */
export function reached(event: Webhook, tag: string, links = true) {
	const id = Number(event.story_id)
	if (event.action !== "published" || !Number.isSafeInteger(id) || id <= 0) return
	const { story_uuid: uuid, full_slug } = event
	if (typeof full_slug !== "string" || !full_slug || typeof uuid !== "string" || !uuid) return
	return published(id, uuid, full_slug, links).map((part) => `${tag}-${part}`)
}

/**
 * What moxy's own webhooks would have heard, so a space needs only the one: a publish, for the
 * Redirects tool to remember where the story lives, and an upload, to turn a sideways photo.
 * Never throws: neither should cost the purge.
 */
async function passed_on(event: Webhook, body: string, key: string) {
	// an upload goes to moxy as it came, where a photo tagged sideways is replaced by one turned
	const path =
		event?.action === "published" && event.story_id
			? "/apps/redirects/webhook"
			: event?.action === "created" && event.asset_id
				? "/apps/redirects/asset"
				: null
	if (!path) return
	try {
		const told = await fetch(
			`${env("STORYLOCO_MOXY") ?? MOXY}${path}?key=${encodeURIComponent(key)}`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body,
			}
		)
		if (!told.ok) console.error(`storyloco: moxy didn't take the ${event.action}: ${told.status}`)
	} catch (e) {
		console.error("storyloco: passing the webhook on failed", e)
	}
}

/**
 * The endpoint a Storyblok webhook posts to, purging what the site shared, so a publish shows in
 * seconds however long a cache is told to keep pages. `setting` reads the site's settings, as its
 * framework keeps them, for the webhook's secret.
 *
 * Storyblok doesn't retry a webhook. Where the purge is held for, one that fails answers 500
 * for Storyblok's log to show; deferred, as on Vercel, it has answered 202 by then, and the
 * failure is in the site's own log.
 */
export const purge_with = (setting: (name: string) => Promise<string | undefined>) =>
	function purge(given: PurgeOptions = {}) {
		const reply = (body: Record<string, unknown>, status = 200) =>
			// Storyblok asks for JSON back
			new Response(JSON.stringify(body), {
				status,
				headers: { "content-type": "application/json", "cache-control": "no-store" },
			})

		return async ({ request }: { request: Request }) => {
			if (site_purge === false) return reply({ purged: false, message: "Purging is off" }, 404)
			const {
				secret,
				actions = CHANGES,
				stories,
				remember: _remember,
				token: _token,
				...how
			} = { ...site_purge, ...given }
			const body = await request.text()
			const key = secret ?? (await setting("STORYBLOK_WEBHOOK_SECRET").catch(() => undefined))
			if (
				key &&
				!same(new URL(request.url).searchParams.get("key") ?? "", key) &&
				!(await signed_by_storyblok(body, request.headers.get("webhook-signature"), key))
			)
				return reply({ message: "Neither the signature nor the key matches" }, 401)

			let event: Webhook
			try {
				event = JSON.parse(body) as Webhook
			} catch {
				return reply({ message: "Not a Storyblok webhook" }, 400)
			}
			const action = event?.action
			const context = vercel()
			const deferred = how.defer ?? context?.waitUntil?.bind(context)

			// the one webhook does moxy's jobs too, when its address carries the space's moxy key
			const moxy_key = new URL(request.url).searchParams.get("moxy")
			const passing = moxy_key && passed_on(event, body, moxy_key)
			if (passing && deferred) deferred(passing)
			else if (passing) await passing

			if (typeof action !== "string" || !actions.includes(action))
				return reply({ purged: false, action: action ?? null })

			const work = purged_for(event, how, stories)
			if (deferred) {
				// already handed to `defer`; a host with no way to purge is said so now
				const able = !!(how.invalidate ?? vercel()?.purge ?? host())
				return able
					? reply({ purged: "soon", action }, 202)
					: reply({ purged: false, action, message: "No way to purge here" }, 501)
			}
			try {
				if (!(await work))
					return reply({ purged: false, action, message: "No way to purge here" }, 501)
			} catch (e) {
				console.error("storyloco: purge failed", e)
				return reply({ purged: false, action, message: "The purge failed" }, 500)
			}
			return reply({ purged: true, action })
		}
	}
