/** Positions on a node, as Svelte's parser gives them */
interface Node {
	type: string
	start: number
	end: number
	[key: string]: unknown
}

interface Specifier extends Node {
	local: { name: string }
}

/** Blank `[start, end)`, keeping newlines, so every other position in the file stays where it was */
const blank = (source: string, start: number, end: number) =>
	source.slice(0, start) + source.slice(start, end).replace(/[^\n]/g, " ") + source.slice(end)

/** Directives whose name is a value in scope: `use:tooltip`, `transition:fade`, `animate:flip` */
const NAMED = new Set(["UseDirective", "TransitionDirective", "AnimateDirective"])

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"])

/** The names a pattern binds: `a`, `{ a, b: c }`, `[a, ...b]`, `a = 1` */
function bound(pattern: unknown, names: Set<string>) {
	const node = pattern as Node | null
	if (!node) return
	if (node.type === "Identifier") names.add(node.name as string)
	else if (node.type === "AssignmentPattern") bound(node.left, names)
	else if (node.type === "RestElement") bound(node.argument, names)
	else if (node.type === "ArrayPattern")
		for (const element of node.elements as Array<unknown>) bound(element, names)
	else if (node.type === "ObjectPattern")
		for (const property of node.properties as Array<Node>)
			bound(property.type === "RestElement" ? property : property.value, names)
}

/** What a function's parameters, or a block's own declarations, bind inside it */
function declared(node: Node): Set<string> {
	const names = new Set<string>()
	if (FUNCTIONS.has(node.type)) {
		for (const param of node.params as Array<unknown>) bound(param, names)
		return names
	}
	for (const statement of (node.body as Array<Node>) ?? []) {
		if (statement.type === "VariableDeclaration")
			for (const declarator of statement.declarations as Array<Node>) bound(declarator.id, names)
		if (statement.type === "FunctionDeclaration" && statement.id) bound(statement.id, names)
	}
	return names
}

/**
 * The names a component's scripts and markup use at runtime, outside `skip`, from the scope the
 * imports are in: not a type, a property's name, a binding, anything in a string or the styles,
 * or a name a function or block in the scripts declares for itself. `$store` counts as `store`,
 * and `<Card>` as `Card`. Anything less certain counts as a use, which only ever keeps an import.
 */
function names_used(root: unknown, skip: Array<Node>): Set<string> {
	const used = new Set<string>()
	const skipped = (node: Node) => skip.some((s) => node.start >= s.start && node.end <= s.end)

	function walk(value: unknown, shadowed: Set<string>, parent?: Node, key?: string) {
		if (!value || typeof value !== "object") return
		if (Array.isArray(value)) {
			for (const item of value) walk(item, shadowed, parent, key)
			return
		}
		const node = value as Node
		let scope = shadowed
		if (typeof node.type === "string") {
			if (node.type === "ImportDeclaration") return
			// a type is skipped, but `x as T`, `x!` and `x satisfies T` hold runtime code in `expression`
			if (node.type.startsWith("TS")) {
				walk(node.expression, shadowed, node, "expression")
				return
			}
			if (typeof node.start === "number" && skipped(node)) return
			if (node.type === "Identifier") {
				const property = parent?.type === "MemberExpression" && key === "property"
				const key_name =
					(parent?.type === "Property" || parent?.type === "PropertyDefinition") && key === "key"
				const name = node.name as string
				if (!((property || key_name) && !parent?.computed) && !shadowed.has(name)) {
					used.add(name)
					if (name.startsWith("$")) used.add(name.slice(1))
				}
			}
			if (node.type === "Component" || NAMED.has(node.type))
				used.add(String(node.name).split(".")[0])
			// `<Card>` and `<Card.Title>` in JSX. Not `<section>`, which is the element and no import
			// by that name, nor an attribute's name
			if (node.type === "JSXIdentifier" && !shadowed.has(node.name as string)) {
				const element =
					(parent?.type === "JSXOpeningElement" || parent?.type === "JSXClosingElement") &&
					key === "name" &&
					/^[A-Z_$]/.test(node.name as string)
				const object = parent?.type === "JSXMemberExpression" && key === "object"
				if (element || object) used.add(node.name as string)
			}
			// a function's parameters and a nested block's declarations hide an import of that name
			if (FUNCTIONS.has(node.type) || (node.type === "BlockStatement" && parent))
				scope = new Set([...shadowed, ...declared(node)])
			// `{#each items as text}` hides it in the block, though not in `items`
			if (node.type === "EachBlock") {
				walk(node.expression, shadowed, node, "expression")
				const inner = new Set(shadowed)
				bound(node.context, inner)
				if (typeof node.index === "string") inner.add(node.index)
				for (const [k, child] of Object.entries(node))
					if (!["expression", "parent", "metadata"].includes(k)) walk(child, inner, node, k)
				return
			}
		}
		const next = typeof node.type === "string" ? node : parent
		for (const [k, child] of Object.entries(node))
			if (k !== "parent" && k !== "metadata") walk(child, scope, next, k)
	}

	const { fragment, instance, module } = root as Record<string, unknown>
	for (const part of [fragment, instance, module]) walk(part, new Set())
	return used
}

/**
 * A block component without the `export const schema` of its `<script module>`, and without the
 * imports only that used, or null when it has none to take out.
 *
 * Only the schema entry reads that export; in the app it would ship `@storyblok/schema` and its
 * validators to every visitor. Text is blanked rather than removed, so the component's source map
 * and error positions stay its own. A component that uses `schema` itself, other than in a type,
 * keeps it.
 */
export async function strip_schema(source: string): Promise<string | null> {
	if (!/<script\b[^>]*\bmodule\b/.test(source) || !/\bexport\s+const\s+schema\b/.test(source))
		return null

	const { parse } = await import("svelte/compiler")
	const root = parse(source, { modern: true })
	const body = (root.module?.content as unknown as { body: Array<Node> } | undefined)?.body ?? []

	const declaration = body.find((node) => {
		const declared = node.declaration as Node | null | undefined
		const declarations = declared?.declarations as
			| Array<{ id: Node & { name?: string } }>
			| undefined
		return (
			node.type === "ExportNamedDeclaration" &&
			declared?.type === "VariableDeclaration" &&
			declarations?.length === 1 &&
			declarations[0].id.name === "schema"
		)
	})
	if (!declaration) return null

	const used = names_used(root, [declaration])
	if (used.has("schema")) return null

	// An import only the schema used goes too, or the bundle keeps what it pulls in
	let stripped = blank(source, declaration.start, declaration.end)
	for (const node of body.filter((node) => node.type === "ImportDeclaration")) {
		const specifiers = node.specifiers as Array<Specifier>
		if (!specifiers.length || node.importKind === "type") continue
		const unused = specifiers.filter(
			(specifier) => specifier.importKind !== "type" && !used.has(specifier.local.name)
		)
		if (!unused.length) continue
		if (unused.length === specifiers.length) {
			stripped = blank(stripped, node.start, node.end)
			continue
		}
		for (const specifier of unused) {
			// its comma too, so `{ a, b }` becomes `{ a,   }`, which still parses
			const comma = stripped.slice(specifier.end).match(/^\s*,/)
			stripped = blank(stripped, specifier.start, specifier.end + (comma?.[0].length ?? 0))
		}
	}

	return stripped
}

/** The names a top-level statement of a script declares */
function top_level(node: Node): Set<string> {
	const names = new Set<string>()
	const inner = (node.type.startsWith("Export") ? node.declaration : node) as Node | null
	if (!inner) return names
	if (inner.type === "VariableDeclaration")
		for (const declarator of inner.declarations as Array<Node>) bound(declarator.id, names)
	else if (inner.id) bound(inner.id, names)
	return names
}

/** Whether a statement holds JSX, which a schema is read without anything to compile */
function has_jsx(value: unknown): boolean {
	if (!value || typeof value !== "object") return false
	if (Array.isArray(value)) return value.some(has_jsx)
	const node = value as Node
	if (node.type === "JSXElement" || node.type === "JSXFragment") return true
	return Object.entries(node).some(([key, child]) => key !== "parent" && has_jsx(child))
}

/**
 * A script with only the statements `wanted` and what they use: the imports and declarations
 * they name, and theirs in turn, but for any `left` out. Everything else between `start` and
 * `end` is blanked, newlines kept, so error positions are the file's own.
 */
function only(
	source: string,
	body: Array<Node>,
	wanted: Array<Node>,
	left: (node: Node) => boolean = () => false
): string {
	let out = source
	const used = new Set<string>()
	for (const node of wanted) for (const name of names_used({ module: node }, [])) used.add(name)
	const kept = new Set(wanted)
	for (let grew = true; grew;) {
		grew = false
		for (const node of body) {
			if (kept.has(node) || node.type === "ImportDeclaration" || left(node)) continue
			if (![...top_level(node)].some((name) => used.has(name))) continue
			kept.add(node)
			for (const name of names_used({ module: node }, [])) used.add(name)
			grew = true
		}
	}

	for (const node of body) {
		if (kept.has(node)) continue
		if (node.type !== "ImportDeclaration") {
			out = blank(out, node.start, node.end)
			continue
		}
		const specifiers = node.specifiers as Array<Specifier>
		const unused =
			node.importKind === "type"
				? specifiers
				: specifiers.filter((s) => s.importKind === "type" || !used.has(s.local.name))
		// an import for its effect alone, a stylesheet's say, is the component's and goes with it
		if (unused.length === specifiers.length) {
			out = blank(out, node.start, node.end)
			continue
		}
		for (const specifier of unused) {
			const comma = out.slice(specifier.end).match(/^\s*,/)
			out = blank(out, specifier.start, specifier.end + (comma?.[0].length ?? 0))
		}
	}
	return out
}

/** A script with only its `export const schema` and what that uses */
const schema_only = (source: string, body: Array<Node>) =>
	only(
		source,
		body,
		body.filter((node) => top_level(node).has("schema"))
	)

/**
 * A component's `<script module>` with only its `export const schema` and what that uses: the
 * imports and declarations it names, and theirs in turn. The rest of the script may need the app,
 * as `$app/state` or a component does, and the schema entry runs it outside one. Everything else
 * in the file is blanked, newlines kept, so error positions are the file's own.
 */
export async function schema_module(source: string): Promise<string> {
	const { parse } = await import("svelte/compiler")
	const root = parse(source, { modern: true })
	const module = root.module?.content as unknown as (Node & { body: Array<Node> }) | undefined
	if (!module) return ""
	const script = blank(source.slice(0, module.end), 0, module.start)
	// a module script with no schema is served whole, as whatever it exports is what was asked for
	if (!module.body.some((node) => top_level(node).has("schema"))) return script
	return schema_only(script, module.body)
}

/** A `.tsx`, `.jsx` or `.ts` file as a tree: positions on every node, TypeScript's and JSX's among them */
export type Parse = (source: string) => { body: Array<unknown> }

/** Whether a file may hold a block's schema, told without parsing it */
export const may_hold_schema = (source: string) => /\bexport\s+const\s+schema\b/.test(source)

/**
 * A React component's file with only its `export const schema` and what that uses. The component
 * itself, its hooks, stylesheets and `"use client"` are blanked, so the schema is read without
 * anything of the component running; what's left holds no JSX, and is TypeScript still.
 *
 * A file with no schema of its own is one a schema may be built from, a list of options kept
 * beside a component say: it gives what it exports that holds no JSX, and what that uses.
 */
export function component_schema(source: string, parse: Parse): string {
	const body = parse(source).body as Array<Node>
	if (body.some((node) => top_level(node).has("schema"))) return schema_only(source, body)
	const exported = body.filter((node) => node.type.startsWith("Export") && !has_jsx(node))
	return only(source, body, exported, has_jsx)
}

/**
 * A React component's file without its `export const schema`, and without the imports only that
 * used, or null when there's nothing to take out. As `strip_schema` is for a Svelte component:
 * in the app the export would ship `@storyblok/schema` and its validators to every visitor of a
 * Client Component. A component that uses `schema` itself, other than in a type, keeps it.
 */
export function strip_component_schema(source: string, parse: Parse): string | null {
	if (!may_hold_schema(source)) return null
	const body = parse(source).body as Array<Node>
	const declaration = body.find((node) => {
		const declared = node.declaration as Node | null | undefined
		return (
			node.type === "ExportNamedDeclaration" &&
			declared?.type === "VariableDeclaration" &&
			top_level(node).has("schema") &&
			(declared.declarations as Array<Node>).length === 1
		)
	})
	if (!declaration) return null

	if (names_used({ module: body }, [declaration]).has("schema")) return null

	// what the schema was built from goes with it, where nothing else uses it: a list of options,
	// a set of fields shared between blocks. Left behind, it would keep the imports it was made with
	const built_from = new Set<Node>()
	const reached = names_used({ module: declaration }, [])
	for (let grew = true; grew;) {
		grew = false
		for (const node of body) {
			if (built_from.has(node) || node === declaration) continue
			if (node.type !== "VariableDeclaration" && node.type !== "FunctionDeclaration") continue
			if (![...top_level(node)].some((name) => reached.has(name))) continue
			built_from.add(node)
			for (const name of names_used({ module: node }, [])) reached.add(name)
			grew = true
		}
	}
	const gone = [declaration]
	for (let grew = true; grew;) {
		grew = false
		for (const node of built_from) {
			if (gone.includes(node)) continue
			// by anything but itself, and what's already going
			const elsewhere = names_used({ module: body }, [...gone, node])
			if ([...top_level(node)].some((name) => elsewhere.has(name))) continue
			gone.push(node)
			grew = true
		}
	}

	const used = names_used({ module: body }, gone)
	let stripped = source
	for (const node of gone) stripped = blank(stripped, node.start, node.end)
	for (const node of body.filter((node) => node.type === "ImportDeclaration")) {
		const specifiers = node.specifiers as Array<Specifier>
		if (!specifiers.length || node.importKind === "type") continue
		const values = specifiers.filter((specifier) => specifier.importKind !== "type")
		const unused = values.filter((specifier) => !used.has(specifier.local.name))
		if (!unused.length) continue
		// with only types left it's no import at all, and is taken out whole rather than left to a
		// compiler that keeps `import {} from` for its effect
		if (unused.length === values.length) {
			stripped = blank(stripped, node.start, node.end)
			continue
		}
		for (const specifier of unused) {
			const comma = stripped.slice(specifier.end).match(/^\s*,/)
			stripped = blank(stripped, specifier.start, specifier.end + (comma?.[0].length ?? 0))
		}
	}
	return stripped
}
