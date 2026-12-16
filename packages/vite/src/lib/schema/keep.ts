import { watch } from "node:fs"
import path from "node:path"
import { watched as concerns } from "./discover.js"
import type { generate } from "./write.js"

type Generated = Awaited<ReturnType<typeof generate>>

/**
 * Go on generating the types after a first run, by where that run read the schema: as its files
 * change for a schema in code, or each minute from the space. Resolves to a line saying which.
 * What `storyloco schema generate --watch` runs, and `storyloco/next/config` as a site is developed.
 */
export function keep_generating(
	first: Generated,
	run: () => Promise<Generated>,
	said: (result: Generated) => void = () => {}
): string {
	const failed = (error: unknown) =>
		console.error(error instanceof Error ? error.message : String(error))
	const again = () => run().then(said, failed)

	if (first.source === "space") {
		setInterval(again, 60_000)
		return "Regenerating from the space every minute."
	}

	// a schema in code changes when its files do
	let pending: ReturnType<typeof setTimeout> | undefined
	if (first.source === "colocated") {
		// blocks beside their components come and go with them, so it's the project that's watched
		watch(first.root, { recursive: true }, (_event, file) => {
			if (!file || !concerns(file) || path.resolve(first.root, file) === first.output) return
			clearTimeout(pending)
			pending = setTimeout(again, 100)
		})
		return "Regenerating as the project's blocks change."
	}

	let watched = new Map<string, ReturnType<typeof watch>>()
	const follow = (files: Array<string>) => {
		const next = new Map<string, ReturnType<typeof watch>>()
		for (const file of files) {
			const kept = watched.get(file)
			watched.delete(file)
			try {
				next.set(file, kept ?? watch(file, changed))
			} catch {
				// gone since it was read: the next run says so
			}
		}
		for (const gone of watched.values()) gone.close()
		watched = next
	}
	/** The files last read from, to go on watching when a run fails: a schema half typed, say */
	let files = first.files
	const changed = () => {
		clearTimeout(pending)
		pending = setTimeout(async () => {
			const result = await run().catch((error: unknown) => {
				failed(error)
				return null
			})
			if (result) {
				said(result)
				files = result.files
			}
			// an editor that saves by renaming a new file over the old one leaves the watch on the old,
			// whether or not what it saved could be read: the save that mends it has to be heard too
			for (const watcher of watched.values()) watcher.close()
			watched = new Map()
			follow(files)
		}, 100)
	}
	follow(files)
	return `Regenerating as ${first.entry} changes.`
}
