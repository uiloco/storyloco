import { describe, expect, test } from "bun:test"
import { createElement, type ReactNode } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { richtext } from "../core.js"
import { StoryblokClient } from "./client.js"
import { RichText } from "./richtext.js"

type Doc = Parameters<typeof richtext>[0]

const t = (text: string, ...marks: Array<object>) => ({
	type: "text",
	text,
	...(marks.length && { marks }),
})
const p = (...content: Array<object>) => ({ type: "paragraph", content })
const link = (attrs: object) => ({ type: "link", attrs })

const doc = {
	type: "doc",
	content: [
		{
			type: "heading",
			attrs: { level: 2, textAlign: "center" },
			content: [t("A <heading> & more")],
		},
		p(
			t("Plain, "),
			t("bold", { type: "bold" }),
			t(" and "),
			t("both", { type: "bold" }, { type: "italic" }),
			t(", "),
			t("struck", { type: "strike" }),
			t("under", { type: "underline" }),
			t("code", { type: "code" }),
			t("up", { type: "superscript" }),
			t("down", { type: "subscript" }),
			t("lit", { type: "highlight", attrs: { color: "#ff0" } }),
			t("styled", { type: "styled", attrs: { class: "lead" } }),
			t("coloured", { type: "textStyle", attrs: { color: "red" } })
		),
		p(
			t("A link ", link({ href: "https://example.com", target: "_blank", linktype: "url" })),
			t("in two", link({ href: "https://example.com", target: "_blank", linktype: "url" }), {
				type: "bold",
			}),
			t(" then "),
			t("mail", link({ href: "hi@example.com", linktype: "email" })),
			t(" and "),
			t(
				"a story",
				link({ href: "/about/", linktype: "story", anchor: "team", story: { full_slug: "about/" } })
			)
		),
		{
			type: "bullet_list",
			content: [
				{ type: "list_item", content: [p(t("one"))] },
				{ type: "list_item", content: [p(t("two"))] },
			],
		},
		{
			type: "ordered_list",
			attrs: { order: 3 },
			content: [{ type: "list_item", content: [p(t("three"))] }],
		},
		{ type: "blockquote", content: [p(t("Quoted"), { type: "hard_break" }, t("twice"))] },
		{ type: "code_block", attrs: { class: "language-ts" }, content: [t("const a = 1 < 2")] },
		{ type: "horizontal_rule" },
		{
			type: "image",
			attrs: { src: "https://a.storyblok.com/f/1/a.jpg", alt: 'It\'s "quoted"', title: "A title" },
		},
		p({
			type: "emoji",
			attrs: { name: "smile", emoji: "😄", fallbackImage: "https://cdn/smile.png" },
		}),
		{
			type: "table",
			content: [
				{
					type: "tableRow",
					content: [
						{
							type: "tableHeader",
							attrs: { colspan: 2, rowspan: 1, colwidth: [120] },
							content: [p(t("Head"))],
						},
					],
				},
				{
					type: "tableRow",
					content: [
						{
							type: "tableCell",
							attrs: { colspan: 1, rowspan: 2, backgroundColor: "#eee" },
							content: [p(t("Cell"))],
						},
						{ type: "tableCell", content: [p(t("Other"))] },
					],
				},
			],
		},
	],
} as unknown as Doc

/** HTML as either writes it, with what's only a matter of spelling made the same */
const plain = (html: string) =>
	html
		// React's own hint to load an image early, which is no part of the text
		.replace(/<link [^>]*rel="preload"[^>]*>/g, "")
		// an attribute's name is the same in either case
		.replace(/\b(col|row)Span=/g, (name: string) => name.toLowerCase())
		.replace(/\s*\/>/g, ">")
		.replace(/&#x27;|&#39;/g, "'")
		.replace(
			/style="([^"]*)"/g,
			(_, style: string) => `style="${style.replace(/:\s*/g, ":").replace(/;\s*$/, "")}"`
		)
		.replace(/<(\w+)((?:\s+[\w-]+="[^"]*")+)>/g, (_, tag: string, attrs: string) => {
			const sorted = attrs
				.trim()
				.match(/[\w-]+="[^"]*"/g)!
				.sort()
			return `<${tag} ${sorted.join(" ")}>`
		})

const html = (node: ReactNode) => renderToStaticMarkup(node)

describe("RichText", () => {
	test("renders what richtext() writes, element for element", () => {
		expect(plain(html(createElement(RichText, { doc })))).toBe(plain(richtext(doc)))
	})

	test("nothing for a field left empty, and no element of its own unless it's given attributes", () => {
		expect(html(createElement(RichText, { doc: null }))).toBe("")
		expect(
			html(createElement(RichText, { doc: { type: "doc", content: [] } as unknown as Doc }))
		).toBe("")
		const one = { type: "doc", content: [p(t("Hi"))] } as unknown as Doc
		expect(html(createElement(RichText, { doc: one }))).toBe("<p>Hi</p>")
		expect(html(createElement(RichText, { doc: one, className: "prose" }))).toBe(
			'<div class="prose"><p>Hi</p></div>'
		)
		expect(html(createElement(RichText, { doc: one, as: "article", id: "body" }))).toBe(
			'<article id="body"><p>Hi</p></article>'
		)
	})

	test("a block embedded in the text renders through its component", () => {
		new StoryblokClient({
			components: {
				callout: ({ blok }: { blok: { words: string } }) =>
					createElement("aside", null, blok.words),
			},
		})
		const with_blok = {
			type: "doc",
			content: [
				p(t("Before")),
				{
					type: "blok",
					attrs: { id: "x", body: [{ _uid: "1", component: "callout", words: "Look" }] },
				},
				p(t("After")),
			],
		} as unknown as Doc
		expect(html(createElement(RichText, { doc: with_blok }))).toBe(
			"<p>Before</p><aside>Look</aside><p>After</p>"
		)
	})

	test("a site's own component takes a kind of node or mark, with its attributes as props", () => {
		const SiteLink = ({ href, children }: { href: string; children: ReactNode }) =>
			createElement("a", { href, "data-site": "" }, children)
		const Heading = ({
			children,
			node,
		}: {
			children: ReactNode
			node: { attrs: { level: number } }
		}) => createElement(`h${node.attrs.level + 1}`, null, children)
		const custom = {
			type: "doc",
			content: [
				{ type: "heading", attrs: { level: 2 }, content: [t("Title")] },
				p(
					t("to "),
					t(
						"the team",
						link({ href: "/about/", linktype: "story", story: { full_slug: "about/" } })
					)
				),
			],
		} as unknown as Doc
		expect(
			html(
				createElement(RichText, { doc: custom, components: { link: SiteLink, heading: Heading } })
			)
		).toBe('<h3>Title</h3><p>to <a href="/about" data-site="">the team</a></p>')
	})
})
