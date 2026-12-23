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
 */

/** What of the SDK's client this needs */
export type Versioned = {
	clearCacheVersion: () => void
	cacheVersion: () => number | undefined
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

	return async function read<T>(api: Versioned, run: () => Promise<T>): Promise<T> {
		for (let current = leading; current; current = leading) {
			let timer: ReturnType<typeof setTimeout> | undefined
			const learned = await Promise.race([
				current.then(() => true),
				new Promise<boolean>((done) => (timer = setTimeout(() => done(false), HOLD))),
			])
			clearTimeout(timer)
			if (!learned) {
				// a read that hangs is no longer waited on by those that come after either
				if (leading === current) leading = undefined
				return run()
			}
		}

		if (now() - checked > RECHECK) {
			checked = now()
			leads = 0
			api.clearCacheVersion()
		}
		if (api.cacheVersion() || leads >= LEADS) return run()

		leads++
		const reading = (async () => run())()
		const mine: Promise<void> = reading
			.then(
				() => {},
				() => {}
			)
			.then(() => {
				if (leading === mine) leading = undefined
			})
		leading = mine
		return reading
	}
}
