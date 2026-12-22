/**
 * test-query.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * The query parameters of the validator's own Service List Registry (A177r8 clause
 * 5.1.3.2), requested from /query over HTTP. The registry has two providers and four offerings, which differ in each
 * parameter:
 *
 *   offering   provider            TargetCountry  Language  Genre                   Delivery              regulatorListFlag  standardVersion
 *   alpha-de   Alpha Broadcasting  DEU,AUT        de        ContentCS 3.1.1 (news)  DASH                  true               8
 *   alpha-uk   Alpha Broadcasting  GBR            en        -                       DVB-T, DVB-C          -                  -
 *   beta-any   Beta Media          -              -         -                       RTSP, application     -                  6
 *   beta-fr    Beta Media          FRA            fr        ContentSubject 1        DVB-S, multicast TS   -                  8
 *
 * alpha-uk also has a logo given inline (a data: URI) and one given by an HTTP URL. Each query is answered with the
 * offerings that match it, and each answer is also validated against its query: it has none of REQ010 to REQ012. A query
 * that is not valid is answered with 400 and its problems.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { loadConfig } from "../lib/config.mts"
import { createServices } from "../lib/services.mts"
import { createApp } from "../lib/app.mts"
import { Default_SLEPR } from "../lib/data_locations.mts"
import ErrorList from "../lib/error_list.mts"

// a service list of A177r6 or earlier has its own Content-Type (A177r8 clause 5.3.5, table 12)
const URI = (version?: number) =>
	`<dt:ServiceListURI contentType="${version && version <= 6 ? "application/vnd.dvb.dvbisl+xml" : "application/xml"}"${version ? ` standardVersion="urn:dvb:metadata:dvbi:standardversion:${version}"` : ""}><dt:URI>https://lists.example.com/${version ?? "any"}.xml</dt:URI></dt:ServiceListURI>`
const logo = (uri: string) =>
	`<dt:RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.1"/><tva:MediaLocator><tva:MediaUri contentType="image/png">${uri}</tva:MediaUri></tva:MediaLocator></dt:RelatedMaterial>`
const INLINE_LOGO = "data:image/png;base64,iVBORw0KGgo="

const offering = (id: string, children: string, attributes = "") => `
		<slr:ServiceListOffering${attributes}>
			<dt:ServiceListName>${id}</dt:ServiceListName>
			${children}
			<dt:ServiceListId>tag:dvb.org,2026:query-${id}</dt:ServiceListId>
		</slr:ServiceListOffering>`
const provider = (name: string, offerings: string) => `
	<slr:ProviderOffering>
		<slr:Provider><slr:Name>${name}</slr:Name></slr:Provider>${offerings}
	</slr:ProviderOffering>`

const REGISTRY = `<?xml version="1.0" encoding="UTF-8"?>
<slr:ServiceListEntryPoints xml:lang="en" xmlns:slr="urn:dvb:metadata:servicelistdiscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" xmlns:tva="urn:tva:metadata:2027" xmlns:mpeg7="urn:tva:mpeg7:2008">
	<slr:ServiceListRegistryEntity regulatorFlag="false"><slr:Name>Query test registry</slr:Name></slr:ServiceListRegistryEntity>${provider(
		"Alpha Broadcasting",
		offering(
			"alpha-de",
			`${URI(8)}<dt:Delivery><dt:DASHDelivery/></dt:Delivery><dt:Language>de</dt:Language><dt:Genre href="urn:tva:metadata:cs:ContentCS:2011:3.1.1"/><dt:TargetCountry>DEU,AUT</dt:TargetCountry>`,
			' regulatorListFlag="true"'
		) +
			offering(
				"alpha-uk",
				`${URI()}<dt:Delivery><dt:DVBTDelivery/><dt:DVBCDelivery/></dt:Delivery><dt:Language>en</dt:Language><dt:TargetCountry>GBR</dt:TargetCountry>${logo("https://lists.example.com/logo.png")}${logo(INLINE_LOGO)}`
			)
	)}${provider(
		"Beta Media",
		offering(
			"beta-any",
			`${URI(6)}<dt:Delivery><dt:RTSPDelivery/><dt:ApplicationDelivery><dt:ApplicationType contentType="application/vnd.dvb.ait+xml" xmlAitApplicationType="application/vnd.hbbtv.xhtml+xml"/></dt:ApplicationDelivery></dt:Delivery>`
		) +
			offering(
				"beta-fr",
				`${URI(8)}<dt:Delivery><dt:DVBSDelivery><dt:OrbitalPosition>19.2</dt:OrbitalPosition></dt:DVBSDelivery><dt:MulticastTSDelivery/></dt:Delivery><dt:Language>fr</dt:Language><dt:Genre href="urn:dvb:metadata:cs:ContentSubject:2019:1"/><dt:TargetCountry>FRA</dt:TargetCountry>`
			)
	)}
</slr:ServiceListEntryPoints>`

const folder = mkdtempSync(join(tmpdir(), "dvb-i-query-")),
	registryFile = join(folder, "registry.xml")
writeFileSync(registryFile, REGISTRY)

const config = loadConfig({
	nosl: true,
	nopl: true,
	nocg: true,
	noslr: false,
	noait: true,
	noimage: true,
	nocsr: false,
	CSRfile: registryFile,
	urls: false,
	SLRmode: "default",
	workers: 0,
	port: 0,
	sport: 0,
	allow_traversal: false,
	spam_blocker: false,
})
const services = createServices(config)

describe("the query parameters of the registry", () => {
	let server: Server,
		base = ""
	before(async () => {
		// the master registry document is held by the module and read asynchronously: read it again, after any other test's
		services.csr!.loadServiceListRegistry(registryFile)
		for (let i = 0; i < 100 && !services.csr!.processServiceListRequest({}, undefined).body.includes("query-alpha-de"); i++) await sleep(20)
		server = createServer(createApp(config, services))
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		services.csr!.loadServiceListRegistry(Default_SLEPR.file)
		rmSync(folder, { recursive: true, force: true })
	})

	const get = async (search: string, userAgent?: string) => {
		const response = await fetch(`${base}/query${search}`, userAgent ? { headers: { "User-Agent": userAgent } } : {})
		return {
			status: response.status,
			type: response.headers.get("content-type") ?? "",
			vary: response.headers.get("vary") ?? "",
			nosniff: response.headers.get("x-content-type-options"),
			body: await response.text(),
		}
	}
	// the offerings of a response, and the REQ findings of its validation against its query
	const offeringsOf = (body: string) => [...body.matchAll(/query-([a-z-]+)<\/dt:ServiceListId>/g)].map((m) => m[1])
	const reqCodes = async (body: string, search: string) => {
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(body, errs, { report_schema_version: false, documentUrl: `https://registry.example.com/query${search}` })
		return [...errs.errors, ...errs.warnings, ...errs.informationals].map((e) => e.code).filter((c) => /^REQ01[012]$/.test(c))
	}

	const ALL = ["alpha-de", "alpha-uk", "beta-any", "beta-fr"]
	// a query that is answered with the offerings, whose response agrees with the query
	const answered = (search: string, offerings: string[], userAgent?: string) =>
		test(`${search || "no query"}${userAgent ? ` (${userAgent.split(" ")[0]})` : ""}: ${offerings.length ? offerings.join(", ") : "no offering"}`, async () => {
			const response = await get(search, userAgent)
			assert.equal(response.status, 200)
			assert.match(response.type, /^application\/xml/)
			assert.deepEqual(offeringsOf(response.body), offerings)
			assert.deepEqual(await reqCodes(response.body, search), [], "the response agrees with its query")
		})
	// a query that is refused, with its problems
	const refused = (search: string, problems: string[]) =>
		test(`${search}: 400`, async () => {
			const response = await get(search)
			assert.deepEqual([response.status, response.type.split(";")[0], response.nosniff], [400, "text/plain", "nosniff"])
			assert.equal(response.body, `[${problems.join(",\n\t")}]`)
		})

	test("the registry is valid", async () => {
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(REGISTRY, errs, { report_schema_version: false })
		assert.deepEqual(
			[...errs.errors, ...errs.warnings].map((e) => `${e.code}: ${e.message}`),
			[]
		)
	})

	describe("each parameter selects the offerings that match it", () => {
		answered("", ALL)
		describe("TargetCountry: one of the countries of an offering, without regard to case, or an offering with none", () => {
			answered("?TargetCountry=DEU", ["alpha-de", "beta-any"])
			answered("?TargetCountry=aut", ["alpha-de", "beta-any"])
			answered("?TargetCountry%5B%5D=GBR&TargetCountry%5B%5D=FRA", ["alpha-uk", "beta-any", "beta-fr"])
		})
		describe("regulatorListFlag: false when an offering does not give it", () => {
			answered("?regulatorListFlag=true", ["alpha-de"])
			answered("?regulatorListFlag=false", ["alpha-uk", "beta-any", "beta-fr"])
		})
		describe("Language: without regard to case, or an offering with none", () => {
			answered("?Language=en", ["alpha-uk", "beta-any"])
			answered("?Language=FR", ["beta-any", "beta-fr"])
			answered("?Language=de&Language=fr", ["alpha-de", "beta-any", "beta-fr"])
		})
		describe("Genre: the @href of a Genre, or an offering with none", () => {
			answered("?Genre=urn:tva:metadata:cs:ContentCS:2011:3.1.1", ["alpha-de", "alpha-uk", "beta-any"])
			answered("?Genre=urn:dvb:metadata:cs:ContentSubject:2019:1", ["alpha-uk", "beta-any", "beta-fr"])
		})
		describe("Delivery: a delivery system of an offering", () => {
			answered("?Delivery=dvb-dash", ["alpha-de"])
			answered("?Delivery=dvb-t", ["alpha-uk"])
			answered("?Delivery=dvb-c", ["alpha-uk"])
			answered("?Delivery=dvb-s", ["beta-fr"])
			// RTSP or multicast TS
			answered("?Delivery=dvb-iptv", ["beta-any", "beta-fr"])
			answered("?Delivery=application", ["beta-any"])
			answered("?Delivery%5B%5D=dvb-dash&Delivery%5B%5D=dvb-s", ["alpha-de", "beta-fr"])
		})
		describe("ProviderName: a name of the provider, exactly", () => {
			answered("?ProviderName=Beta%20Media", ["beta-any", "beta-fr"])
			answered("?ProviderName=beta%20media", [])
			answered("?ProviderName%5B%5D=Alpha%20Broadcasting&ProviderName%5B%5D=Beta%20Media", ALL)
			// its value space is not constrained
			answered("?ProviderName=%3Cb%3E", [])
		})
		describe("the parameters together: an offering matches each of them", () => {
			answered("?TargetCountry=DEU&Language=en", ["beta-any"])
			answered("?Delivery=dvb-iptv&ProviderName=Beta%20Media&Language=fr", ["beta-any", "beta-fr"])
			test("no offering: the registry entity is kept, and no provider offering", async () => {
				const { status, body } = await get("?Delivery=dvb-t&Language=fr")
				assert.equal(status, 200)
				assert.ok(body.includes("Query test registry") && !body.includes("ProviderOffering"), body)
			})
		})
	})

	describe("inlineImages: an image given inline is only in the response when it is asked for", () => {
		const images = async (search: string) => {
			const { body } = await get(`?ProviderName=Alpha%20Broadcasting${search}`)
			return { inline: body.includes(INLINE_LOGO), http: body.includes("https://lists.example.com/logo.png"), relatedMaterial: body.split("<dt:RelatedMaterial>").length - 1 }
		}
		test("without inlineImages: only the image given by URL, and no RelatedMaterial left empty", async () =>
			assert.deepEqual(await images(""), { inline: false, http: true, relatedMaterial: 1 }))
		test("inlineImages=false", async () => assert.deepEqual(await images("&inlineImages=false"), { inline: false, http: true, relatedMaterial: 1 }))
		test("inlineImages=true: both", async () => assert.deepEqual(await images("&inlineImages=true"), { inline: true, http: true, relatedMaterial: 2 }))
		answered("?inlineImages=true", ALL)
	})

	describe("the A177 revision in the User-Agent selects the service lists of that revision", () => {
		const ua = (revision: number) => `DVB-I/A177r${revision} (;Vendor;Model;1.0;1.0;TV;)`
		// a ServiceListURI without @standardVersion is for any revision
		answered("", ["alpha-de", "alpha-uk", "beta-fr"], ua(8))
		answered("", ["alpha-uk", "beta-any"], ua(6))
		// a revision before A177r6 does not select
		answered("", ALL, ua(5))
		test("Vary: User-Agent, only when the User-Agent changes the response", async () => {
			assert.ok((await get("", ua(8))).vary.includes("User-Agent"))
			assert.ok(!(await get("", ua(5))).vary.includes("User-Agent"))
			assert.ok(!(await get("")).vary.includes("User-Agent"))
		})
	})

	describe("a query that is not valid is answered with 400 and its problems (A177r8 clause 5.1.3.2)", () => {
		refused("?Colour=red", ["invalid argument - Colour"])
		refused("?Colour%5B%5D=red", ["invalid argument - Colour[]"])
		refused("?TargetCountry=XXX", ["invalid TargetCountry [XXX]"])
		refused("?Language=123", ["invalid Language [123]"])
		refused("?Genre=urn:example:genre", ["invalid Genre [urn:example:genre]"])
		refused("?Delivery%5B%5D=dvb-t&Delivery%5B%5D=dvb-x", ["invalid Delivery [dvb-x]"])
		refused("?inlineImages=yes", ["invalid inlineImages [yes]"])
		refused("?inlineImages=true&inlineImages=false", ["only a single &inlineImages can be specified"])
		refused("?regulatorListFlag=TRUE", ["invalid regulatorListFlag [TRUE]"])
		refused("?Colour=red&TargetCountry=XXX&Language=123", ["invalid argument - Colour", "invalid TargetCountry [XXX]", "invalid Language [123]"])
	})

	test("queryCapabilities is answered with the capabilities, in plain text", async () => {
		const { status, type } = await get("?queryCapabilities")
		assert.deepEqual([status, type.split(";")[0]], [200, "text/plain"])
	})
})
