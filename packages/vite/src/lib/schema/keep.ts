import { readdirSync, statSync, watch } from "node:fs"
import path from "node:path"
import { skipped, watched as concerns } from "./discover.js"
import type { generate } from "./write.js"

type Generated = Awaited<ReturnType<typeof generate>>

/** As much of a run as going on from it takes: where it read the schema, and what it wrote */
export type Read = Pick<Generated, "source" | "root" | "output" | "files" | "entry">

/**
 * Go on generating the types after a first run, by where that run read the schema: as its files
 * change for a schema in code, or each minute from the space. Resolves to a line saying which.
 * What `storyloco schema generate --watch` runs, and `storyloco/next/config` as a site is developed.
 */
export function keep_generating(
	first: Read,
	run: () => Promise<Generated>,
	said: (result: Generated) => void = () => {}
): string {
	// said once, not on every save while it stays so
	let last: string | undefined
	const failed = (error: unknown) => {
		const message = error instanceof Error ? error.message : String(error)
		if (message !== last) console.error(message)
		last = message
	}
	const heard = (result: Generated) => {
		last = undefined
		said(result)
	}
	const again = () => run().then(heard, failed)

	if (first.source === "space") {
		setInterval(again, 60_000)
		return "Regenerating from the space every minute."
	}

	// a schema in code changes when its files do
	let pending: ReturnType<typeof setTimeout> | undefined
	if (first.source === "colocated") {
		// blocks beside their components come and go with them, so it's the project that's watched:
		// its own folders, each with all that's in it, and never what's installed or built. A watch
		// over `node_modules` is one for every folder in it where the system has no other way
		const changed = (file: string | null) => {
			if (!file || !concerns(file) || path.resolve(first.root, file) === first.output) return
			clearTimeout(pending)
			pending = setTimeout(again, 100)
		}
		const folders = new Set<string>()
		const follow = (name: string) => {
			if (folders.has(name) || skipped(name)) return
			try {
				if (!statSync(path.join(first.root, name)).isDirectory()) return
				const folder = watch(path.join(first.root, name), { recursive: true }, (_event, file) =>
					changed(file && path.join(name, file))
				)
				// gone, or more than the system will watch: the types wait for the next start
				folder.on("error", () => {
					folder.close()
					folders.delete(name)
				})
				folders.add(name)
			} catch {
				// not there any more
			}
		}
		try {
			watch(first.root, (_event, file) => {
				if (!file) return
				changed(file)
				// a folder made since
				follow(file)
			}).on("error", failed)
			for (const name of readdirSync(first.root)) follow(name)
		} catch (error) {
			failed(error)
		}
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
				heard(result)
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
