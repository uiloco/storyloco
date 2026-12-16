import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { has_src } from "./entry.js"
import { load_project } from "./project.js"
import { format_code } from "./format.js"
import { generate_types, type Kit } from "./generate.js"
import type { Component } from "./local.js"
import { HOSTS } from "./scope.js"

/*
 * The generated types, written without a bundler: what `storyloco schema generate` runs, for a
 * site Vite doesn't build, like Next's. The Vite plugin (`plugin.ts`) writes the same file as the
 * site is developed and built
 */

export interface GenerateOptions {
	/** The project; the working directory by default */
	root?: string
	/**
	 * A schema defined in code: `src/schema.ts` or `schema.ts` when there is one, or else the blocks
	 * defined beside their components; with neither, or `false`, the space's own
	 */
	entry?: string | false
	/** The file to write; `components.schema.ts` in `src/lib` or `lib`, by which the project has */
	out?: string
	/** The entry the site's kit is imported from; by what the project depends on when left out */
	kit?: Kit
	space?: string
	/** The space's Storyblok region; `STORYBLOK_REGION`, or `eu` */
	region?: string
	env?: NodeJS.ProcessEnv
}

/** A React site's kit when the project has React and no Svelte, Svelte's otherwise */
export async function kit_of(root: string): Promise<Kit> {
	try {
		const { dependencies, devDependencies } = JSON.parse(
			await readFile(path.join(root, "package.json"), "utf8")
		) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> }
		const has = (name: string) => !!(dependencies?.[name] ?? devDependencies?.[name])
		if (has("svelte")) return "storyloco"
		if (has("react") || has("next")) return "storyloco/react"
	} catch {
		// no package.json to go by
	}
	return "storyloco"
}

/** Where the types go when nobody said: beside the rest of a project's own code */
async function default_out(root: string) {
	const lib = (await has_src(root)) ? "src/lib" : "lib"
	return path.join(lib, "components.schema.ts")
}

/** The space's components, as the Management API has them */
async function remote(space: string | undefined, token: string | undefined, region?: string) {
	if (!token || !space)
		throw new Error(
			"Set STORYBLOK_PERSONAL_ACCESS_TOKEN and STORYBLOK_SPACE_ID to read the space's components, or define the blocks in code, beside their components."
		)
	const host = (region && HOSTS[region]) || HOSTS.eu
	const response = await fetch(`https://${host}/v1/spaces/${space}/components`, {
		headers: { Authorization: token },
	})
	if (!response.ok) throw new Error(`Storyblok components request failed: ${response.status}`)
	return ((await response.json()) as { components: Array<Component> }).components
}

/**
 * Write the space's component types: from the schema in code where there is one, from the space
 * otherwise. Resolves to the file, whether it changed, and the files the schema was read from,
 * for a caller that watches them.
 */
export async function generate(options: GenerateOptions = {}) {
	const root = path.resolve(options.root ?? process.cwd())
	const env = { ...process.env, ...options.env }
	const output = path.resolve(root, options.out ?? (await default_out(root)))
	const kit = options.kit ?? (await kit_of(root))

	let components: Array<Component>
	let named = true
	let files: Array<string> = []
	const project = await load_project(root, options.entry)
	const entry = project?.entry
	if (project) {
		components = project.local.components
		named = project.local.named
		files = [
			...(entry ? [entry] : (project.colocated ?? [])),
			...project.local.dependencies.map((file) => path.resolve(file)),
		]
	} else {
		components = await remote(
			options.space ?? env.STORYBLOK_SPACE_ID,
			env.STORYBLOK_PERSONAL_ACCESS_TOKEN,
			options.region ?? env.STORYBLOK_REGION
		)
	}

	const content = await format_code(
		path.basename(output),
		generate_types(components, output, root, entry, named, kit)
	)
	const previous = await readFile(output, "utf8").catch(() => "")
	const changed = content !== previous
	if (changed) {
		await mkdir(path.dirname(output), { recursive: true })
		// read-only once written, so it's regenerated rather than edited
		await chmod(output, 0o644).catch(() => {})
		await writeFile(`${output}.tmp`, content)
		await rename(`${output}.tmp`, output)
		await chmod(output, 0o444)
	}
	return {
		output,
		changed,
		files,
		count: components.length,
		entry,
		/** Where the schema was read: an entry, the blocks beside their components, or the space */
		source: entry ? ("entry" as const) : project ? ("colocated" as const) : ("space" as const),
		root,
	}
}
