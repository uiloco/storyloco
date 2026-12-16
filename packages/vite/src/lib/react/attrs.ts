/** What `attrs` reads of a blok, whatever else it holds */
interface BlokFields {
	anchor?: string | null
	_uid?: string
	_editable?: string
}

/**
 * What Storyblok's visual editor, and storyloco's own, find a blok's element by: the same two
 * attributes Storyblok's `storyblokEditable` gives, read from the `_editable` a draft's bloks
 * carry. Nothing for a published blok, which has none.
 */
export function editable(blok?: { _editable?: string } | null): {
	"data-blok-c"?: string
	"data-blok-uid"?: string
} {
	const marked = blok?._editable
	if (
		typeof marked !== "string" ||
		!marked.startsWith("<!--#storyblok#") ||
		!marked.endsWith("-->")
	)
		return {}
	try {
		const options = JSON.parse(marked.slice(15, -3)) as { id?: unknown; uid?: unknown }
		return {
			"data-blok-c": JSON.stringify(options),
			"data-blok-uid": `${options.id}-${options.uid}`,
		}
	} catch {
		return {}
	}
}

/**
 * Spread onto a block's root element to wire it up for the visual editor, and for editing in
 * place: `<section {...attrs(blok)}>`. Also gives it the block's `anchor` field as its `id`, when
 * it has one, so sections can be linked to.
 *
 * They're plain attributes, so a Server Component spreads them as a Client Component does, and
 * the element keeps its own. Wrap it to add a project's own in one place.
 *
 * @example
 * ```tsx
 * import { attrs } from "storyloco/react"
 * import type { Props } from "storyloco/schema"
 *
 * export function Hero({ blok }: Props<"hero">) {
 * 	return (
 * 		<section {...attrs(blok)}>
 * 			<h1>{blok.headline}</h1>
 * 		</section>
 * 	)
 * }
 * ```
 */
export function attrs(blok: BlokFields | object): {
	"data-blok-c"?: string
	"data-blok-uid"?: string
	id: string | undefined
} {
	// any object, so a blok typed by hand, with none of these declared, is one too
	const { anchor, _editable } = blok as BlokFields
	return {
		...editable({ _editable }),
		// only a chosen anchor: a blok can show more than once, like a menu item in a header and a drawer
		id: anchor || undefined,
	}
}
