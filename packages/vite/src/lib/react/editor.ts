"use client"

import { onStoryblokEditorEvent } from "@storyblok/live-preview"
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
	type ReactNode,
} from "react"
import { flushSync } from "react-dom"
import type { ISbStoryData } from "storyblok-js-client"
import {
	adapt,
	being_edited,
	editor as state,
	on_edited,
	subscribe,
	track,
	type App,
	type EditorUser,
	type SharedWith,
	type Status,
} from "../editor/state.js"
import { StoryblokClient } from "./client.js"

export { publish, set_editing, signin, signout } from "../editor/state.js"
export type { EditorUser, SharedWith, Status }

/*
 * The editor's state, as React reads it. The state itself is the page's (`editor/state.ts`),
 * shared with the editor app, which is loaded from moxy and is Svelte's own; here it's hooks,
 * since nothing in React runs again by having read something
 */

adapt({
	// what the editor shows ahead of a save is drawn as it's set (`show`, below): nothing to wait for
	settled: () => Promise.resolve(),
	// this package's own copy, built beside its `dist`: by its name, for the site's bundler to find
	own_app: async () =>
		// eslint-disable-next-line @typescript-eslint/ban-ts-comment -- an error here, and none in a site
		// @ts-ignore: found in a site, where the package is installed under its name
		(await import("storyloco/editor/app")) as App,
})

/** Counts the changes to the editor's state, which is what a hook's snapshot is */
let changes = 0
const hooks = new Set<() => void>()
let heard = false

function listen(update: () => void) {
	hooks.add(update)
	if (!heard) {
		heard = true
		subscribe(() => {
			changes++
			for (const hook of hooks) hook()
		})
	}
	return () => void hooks.delete(update)
}

/** The server's, and the first the browser draws to match it: nobody signed in, nothing shown */
const SERVER = -1

/** What `useEditor` gives: the page's editor, as it stood at this render */
export type EditorState = {
	/** Who's signed in to edit; null for everyone else, and on the server */
	user: EditorUser | null
	/** Someone the draft is shared with, who isn't signed in to edit */
	guest: SharedWith | null
	/** A staging site, where a visitor may switch between drafts and what's live */
	staging: boolean
	/** Whether the page shows drafts: a preview, or someone signed in */
	draft: boolean
	/** The site's Storyblok space, on previews */
	space: string | null
	/** The page's story, with its publish status */
	story: {
		id: number
		uuid: string
		name: string
		uid: string | undefined
		published_at: string | null | undefined
		updated_at: string | undefined
		status: Status
	} | null
	/** Edits still on their way to Storyblok */
	saving: boolean
	/** Why the last change didn't save, until the next one does */
	problem: string | null
	/** Whether edit mode is on; `set_editing` turns it off and on */
	editing: boolean
}

const NOBODY: EditorState = {
	user: null,
	guest: null,
	staging: false,
	draft: false,
	space: null,
	story: null,
	saving: false,
	problem: null,
	editing: false,
}

/**
 * The page's editor: who's signed in, whether it shows drafts, its story's publish status. The
 * component renders again as any of it changes. On the server, and as the page first draws, nobody
 * is signed in: who is arrives just after, so the two agree.
 *
 * @example
 * ```tsx
 * "use client"
 * import { useEditor, signin } from "storyloco/react"
 *
 * export function EditLink() {
 * 	const editor = useEditor()
 * 	return editor.user ? <span>Hi {editor.user.name}</span> : <button onClick={signin}>Edit</button>
 * }
 * ```
 */
export function useEditor(): EditorState {
	const at = useSyncExternalStore(
		listen,
		() => changes,
		() => SERVER
	)
	return useMemo(
		() =>
			at === SERVER
				? NOBODY
				: {
						user: state.user,
						guest: state.guest,
						staging: state.staging,
						draft: state.draft,
						space: state.space,
						story: state.story as EditorState["story"],
						saving: state.saving,
						problem: state.problem,
						editing: state.editing,
					},
		[at]
	)
}

const listen_edited = (update: () => void) => {
	const stop = on_edited(update)
	return () => void stop()
}

/**
 * Whether the page is being edited, or shown as it was in Page history's window: when an effect
 * that takes over an element's content, like splitting its text to animate it, should rest. The
 * component renders again only as that changes. In CSS, `[data-storyloco-editing]` on the root
 * element says the same.
 */
export function useEditing(): boolean {
	return useSyncExternalStore(listen_edited, being_edited, () => false)
}

/**
 * A `ref` that only runs while the page isn't being edited: one whose effect takes over the
 * element's content rests in edit mode, its cleanup undoing it, so the content is the site's own
 * again, to edit in place. It runs again once editing's done.
 *
 * @example
 * ```tsx
 * const split = useUnlessEditing<HTMLHeadingElement>((node) => {
 * 	const text = new SplitText(node, { type: "words" })
 * 	return () => text.revert()
 * })
 * return <h1 ref={split}>{title}</h1>
 * ```
 */
export function useUnlessEditing<T extends Element>(attachment: (node: T) => void | (() => void)) {
	const editing = useEditing()
	const latest = useRef(attachment)
	useEffect(() => {
		latest.current = attachment
	})
	return useCallback(
		(node: T | null) => {
			if (!node || editing) return
			return latest.current(node)
		},
		[editing]
	)
}

/** Set by `EditBar`: the page's data read again, in place */
let refresh_page: (() => unknown) | undefined

/** How a save or publish in the Visual Editor has the page read its data again; `EditBar` says */
export function refreshes_with(refresh: (() => unknown) | undefined) {
	refresh_page = refresh
}

let refreshing = false

/** Once for a change, however many of the page's stories heard of it */
function refresh() {
	if (refreshing) return
	refreshing = true
	queueMicrotask(() => {
		refreshing = false
		if (refresh_page) refresh_page()
		else window.location.reload()
	})
}

type Heard = (story: { id: number; [key: string]: unknown }) => void

/**
 * Storyblok's Visual Editor, heard: its bridge is what opens a block clicked in the preview, sends
 * each change as it's typed, and says when the story's saved. Nothing outside the editor's frame.
 * Returns the way to stop
 */
export function hear_storyblok(heard: Heard = () => {}, relations?: Array<string>) {
	return onStoryblokEditorEvent(heard as Parameters<typeof onStoryblokEditorEvent>[0], {
		resolveLinks: "url",
		resolveRelations: relations ?? StoryblokClient.current?.relations ?? [],
		onChange: refresh,
	})
}

/**
 * Connects a story to its editors: the story to render, which follows each change typed in
 * Storyblok's Visual Editor, and each made in place before it has saved, where the story the
 * server read would only follow once it had. It also tells the edit bar which story the page is.
 *
 * It needs a Client Component, and the blocks under it render in the browser too; a page that
 * renders its story on the server needs none of it, and shows each change once it's saved.
 *
 * @example
 * ```tsx
 * "use client"
 * import { Block, useStory } from "storyloco/react"
 * import "@/lib/storyblok" // the client, for its components
 *
 * export function Story({ story }: { story: StoryOf<"page"> }) {
 * 	return <Block blok={useStory(story).content} />
 * }
 * ```
 */
export function useStory<T extends ISbStoryData | null | undefined>(
	given: T,
	{ relations }: { relations?: Array<string> } = {}
): T {
	// both are for the story they were set for: one read again is the page's own again
	const [typed, set_typed] = useState<{ of: T; story: T } | null>(null)
	const [shown, set_shown] = useState<{ of: T; content: unknown } | null>(null)

	const story = typed?.of === given ? typed.story : given
	const current = useMemo(
		() => (shown?.of === given && story ? ({ ...story, content: shown.content } as T) : story),
		[given, story, shown]
	)

	const latest = useRef(current)
	useEffect(() => {
		latest.current = current
	})

	const wanted = relations?.join()
	useEffect(() => {
		if (!given) return
		// read as it's asked for, so the editor sees what the page shows now
		latest.current = given
		const view = {
			get story() {
				return latest.current ?? null
			},
			show(content: unknown) {
				const next = content ? { of: given, content } : null
				// drawn at once, as the editor goes on to measure what it showed
				try {
					flushSync(() => set_shown(next))
				} catch {
					set_shown(next)
				}
			},
		}
		// the Visual Editor sends every story it has open, so only this one's edits are taken
		const off = hear_storyblok(
			(updated) => {
				if (updated.id === given.id) set_typed({ of: given, story: updated as unknown as T })
			},
			wanted === undefined ? undefined : wanted.split(",").filter(Boolean)
		)
		// the edit bar shows this story's status and links while its page is open
		const untrack = track(view)
		return () => {
			off()
			untrack()
		}
	}, [given, wanted])

	return current
}

/**
 * Tells the editor which story a page shows, for a page rendered on the server, which has no
 * `useStory` to say so: the edit bar's status and Publish are that story's, and a block clicked
 * is found in it, relations resolved, without asking Storyblok again. Renders nothing.
 * `storyloco/next`'s `Connect` is this, for editors and previews only.
 */
export function ConnectStory({ story }: { story: ISbStoryData | null | undefined }): ReactNode {
	const latest = useRef(story)
	useEffect(() => {
		if (!story) return
		latest.current = story
		// no `show`: the server's page can't draw a change before it's saved, so the editor saves, then reads it again
		return track({
			get story() {
				return latest.current ?? null
			},
		})
	}, [story])
	return null
}
