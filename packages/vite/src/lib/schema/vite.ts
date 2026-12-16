import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { parseSync } from "oxc-parser"

type Vite = typeof import("vite")

/**
 * The Vite a schema is read with: the project's own where it has one, as a site Vite builds
 * always has, and otherwise the one storyloco comes with, so a site Vite doesn't build, like
 * Next's, needs none of its own.
 */
export async function vite_of(root?: string): Promise<Vite> {
	if (root) {
		try {
			const manifest = createRequire(path.join(root, "package.json")).resolve("vite/package.json")
			const { exports } = JSON.parse(await readFile(manifest, "utf8")) as {
				exports?: Record<string, unknown>
			}
			const main = exports?.["."] as
				| string
				| { import?: string | { default?: string }; default?: string }
				| undefined
			const entry =
				typeof main === "string"
					? main
					: typeof main?.import === "string"
						? main.import
						: (main?.import?.default ?? main?.default)
			if (entry)
				return (await import(pathToFileURL(path.join(path.dirname(manifest), entry)).href)) as Vite
		} catch {
			// none of its own, or one laid out some other way: storyloco's
		}
	}
	return import("vite")
}

/**
 * The parser for a component's file, TypeScript and JSX included. Storyloco's own, not Vite's:
 * only Vite 8 can read a `.tsx` file, and a project may have an earlier one for its tests.
 */
export function component_parser(file: string) {
	const lang = /\.jsx$/.test(file) ? "jsx" : "tsx"
	return (source: string): { body: Array<unknown> } => {
		const { program, errors } = parseSync(file, source, { lang })
		const error = errors.find((error) => error.severity === "Error")
		if (error) throw new Error(`${file}: ${error.message}`)
		return program
	}
}
