import { readFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"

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
 * Vite's parser for a component's file, TypeScript and JSX included, which Vite has had since
 * version 8. Before it there's nothing here to read a `.tsx` file's schema with.
 */
export function component_parser(vite: Vite, file: string) {
	const lang = /\.jsx$/.test(file) ? "jsx" : "tsx"
	const parse = vite.parseAst as unknown as (
		source: string,
		options: { lang: string }
	) => { body: Array<unknown> }
	return (source: string) => {
		try {
			return parse(source, { lang })
		} catch (error) {
			if (Number.parseInt(vite.version) >= 8) throw error
			throw new Error(
				`${file} holds a block's schema, and reading it from a component takes Vite 8 or later: this project has ${vite.version}`,
				{ cause: error }
			)
		}
	}
}
