import { afterEach, describe, expect, test } from "bun:test"
import { storyloco } from "./config.js"
import { stripped } from "./schema_strip.js"

const SERVER = "phase-production-server"
const BUILD = "phase-production-build"

const env = { ...process.env }
afterEach(() => {
	for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name]
	Object.assign(process.env, env)
})

type Rule = { loaders: Array<string>; as: string }

describe("storyloco/next/config", () => {
	test("a site's config comes through, with the loader that leaves schemas out", async () => {
		const config = await storyloco(
			{ reactStrictMode: true, turbopack: { rules: { "*.svg": { loaders: ["svgr"] } } } },
			{ types: false }
		)(SERVER, {} as never)
		expect(config.reactStrictMode).toBe(true)
		const rules = config.turbopack.rules as Record<string, Array<Rule>>
		expect(rules["*.svg"]).toEqual({ loaders: ["svgr"] } as never)
		expect(rules["*.tsx"][0].loaders[0]).toMatch(/schema_loader\.cjs$/)
		expect(rules["*.tsx"][0].as).toBe("*.tsx")
		expect(rules["*.jsx"][0].as).toBe("*.jsx")
	})

	test("a site's own rule for its components runs after the schema's gone", async () => {
		const theirs = { loaders: ["theirs"] }
		const config = await storyloco({ turbopack: { rules: { "*.tsx": theirs } } }, { types: false })(
			SERVER,
			{} as never
		)
		expect((config.turbopack.rules as Record<string, Array<unknown>>)["*.tsx"][1]).toBe(theirs)
	})

	test("a config that's a function is asked, and its webpack still runs", async () => {
		let asked = ""
		const config = await storyloco(
			(phase: string) => {
				asked = phase
				return { webpack: (bundle: { mine?: boolean }) => ({ ...bundle, mine: true }) }
			},
			{ types: false }
		)(SERVER, {} as never)
		expect(asked).toBe(SERVER)
		const bundle = config.webpack!({ module: { rules: [{ test: /\.css$/ }] } }, {})
		expect(bundle.mine).toBe(true)
		expect(bundle.module.rules).toHaveLength(2)
		expect(bundle.module.rules[0].enforce).toBe("pre")
	})

	test("what a host says of the deployment as it builds is kept for the site that runs", async () => {
		process.env.WORKERS_CI_BRANCH = "feature/hero"
		const built = await storyloco({ env: { MINE: "1" } }, { types: false })(BUILD, {} as never)
		expect<object>(built.env).toEqual({ MINE: "1", STORYLOCO_DEPLOYMENT: "staging" })
		process.env.WORKERS_CI_BRANCH = "main"
		const live = await storyloco({}, { types: false })(BUILD, {} as never)
		expect(live.env).toEqual({ STORYLOCO_DEPLOYMENT: "production" })
		// a server reading its config says nothing new, and a host that says nothing leaves it unsaid
		const served = await storyloco({}, { types: false })(SERVER, {} as never)
		expect(served.env).toEqual({})
		delete process.env.WORKERS_CI_BRANCH
		expect((await storyloco({}, { types: false })(BUILD, {} as never)).env).toEqual({})
	})
})

describe("the schema loader", () => {
	test("a component without a schema is left exactly as it is", async () => {
		const source = `export function Hero() { return <h1>Hi</h1> }\n`
		expect(await stripped(source, "/site/blocks/hero.tsx")).toBe(source)
	})

	test("a block's schema, and what only it used, is gone from what's built", async () => {
		const source = [
			`"use client"`,
			`import { useState } from "react"`,
			`import { block, text, type Props } from "storyloco/schema"`,
			`const shown = { display_name: "Label" }`,
			`export const schema = block("counter", { label: text(shown) })`,
			`export default function Counter({ blok }: Props<"counter">) {`,
			`	const [count] = useState(0)`,
			`	return <b>{blok.label}{count}</b>`,
			`}`,
		].join("\n")
		const out = await stripped(source, "/site/blocks/counter.tsx")
		expect(out).not.toContain("block(")
		expect(out).not.toContain("storyloco/schema")
		expect(out).not.toContain("display_name")
		expect(out).toContain(`"use client"`)
		expect(out).toContain("export default function Counter")
		// line for line, so an error still points where it happened
		expect(out.split("\n")).toHaveLength(source.split("\n").length)
	})
})
