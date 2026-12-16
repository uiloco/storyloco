import type { AliasOptions, Plugin } from "vite"
import { readFile } from "node:fs/promises"
import { validateSchema, type SchemaLike } from "@storyblok/schema"
import path from "node:path"
import { plugin_types } from "./plugins.js"
import { in_scope, owner_tag, type Scope } from "./scope.js"
import { component_schema, schema_module } from "./strip.js"
import { component_parser, vite_of } from "./vite.js"

/**
 * A space's schema defined in code with `@storyblok/schema` (`defineSchema`, `defineBlock`,
 * `defineField`…), read for its types. Nothing is imported from the package itself: its
 * definitions are plain objects, so either the upstream helpers or `storyloco/schema` work.
 */
/** A block name, or the blocks in a folder or with a tag, as `allow` and `deny` list them */
type Entry = string | { folder?: string; tag?: string }

interface LocalField {
	name?: string
	type?: string
	allow?: ReadonlyArray<Entry>
	deny?: ReadonlyArray<Entry>
	datasource?: string
	[key: string]: unknown
}

interface LocalBlock {
	name: string
	fields?: ReadonlyArray<LocalField>
	folder?: string | { name: string; parent?: unknown } | null
	tags?: ReadonlyArray<string>
	is_nestable?: boolean
	[key: string]: unknown
}

interface LocalSchema {
	blocks: Record<string, LocalBlock>
	fieldPlugins?: Record<string, { fieldType?: string; [key: string]: unknown }>
}

/**
 * Registers each of Storyloco's own plugins a field uses but the schema doesn't, so `mux()` and
 * friends need no `fieldPlugins` entry. Their values are typed by the generator, so the validator
 * here accepts anything, as a placeholder field plugin does.
 */
function with_own_plugins(schema: LocalSchema): LocalSchema {
	const plugins = { ...schema.fieldPlugins }
	const registered = new Set(Object.values(plugins).map((plugin) => plugin.fieldType))
	for (const block of Object.values(schema.blocks))
		for (const field of block?.fields ?? []) {
			const type = field.field_type
			if (field.type !== "custom" || typeof type !== "string" || registered.has(type)) continue
			if (!Object.hasOwn(plugin_types, type)) continue
			registered.add(type)
			plugins[`storyloco:${type}`] = {
				fieldType: type,
				value: {
					"~standard": {
						version: 1,
						vendor: "storyloco",
						validate: (value: unknown) => ({ value }),
					},
				},
			}
		}
	return Object.keys(plugins).length ? { ...schema, fieldPlugins: plugins } : schema
}

/** A component as the Management API returns it, which the type generator reads. */
export interface Component {
	name: string
	schema: Record<string, Record<string, unknown>>
	[key: string]: unknown
}

type Folder = NonNullable<LocalBlock["folder"]>

/** `defineFolder` keeps its parent as another folder; a path names it the way `allow` does. */
function folder_path(folder: LocalBlock["folder"]): string | undefined {
	if (!folder) return undefined
	if (typeof folder === "string") return folder
	const parent = folder.parent as LocalBlock["folder"] | undefined
	const above = folder_path(parent)
	return above ? `${above}/${folder.name}` : folder.name
}

/**
 * The definitions as the Management API would hold them, as `storyblok schema push` writes them:
 * the ordered `fields` become a `schema` keyed by name, `allow` becomes `component_whitelist`
 * (turning `restrict_components` on for `bloks` and `richtext`), and `datasource` becomes
 * `datasource_slug`.
 *
 * Folder and tag entries are resolved to block names here, as `@storyblok/schema`'s own types
 * resolve them: a folder takes the blocks in it or any folder within (compared case-insensitively),
 * a tag the blocks that declare it. The type generator needs names, and a space's folder and tag ids
 * don't exist until a push. It reads only a whitelist, so a `deny` becomes one too: every nestable
 * block it doesn't name.
 */
export function to_components(schema: LocalSchema): Array<Component> {
	const blocks = Object.values(schema.blocks)
	const matches = (block: LocalBlock, entry: Entry) => {
		if (typeof entry === "string") return block.name === entry
		if (entry.tag) return !!block.tags?.includes(entry.tag)
		const own = folder_path(block.folder)?.toLowerCase()
		const path = entry.folder?.toLowerCase()
		return !!own && !!path && (own === path || own.startsWith(`${path}/`))
	}
	const names = (keep: (block: LocalBlock) => boolean) =>
		blocks.filter(keep).map((block) => block.name)

	return blocks.map(({ fields = [], folder: _folder, tags: _tags, ...rest }) => ({
		...rest,
		schema: Object.fromEntries(
			fields
				.filter((field): field is LocalField & { name: string } => typeof field.name === "string")
				.map(({ name, allow, deny, datasource, ...field }, pos) => {
					const value: Record<string, unknown> = { pos, ...field }
					const picks_blocks = field.type === "bloks" || field.type === "richtext"
					// A name in `allow` passes through, as it may be a block defined elsewhere. The editor
					// ignores a `deny` beside a non-empty `allow`, and on a field that picks no blocks.
					const whitelist = allow?.length
						? [
								...new Set(
									allow.flatMap((entry) =>
										typeof entry === "string" ? [entry] : names((block) => matches(block, entry))
									)
								),
							]
						: deny?.length && picks_blocks
							? names(
									(block) =>
										block.is_nestable !== false && !deny.some((entry) => matches(block, entry))
								)
							: allow
					if (whitelist) {
						value.component_whitelist = whitelist
						if (picks_blocks) value.restrict_components = true
					}
					if (datasource !== undefined) value.datasource_slug = datasource
					return [name, value]
				})
		),
	}))
}

/**
 * A block component's `<script module>`, where it can export its `block()`, so an entry can
 * import or glob `.svelte` files. Only `schema` and what it uses are served: the rest of the
 * component, the rest of that script too, may import what only the app can resolve. The script
 * is served as `?schema&lang.ts`, the way Vue serves its SFC blocks, so Vite strips the TypeScript.
 */
const svelte_module: Plugin = {
	name: "storyloco-schema-svelte",
	async load(id) {
		const [file, query] = id.split("?")
		if (!file.endsWith(".svelte")) return null
		if (query !== "schema&lang.ts")
			return `export * from ${JSON.stringify(`${file}?schema&lang.ts`)}`
		return schema_module(await readFile(file, "utf8"))
	},
}

/** The blocks found beside their components as one schema: each file's `schema` is one block */
function together(found: NonNullable<Loaded["found"]>): LocalSchema {
	const blocks: Record<string, LocalBlock> = {}
	const from = new Map<string, string>()
	for (const [file, block] of found) {
		if (!block || typeof block.name !== "string" || !Array.isArray(block.fields))
			throw new Error(
				`${file} exports a \`schema\` that isn't a block: export what \`block()\` returns, one block to a file`
			)
		const other = from.get(block.name)
		if (other) throw new Error(`${file} and ${other} both define the block "${block.name}"`)
		from.set(block.name, file)
		blocks[block.name] = block
	}
	return { blocks }
}

/**
 * A React component's file, where it can export its `block()` as a Svelte component's module
 * script can, so an entry can import or glob `.tsx` files. Only `schema` and what it uses are
 * served, so nothing of the component runs: not its hooks, its stylesheet, or what it imports
 * that only the app can resolve. A file with no schema gives what it exports apart from its
 * components, for a schema built from a list that's kept beside one.
 */
const component_module: Plugin = {
	name: "storyloco-schema-component",
	async load(id) {
		const [file, query] = id.split("?")
		if (!/\.[jt]sx$/.test(file) || file.includes("/node_modules/")) return null
		if (query !== "schema&lang.ts")
			return `export * from ${JSON.stringify(`${file}?schema&lang.ts`)}`
		return component_schema(await readFile(file, "utf8"), component_parser(file))
	},
}

/** The module the blocks found beside their components are gathered in, when no entry lists them */
const COLOCATED = "virtual:storyloco-colocated"

/** `COLOCATED`'s code: every file's `schema`, keyed by its file for what's said of it */
const gathered = (files: Array<string>) =>
	[
		...files.map((file, i) => `import * as m${i} from ${JSON.stringify(file)}`),
		`export const found = [${files.map((file, i) => `[${JSON.stringify(file)}, m${i}.schema]`).join(", ")}]`,
	].join("\n")

type Loaded = {
	schema?: LocalSchema
	default?: LocalSchema
	scope?: Folder | ReadonlyArray<Folder>
	tag?: string
	found?: Array<[file: string, block: LocalBlock | undefined]>
}

export type LoadOptions = {
	/** The project, whose own Vite reads the schema where it has one */
	root?: string
	/** Blocks defined beside their components, in place of an entry that lists them */
	colocated?: Array<string>
}

/**
 * The schema entry's components, and the files it was read from (for a dev server to watch).
 * The entry exports the `defineSchema` result as `schema` or as its default.
 */
export async function load_local(
	entry: string,
	on_file?: (file: string, watch?: boolean) => void,
	alias: AliasOptions = { $lib: path.resolve(path.dirname(entry), "lib") },
	{ root, colocated }: LoadOptions = {}
) {
	const loaded_files = new Set<string>()
	const vite = await vite_of(root)

	const { module: loaded, dependencies } = await vite.runnerImport<Loaded>(
		colocated ? COLOCATED : entry,
		{
			resolve: { alias },
			plugins: [
				{
					name: "storyloco-schema-dependencies",
					enforce: "pre",

					async resolveId(id, importer) {
						if (
							!on_file ||
							!importer ||
							!loaded_files.has(importer.split("?")[0]) ||
							!id.startsWith(".")
						)
							return null

						const resolved = await this.resolve(id, importer, { skipSelf: true })
						if (resolved) return resolved

						// An unresolved extensionless import never reaches load with its future filename.
						const base = path.resolve(path.dirname(importer.split("?")[0]), id.split("?")[0])
						on_file(path.dirname(base))
						on_file(base, false)

						if (!path.extname(base)) {
							for (const extension of this.environment.config.resolve.extensions) {
								on_file(base + extension, false)
								on_file(path.join(base, "index" + extension), false)
							}
						}

						return null
					},

					load(id) {
						// Register files before parsing/evaluating them: runnerImport only returns
						// its dependency list on success, but broken imports need watching too.
						const file = id.split("?")[0]
						if (path.isAbsolute(file)) {
							loaded_files.add(file)
							on_file?.(file)
						}
						return null
					},
				},
				svelte_module,
				component_module,
				{
					name: "storyloco-schema-colocated",
					resolveId: (id) => (id === COLOCATED ? `\0${COLOCATED}` : null),
					load: (id) => (id === `\0${COLOCATED}` ? gathered(colocated ?? []) : null),
				},
			],
		}
	)

	const module = colocated ? { ...loaded, schema: together(loaded.found ?? []) } : loaded
	const exported = module.schema ?? module.default
	if (!exported?.blocks)
		throw new Error(`${entry} exports no schema: export the defineSchema result as \`schema\``)
	const missing = Object.entries(exported.blocks).filter(([, block]) => !block)
	if (missing.length)
		throw new Error(
			`${entry} lists blocks that are undefined: ${missing.map(([key]) => key).join(", ")}. A globbed .svelte file must export \`schema\` from its <script module>.`
		)
	const schema = with_own_plugins(exported)

	// A scope is the folders this schema owns in a space it shares; its blocks are all in them
	const scope: Scope | undefined =
		module.scope === undefined
			? undefined
			: [module.scope].flat().map((folder) => folder_path(folder as Folder)!)
	if (scope) {
		const outside = Object.values(schema.blocks).filter(
			(b) => !in_scope(folder_path(b.folder), scope)
		)
		if (outside.length)
			throw new Error(
				`${entry} scopes its schema to ${scope.join(", ")}, which ${outside.map((b) => b.name).join(", ")} ${outside.length === 1 ? "isn't" : "aren't"} in: give ${outside.length === 1 ? "it" : "each"} one of those folders, or widen \`scope\``
			)
	}

	if (module.tag !== undefined && (!scope || typeof module.tag !== "string" || !module.tag.trim()))
		throw new Error(
			`${entry} exports \`tag\`, which names a scope's owner tag: export \`scope\` too, and make the tag a name`
		)

	const validation = validateSchema(schema as SchemaLike)
	const errors = validation.issues.filter((issue) => issue.severity === "error")
	if (errors.length)
		throw new Error(
			`${entry}\n${errors.map((issue) => `${issue.entity} ${issue.path.join(".")}: ${issue.message}`).join("\n")}`
		)
	return {
		schema,
		scope,
		// the block tag that marks what this schema pushed: `</> <scope>`, or `</> <tag>`
		tag: scope && owner_tag(scope, module.tag?.trim()),
		named: !!module.schema,
		components: to_components(schema),
		dependencies: dependencies ?? [],
	}
}
