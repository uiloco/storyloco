import { describe, expect, it } from "bun:test"
import { RECHECK } from "./core"
import { rechecked } from "./recheck"

/** A stand-in for the SDK: a read without a version learns the current one, as Storyblok answers */
function sdk() {
	let version: number | undefined
	const sent: Array<number | undefined> = []
	let current = 100
	return {
		sent,
		publish: () => current++,
		clearCacheVersion: () => (version = 0),
		cacheVersion: () => version,
		async get(fails = false) {
			sent.push(version || undefined)
			await new Promise((done) => setTimeout(done, 5))
			if (fails) throw new Error("not found")
			version = current
			return version
		},
	}
}

describe("rechecked", () => {
	it("sends one read of a render without a version, and the rest at what it learned", async () => {
		const api = sdk()
		const read = rechecked()
		const seen = await Promise.all([1, 2, 3, 4].map(() => read(api, () => api.get())))
		expect(seen).toEqual([100, 100, 100, 100])
		expect(api.sent).toEqual([undefined, 100, 100, 100])
	})

	it("reads at the version it has until a recheck is due, then learns a publish with one read", async () => {
		const api = sdk()
		let time = 0
		const read = rechecked(() => time)
		await read(api, () => api.get())
		api.publish()
		time += RECHECK - 1
		await Promise.all([1, 2].map(() => read(api, () => api.get())))
		expect(api.sent).toEqual([undefined, 100, 100])

		time += 2
		const seen = await Promise.all([1, 2, 3].map(() => read(api, () => api.get())))
		expect(seen).toEqual([101, 101, 101])
		expect(api.sent.slice(3)).toEqual([undefined, 101, 101])
	})

	it("lets the next read lead when the first one fails and learns nothing", async () => {
		const api = sdk()
		const read = rechecked()
		const results = await Promise.allSettled([
			read(api, () => api.get(true)),
			read(api, () => api.get()),
			read(api, () => api.get()),
		])
		expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled", "fulfilled"])
		expect(api.sent).toEqual([undefined, undefined, 100])
	})

	it("stops holding reads back once a few in a row have learned nothing", async () => {
		const api = sdk()
		const read = rechecked()
		await Promise.allSettled([1, 2, 3, 4, 5, 6].map(() => read(api, () => api.get(true))))
		// three led, one after another; the last three went out together
		expect(api.sent).toEqual(Array(6).fill(undefined))
		const started = Date.now()
		await Promise.allSettled([1, 2, 3].map(() => read(api, () => api.get(true))))
		expect(Date.now() - started).toBeLessThan(14)
	})
})
