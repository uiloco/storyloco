import Api, { type ISbConfig, type ISbStoryData } from "storyblok-js-client"
import type { ComponentType } from "react"
import { learning, rechecked } from "../recheck.js"
import { env_token } from "../site.js"

export { env_token }

/**
 * A component a blok renders through: it gets the blok as `blok`, beside whatever else `Block`
 * was given. A Server Component, an async one included, or a Client Component
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each component types its own blok
export type BlokComponent = ComponentType<any>

/**
 * A site's components: by block name, or the modules of an eager `import.meta.glob`, by file.
 * A glob's own type is `Record<string, unknown>`, so that's what's taken
 */
export type Components = Record<string, unknown>

/** A block's name however a file or a component spells it: `FeatureGrid`, `feature-grid`, `feature_grid` */
const plain = (name: string) => name.replace(/[-_\s]/g, "").toLowerCase()

/** The block a file is named for: `blocks/hero.tsx` and `blocks/hero/index.tsx` are both `hero`'s */
function block_of(file: string) {
	const parts = file.split("/")
	const name = parts.pop()!.split(".")[0]
	return name === "index" && parts.length ? parts.pop()! : name
}

// a client component is a function on the server too; a memo or forwardRef one an object with `$$typeof`
const renders = (value: unknown): value is BlokComponent =>
	typeof value === "function" ||
	(typeof value === "object" && value !== null && "$$typeof" in value)

/** The component a block's file exports: its default, or the export named for the block, or its only one */
function exported(module: Record<string, unknown>, name: string): BlokComponent | undefined {
	if (renders(module.default)) return module.default
	const found = Object.entries(module).filter(
		([key, value]) => key !== "schema" && /^[A-Z]/.test(key) && renders(value)
	)
	const own = found.find(([key]) => plain(key) === plain(name))
	return (own ?? (found.length === 1 ? found[0] : undefined))?.[1] as BlokComponent | undefined
}

/**
 * The components by block name, from either way of giving them. A key that's a file's path is a
 * glob's, and its value the file's module (or its component, for a glob of one export)
 */
export function registered(components: Components): Map<string, BlokComponent> {
	const out = new Map<string, BlokComponent>()
	/** Blocks whose component came from the file, or the name, that's theirs alone */
	const taken = new Set<string>()
	for (const [key, value] of Object.entries(components)) {
		const file = /[/.]/.test(key)
		const name = file ? block_of(key) : key
		// `hero.utils.tsx` and `hero.stories.tsx` are named for `hero` too, and aren't its component:
		// one is taken only where no file is named for the block alone, and never in that file's place
		const beside = file && key.split("/").pop()!.split(".").length > 2
		if (
			file &&
			typeof value === "function" &&
			// a glob without `eager` gives each file as a function to load it with, which is named for
			// its key as any function written into an object is: no component is named for a path
			value.name === key
		)
			throw new Error(
				`storyloco: ${key} came as something to load later. Give the components as import.meta.glob("…", { eager: true })`
			)
		const component = renders(value)
			? value
			: typeof value === "object" && value
				? exported(value as Record<string, unknown>, name)
				: undefined
		if (component) {
			if (beside && (taken.has(name) || out.has(name))) continue
			out.set(name, component)
			if (!beside) taken.add(name)
		}
		// a file beside the blocks that isn't one, a helper say, is nobody's component
		else if (!file)
			throw new Error(`storyloco: the "${key}" component isn't something React can render`)
	}
	return out
}

/** Everything a client needs, in one expression */
export interface ClientOptions {
	/**
	 * Your Storyblok access token. Left out, it's read from the environment where the client is
	 * made: `STORYBLOK_ACCESS_TOKEN`, or the `NEXT_PUBLIC_` or `PUBLIC_` one. Only the server
	 * reads content, so a token without a public prefix never reaches the browser
	 */
	token?: string
	/** Passed to `storyblok-js-client`, e.g. `{ region: "us" }`, or `{ endpoint }` to read through a proxy */
	api?: ISbConfig
	/**
	 * The block and template components. Every component in a folder, as the bundler finds them:
	 * `import.meta.glob("../blocks/*.tsx", { eager: true })`, where each file renders the block it's
	 * named for. Or by the name of the Storyblok component each renders: `{ page: Page, hero: Hero }`
	 */
	components?: Components
	/** Relation fields to resolve on every request, e.g. `["shared.items"]` */
	relations?: Array<string>
	/**
	 * Content types that render through another component, e.g. `{ news: "blog" }` when
	 * news posts reuse the blog template
	 */
	aliases?: Record<string, string>
}

/**
 * A site's Storyblok: the components its bloks render through, and its reads. `Block` renders
 * from the client made last, which a site has one of.
 *
 * @example
 * ```ts
 * // lib/storyblok.ts
 * import { StoryblokClient } from "storyloco/react"
 *
 * export const client = new StoryblokClient({
 * 	relations: ["shared.items"],
 * 	components: import.meta.glob("../blocks/*.tsx", { eager: true }),
 * })
 * ```
 */
export class StoryblokClient {
	/** The client created last, which `Block` renders from */
	static current: StoryblokClient | undefined

	/** The registered components, by name */
	components: Map<string, BlokComponent>
	/** Relation fields to resolve when fetching stories */
	relations: Array<string>
	/** Content types that render through another component's template */
	aliases: Record<string, string>

	/** The registered names, by each one spelled plainly, for a file named as components are */
	#plain = new Map<string, string>()
	#token: string | undefined
	#options: ISbConfig
	#api: Api | undefined

	constructor({
		token,
		api = {},
		components = {},
		relations = [],
		aliases = {},
	}: ClientOptions = {}) {
		this.#token = token
		this.#options = api
		this.components = registered(components)
		for (const name of this.components.keys()) this.#plain.set(plain(name), name)
		this.relations = relations
		this.aliases = aliases
		StoryblokClient.current = this
	}

	/** The token this client reads with */
	get token(): string | undefined {
		return this.#token || env_token()
	}

	/** Made on the first read, so making a client costs nothing where nothing is read, like the browser */
	#client(): Api {
		const token = this.#options.accessToken || this.token
		if (!token)
			throw new Error(
				"storyloco: no Storyblok token. Set STORYBLOK_ACCESS_TOKEN, or pass `token` to StoryblokClient"
			)
		const api = (this.#api ??= new Api({ ...this.#options, accessToken: token }))
		return api
	}

	/**
	 * A read at Storyblok's cache version. The SDK pins every read to the first version it saw,
	 * so a warm server never saw a publish; it's forgotten every `RECHECK` rather than by a
	 * publish webhook, which reaches only one server. One read learns the current one and the
	 * rest of a render's wait for it, since a read sent without a version is one Storyblok counts.
	 */
	async #read<T>(run: (api: Api) => Promise<T>): Promise<T> {
		const api = this.#client()
		return this.#rechecked(learning(api), () => run(api))
	}
	#rechecked = rechecked()

	/** Fetch a single story or collection of stories */
	get: Api["get"] = (...args) => this.#read((api) => api.get(...args))
	/** Fetch all stories matching criteria (handles pagination automatically) */
	getAll: Api["getAll"] = (...args) => this.#read((api) => api.getAll(...args))
	/** Fetch a specific story by slug */
	getStory: Api["getStory"] = (...args) => this.#read((api) => api.getStory(...args))
	/** Make a POST request to the Storyblok API */
	post: Api["post"] = async (...args) => this.#client().post(...args)
	/** Make a PUT request to the Storyblok API */
	put: Api["put"] = async (...args) => this.#client().put(...args)
	/** Make a DELETE request to the Storyblok API */
	delete: Api["delete"] = async (...args) => this.#client().delete(...args)

	/** The component registered under a blok's `component` name, through `aliases` */
	component(name: string | undefined): BlokComponent | undefined {
		if (!name) return undefined
		const wanted = this.aliases[name] ?? name
		return (
			this.components.get(wanted) ??
			// `feature_grid` renders through `FeatureGrid.tsx` or `feature-grid.tsx`
			this.components.get(this.#plain.get(plain(wanted)) ?? "")
		)
	}

	/**
	 * A story's component, by its content's `component` name.
	 *
	 * Falls back when the name isn't registered, so a content type added in Storyblok before its
	 * component exists renders as a generic page rather than blanking.
	 */
	template(story: ISbStoryData | null, fallback = "page"): BlokComponent | null | undefined {
		if (!story) return null
		return this.component(story.content.component || fallback) ?? this.component(fallback)
	}

	/** Whether a URL asks for a Storyblok preview */
	is_preview(url: URL): boolean {
		return url.searchParams.has("_storyblok")
	}
}
