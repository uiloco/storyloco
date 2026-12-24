import { describe, expect, it } from "bun:test"
import { RECHECK } from "./core"
import { learning, rechecked, versioned_by } from "./recheck"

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
		setCacheVersion: (cv: number) => (version = cv),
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

	describe("with a read of its own to learn the version", () => {
		/** The SDK as `learning` takes it: reads that say the version, and some that can't */
		function reader() {
			const api = sdk()
			const asked: Array<string> = []
			return Object.assign(api, {
				asked,
				get: async (path?: string | boolean) => {
					asked.push(`${path} at ${api.cacheVersion() || "none"}`)
					await new Promise((done) => setTimeout(done, 5))
					if (path === "cdn/datasource_entries") return { data: { cv: api.publish() } }
					if (path === "cdn/stories/missing") throw { status: 404 }
					// the link tree's answer doesn't say what version it is
					return { data: {} }
				},
			})
		}

		it("learns it once for a render whose own reads can't say it", async () => {
			const api = learning(reader() as never) as ReturnType<typeof reader>
			const read = rechecked()
			const results = await Promise.allSettled([
				read(api, () => api.get("cdn/stories/missing")),
				read(api, () => api.get("cdn/links")),
				read(api, () => api.get("cdn/links")),
			])
			expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled", "fulfilled"])
			expect(api.asked).toEqual([
				"cdn/datasource_entries at none",
				"cdn/stories/missing at 100",
				"cdn/links at 100",
				"cdn/links at 100",
			])
		})

		it("shares what it learned, and lets a read lead when it can't be learned", async () => {
			let shared: number | undefined
			versioned_by(() => ({ get: async () => shared, set: async (cv) => void (shared = cv) }))
			try {
				const api = learning(reader() as never) as ReturnType<typeof reader>
				await rechecked()(api, () => api.get("cdn/links"))
				expect(shared).toBe(100)
			} finally {
				versioned_by(undefined)
			}
			const api = sdk()
			const failing = Object.assign(api, { learn: async () => Promise.reject(new Error("down")) })
			const read = rechecked()
			await Promise.all([1, 2, 3].map(() => read(failing, () => api.get())))
			expect(api.sent).toEqual([undefined, 100, 100])
		})
	})

	describe("where servers share the version", () => {
		/** Somewhere to share it, counting what's asked of it */
		function store(cv?: number) {
			const did: Array<string> = []
			return {
				did,
				value: () => cv,
				forget: () => (cv = undefined),
				get: async () => (did.push("get"), cv),
				set: async (next: number) => void (did.push(`set ${next}`), (cv = next)),
			}
		}
		const sharing = (where: ReturnType<typeof store> | undefined) => {
			versioned_by(() => where)
			return () => versioned_by(undefined)
		}

		it("reads at the shared version, and never asks Storyblok for one", async () => {
			const where = store(100)
			const done = sharing(where)
			try {
				const api = sdk()
				let time = 0
				const read = rechecked(() => time)
				await Promise.all([1, 2, 3].map(() => read(api, () => api.get())))
				time += RECHECK + 1
				await read(api, () => api.get())
				expect(api.sent).toEqual([100, 100, 100, 100])
				expect(where.did).toEqual(["get", "get"])
			} finally {
				done()
			}
		})

		it("learns it with one read when none is shared, and shares what it learned", async () => {
			const where = store()
			const done = sharing(where)
			try {
				const api = sdk()
				const read = rechecked()
				await Promise.all([1, 2, 3].map(() => read(api, () => api.get())))
				expect(api.sent).toEqual([undefined, 100, 100])
				expect(where.did).toEqual(["get", "set 100"])
			} finally {
				done()
			}
		})

		it("sees a publish once the shared version is forgotten, and not before", async () => {
			const where = store(100)
			const done = sharing(where)
			try {
				const api = sdk()
				let time = 0
				const read = rechecked(() => time)
				await read(api, () => api.get())
				api.publish()
				time += RECHECK + 1
				expect(await read(api, () => api.get())).toBe(101)
				// read at the old one, which Storyblok answered from its cache
				expect(api.sent).toEqual([100, 100])
				where.forget()
				time += RECHECK + 1
				await read(api, () => api.get())
				expect(api.sent).toEqual([100, 100, undefined])
				expect(where.value()).toBe(101)
			} finally {
				done()
			}
		})

		it("doesn't go back to an older shared version than the one it has", async () => {
			const where = store(90)
			const done = sharing(where)
			try {
				const api = sdk()
				api.setCacheVersion(100)
				const read = rechecked()
				await read(api, () => api.get())
				expect(api.sent).toEqual([100])
			} finally {
				done()
			}
		})

		it("forgets and learns as before when the lookup fails, or there's nowhere", async () => {
			const broken = { ...store(), get: async () => Promise.reject(new Error("down")) }
			let done = sharing(broken)
			try {
				const api = sdk()
				await rechecked()(api, () => api.get())
				expect(api.sent).toEqual([undefined])
			} finally {
				done()
			}
			done = sharing(undefined)
			try {
				const api = sdk()
				api.setCacheVersion(100)
				await rechecked()(api, () => api.get())
				expect(api.sent).toEqual([undefined])
			} finally {
				done()
			}
		})
	})
})
