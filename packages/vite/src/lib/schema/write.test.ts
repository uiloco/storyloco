import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { generate_types } from "./generate.js"
import type { Component } from "./local.js"
import { generate, kit_of } from "./write.js"

const components: Array<Component> = [
	{ name: "page", is_root: true, schema: { title: { type: "text" } } },
	{ name: "author", schema: { posts: { type: "options", source: "internal_stories" } } },
]

const roots: Array<string> = []
async function project(dependencies: Record<string, string>) {
	const root = await mkdtemp(path.join(tmpdir(), "storyloco-write-"))
	roots.push(root)
	await writeFile(path.join(root, "package.json"), JSON.stringify({ dependencies }))
	return root
}

const fetch_was = globalThis.fetch
afterEach(async () => {
	globalThis.fetch = fetch_was
	for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

test("a React site's types register with its own kit, Svelte's with Svelte's", () => {
	const svelte = generate_types(components, "/site/lib/components.schema.ts", "/site")
	expect(svelte).toContain('import type {} from "storyloco"')
	expect(svelte).toContain(
		'declare module "storyloco" { interface Registry extends ContentTypes {} }'
	)

	const react = generate_types(
		components,
		"/site/lib/components.schema.ts",
		"/site",
		undefined,
		true,
		"storyloco/react"
	)
	expect(react).toContain('import type {} from "storyloco/react"')
	expect(react).toContain(
		'declare module "storyloco/react" { interface Registry extends ContentTypes {} }'
	)
	expect(react).toContain('import("storyloco/react").Story<import("storyloco/react").Content>')
	// nothing left pointing at the entry a React site can't read
	expect(react).not.toMatch(/"storyloco"[^/]/)
})

test("the kit is the project's: React's where there's React and no Svelte", async () => {
	expect(await kit_of(await project({ next: "16", react: "19" }))).toBe("storyloco/react")
	expect(await kit_of(await project({ svelte: "5", "@sveltejs/kit": "2" }))).toBe("storyloco")
	expect(await kit_of(await project({ svelte: "5", react: "19" }))).toBe("storyloco")
	expect(await kit_of("/nowhere/at/all")).toBe("storyloco")
})

test("the space's components are written beside the project's code, once", async () => {
	const root = await project({ next: "16" })
	const asked: Array<string> = []
	globalThis.fetch = (async (url: string, init: { headers: Record<string, string> }) => {
		asked.push(`${url} ${init.headers.Authorization}`)
		return Response.json({ components })
	}) as unknown as typeof fetch
	const env = { STORYBLOK_PERSONAL_ACCESS_TOKEN: "pat", STORYBLOK_SPACE_ID: "123" }

	const first = await generate({ root, env })
	expect(asked).toEqual(["https://mapi.storyblok.com/v1/spaces/123/components pat"])
	expect(first).toMatchObject({
		changed: true,
		count: 2,
		output: path.join(root, "lib/components.schema.ts"),
	})
	const written = await readFile(first.output, "utf8")
	expect(written).toContain("export interface Page")
	expect(written).toContain('declare module "storyloco/react"')

	// read again, it's the same: nothing's rewritten for a watcher to see
	expect((await generate({ root, env })).changed).toBe(false)
})

test("without a token or a schema in code, it says what's missing", async () => {
	const root = await project({ next: "16" })
	const env = { STORYBLOK_PERSONAL_ACCESS_TOKEN: "", STORYBLOK_SPACE_ID: "" }
	expect(generate({ root, env })).rejects.toThrow(/STORYBLOK_PERSONAL_ACCESS_TOKEN/)
})
