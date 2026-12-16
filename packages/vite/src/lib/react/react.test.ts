import { describe, expect, test } from "bun:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { attrs, editable } from "./attrs.js"
import { Block, Blocks } from "./block.js"
import { StoryblokClient } from "./client.js"
import { image } from "./image.js"

const marked = (blok: Record<string, unknown>) => ({
	...blok,
	_editable: `<!--#storyblok#${JSON.stringify({ name: blok.component, space: "1", uid: blok._uid, id: "42" })}-->`,
})

describe("attrs", () => {
	test("a draft's blok is found by Storyblok's editor and storyloco's alike", () => {
		const given = attrs(marked({ _uid: "a1", component: "hero" }))
		expect(given["data-blok-uid"]).toBe("42-a1")
		expect(JSON.parse(given["data-blok-c"]!)).toEqual({
			name: "hero",
			space: "1",
			uid: "a1",
			id: "42",
		})
	})

	test("a published blok carries nothing but its anchor", () => {
		expect(attrs({ _uid: "a1", anchor: "top" })).toEqual({ id: "top" })
		expect(attrs({ _uid: "a1", anchor: "" })).toEqual({ id: undefined })
	})

	test("an `_editable` that isn't Storyblok's is left alone", () => {
		expect(editable({ _editable: "<!-- something else -->" })).toEqual({})
		expect(editable({ _editable: "<!--#storyblok#{not json-->" })).toEqual({})
		expect(editable(null)).toEqual({})
	})
})

describe("image", () => {
	const photo = { filename: "https://a.storyblok.com/f/1/1600x900/abc/photo.jpg", alt: "A photo" }

	test("an asset is an img's props, as React spells them", () => {
		const props = image(photo, { width: 800, height: 450 })!
		expect(props.src).toContain("/m/800x450")
		expect(props.srcSet).toContain(" 100w")
		expect(props.alt).toBe("A photo")
		expect(props.loading).toBe("lazy")
		expect(props.style).toMatchObject({ "--aspect": "800/450" })
	})

	test("a focal point is where the crop looks", () => {
		const props = image({ ...photo, focus: "800x300:801x301" })!
		expect(props.style?.objectPosition).toBe("50.03% 33.39%")
	})

	test("what the site passes wins, and its style is kept", () => {
		const props = image(photo, { loading: "eager", alt: "Mine", style: { borderRadius: 4 } })!
		expect(props.loading).toBe("eager")
		expect(props.alt).toBe("Mine")
		expect(props.style).toMatchObject({ borderRadius: 4 })
	})

	test("an empty field spreads nothing", () => {
		expect(image(null)).toBeUndefined()
		expect(image({ filename: "" })).toBeUndefined()
		expect(image.exists(photo)).toBe(true)
	})
})

describe("Block", () => {
	const Hero = ({ blok, tone }: { blok: { headline: string }; tone?: string }) =>
		createElement("h1", { ...attrs(blok), className: tone }, blok.headline)
	const Page = ({ blok }: { blok: { body: Array<{ _uid: string }> } }) =>
		createElement("main", null, createElement(Blocks, { bloks: blok.body, tone: "loud" }))

	test("a blok renders through the component registered for it, other props beside it", () => {
		new StoryblokClient({ token: "t", components: { hero: Hero, page: Page } })
		const blok = {
			component: "page",
			body: [
				{ _uid: "1", component: "hero", headline: "One" },
				{ _uid: "2", component: "hero", headline: "Two" },
			],
		}
		const html = renderToStaticMarkup(createElement(Block, { blok }))
		expect(html).toBe('<main><h1 class="loud">One</h1><h1 class="loud">Two</h1></main>')
	})

	test("an alias renders through another component's", () => {
		const client = new StoryblokClient({
			token: "t",
			components: { hero: Hero },
			aliases: { banner: "hero" },
		})
		expect(client.component("banner")).toBe(Hero)
		const blok = { component: "banner", headline: "Aliased" }
		const html = renderToStaticMarkup(createElement(Block, { blok }))
		expect(html).toBe("<h1>Aliased</h1>")
	})

	test("a block with no component renders nothing, and says so once", () => {
		new StoryblokClient({ token: "t", components: {} })
		const said: Array<unknown> = []
		const error = console.error
		console.error = (...args) => void said.push(args)
		try {
			const blok = { component: "unbuilt" }
			expect(renderToStaticMarkup(createElement(Block, { blok }))).toBe("")
			expect(renderToStaticMarkup(createElement(Block, { blok }))).toBe("")
		} finally {
			console.error = error
		}
		expect(said).toHaveLength(1)
		expect(renderToStaticMarkup(createElement(Block, { blok: null }))).toBe("")
		expect(renderToStaticMarkup(createElement(Blocks, { bloks: undefined }))).toBe("")
	})

	test("a story's template falls back to the page's", () => {
		const client = new StoryblokClient({ token: "t", components: { page: Page } })
		const story = (component: string) => ({ content: { component } }) as never
		expect(client.template(story("page"))).toBe(Page)
		expect(client.template(story("brand_new"))).toBe(Page)
		expect(client.template(null)).toBeNull()
	})
})

describe("StoryblokClient", () => {
	test("the token is the one given, or the environment's", () => {
		const before = process.env.STORYBLOK_ACCESS_TOKEN
		process.env.STORYBLOK_ACCESS_TOKEN = "from-env"
		try {
			expect(new StoryblokClient().token).toBe("from-env")
			expect(new StoryblokClient({ token: "given" }).token).toBe("given")
		} finally {
			if (before === undefined) delete process.env.STORYBLOK_ACCESS_TOKEN
			else process.env.STORYBLOK_ACCESS_TOKEN = before
		}
	})

	test("a client costs nothing until it reads, and then says what it's missing", async () => {
		const before = { ...process.env }
		for (const name of Object.keys(process.env))
			if (/STORYBLOK/.test(name)) delete process.env[name]
		try {
			const client = new StoryblokClient()
			expect(client.get("cdn/stories/home")).rejects.toThrow(/STORYBLOK_ACCESS_TOKEN/)
		} finally {
			Object.assign(process.env, before)
		}
	})

	test("an eager glob registers each file as the block it's named for", () => {
		const Hero = () => null
		const Grid = () => null
		const Page = () => null
		const client = new StoryblokClient({
			components: {
				"../blocks/hero.tsx": { Hero, schema: { name: "hero" } },
				"../blocks/FeatureGrid.tsx": { default: Grid },
				"../blocks/page/index.tsx": { Page, Sidebar: () => null },
				"../blocks/logo-cloud.tsx": { LogoCloud: Hero, helper: () => null },
				"../blocks/utils.ts": { cn: () => "", format: () => "" },
			},
		})
		expect(client.component("hero")).toBe(Hero)
		// a file named as components are renders the block Storyblok names in its own way
		expect(client.component("feature_grid")).toBe(Grid)
		expect(client.component("page")).toBe(Page)
		expect(client.component("logo_cloud")).toBe(Hero)
		// a file beside the blocks that isn't one is nobody's component
		expect(client.component("utils")).toBeUndefined()
	})

	test("a file beside a block's own never takes its place, whichever the glob lists last", () => {
		const Hero = () => null
		const Helper = () => null
		const Card = () => null
		const client = new StoryblokClient({
			components: {
				"../blocks/hero.client.tsx": { default: Helper },
				"../blocks/hero.tsx": { Hero },
				"../blocks/hero.utils.tsx": { Wrap: Helper },
				"../blocks/hero.stories.tsx": { Primary: Helper },
				// with no file of the block's own, the one named for it is taken
				"../blocks/card.client.tsx": { Card },
			},
		})
		expect(client.component("hero")).toBe(Hero)
		expect(client.component("card")).toBe(Card)
	})

	test("a content type with no component renders as the page, however its file is named", () => {
		const Page = () => null
		const client = new StoryblokClient({ components: { "../blocks/Page.tsx": { default: Page } } })
		expect(client.template({ content: { component: "landing" } } as never)).toBe(Page)
	})

	test("components by name still register, with a glob of one export beside them", () => {
		const Hero = () => null
		const Card = Object.assign(() => null, {})
		const client = new StoryblokClient({
			components: { hero: Hero, "./blocks/card.tsx": Card },
			aliases: { banner: "hero" },
		})
		expect(client.component("hero")).toBe(Hero)
		expect(client.component("banner")).toBe(Hero)
		expect(client.component("card")).toBe(Card)
		expect(() => new StoryblokClient({ components: { hero: "Hero" } })).toThrow(
			/can't render|isn't something/
		)
	})

	test("a glob that isn't eager says what it needs", () => {
		expect(
			() => new StoryblokClient({ components: { "../blocks/hero.tsx": () => Promise.resolve({}) } })
		).toThrow(/eager: true/)
	})
})
