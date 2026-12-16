import { stat } from "node:fs/promises"
import path from "node:path"

export const default_entry = "src/schema.ts"

/** Explicit entries must load; only an absent conventional entry falls back to the API. */
export async function resolve_entry(root: string, entry?: string | false) {
	if (entry === false) return undefined
	if (entry !== undefined) return path.resolve(root, entry)
	const candidate = path.resolve(root, default_entry)
	try {
		if (!(await stat(candidate)).isFile()) throw new Error(`${candidate} must be a schema file`)
		return candidate
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
		throw error
	}
}

const exists = (file: string) =>
	stat(file).then(
		() => true,
		() => false
	)

/** Whether a project keeps its code in `src`, as SvelteKit's do and Next's may */
export const has_src = (root: string) => exists(path.join(root, "src"))

/** A Next project that keeps `app` (or `pages`) at its root, and so its schema beside it */
export const is_flat = async (root: string) =>
	!(await has_src(root)) &&
	((await exists(path.join(root, "app"))) || (await exists(path.join(root, "pages"))))

/**
 * The entry a command reads without a bundler to say where the project's root is: the one named,
 * or the conventional one, which is `schema.ts` beside `app` in a project with no `src`
 */
export async function find_entry(root: string, entry?: string | false) {
	const found = await resolve_entry(root, entry)
	if (found || entry !== undefined) return found
	const beside = path.resolve(root, "schema.ts")
	return !(await has_src(root)) && (await exists(beside)) ? beside : undefined
}

/** The aliases a schema's imports may use: SvelteKit's `$lib`, and the `@` a Next project starts with */
export async function aliases(root: string) {
	const base = (await has_src(root)) ? path.join(root, "src") : root
	return { $lib: path.join(base, "lib"), "@": base }
}
