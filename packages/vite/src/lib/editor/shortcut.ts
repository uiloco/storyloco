import { signin } from "./state.js"

/**
 * ⌘⇧E, or Ctrl+Shift+E, signs a visitor in to edit: on the live site, where there's no badge to
 * sign in from. Heard by the site's `EditBar` until the editor app is there, which hears it from
 * then on, to turn edit mode on and off. Returns the way to stop
 */
export function signin_shortcut() {
	const pressed = (event: KeyboardEvent) => {
		if (event.code !== "KeyE" || !event.shiftKey || !(event.metaKey || event.ctrlKey)) return
		if (window.self !== window.top) return
		event.preventDefault()
		signin()
	}
	addEventListener("keydown", pressed)
	return () => removeEventListener("keydown", pressed)
}
