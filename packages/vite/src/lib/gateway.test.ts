import { describe, expect, it } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { entry, install } from "./cloudflare_adapter"
import { gateway, type Through } from "./gateway"
import { EDITORS, PREVIEW, chosen } from "./middleware"

const SITE = "https://site.test"

/** What the gateway asked the site behind it for, and how */
function asked(
	path: string,
	init: RequestInit = {},
	...rest: Parameters<typeof gateway> extends [unknown, ...infer R] ? R : never
) {
	let seen: { url: string; through: Through } | undefined
	const handle = gateway(
		(request, through) => {
			seen = { url: request.url.slice(SITE.length), through }
			return new Response("ok")
		},
		...rest
	)
	void handle(new Request(SITE + path, init))
	return seen!
}

describe("gateway", () => {
	it("keeps a page under its own address", () => {
		expect(asked("/about")).toEqual({ url: "/about", through: { key: "site.test/about" } })
		expect(asked("/news?page=2")).toEqual({
			url: "/news?page=2",
			through: { key: "site.test/news?page=2" },
		})
	})

	it("keeps a link with tracking parameters under its page's key, and asks the site for the page", () => {
		expect(asked("/about?gclid=abc&utm_source=x")).toEqual({
			url: "/about",
			through: { key: "site.test/about" },
		})
		expect(asked("/news?page=2&fbclid=abc").through).toEqual({ key: "site.test/news?page=2" })
	})

	it("never keeps an editor's request, a preview's, or a write", () => {
		const editor = asked("/about?gclid=a", { headers: { cookie: "sl_editor=1" } })
		expect(editor).toEqual({ url: "/about?_storyloco=1", through: { kept: false } })
		expect(asked("/about", { headers: { cookie: "storyblok_preview=1" } }).through).toEqual({
			kept: false,
		})
		expect(asked("/about?_storyblok=123").through).toEqual({ kept: false })
		expect(asked("/about?_storyloco=1").through).toEqual({ kept: false })
		expect(asked("/about?gclid=a", { method: "POST" })).toEqual({
			url: "/about?gclid=a",
			through: { kept: false },
		})
	})

	it("keeps a visitor's choice under a key of its own", () => {
		const keys = [PREVIEW, EDITORS, chosen({ cookie: "location", shared: "all" })]
		const init = { headers: { cookie: "location=london" } }
		expect(asked("/about?gclid=a", init, keys)).toEqual({
			url: "/about?_location=london",
			through: { key: "site.test/about?_location=london" },
		})
		expect(asked("/about", { headers: { cookie: "location=all" } }, keys).through).toEqual({
			key: "site.test/about",
		})
	})

	it("leaves every parameter in the key when told to", () => {
		expect(asked("/about?gclid=a", {}, undefined, { tracking: false }).through).toEqual({
			key: "site.test/about?gclid=a",
		})
	})
})

describe("the cached adapter", () => {
	it("writes an entry with the site's keys and tracking list", () => {
		const source = entry({
			keys: [
				{ cookie: "location", shared: "all" },
				{ cookies: [/^session$/], param: "_in" },
			],
			tracking: ["campaign", /^utm_/],
		})
		expect(source).toContain(
			'cached(site, [PREVIEW, EDITORS, chosen({"cookie":"location","shared":"all"}), { cookies: [/^session$/], param: "_in" }], { tracking: ["campaign", /^utm_/] })'
		)
		expect(entry()).toContain("cached(site, [PREVIEW, EDITORS])\n")
		expect(entry({ tracking: false })).toContain("{ tracking: false }")
	})

	it("moves the built Worker behind the gateway and turns the cache on for it alone", () => {
		const output = mkdtempSync(join(tmpdir(), "storyloco-"))
		const from = mkdtempSync(join(tmpdir(), "storyloco-dist-"))
		mkdirSync(join(output, "bundle"))
		writeFileSync(join(output, "bundle/index.js"), "export default {}")
		writeFileSync(
			join(output, "worker.config.json"),
			JSON.stringify({ name: "site", exports: { Other: { type: "worker" } } })
		)
		for (const file of ["cloudflare.js", "gateway.js", "middleware.js"])
			writeFileSync(join(from, file), "")

		install({ output }, from)

		expect(readFileSync(join(output, "bundle/site.js"), "utf8")).toBe("export default {}")
		expect(readFileSync(join(output, "bundle/index.js"), "utf8")).toContain(
			'from "./storyloco/cloudflare.js"'
		)
		expect(readFileSync(join(output, "bundle/storyloco/gateway.js"), "utf8")).toBe("")
		expect(JSON.parse(readFileSync(join(output, "worker.config.json"), "utf8"))).toEqual({
			name: "site",
			exports: {
				Other: { type: "worker" },
				default: { type: "worker", cache: { enabled: false } },
				Site: { type: "worker", cache: { enabled: true } },
			},
		})
	})

	it("says so when there's no Worker to put it in front of", () => {
		expect(() => install({ output: mkdtempSync(join(tmpdir(), "storyloco-")) })).toThrow(
			/no Worker/
		)
	})
})
