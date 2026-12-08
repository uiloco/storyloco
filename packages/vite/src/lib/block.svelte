<script lang="ts" module>
	import type { Component } from "svelte"
	import { StoryblokClient } from "./storyblok.svelte.js"

	type Props = { blok: { component?: string } } & Record<string, unknown>

	/** Block names already reported as having no component */
	const missing = new Set<string>()
</script>

<script lang="ts">
	const props: Props = $props()

	// the client created last, as the editor reads it: a site has one
	const Blok = $derived(
		props.blok?.component
			? (StoryblokClient.current?.components.get(props.blok.component) as
					| Component<Props>
					| undefined)
			: undefined
	)

	// a block added in Storyblok before its component exists is said once, not on every render
	$effect(() => {
		const name = props.blok?.component
		if (!name || Blok || missing.has(name)) return
		missing.add(name)
		console.error(`storyloco: no component is registered for the "${name}" block`)
	})
</script>

{#if Blok}
	<Blok {...props} />
{/if}
