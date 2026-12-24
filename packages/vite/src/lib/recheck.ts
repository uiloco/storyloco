import { RECHECK } from "./core.js"

/*
 * Reading at Storyblok's cache version without paying for every read that learns it.
 *
 * A read that carries the space's cache version (`cv`) is answered from Storyblok's CDN. One
 * that carries none is redirected to the current version by Storyblok's backend, and that
 * redirect counts toward the space's API requests. The SDK pins every read to the first version
 * it saw, so a warm server would never see a publish; it has to forget the version now and then
 * to learn the current one. Forgetting it for every read at once made each read of a render a
 * counted one, since a render's reads go out together. Here one read goes out without it, and
 * the rest wait for what it learns.
 *
 * That one read is still counted, and on a quiet site nearly every render comes after the
 * version was forgotten. So where servers have somewhere to share it, they do: the version is
 * looked up there in place of being forgotten, the webhook puts the new one there when a
 * publish lands, and only a server that finds nothing there asks Storyblok.
 */

/** What of the SDK's client this needs */
export type Versioned = {
	clearCacheVersion: () => void
	cacheVersion: () => number | undefined
	setCacheVersion?: (cv: number) => void
	/**
	 * Asks Storyblok what the version is now, with a read that has nothing else to do. Without
	 * it the version is learned from whichever of a page's reads goes first, and not every read
	 * can teach it: the link tree's answer doesn't say, nor does a story that isn't there.
	 */
	learn?: () => Promise<number | undefined>
}

/** What the SDK's client has of that, beside a way to read */
type Reading = Omit<Versioned, "learn"> & {
	get: (path: string, params?: Record<string, unknown>) => Promise<unknown>
}

/**
 * The SDK's client, able to learn the version by itself: with a read of one datasource entry,
 * which is small, says the version whatever the space holds, and sent without one is answered
 * with the newest.
 */
export function learning<T extends Reading>(api: T): T & Versioned {
	const versioned = api as T & Versioned
	versioned.learn ??= async () => {
		// a parameter of its own, so no cache between here and Storyblok has an answer for it
		const answer = await api.get("cdn/datasource_entries", { per_page: 1, at: Date.now() })
		const cv = Number((answer as { data?: { cv?: unknown } } | undefined)?.data?.cv)
		return cv > 0 ? cv : undefined
	}
	return versioned
}

/** Where servers share the version: what it says is current, and somewhere to say what was learned */
export type Shared = {
	get: () => Promise<number | undefined>
	set: (cv: number) => Promise<unknown>
}

let shared: (() => Shared | undefined) | undefined

/**
 * Set by the `cache` hook: how to find where the version is shared, for the request under way.
 * Unset, or with nowhere found, the version is forgotten every `RECHECK` and learned again.
 */
export function versioned_by(find: typeof shared) {
	shared = find
}

/** How many reads in a row may go out alone to learn the version, before the rest stop waiting */
const LEADS = 3

/** How long a read waits on the one learning the version, so a read that hangs holds nothing up */
const HOLD = 3_000

/**
 * A client's reads, taken through here: `read` is run at once when the version is known and
 * fresh. Every `RECHECK` the version is forgotten, the first read after goes out alone to learn
 * the current one, and those that arrive meanwhile wait for it, then read at that version. A
 * read that fails teaches nothing, a story that isn't there say, so the next one leads in its
 * place, a few times over; after that the rest go out as they are.
 */
export function rechecked(now: () => number = () => Date.now()) {
	let checked = -Infinity
	let leads = 0
	let leading: Promise<void> | undefined
	/** Where to say what the next read to learn the version learns */
	let telling: Shared | undefined

	/** Waits on a read that's learning the version; false when it hung, and is waited on no more */
	async function waited(current: Promise<void>) {
		let timer: ReturnType<typeof setTimeout> | undefined
		const learned = await Promise.race([
			current.then(() => true),
			new Promise<boolean>((done) => (timer = setTimeout(() => done(false), HOLD))),
		])
		clearTimeout(timer)
		// a read that hangs is no longer waited on by those that come after either
		if (!learned && leading === current) leading = undefined
		return learned
	}

	/** The version as servers share it, taken up; forgotten when there's none, for a read to learn */
	async function looked(api: Versioned, where: Shared) {
		let timer: ReturnType<typeof setTimeout> | undefined
		const current = await Promise.race([
			where.get().catch(() => undefined),
			new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), HOLD))),
		])
		clearTimeout(timer)
		if (typeof current === "number" && current > 0) {
			// never back: this server may have learned of a publish before it was shared
			if (current > (api.cacheVersion() ?? 0)) api.setCacheVersion!(current)
		} else {
			api.clearCacheVersion()
			telling = where
		}
	}

	return async function read<T>(api: Versioned, run: () => Promise<T>): Promise<T> {
		while (leading) if (!(await waited(leading))) return run()

		if (now() - checked > RECHECK) {
			checked = now()
			leads = 0
			const where = api.setCacheVersion && shared?.()
			if (!where) api.clearCacheVersion()
			else {
				// reads that arrive meanwhile wait on the lookup, as they would on a read
				const mine: Promise<void> = looked(api, where).then(() => {
					if (leading === mine) leading = undefined
				})
				leading = mine
				await mine
				while (leading) if (!(await waited(leading))) return run()
			}
		}
		if (api.cacheVersion() || leads >= LEADS) return run()

		if (api.learn && api.setCacheVersion) {
			// asked once, for every read waiting: a page's own reads may all be ones that can't say
			leads++
			const mine: Promise<void> = (async () => {
				let timer: ReturnType<typeof setTimeout> | undefined
				const cv = await Promise.race([
					api.learn!().catch(() => undefined),
					new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), HOLD))),
				])
				clearTimeout(timer)
				if (!cv) return
				if (cv > (api.cacheVersion() ?? 0)) api.setCacheVersion!(cv)
				if (telling) {
					void telling.set(cv).catch(() => {})
					telling = undefined
				}
			})().then(() => {
				if (leading === mine) leading = undefined
			})
			leading = mine
			await mine
			while (leading) if (!(await waited(leading))) return run()
			// not learned: a read leads as it would have, and the rest wait on it
			if (api.cacheVersion() || leads >= LEADS) return run()
		}

		leads++
		const reading = (async () => run())()
		const mine: Promise<void> = reading
			.then(
				() => {},
				() => {}
			)
			.then(() => {
				const learned = api.cacheVersion()
				if (telling && learned) {
					void telling.set(learned).catch(() => {})
					telling = undefined
				}
				if (leading === mine) leading = undefined
			})
		leading = mine
		return reading
	}
}
