"use client"

import { usePathname, useRouter, useSearchParams } from "next/navigation"
import {
	Suspense,
	createElement,
	useCallback,
	useEffect,
	useRef,
	useState,
	useTransition,
	type ReactNode,
} from "react"
import { EditorShell, type Injected } from "../react/shell.js"
import { MARK } from "./shared.js"

type Props = { injected: Injected | null; accent?: string; accent_ink?: string }

/**
 * The page's query, read apart from the rest: reading it keeps what reads it out of a page built
 * ahead of time, so it's the only thing that waits
 */
function Query({ report }: { report: (query: string) => void }) {
	const query = useSearchParams().toString()
	useEffect(() => report(query), [query, report])
	return null
}

/** `EditBar`, in the browser: the editor's shell, wired to Next's router */
export function EditBarClient({ injected, accent, accent_ink }: Props): ReactNode {
	const router = useRouter()
	const pathname = usePathname()
	const [query, set_query] = useState("")
	const [pending, start] = useTransition()

	// what's waiting on a navigation or a refresh to show
	const waiting = useRef<Array<() => void>>([])
	useEffect(() => {
		if (pending) return
		for (const done of waiting.current.splice(0)) done()
	}, [pending])

	const run = useCallback(
		(work: () => void) =>
			new Promise<void>((done) => {
				waiting.current.push(done)
				start(work)
			}),
		[]
	)

	// what the proxy left on the address as draft mode came on is nobody's to copy
	useEffect(() => {
		const url = new URL(location.href)
		if (!url.searchParams.has(MARK)) return
		url.searchParams.delete(MARK)
		history.replaceState(history.state, "", url)
	}, [pathname])

	return createElement(
		"div",
		{ style: { display: "contents" } },
		createElement(Suspense, null, createElement(Query, { report: set_query })),
		createElement(EditorShell, {
			injected,
			accent,
			accent_ink,
			route: `${pathname}?${query}`,
			goto: (url, options) =>
				run(() =>
					options?.replaceState
						? router.replace(url, { scroll: !options.noScroll })
						: router.push(url, { scroll: !options?.noScroll })
				),
			refresh: () => run(() => router.refresh()),
		})
	)
}
