import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { may_hold_schema } from "./strip.js"

/*
 * A project's blocks, found where they're defined: beside their components. A component's file
 * (`hero.tsx`) holds its `export const schema = block(…)`, or a file next to it does
 * (`hero.schema.ts`), and with no `schema.ts` to list them these are the project's schema
 */

/** Folders that hold what's installed or built, never a project's own blocks */
const SKIPPED = new Set(["node_modules", "dist", "build", "out", "coverage", "public", "static"])

const SOURCE = /\.(tsx|jsx|ts|mts)$/
const NOT_SOURCE = /\.d\.[cm]?ts$|\.(test|spec|stories)\.[jt]sx?$/

/** A file that takes its `block()` from storyloco, or from Storyblok's own package under it */
const DEFINES = /from\s*["'](?:storyloco\/schema|@storyblok\/schema)["']/

/** Whether a file's text reads as one that defines a block: told without running or parsing it */
export const defines_block = (source: string) => may_hold_schema(source) && DEFINES.test(source)

/**
 * Every file under `root` that exports a block's `schema`, sorted. A validation library's
 * `contact.schema.ts` isn't one: a block's file imports from `storyloco/schema`.
 */
export async function discover(root: string): Promise<Array<string>> {
	const found: Array<string> = []
	async function walk(directory: string) {
		const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
		await Promise.all(
			entries.map(async (entry) => {
				const file = path.join(directory, entry.name)
				if (entry.isDirectory()) {
					// what a tool keeps for itself (`.next`, `.git`, `.vercel`) starts with a dot
					if (!entry.name.startsWith(".") && !SKIPPED.has(entry.name)) await walk(file)
					return
				}
				if (!entry.isFile() || !SOURCE.test(entry.name) || NOT_SOURCE.test(entry.name)) return
				const source = await readFile(file, "utf8").catch(() => "")
				if (defines_block(source)) found.push(file)
			})
		)
	}
	await walk(root)
	return found.sort()
}

/** Whether a changed file could add to, change or take from what `discover` finds */
export const watched = (file: string) =>
	SOURCE.test(file) &&
	!NOT_SOURCE.test(file) &&
	!file.split(path.sep).some((part) => part.startsWith(".") || SKIPPED.has(part))
