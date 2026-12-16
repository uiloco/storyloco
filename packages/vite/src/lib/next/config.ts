import { createRequire } from "node:module"
import path from "node:path"
import { deployment } from "../site.js"

/*
 * A Next site's config, with what storyloco needs of the build: a block's `schema` kept out of
 * what's shipped, the deployment a host only names as a site is built kept for when it runs, and
 * the component types written as the site is developed and built
 */

export interface Options {
	/**
	 * The component types, written when `next dev` and `next build` start and, in development, as
	 * the schema changes. `false` for a site that runs `storyloco schema generate` itself; otherwise
	 * what `generate` takes: `entry`, `out`, `space`, `region`
	 */
	types?:
		| false
		| { entry?: string | false; out?: string; space?: string; region?: string; root?: string }
}

type Phase = string

/**
 * As much of Next's config as is touched here. Next's own type isn't imported: it comes with
 * globals a site that isn't Next's shouldn't have to take
 */
type Config = {
	env?: Record<string, string | undefined>
	turbopack?: { rules?: Record<string, unknown> }
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- webpack's own config, which Next types loosely too
	webpack?: ((config: any, context: any) => any) | null
}

/** What a config comes back with, whatever it came with */
type Added = {
	env: Record<string, string | undefined>
	turbopack: { rules: Record<string, unknown> }
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as `Config`'s
	webpack: (config: any, context: any) => any
}

const DEVELOPMENT = "phase-development-server"
const BUILD = "phase-production-build"

/** Matched by the bundler before a file is handed over, so only a block's file ever is */
const HOLDS = /\bexport\s+const\s+schema\b/

/** The site's Next, by its major version; the latest's ways where it can't be told */
function next_major() {
	try {
		const manifest = createRequire(path.join(process.cwd(), "package.json"))("next/package.json")
		return Number.parseInt((manifest as { version: string }).version) || 16
	} catch {
		return 16
	}
}

/** Said once a process: Next reads its config more than once */
let started = false

/** Write the types, and in development go on writing them. Never in a build's or a server's way */
async function types(phase: Phase, options: Exclude<Options["types"], false | undefined>) {
	if (started) return
	started = true
	const warn = (error: unknown) =>
		console.warn(` ⚠ storyloco: ${error instanceof Error ? error.message : String(error)}`)
	try {
		const { generate } = await import("../schema/write.js")
		const run = () => generate(options)
		const said = (result: Awaited<ReturnType<typeof run>>) => {
			if (result.changed)
				console.log(` ✓ Storyblok component types: ${result.count} blocks, in ${result.output}`)
		}
		// a schema half written, or a space that can't be reached, leaves the types as they were
		const first = await run().catch(warn)
		if (first) said(first)
		if (phase !== DEVELOPMENT) return
		const { keep_generating } = await import("../schema/keep.js")
		keep_generating(
			// with nothing read, a project with no block yet say, it's the project that's watched:
			// the types are written as its first block is
			first ?? {
				source: "colocated",
				root: path.resolve(options.root ?? process.cwd()),
				output: "",
				files: [],
				entry: undefined,
			},
			run,
			said
		)
	} catch (error) {
		warn(error)
	}
}

/**
 * Wrap a Next config with what storyloco needs of it.
 *
 * @example
 * ```ts
 * // next.config.ts
 * import { storyloco } from "storyloco/next/config"
 *
 * export default storyloco({ reactStrictMode: true })
 * ```
 */
export function storyloco<T extends Config>(
	given: T | ((phase: Phase, context: never) => T | Promise<T>) = {} as T,
	options: Options = {}
): (phase: Phase, context: never) => Promise<T & Added> {
	return async (phase, context) => {
		const config = typeof given === "function" ? await given(phase, context) : given
		// a child process of a build or a server reads the config too, with nothing left to write
		if (options.types !== false && (phase === DEVELOPMENT || phase === BUILD))
			await types(phase, options.types ?? {})

		const loader = createRequire(import.meta.url).resolve("./schema_loader.cjs")
		// Turbopack is handed only a file that holds a schema, which Next 16's can be told. Before
		// it a rule can't say so, nor leave a component's file its name, so there the schema stays in
		// what Turbopack builds; webpack's rule, below, is any Next's
		const rules: Record<string, unknown> = { ...config.turbopack?.rules }
		if (next_major() >= 16)
			for (const glob of ["*.tsx", "*.jsx"]) {
				const theirs = rules[glob]
				rules[glob] = [
					{
						condition: { all: [{ not: "foreign" }, { content: HOLDS }] },
						loaders: [loader],
						as: glob,
					},
					...(Array.isArray(theirs) ? theirs : theirs ? [theirs] : []),
				]
			}

		// what a host says of a deployment only while it builds, Cloudflare's branch say, kept for
		// the site that runs. A host that says so as the site runs is asked then
		const staging = phase === BUILD ? deployment((name) => process.env[name]) : undefined

		return {
			...config,
			env: {
				...config.env,
				...(staging === undefined
					? {}
					: { STORYLOCO_DEPLOYMENT: staging ? "staging" : "production" }),
			},
			turbopack: { ...config.turbopack, rules },
			webpack(bundle: { module: { rules: Array<unknown> } }, about: unknown) {
				bundle.module.rules.unshift({
					test: /\.[jt]sx$/,
					exclude: /node_modules/,
					enforce: "pre",
					use: [{ loader }],
				})
				return config.webpack ? config.webpack(bundle, about) : bundle
			},
		}
	}
}
