import {
	createElement,
	Fragment,
	type ComponentType,
	type ElementType,
	type ReactNode,
} from "react"
import {
	areLinkMarksEqual,
	getStaticChildren,
	getTextNodeLinkMark,
	isSelfClosing,
	isTableHeaderRow,
	normalizeNodes,
	processAttrs,
	resolveTag,
} from "@storyblok/richtext"
import { story_links, type Loose, type RichNode } from "../core.js"
import { Blocks } from "./block.js"

/*
 * Rich text as React's own elements, node for node what `richtext()` writes as HTML: the same
 * tags, attributes and story links, by the same helpers of `@storyblok/richtext`. Being elements,
 * a block embedded in the text renders through its component, and any node or mark can be
 * handed to a component of the site's
 */

type Mark = { type: string; attrs?: Record<string, unknown> }
type Node = {
	type: string
	text?: string
	attrs?: Record<string, unknown>
	content?: Array<Node>
	marks?: Array<Mark>
}
type Spec = { tag: string; attrs?: Record<string, unknown>; children?: ReadonlyArray<Spec> }

/**
 * A site's own component for a kind of node or mark, by its type in Storyblok's rich text:
 * `link`, `image`, `heading`, `paragraph`, `blok` and the rest. It gets the element's attributes
 * as props, its `children`, and the `node` itself
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each kind's attributes are its own
export type RichTextComponents = Partial<Record<string, ComponentType<any>>>

export type RichTextProps = {
	/** A rich text field's value; nothing renders for one left empty */
	doc: RichNode | null | undefined
	/** Components of the site's for kinds of node or mark, e.g. `{ link: Link, image: Picture }` */
	components?: RichTextComponents
	/** The element around the text, when it has attributes of its own; a `div` otherwise */
	as?: ElementType
} & Record<string, unknown>

/** A node's or mark's attributes as an element's props */
const props_of = (type: string, attrs?: Record<string, unknown>) =>
	processAttrs(type as never, attrs, { class: "className" })

/** A mark around what it marks: the site's component for it, or its tag */
function marked(content: ReactNode, mark: Mark, key: number, components: RichTextComponents) {
	const Custom = components[mark.type]
	if (Custom)
		return createElement(Custom, { ...props_of(mark.type, mark.attrs), key, node: mark }, content)
	const tag = resolveTag(mark as never)
	if (!tag) return content
	return createElement(tag, { ...props_of(mark.type, mark.attrs), key }, content)
}

/** A run of text inside its marks, the first innermost */
const text = (node: Node, marks: Array<Mark> = [], key: number, components: RichTextComponents) =>
	marks.reduce<ReactNode>((content, mark) => marked(content, mark, key, components), node.text)

/** The fixed elements some nodes are made of, a code block's `<pre><code>` say, around the content */
function fixed(
	type: string,
	specs: ReadonlyArray<Spec>,
	attrs: Record<string, unknown> | undefined,
	content: ReactNode
): ReactNode {
	return specs.map((spec, key) => {
		const props = { ...props_of(type, { ...spec.attrs, ...attrs }), key }
		if (isSelfClosing(spec.tag)) return createElement(spec.tag, props)
		return createElement(
			spec.tag,
			props,
			spec.children ? fixed(type, spec.children, attrs, content) : content
		)
	})
}

/** A table's rows, its leading header rows in a `thead` and the rest in a `tbody` */
function rows(nodes: Array<Node> = [], components: RichTextComponents) {
	let head = 0
	while (head < nodes.length && isTableHeaderRow(nodes[head] as never)) head++
	const of = (tag: string, from: number, to: number) =>
		to > from &&
		createElement(
			tag,
			{ key: tag },
			nodes.slice(from, to).map((row, index) => rendered(row, index, components))
		)
	return [of("thead", 0, head), of("tbody", head, nodes.length)]
}

function rendered(node: Node, key: number, components: RichTextComponents): ReactNode {
	const content =
		node.type !== "text" && node.content ? children(node.content, components) : undefined
	const Custom = components[node.type]
	if (Custom)
		return createElement(Custom, { ...props_of(node.type, node.attrs), key, node }, content)
	if (node.type === "text")
		return createElement(Fragment, { key }, text(node, node.marks, key, components))
	// a block embedded in the text, through its own component
	if (node.type === "blok") return createElement(Blocks, { key, bloks: node.attrs?.body as never })
	const tag = resolveTag(node as never)
	if (!tag) return createElement(Fragment, { key }, content)
	const props = { ...props_of(node.type, node.attrs), key }
	if (isSelfClosing(tag)) return createElement(tag, props)
	if (node.type === "table") return createElement(tag, props, rows(node.content, components))
	const parts = getStaticChildren(node as never) as ReadonlyArray<Spec> | null | undefined
	if (parts) return createElement(tag, { key }, fixed(node.type, parts, node.attrs, content))
	if (node.type === "emoji")
		return createElement(tag, props, (node.attrs?.emoji as string | undefined) ?? "")
	return createElement(tag, props, content)
}

/** Nodes side by side, with neighbouring runs of text under one link sharing its one `<a>` */
function children(nodes: Array<Node>, components: RichTextComponents): Array<ReactNode> {
	const out: Array<ReactNode> = []
	for (let at = 0; at < nodes.length;) {
		const link = getTextNodeLinkMark(nodes[at] as never) as Mark | null
		if (!link) {
			out.push(rendered(nodes[at], at, components))
			at++
			continue
		}
		let end = at + 1
		while (
			end < nodes.length &&
			areLinkMarksEqual(link as never, getTextNodeLinkMark(nodes[end] as never))
		)
			end++
		const inside = nodes.slice(at, end).map((node, index) =>
			createElement(
				Fragment,
				{ key: index },
				text(
					node,
					node.marks?.filter((mark) => mark.type !== "link"),
					index,
					components
				)
			)
		)
		out.push(marked(inside, link, at, components))
		at = end
	}
	return out
}

/**
 * A rich text field, rendered: what `richtext()` writes as HTML, as elements. A block embedded
 * in the text renders through its component, and `components` hands any kind of node or mark to
 * one of the site's. By itself it adds no element of its own; given a `className` or any other
 * attribute, it's a `div` (or `as`) around the text.
 *
 * @example
 * ```tsx
 * <RichText doc={blok.text} />
 * <RichText doc={blok.text} className="prose" components={{ link: SiteLink }} />
 * ```
 */
export function RichText({ doc, components = {}, as, ...rest }: RichTextProps): ReactNode {
	if (!doc) return null
	const nodes = normalizeNodes(story_links(doc as Loose) as RichNode) as unknown as Array<Node>
	if (!nodes?.length) return null
	const content = children(nodes, components)
	if (!as && !Object.keys(rest).length) return content
	return createElement(as ?? "div", rest, content)
}
