import { tick } from "svelte"
import { createSubscriber } from "svelte/reactivity"
import { adapt, on_edited, subscribe, type App } from "./state.js"

/*
 * The editor's state for the page, as Svelte reads it: `state.ts` keeps it, and knows no
 * framework; this has whatever reads it run again when it changes, and is what every Svelte part
 * of the editor imports
 */
adapt({
	watch: createSubscriber(subscribe),
	watch_edited: createSubscriber(on_edited),
	settled: tick,
	own_app: async () => (await import("./app.svelte.js")) as App,
})

export * from "./state.js"
