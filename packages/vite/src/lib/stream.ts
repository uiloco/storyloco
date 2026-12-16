import { createAttachmentKey } from "svelte/attachments"
import type { HTMLVideoAttributes } from "svelte/elements"
import { has_stream, stream, video_parts, type Streamable } from "./player.js"

export { stream, type StreamOptions, type Streamable } from "./player.js"

/** One key and one player per stream, so a spread that runs again leaves a playing video alone */
const key = createAttachmentKey()
const players = new Map<string, (element: HTMLVideoElement) => () => void>()

function player(url: string, autoplay: boolean) {
	const id = `${autoplay}:${url}`
	let found = players.get(id)
	// ponytail: never emptied; one small closure per stream a server has rendered
	if (!found) players.set(id, (found = (element) => stream(element, url, { autoplay })))
	return found
}

function attrs(
	video?: Streamable | null,
	attrs: HTMLVideoAttributes = {}
): HTMLVideoAttributes | undefined {
	// a field left blank: nothing to spread
	if (!has_stream(video)) return undefined

	const { autoplay, ...set } = video_parts(video, attrs.autoplay)
	return {
		...set,
		// nothing of the video until play; `stream` fetches what an autoplaying one needs
		preload: "none",
		...attrs,
		autoplay,
		[key]: player(video.m3u8_url, autoplay),
	}
}

/**
 * A `<video>`'s attributes for a Mux field, and the stream itself: the poster, and autoplay, muted,
 * loop, controls and playsinline as the editor set them, any of them overridden by the second
 * argument. Playing is `stream`'s, attached with the rest, so there's nothing to bind or clean up.
 * Nothing for an empty field, so it spreads safely. `video.exists(field)` narrows to one with a
 * stream.
 *
 * @example
 * <video {...video(blok.video)}></video>
 * <video {...video(blok.background, { autoplay: true, loop: true, controls: false })}></video>
 */
export const video = Object.assign(attrs, { exists: has_stream })
