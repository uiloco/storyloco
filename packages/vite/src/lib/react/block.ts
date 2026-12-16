import { createElement, type ReactNode } from "react"
import { StoryblokClient } from "./client.js"

type Blok = { component?: string; _uid?: string }
type Props = { blok?: Blok | null } & Record<string, unknown>

/** Block names already reported as having no component */
const missing = new Set<string>()

/**
 * Renders a blok through the component the client registered for its `component`, which gets it
 * as `blok` beside any other props. It has no state of its own, so it renders wherever it's
 * used: in a Server Component the blok's component is one too.
 *
 * @example
 * ```tsx
 * <Block blok={story.content} />
 * ```
 */
export function Block(props: Props): ReactNode {
	const name = props.blok?.component
	if (!name) return null
	// the client created last, as the editor reads it: a site has one
	const Component = StoryblokClient.current?.component(name)
	if (Component) return createElement(Component, props)
	// a block added in Storyblok before its component exists is said once, not on every render
	if (!missing.has(name)) {
		missing.add(name)
		console.error(
			StoryblokClient.current
				? `storyloco: no component is registered for the "${name}" block`
				: `storyloco: no StoryblokClient has been made here, so there's nothing to render the "${name}" block with. Import the module that makes yours`
		)
	}
	return null
}

/**
 * A list of bloks, each through `Block` and keyed by its `_uid`; nothing for a field left empty.
 * Other props go to every one.
 *
 * @example
 * ```tsx
 * <Blocks bloks={blok.body} />
 * ```
 */
export function Blocks({
	bloks,
	...rest
}: { bloks?: ReadonlyArray<Blok> | null } & Record<string, unknown>): ReactNode {
	return bloks?.map((blok, index) =>
		createElement(Block, { ...rest, blok, key: blok._uid ?? index })
	)
}
