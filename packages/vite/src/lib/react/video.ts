"use client"

import {
	createElement,
	useCallback,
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

	const attach = useCallback(
		(element: HTMLVideoElement | null) => {
			if (!element || !url) return
			// React leaves `muted` out of the page it sends, and a browser only starts a silent video by itself
			if (muted) element.muted = true
			const stop = stream(element, url, { autoplay })
			const forget =
				typeof ref === "function" ? ref(element) : ref && ((ref.current = element), undefined)
			return () => {
				stop()
				if (typeof forget === "function") forget()
				else if (typeof ref === "function") ref(null)
				else if (ref) ref.current = null
			}
		},
		[url, autoplay, muted, ref]
	)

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
