import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import type { Adapter } from "@sveltejs/kit"
import type { Choice } from "./middleware.js"

/** Cookies whose every request is someone's own, moved onto `param` and never kept */
export type OwnKey = { cookies: Array<RegExp>; param: string }

export type CachedOptions = {
	/**
	 * Keys beyond the editor's and a preview's, which are always there: a visitor's choice kept
	 * in a cookie, as `chosen` takes it, each value with a cached copy of its own; or cookies
	 * whose requests are never kept at all. Written into the Worker's entry, so plain values only.
	 */
	keys?: Array<Choice | OwnKey>
	/** Parameters left out of a cache key; `TRACKING` unless said, or `false` for none */
	tracking?: Array<string | RegExp> | false
	/** Where the adapter writes the Worker; the Cloudflare adapter's own place unless said */
	output?: string
}

/** What the gateway is made of, beside this file once built; nothing in them imports a package */
const RUNTIME = ["cloudflare.js", "gateway.js", "middleware.js"]

const OUTPUT = ".cloudflare/output/v1/workers/default"

const written = (value: string | RegExp) =>
	value instanceof RegExp ? String(value) : JSON.stringify(value)

const key = (given: Choice | OwnKey) =>
	"cookie" in given
		? `chosen(${JSON.stringify(given)})`
		: `{ cookies: [${given.cookies.map(written).join(", ")}], param: ${JSON.stringify(given.param)} }`

/** The Worker's entry: the site the adapter built, behind storyloco's gateway and Cloudflare's cache */
export function entry({ keys = [], tracking }: CachedOptions = {}) {
	const options =
		tracking === undefined
			? ""
			: `, { tracking: ${tracking ? `[${tracking.map(written).join(", ")}]` : "false"} }`
	return `// written by storyloco's \`cached\` adapter: the site is in site.js, as the adapter built it
import site from "./site.js"
import { EDITORS, PREVIEW, cached, chosen } from "./storyloco/cloudflare.js"

const worker = cached(site, [${["PREVIEW", "EDITORS", ...keys.map(key)].join(", ")}]${options})

export const Site = worker.Site
export default worker.gateway
`
}

/** Puts the gateway in front of the Worker the adapter wrote, and turns its cache on */
export function install(
	options: CachedOptions = {},
	from = dirname(fileURLToPath(import.meta.url))
) {
	const output = options.output ?? OUTPUT
	const bundle = join(output, "bundle")
	const built = join(bundle, "index.js")
	if (!existsSync(built))
		throw new Error(
			`storyloco: no Worker at ${built}. \`cached\` wraps @sveltejs/adapter-cloudflare, with its \`worker\` option left on`
		)
	renameSync(built, join(bundle, "site.js"))
	mkdirSync(join(bundle, "storyloco"), { recursive: true })
	for (const file of RUNTIME) copyFileSync(join(from, file), join(bundle, "storyloco", file))
	writeFileSync(built, entry(options))

	// the gateway runs for every request and is never kept; what `Site` answers is
	const config_path = join(output, "worker.config.json")
	const config = JSON.parse(readFileSync(config_path, "utf8")) as {
		exports?: Record<string, { type?: string; cache?: { enabled: boolean } }>
	}
	config.exports = {
		...config.exports,
		default: { ...config.exports?.default, type: "worker", cache: { enabled: false } },
		Site: { ...config.exports?.Site, type: "worker", cache: { enabled: true } },
	}
	writeFileSync(config_path, JSON.stringify(config))
}

/**
 * The Cloudflare adapter, with Cloudflare's cache in front of the site it builds. What the
 * `cache` hook shares is kept by the Worker's own cache and purged on a publish, as on Vercel;
 * a link with tracking parameters is answered with its page's copy, and an editor or a preview
 * never is. Nothing to add to `cloudflare.config.ts`, and no middleware file.
 *
 * @example
 * ```ts
 * // vite.config.ts
 * import adapter from "@sveltejs/adapter-cloudflare"
 * import { cached } from "storyloco/vite"
 *
 * sveltekit({ adapter: cached(adapter(), { keys: [{ cookie: "location", shared: "all" }] }) })
 * ```
 */
export function cached(adapter: Adapter, options: CachedOptions = {}): Adapter {
	return {
		...adapter,
		async adapt(builder) {
			await adapter.adapt(builder)
			install(options)
		},
	}
}
