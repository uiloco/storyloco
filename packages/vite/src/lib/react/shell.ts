"use client"

import { createElement, useEffect, useLayoutEffect, useRef, type ReactNode } from "react"
import {
	app,
	inject,
	navigated,
	set_editing,
	set_kit,
	type Injected,
	type Kit,
} from "../editor/state.js"
import { signin_shortcut } from "../editor/shortcut.js"
import { hear_storyblok, refreshes_with, useEditing, useEditor } from "./editor.js"

export type { Injected }

/** What the editor asks of the site's router; the rest it does with the browser's own history */
export type Wiring = {
	/** Go to a page of the site's, without loading it afresh; resolves once it shows */
	goto: Kit["goto"]
	/** Read the page's data again, in place; resolves once it shows */
	refresh: Kit["refresh"]
}

export type ShellProps = Wiring & {
	/** Who's asking, as the server knows them; nothing for a visitor */
	injected?: Injected | null
	/** The page's address, as the router knows it: a change to it is a navigation */
	route: string
	/**
	 * The editor's accent, any CSS colour: outlines, toolbars and buttons, wherever they're drawn
	 * on the page. Storyblok's teal otherwise, or `--editor-accent` set in CSS
	 */
	accent?: string
	/** Text on the accent, where white won't read, like on a light yellow */
	accent_ink?: string
}

/** Where a frame keeps the preview's signature, for a page loaded without it; in memory where it may keep nothing */
const SIGNATURE = "storyloco:preview"
let signature: string | null = null

/**
 * Inside the Visual Editor's frame, the signature Storyblok put on the preview's address stays on
 * it as pages are followed. A browser that blocks cross-site cookies keeps none to say whose
 * preview this is, so the address is what says it: of what the page asks for next, and of the page
 * itself when it's loaded again. True when the address was changed.
 */
export function keep_signature(): boolean {
	if (window.self === window.top) return false
	const url = new URL(location.href)
	const signed = [...url.searchParams].filter(([name]) => name.startsWith("_storyblok"))
	const store = (() => {
		try {
			return sessionStorage
		} catch {
			// a frame that's allowed no storage
			return null
		}
	})()
	if (url.searchParams.has("_storyblok_tk[token]")) {
		signature = new URLSearchParams(signed).toString()
		store?.setItem(SIGNATURE, signature)
		return false
	}
	// asked to end, or to show what's live: not put back by the page it's asked on
	if (url.searchParams.has("_storyblok")) return false
	const kept = new URLSearchParams(signature ?? store?.getItem(SIGNATURE) ?? "")
	// Storyblok's signature is good for an hour: past it, the address would say nothing
	const age = Date.now() / 1000 - Number(kept.get("_storyblok_tk[timestamp]"))
	if (!(age < 60 * 60)) return false
	for (const [name, value] of kept) url.searchParams.set(name, value)
	history.replaceState(history.state, "", url)
	return true
}

/** Set as a sign-in begins, for the page it comes back to; readable here, where the server can't drop it */
const EDIT_ON = /(?:^|;\s*)sl_edit_on=/

/**
 * The editor's place in a React site, whatever its router: it hands the editor app the site's
 * navigation, mounts its badge for previews and whoever's signed in, and renders nothing for
 * visitors. `storyloco/next`'s `EditBar` is this, wired to Next's router; another router's is a
 * few lines around it.
 */
export function EditorShell({
	injected,
	route,
	goto,
	refresh,
	accent,
	accent_ink,
}: ShellProps): ReactNode {
	const target = useRef<HTMLDivElement>(null)
	const editor = useEditor()
	const editing = useEditing()

	// the router's, as they are at this render
	const wiring = useRef({ goto, refresh })
	useEffect(() => {
		wiring.current = { goto, refresh }
	})

	// the address the page was last known by: `route` changing without it is no navigation
	const address = useRef<string | null>(null)

	useEffect(() => {
		set_kit({
			goto: (url, options) => wiring.current.goto(url, options),
			refresh: () => wiring.current.refresh(),
			// both routers a React site is likely to have follow the browser's own history
			replace_state: (url, state) => {
				history.replaceState(state ?? history.state, "", url)
				// the editor's own change to the address, like a comment's link taken out of it, leaves
				// the page where it is: a router that follows the history would otherwise report one
				address.current = location.pathname + location.search
			},
			page: () => ({ url: new URL(location.href), state: history.state }),
		})
		refreshes_with(() => wiring.current.refresh())
		return () => refreshes_with(undefined)
	}, [])

	// who's asking: by what it says, as the server sends it again with each read of the page's data
	const known = injected ? JSON.stringify(injected) : null
	useEffect(() => {
		if (!known) return
		const value = JSON.parse(known) as Injected
		inject(value)
		// edit mode on as the page lands, once, after a sign-in that asked for it
		if (value.user && EDIT_ON.test(document.cookie)) {
			document.cookie = "sl_edit_on=; path=/; max-age=0"
			set_editing(true)
		}
	}, [known])

	// before anything the page asks for next, a link's data as it scrolls into view say, so that
	// carries the signature too
	useLayoutEffect(() => {
		const before = location.pathname + location.search
		// the signature put back on the page the editor already knew is no navigation of its own;
		// on a page just arrived at, the effect below still finds the address changed
		if (keep_signature() && address.current === before)
			address.current = location.pathname + location.search
	}, [route])

	// by the browser's own address, as `route` also changes when a router only catches up with it:
	// its query arriving after the first draw, or the editor's own `replace_state`
	useEffect(() => {
		const was = address.current
		address.current = location.pathname + location.search
		if (was !== null && was !== address.current) navigated()
	}, [route])

	// for the site's CSS, as `useEditing` is for its effects: what an animation would reveal rests
	// in view while the page is being edited
	useEffect(() => {
		document.documentElement.toggleAttribute("data-storyloco-editing", editing)
	}, [editing])

	// Storyblok's own editor: its bridge opens the block that's clicked, and a save reads the page again
	useEffect(() => hear_storyblok(), [])

	const look = useRef({ accent, accent_ink })
	const shown = useRef<ReturnType<Awaited<ReturnType<typeof app>>["mount"]>>(undefined)

	// the editor's own badge, for previews and whoever's signed in or was shared the draft
	const wanted = !!(editor.draft || editor.staging || editor.user || editor.guest)
	useEffect(() => {
		// a visitor has no badge to hear the shortcut that signs them in
		if (!wanted) return signin_shortcut()
		const node = target.current
		if (!node || window.self !== window.top) return
		let gone = false
		app()
			.then((loaded) => {
				if (!gone) shown.current = loaded.mount(node, look.current)
			})
			.catch((e) => console.error("storyloco/editor: the editor didn't load", e))
		return () => {
			gone = true
			shown.current?.destroy()
			shown.current = undefined
		}
	}, [wanted])

	useEffect(() => {
		// kept before the badge is there too, so a later change still reaches it
		look.current = { accent, accent_ink }
		shown.current?.set(look.current)
	}, [accent, accent_ink])

	// where the badge goes, so its accent reads `var(…)` as the site sets it here
	return createElement("div", { ref: target, style: { display: "contents" }, "data-storyloco": "" })
}
