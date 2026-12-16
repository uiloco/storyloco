"use client"

import {
	createElement,
	useCallback,
	useLayoutEffect,
	useRef,
	type ReactNode,
	type Ref,
	type VideoHTMLAttributes,
} from "react"
import { has_stream, stream, video_parts, type Streamable } from "../player.js"

export { has_stream, stream, type StreamOptions, type Streamable } from "../player.js"

type Props = Omit<VideoHTMLAttributes<HTMLVideoElement>, "ref"> & {
	/** The Mux field's value */
	video?: Streamable | null
	ref?: Ref<HTMLVideoElement>
}

/**
 * A `<video>` for a Mux field, and the stream itself: the poster, and autoplay, muted, loop,
 * controls and playsinline as the editor set them, any of them overridden by its own props.
 * Nothing of the video is fetched until play, or until an autoplaying one's page has loaded.
 * Renders nothing for an empty field.
 *
 * @example
 * ```tsx
 * <Video video={blok.video} />
 * <Video video={blok.background} autoPlay loop controls={false} className="cover" />
 * ```
 */
export function Video({ video, ref, ...given }: Props): ReactNode {
	const url = has_stream(video) ? video.m3u8_url : undefined
	const parts = has_stream(video) ? video_parts(video, given.autoPlay) : undefined
	const autoplay = !!parts?.autoplay
	const muted = given.muted ?? parts?.muted

	// as it is at this render, for when the stream starts: turning the sound on is no reason to
	// stop the video and start its stream again
	const silent = useRef(muted)
	silent.current = muted
	const element = useRef<HTMLVideoElement | null>(null)

	const attach = useCallback(
		(node: HTMLVideoElement | null) => {
			element.current = node
			if (!node || !url) return
			// React leaves `muted` out of the page it sends, and a browser only starts a silent video by itself
			if (silent.current) node.muted = true
			const stop = stream(node, url, { autoplay })
			return () => {
				element.current = null
				stop()
			}
		},
		[url, autoplay]
	)

	// the site's own ref, apart from the stream's: one written in place is a new one at each render
	const shown = !!parts
	useLayoutEffect(() => {
		const node = element.current
		if (!ref || !node) return
		if (typeof ref === "function") {
			const forget = ref(node)
			return () => {
				if (typeof forget === "function") forget()
				else ref(null)
			}
		}
		ref.current = node
		return () => {
			ref.current = null
		}
	}, [ref, shown])

	if (!parts) return null
	return createElement("video", {
		poster: parts.poster,
		muted: parts.muted,
		loop: parts.loop,
		playsInline: parts.playsinline,
		controls: parts.controls,
		// nothing of the video until play; `stream` fetches what an autoplaying one needs
		preload: "none",
		...given,
		autoPlay: autoplay,
		ref: attach,
	})
}
