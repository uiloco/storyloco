import type { HTMLVideoAttributes } from 'svelte/elements'
import type { Streamable, has_stream } from '../vite/src/lib/player.js'

/**
 * A `<video>`'s attributes for a Mux field, and the stream itself: the poster, and autoplay, muted,
 * loop, controls and playsinline as the editor set them, any of them overridden by the second
 * argument. Playing is `stream`'s, attached with the rest, so there's nothing to bind or clean up.
 * Nothing for an empty field, so it spreads safely. `video.exists(field)` narrows to one with a
 * stream.
 *
 * Svelte's, as `packages/vite/src/lib/stream.ts` builds it; a React site has `Video` from
 * `storyloco/react`.
 *
 * @example
 * <video {...video(blok.video)}></video>
 * <video {...video(blok.background, { autoplay: true, loop: true, controls: false })}></video>
 */
export declare const video: ((
	video?: Streamable | null,
	attrs?: HTMLVideoAttributes
) => HTMLVideoAttributes | undefined) & { exists: typeof has_stream }
