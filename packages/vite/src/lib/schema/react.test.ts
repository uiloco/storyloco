import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { discover } from "./discover.js"
import { load_project } from "./project.js"
import { component_schema, strip_component_schema, type Parse } from "./strip.js"
import { component_parser } from "./vite.js"

const parse: Parse = component_parser("hero.tsx")

const HERO = `"use client"
import { useState } from "react"
import Image from "next/image"
import styles from "./hero.module.css"
import "./hero.css"
import { attrs } from "storyloco/react"
import { block, text, asset, option, type Props } from "storyloco/schema"
import { tones, type Tone } from "./tones"

const options = tones.map((tone) => ({ name: tone, value: tone }))

export const schema = block("hero", {
	headline: text({ required: true }),
	photo: asset(),
	tone: option({ options }),
})

type Extra = { tone?: Tone }

export default function Hero({ blok }: Props<typeof schema, Extra>) {
	const [count] = useState(0)
	return (
		<section {...attrs(blok)} className={styles.hero}>
			<Image src="" alt="" />
			<h1>{blok.headline}</h1>
			{count}
		</section>
	)
}
`

test("a component's schema is read without the component: only what the schema uses is left", () => {
	const only = component_schema(HERO, parse)
	// positions are the file's own
	expect(only.split("\n")).toHaveLength(HERO.split("\n").length)
	expect(only).toContain('export const schema = block("hero"')
	expect(only).toContain("const options = tones.map")
	expect(only).toMatch(/import \{\s+block, text, asset, option,?\s+\} from "storyloco\/schema"/)
	expect(only).toMatch(/import \{ tones,?\s+\} from "\.\/tones"/)
	for (const gone of [
		"use client",
		"react",
		"next/image",
		"hero.module.css",
		"hero.css",
		"Hero",
		"<section",
		"Extra",
		"attrs",
	])
		expect(only).not.toContain(gone)
})

test("a component without a schema, or one that only mentions the word, leaves nothing to read", () => {
	expect(component_schema("export default function Card() { return <div /> }", parse).trim()).toBe(
		""
	)
	const mentions =
		"// export const schema is elsewhere\nexport default function Card() { return <div /> }\n"
	expect(component_schema(mentions, parse).trim()).toBe("// export const schema is elsewhere")
})

test("a file with no schema gives what it exports that holds no JSX, for a schema built from it", () => {
	const source = `"use client"
import { useState } from "react"
import "./button.css"
import { cva } from "./cva"
const base = "button"
export const SIZES = ["s", "m"] as const
export const variants = cva(base)
export const ICONS = { star: <b>*</b> }
export type Size = (typeof SIZES)[number]
export function useOpen() { return useState(false) }
export default function Button() { return <button className={variants()} /> }
`
	const only = component_schema(source, parse)
	expect(only.split("\n")).toHaveLength(source.split("\n").length)
	for (const kept of [
		"export const SIZES",
		"export const variants",
		'const base = "button"',
		"cva",
	])
		expect(only).toContain(kept)
	for (const gone of ["use client", "button.css", "ICONS", "<b>", "Button", "<button"])
		expect(only).not.toContain(gone)
})

test("an element's own name is no use of an import by that name, nor is an attribute's", () => {
	const source = `import { block, section, table, text } from "storyloco/schema"
import * as ui from "./ui"
export const schema = block("hero", { a: text(), b: section(), c: table() })
export function Hero() { return <section title="x"><table schema="y" /><ui.Card /></section> }
`
	const stripped = strip_component_schema(source, parse)!
	expect(stripped).not.toContain("storyloco/schema")
	expect(stripped).toContain(`import * as ui from "./ui"`)
	expect(stripped).toContain("<section")
})

test("in the app a component loses its schema, and the imports only that used", () => {
	const stripped = strip_component_schema(HERO, parse)!
	expect(stripped.split("\n")).toHaveLength(HERO.split("\n").length)
	expect(stripped).not.toContain("block(")
	expect(stripped).not.toContain("storyloco/schema")
	expect(stripped).not.toContain("./tones")
	// what the component uses stays, its directive and stylesheet too
	for (const kept of [
		'"use client"',
		"useState",
		"next/image",
		"hero.module.css",
		'"./hero.css"',
		"storyloco/react",
		"<section",
	])
		expect(stripped).toContain(kept)
	// what the schema was built from goes with it
	expect(stripped).not.toContain("const options")
	// and the types that named it are a type checker's business, which reads the file itself
	expect(stripped).toContain("Props<typeof schema, Extra>")
})

test("what the schema shares with the component stays for the component", () => {
	const shared = `import { block, option } from "storyloco/schema"
import { tones } from "./tones"
const sizes = ["s", "m"]
const options = tones.map((tone) => ({ name: tone, value: tone }))
export const schema = block("hero", { tone: option({ options }), size: option({ options: sizes }) })
export default function Hero() { return <p>{sizes.join()}</p> }
`
	const stripped = strip_component_schema(shared, parse)!
	expect(stripped).toContain('const sizes = ["s", "m"]')
	expect(stripped).not.toContain("const options")
	expect(stripped).not.toContain("./tones")
	expect(stripped).not.toContain("storyloco/schema")
})

test("a component that uses its schema at runtime keeps it, and one with none is left alone", () => {
	const uses = `import { block, text } from "storyloco/schema"
export const schema = block("note", { text: text() })
export default function Note() { return <p>{schema.name}</p> }
`
	expect(strip_component_schema(uses, parse)).toBeNull()
	expect(strip_component_schema("export default () => <div />", parse)).toBeNull()
})

const roots: Array<string> = []
afterEach(async () => {
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})
async function project(files: Record<string, string>) {
	const root = await mkdtemp(path.join(tmpdir(), "storyloco-react-"))
	roots.push(root)
	for (const [name, content] of Object.entries(files)) {
		await mkdir(path.dirname(path.join(root, name)), { recursive: true })
		await writeFile(path.join(root, name), content)
	}
	return root
}

/** Plain objects, as `block()` makes them, so the fixtures need nothing installed */
const DEFINE = `const block = (name: string, fields: Record<string, object>, options = {}) => ({ name, fields: Object.entries(fields).map(([name, field]) => ({ name, ...field })), ...options })
const text = (options = {}) => ({ type: "text", ...options })
`
/** A fixture reads as a block's file by this import, which is only a type's, so it resolves nowhere */
const MARK = `import type {} from "storyloco/schema"\n`

test("blocks are found beside their components, in a component's own file or one next to it", async () => {
	const root = await project({
		"package.json": "{}",
		"app/page.tsx": "export default function Page() { return null }",
		"blocks/hero.tsx": `"use client"
import { useState } from "react"
import styles from "./hero.module.css"
${MARK}${DEFINE}
import { label } from "@/lib/labels"
export const schema = block("hero", { headline: text({ display_name: label }) })
export default function Hero() {
	useState(0)
	return <section className={styles.hero} />
}
`,
		"blocks/page.schema.ts": `${MARK}${DEFINE}export const schema = block("page", { title: text() }, { is_root: true })\n`,
		"blocks/page.tsx": "export default function Page() { return <main /> }",
		"lib/labels.ts": 'export const label = "Headline"',
		// a validation schema, which isn't a block's
		"lib/contact.schema.ts": 'import { z } from "zod"\nexport const schema = z.object({})\n',
		"node_modules/pkg/block.tsx": `${MARK}export const schema = { name: "installed", fields: [] }\n`,
		".next/server/hero.tsx": `${MARK}export const schema = { name: "built", fields: [] }\n`,
		"blocks/hero.test.tsx": `${MARK}export const schema = { name: "tested", fields: [] }\n`,
	})
	expect((await discover(root)).map((file) => path.relative(root, file))).toEqual([
		"blocks/hero.tsx",
		"blocks/page.schema.ts",
	])

	const loaded = await load_project(root)
	expect(loaded?.entry).toBeUndefined()
	expect(loaded?.local.components.map((component) => component.name).sort()).toEqual([
		"hero",
		"page",
	])
	const hero = loaded?.local.components.find((component) => component.name === "hero")
	// read through the project's `@/` alias, with nothing of the component run: react and the
	// stylesheet it imports aren't even installed here
	expect(hero?.schema.headline).toMatchObject({ type: "text", display_name: "Headline" })
	expect(loaded?.local.dependencies.some((file) => file.endsWith("lib/labels.ts"))).toBe(true)
})

test("a block's schema can be built from what a component's file with no schema exports", async () => {
	const root = await project({
		"package.json": "{}",
		"app/page.tsx": "",
		"components/button.tsx": `import "./button.css"\nexport const SIZES = ["small", "large"]\nexport function Button() { return <button /> }\n`,
		"blocks/hero.tsx": `${MARK}import { SIZES } from "@/components/button"\nexport const schema = { name: "hero", fields: SIZES.map((name) => ({ name, type: "text" })) }\nexport function Hero() { return <b /> }\n`,
	})
	const loaded = await load_project(root)
	expect(Object.keys(loaded?.local.components[0].schema ?? {})).toEqual(["small", "large"])
})

test("an entry wins over what's beside the components, and false is the space's own", async () => {
	const root = await project({
		"package.json": "{}",
		"app/page.tsx": "",
		"schema.ts": `export const schema = { blocks: { only: { name: "only", fields: [] } } }\n`,
		"blocks/hero.tsx": `${MARK}export const schema = { name: "hero", fields: [] }\n`,
	})
	const loaded = await load_project(root)
	expect(loaded?.entry).toBe(path.join(root, "schema.ts"))
	expect(loaded?.local.components.map((component) => component.name)).toEqual(["only"])
	expect(await load_project(root, false)).toBeNull()
})

test("an entry can glob its blocks from their components", async () => {
	const root = await project({
		"package.json": "{}",
		"app/page.tsx": "",
		"schema.ts": `export const schema = { blocks: import.meta.glob("./blocks/*.tsx", { eager: true, import: "schema" }) }\n`,
		"blocks/hero.tsx": `import "./hero.css"\n${MARK}export const schema = { name: "hero", fields: [{ name: "headline", type: "text" }] }\nexport default () => <h1 />\n`,
	})
	const loaded = await load_project(root)
	expect(loaded?.local.components.map((component) => component.name)).toEqual(["hero"])
})

test("two files defining one block, or a schema that isn't a block, are said by name", async () => {
	const twice = await project({
		"package.json": "{}",
		"a/hero.tsx": `${MARK}export const schema = { name: "hero", fields: [] }\n`,
		"b/hero.tsx": `${MARK}export const schema = { name: "hero", fields: [] }\n`,
	})
	await expect(load_project(twice)).rejects.toThrow(/both define the block "hero"/)
	const wrong = await project({
		"package.json": "{}",
		"a/all.ts": `${MARK}export const schema = { blocks: {} }\n`,
	})
	await expect(load_project(wrong)).rejects.toThrow(/isn't a block/)
})

test("no entry and no blocks is no schema in code", async () => {
	expect(await load_project(await project({ "package.json": "{}", "app/page.tsx": "" }))).toBeNull()
})

test("the helpers under one name are read, and leave with the schema", () => {
	const source = `import { attrs, richtext } from "storyloco/react"
import { s, type Props } from "storyloco/schema"

export const schema = s.block("hero", { headline: s.text({ required: true }), text: s.richtext() })

export function Hero({ blok }: Props<"hero">) {
	return <section {...attrs(blok)} dangerouslySetInnerHTML={{ __html: richtext(blok.text) }} />
}
`
	const only = component_schema(source, parse)
	expect(only).toContain(`from "storyloco/schema"`)
	expect(only).toContain("s.richtext()")
	expect(only).not.toContain("storyloco/react")
	const shipped = strip_component_schema(source, parse)!
	// the component's own `richtext` is the one that stays
	expect(shipped).toContain("richtext(blok.text)")
	expect(shipped).not.toContain("storyloco/schema")
	expect(shipped).not.toContain("s.block")
})
