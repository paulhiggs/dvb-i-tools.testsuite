/**
 * test-limits.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * Documents close to the size limits of the server (dvb-i-tools #109, item 6): a document of up to server.maxDocumentBytes
 * (10 MB) can be sent to be validated, and a document of up to the fetch policy's maxResponseBytes (10 MB) can be
 * retrieved. A valid service list just under each limit is validated, with no findings, and one just over it is refused.
 * The lists are of DASH services, made for the test. A list of 10 MB took 85 s to validate before xml-parser-xo 4.1.7,
 * whose parser searched the rest of the document for each token, and takes a few seconds with it.
 *
 * A document that is not well formed is refused quickly too (dvb-i-tools #301): before xml-parser-xo 4.1.8, a tag with a long
 * run of text and no "=" was searched again from each of its characters, so the time was quadratic in its length.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { loadConfig } from "../lib/config.ts"
import { createServices } from "../lib/services.ts"
import { createApp } from "../lib/app.ts"
import { configureFetchPolicy } from "dvb-i-validator/internal/safe_fetch.ts"
import { Default_SLEPR } from "../lib/server_root.ts"

const MB = 1024 * 1024

const service = (n: number) => `
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:large:${n}</UniqueIdentifier>
		<ServiceInstance>
			<DisplayName>Service ${n}</DisplayName>
			<DASHDeliveryParameters>
				<UriBasedLocation contentType="application/dash+xml">
					<dt:URI>https://www.example.com/mpd/${n}.mpd</dt:URI>
				</UriBasedLocation>
			</DASHDeliveryParameters>
		</ServiceInstance>
		<ServiceName>Service ${n}</ServiceName>
		<ProviderName>Regression Test</ProviderName>
	</Service>`

/**
 * a valid service list of A177r8, of as many services as fit in the size, padded with a comment to exactly that size
 *
 * @param {number} bytes  the size of the document
 */
function listOf(bytes: number): string {
	const head = `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" id="tag:dvb.org,2026:large" version="1" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Large service list</Name>
	<ProviderName>Regression Test</ProviderName>`
	const tail = "\n</ServiceList>\n"
	const services: string[] = []
	let size = head.length + tail.length + "<!--  -->".length
	for (let n = 1; size + service(n).length <= bytes; n++) {
		services.push(service(n))
		size += service(n).length
	}
	return `${head}${services.join("")}<!-- ${"x".repeat(bytes - size)} -->${tail}`
}

// a run of text in a tag, long enough to take several seconds in a quadratic search and a few milliseconds in a linear one, and
// the time permitted for it, which is far from both so that a slow computer does not fail the test
const LONG_TAG = 160_000
const LONG_TAG_LIMIT_MS = 2_000

const options = {
	nosl: false,
	nopl: true,
	nocg: true,
	noslr: true,
	noait: true,
	noimage: true,
	nocsr: true,
	CSRfile: Default_SLEPR.file,
	urls: false,
	SLRmode: "default",
	workers: 0,
	port: 0,
	sport: 0,
	allow_traversal: false,
	spam_blocker: false,
	allow_private_fetch: true,
}

describe("documents close to the size limits (10 MB)", () => {
	const config = loadConfig(options)
	const UNDER = listOf(config.maxDocumentBytes),
		OVER = listOf(config.maxDocumentBytes + 1)
	let app: Server,
		documents: Server,
		base = "",
		source = ""
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		app = createServer(createApp(config, createServices(config)))
		documents = createServer((req, res) => {
			// the path signals the standard version of the list (A177r8 clause 4.6.1.2), so a list retrieved from it has no REQ015
			const list = req.url == "/v8/under.xml" ? UNDER : req.url == "/v8/over.xml" ? OVER : undefined
			if (list) res.writeHead(200, { "Content-Type": "application/xml" }).end(list)
			else res.writeHead(404).end()
		})
		for (const server of [app, documents]) await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
		source = `http://127.0.0.1:${(documents.address() as AddressInfo).port}`
	})
	after(() => {
		for (const server of [app, documents]) {
			server.closeAllConnections()
			server.close()
		}
		configureFetchPolicy({ allowPrivateAddresses: false })
	})

	test("the documents are just under and just over the limit", () => {
		assert.deepEqual([Buffer.byteLength(UNDER), Buffer.byteLength(OVER)], [10 * MB, 10 * MB + 1])
		assert.equal(config.maxDocumentBytes, 10 * MB)
	})

	type Results = { parseErr?: string[]; fatals: number; errors: number; warnings: number; informationals: number }
	const counts = (r: Results) => [r.fatals, r.errors, r.warnings, r.informationals]

	describe("a document sent to be validated (server.maxDocumentBytes)", () => {
		const post = (body: string) => fetch(`${base}/validate_sl_json?images=no`, { method: "POST", body, headers: { "Content-Type": "application/xml" } })
		test("just under: validated, with no findings", async () => {
			const response = await post(UNDER)
			assert.equal(response.status, 200)
			assert.deepEqual(counts((await response.json()) as Results), [0, 0, 0, 0])
		})
		test("just over: refused with 413", async () => assert.equal((await post(OVER)).status, 413))
	})

	describe("a document retrieved to be validated (maxResponseBytes)", () => {
		const get = async (path: string) => (await (await fetch(`${base}/validate_sl_json?images=no&url=${encodeURIComponent(source + path)}`)).json()) as Results
		test("just under: validated, with no findings", async () => {
			const results = await get("/v8/under.xml")
			assert.deepEqual([results.parseErr, ...counts(results)], [undefined, 0, 0, 0, 0])
		})
		test("just over: not retrieved, and the limit is given", async () => {
			const results = await get("/v8/over.xml")
			assert.equal(results.parseErr?.length, 1)
			assert.match(results.parseErr![0], /content size at .*\/v8\/over\.xml over limit: 10485760/)
			assert.deepEqual(counts(results), [0, 0, 0, 0])
		})
	})

	test(`a tag that is not well formed, with ${LONG_TAG} characters and no "=": refused within ${LONG_TAG_LIMIT_MS} ms`, async () => {
		const start = performance.now()
		const response = await fetch(`${base}/validate_sl_json?images=no`, {
			method: "POST",
			body: `<ServiceList ${"b".repeat(LONG_TAG)}>x</ServiceList>`,
			headers: { "Content-Type": "application/xml" },
		})
		const results = (await response.json()) as Results
		const elapsed = performance.now() - start
		assert.equal(response.status, 200)
		assert.ok(results.fatals > 0, "the document is refused with a fatal finding")
		assert.ok(elapsed < LONG_TAG_LIMIT_MS, `took ${Math.round(elapsed)} ms`)
	})
})
