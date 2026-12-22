/**
 * test-traversal DRAFT.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * DRAFT (dvb-i-tools #109, item 7): the documents that a validation traverses into, and what is reported when they
 * cannot be validated. A service list traversed from a registry response, and a playlist, an XML AIT and the content
 * guide requests (Now/Next and the timestamp filtered schedule) traversed from a service list, are each tested:
 *   - beyond the depth of traversal (TRAV002), so not requested
 *   - beyond the number of documents of the validation (TRAV003), so not requested
 *   - on a server that answers with an HTTP error (VSL002, VPL002, AIT031, VCG002)
 *   - on a server that does not answer (VSL001, VPL001, AIT030, VCG001)
 * and a document referenced more than once is requested and counted once. TRAV001 (a URL traversed again) is not tested:
 * a repeated reference is caught before it is claimed, by repeatedTraversal() in safe_fetch.mts.
 * The documents are served by a local server, and the server that does not answer is a port that is not listening.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"

import { loadConfig } from "../lib/config.mts"
import { createServices } from "../lib/services.mts"
import { Default_SLEPR } from "../lib/data_locations.mts"
import { configureFetchPolicy } from "../lib/safe_fetch.mts"
import ErrorList from "../lib/error_list.mts"

const services = createServices(
	loadConfig({
		nosl: false,
		nopl: false,
		nocg: false,
		noslr: false,
		noait: false,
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
	})
)

const AIT = "application/vnd.dvb.ait+xml"
const PLAYLIST = "application/vnd.dvb.dash-playlist+xml"

// an XML AIT of a linked application (ETSI TS 102 809), valid for A177
const ait = `<?xml version="1.0" encoding="UTF-8"?>
<mhp:ServiceDiscovery xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:mhp="urn:dvb:mhp:2026">
	<mhp:ApplicationDiscovery DomainName="example.com">
		<mhp:ApplicationList>
			<mhp:Application>
				<mhp:appName Language="eng">Test application</mhp:appName>
				<mhp:applicationIdentifier><mhp:orgId>123</mhp:orgId><mhp:appId>456</mhp:appId></mhp:applicationIdentifier>
				<mhp:applicationDescriptor>
					<mhp:type><mhp:OtherApp>application/vnd.hbbtv.xhtml+xml</mhp:OtherApp></mhp:type>
					<mhp:controlCode>AUTOSTART</mhp:controlCode>
					<mhp:visibility>VISIBLE_ALL</mhp:visibility>
					<mhp:serviceBound>false</mhp:serviceBound>
					<mhp:priority>1</mhp:priority>
					<mhp:version>01</mhp:version>
					<mhp:mhpVersion><mhp:profile>0</mhp:profile><mhp:versionMajor>1</mhp:versionMajor><mhp:versionMinor>8</mhp:versionMinor><mhp:versionMicro>1</mhp:versionMicro></mhp:mhpVersion>
				</mhp:applicationDescriptor>
				<mhp:applicationTransport xsi:type="mhp:HTTPTransportType"><mhp:URLBase>https://www.example.com/</mhp:URLBase></mhp:applicationTransport>
				<mhp:applicationLocation>app.html</mhp:applicationLocation>
			</mhp:Application>
		</mhp:ApplicationList>
	</mhp:ApplicationDiscovery>
</mhp:ServiceDiscovery>`

// a playlist of one MPD
const playlist = `<?xml version="1.0" encoding="UTF-8"?>
<Playlist xmlns="urn:dvb:metadata:servicediscovery:2026">
	<PlaylistEntry>https://www.example.com/clip.mpd</PlaylistEntry>
</Playlist>`

// a service of a service list, with a DASH service instance whose URI is a playlist, and an application whose MediaUri is
// an XML AIT
const service = (n: number, playlistUrl: string, aitUrl: string) => `
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:traversal:${n}</UniqueIdentifier>
		<ServiceInstance>
			<DisplayName>Service ${n}</DisplayName>
			<DASHDeliveryParameters>
				<UriBasedLocation contentType="${PLAYLIST}">
					<dt:URI>${playlistUrl}</dt:URI>
				</UriBasedLocation>
			</DASHDeliveryParameters>
		</ServiceInstance>
		<ServiceName>Service ${n}</ServiceName>
		<ProviderName>Regression Test</ProviderName>
		<RelatedMaterial>
			<tva:HowRelated href="urn:dvb:metadata:cs:LinkedApplicationCS:2019:1.1"/>
			<tva:MediaLocator>
				<tva:MediaUri contentType="${AIT}">${aitUrl}</tva:MediaUri>
			</tva:MediaLocator>
		</RelatedMaterial>
	</Service>`

// a service list of services, each with its playlist and AIT, and with the schedule endpoint of a content guide source when
// it is given. The service list of the nth offering of a registry response has the identifier and name of the offering
const serviceList = (references: [string, string][], n = 0, schedule = "") => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:traversal-${n}" version="1" xml:lang="en" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" xmlns:tva="urn:tva:metadata:2027">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Traversal ${n}</Name>
	<ProviderName>Regression Test</ProviderName>${
		schedule
			? `
	<ContentGuideSource CGSID="cgs1">
		<ProviderName>Regression Test</ProviderName>
		<ScheduleInfoEndpoint contentType="application/xml"><dt:URI>${schedule}</dt:URI></ScheduleInfoEndpoint>
	</ContentGuideSource>`
			: ""
	}${references.map(([pl, a], i) => service(i + 1, pl, a)).join("")}
</ServiceList>`

// a registry response that offers service lists
const offering = (n: number, url: string) => `
		<slr:ServiceListOffering regulatorListFlag="false">
			<dt:ServiceListName>Traversal ${n}</dt:ServiceListName>
			<dt:ServiceListURI contentType="application/xml">
				<dt:URI>${url}</dt:URI>
			</dt:ServiceListURI>
			<dt:Delivery>
				<dt:DASHDelivery/>
			</dt:Delivery>
			<dt:ServiceListId>tag:dvb.org,2026:traversal-${n}</dt:ServiceListId>
		</slr:ServiceListOffering>`
const registry = (urls: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<slr:ServiceListEntryPoints xml:lang="en" xmlns:slr="urn:dvb:metadata:servicelistdiscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" xmlns:mpeg7="urn:tva:mpeg7:2008">
	<slr:ServiceListRegistryEntity regulatorFlag="false">
		<slr:Name>Regression Test</slr:Name>
	</slr:ServiceListRegistryEntity>
	<slr:ProviderOffering>
		<slr:Provider>
			<slr:Name>Regression Test</slr:Name>
		</slr:Provider>${urls.map((url, i) => offering(i + 1, url)).join("")}
	</slr:ProviderOffering>
</slr:ServiceListEntryPoints>`

describe("DRAFT: traversed documents that are not validated (dvb-i-tools #109)", () => {
	let server: Server,
		base = "",
		closed = ""
	// the paths that the local server was asked for
	const requested: string[] = []
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const path = req.url ?? ""
			requested.push(path)
			// /v8/sl<n>.xml, whose path signals the standard version of the list (A177r8 clause 4.6.1.2)
			const list = path.match(/^\/v8\/sl(\d+)\.xml$/)
			if (list) res.writeHead(200, { "Content-Type": "application/xml" }).end(serviceList([], Number(list[1])))
			else if (path.startsWith("/pl")) res.writeHead(200, { "Content-Type": PLAYLIST }).end(playlist)
			else if (path.startsWith("/ait")) res.writeHead(200, { "Content-Type": AIT }).end(ait)
			else res.writeHead(404).end()
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		// a port that was listening and is closed, so that a request to it is refused
		const gone = createServer()
		closed = await new Promise<string>((resolve) => gone.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(gone.address() as AddressInfo).port}`)))
		gone.close()
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})

	// the codes of each traversed document of a type, in the order of reference
	const codesOf = (errs: ErrorList, type: (t: string) => boolean) =>
		errs.nestedErrors
			.filter((e) => type(e.type ?? ""))
			.map((e) => (["errors", "warnings", "informationals"] as const).flatMap((list) => e.codesReported(list).map(([code]) => code)).sort())
	const isList = (t: string) => t == "SL",
		isPlaylist = (t: string) => t == "PL",
		isAit = (t: string) => t.startsWith("XML AIT"),
		isNowNext = (t: string) => t == "NowNext",
		isSchedule = (t: string) => t == "Time"

	const validateSL = async (text: string, options: { maxTraversal?: number; maxTraversalDepth?: number } = {}) => {
		requested.length = 0
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(text, errs, { traverse: true, aits: true, images: "no", report_schema_version: false, ...options })
		return errs
	}
	const validateSLR = async (text: string, options: { maxTraversal?: number; maxTraversalDepth?: number } = {}) => {
		requested.length = 0
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(text, errs, { traverse: true, images: "no", report_schema_version: false, ...options })
		return errs
	}

	describe("legitimate: each is validated", () => {
		test("the playlist and the XML AIT of a service list", async () => {
			const errs = await validateSL(serviceList([[`${base}/pl1.xml`, `${base}/ait1.aitx`]]))
			assert.deepEqual([codesOf(errs, isPlaylist), codesOf(errs, isAit)], [[[]], [[]]])
		})
		test("the service list of a registry response", async () => {
			const errs = await validateSLR(registry([`${base}/v8/sl1.xml`]))
			assert.deepEqual(codesOf(errs, isList), [[]])
		})
	})

	describe("TRAV002: beyond the depth of traversal, the document is not requested", () => {
		test("the playlist and the XML AIT of a service list, at a depth of 0", async () => {
			const errs = await validateSL(serviceList([[`${base}/pl1.xml`, `${base}/ait1.aitx`]]), { maxTraversalDepth: 0 })
			assert.deepEqual([codesOf(errs, isPlaylist), codesOf(errs, isAit)], [[["TRAV002"]], [["TRAV002"]]])
			assert.deepEqual(requested, [])
		})
		test("the service list of a registry response, at a depth of 0", async () => {
			const errs = await validateSLR(registry([`${base}/v8/sl1.xml`]), { maxTraversalDepth: 0 })
			assert.deepEqual(codesOf(errs, isList), [["TRAV002"]])
			assert.deepEqual(requested, [])
		})
	})

	describe("TRAV002 and TRAV003: the content guide requests of a service", () => {
		// a service with a content guide source is requested its Now/Next and 4 windows of the schedule for each day, 28 days
		// either side of today (A177r8 clause 6.5.2.2). The playlist and the AIT are claimed first
		test("at a depth of 0, none is requested", async () => {
			const errs = await validateSL(serviceList([[`${base}/pl1.xml`, `${base}/ait1.aitx`]], 0, `${base}/cg/schedule`), { maxTraversalDepth: 0 })
			assert.deepEqual(codesOf(errs, isNowNext), [["TRAV002"]])
			assert.deepEqual(new Set(codesOf(errs, isSchedule).flat()), new Set(["TRAV002"]))
			assert.equal(codesOf(errs, isSchedule).length, 57 * 4)
			assert.deepEqual(requested, [])
		})
		test("with 1 document, only the playlist is requested", async () => {
			const errs = await validateSL(serviceList([[`${base}/pl1.xml`, `${base}/ait1.aitx`]], 0, `${base}/cg/schedule`), { maxTraversal: 1 })
			assert.deepEqual([codesOf(errs, isPlaylist), codesOf(errs, isAit), codesOf(errs, isNowNext)], [[[]], [["TRAV003"]], [["TRAV003"]]])
			assert.deepEqual(new Set(codesOf(errs, isSchedule).flat()), new Set(["TRAV003"]))
			assert.deepEqual(requested, ["/pl1.xml"])
		})
	})

	describe("TRAV003: beyond the number of documents, the document is not requested", () => {
		test("the second playlist and XML AIT of a service list, with 2 documents", async () => {
			// the playlists and AITs are claimed in the order of their references: the first playlist, the first AIT, then the second ones
			const errs = await validateSL(
				serviceList([
					[`${base}/pl1.xml`, `${base}/ait1.aitx`],
					[`${base}/pl2.xml`, `${base}/ait2.aitx`],
				]),
				{ maxTraversal: 2 }
			)
			assert.deepEqual(
				[codesOf(errs, isPlaylist), codesOf(errs, isAit)],
				[
					[[], ["TRAV003"]],
					[[], ["TRAV003"]],
				]
			)
			assert.deepEqual(requested.sort(), ["/ait1.aitx", "/pl1.xml"])
		})
		test("the second service list of a registry response, with 1 document", async () => {
			const errs = await validateSLR(registry([`${base}/v8/sl1.xml`, `${base}/v8/sl2.xml`]), { maxTraversal: 1 })
			assert.deepEqual(codesOf(errs, isList), [[], ["TRAV003"]])
			assert.deepEqual(requested, ["/v8/sl1.xml"])
		})
	})

	describe("a document referenced more than once is requested and counted once", () => {
		test("the playlist and the XML AIT of two services", async () => {
			// the repeated playlist and AIT are not counted, so the third service's playlist is the third document
			const errs = await validateSL(
				serviceList([
					[`${base}/pl1.xml`, `${base}/ait1.aitx`],
					[`${base}/pl1.xml`, `${base}/ait1.aitx`],
					[`${base}/pl2.xml`, `${base}/ait2.aitx`],
				]),
				{ maxTraversal: 3 }
			)
			assert.deepEqual(
				[codesOf(errs, isPlaylist), codesOf(errs, isAit)],
				[
					[[], []],
					[[], ["TRAV003"]],
				]
			)
			assert.deepEqual(requested.sort(), ["/ait1.aitx", "/pl1.xml", "/pl2.xml"])
		})
		test("the service list of two offerings of a registry response", async () => {
			const errs = await validateSLR(registry([`${base}/v8/sl1.xml`, `${base}/v8/sl1.xml`]))
			assert.deepEqual(codesOf(errs, isList), [[]])
			assert.deepEqual(requested, ["/v8/sl1.xml"])
		})
	})

	describe("a server that answers with an HTTP error (404)", () => {
		test("VPL002 and AIT031: the playlist and the XML AIT of a service list", async () => {
			const errs = await validateSL(serviceList([[`${base}/missing/pl1.xml`, `${base}/missing/ait1.aitx`]]))
			assert.deepEqual([codesOf(errs, isPlaylist), codesOf(errs, isAit)], [[["VPL002"]], [["AIT031"]]])
		})
		test("VSL002: the service list of a registry response", async () => {
			const errs = await validateSLR(registry([`${base}/missing/sl1.xml`]))
			assert.deepEqual(codesOf(errs, isList), [["VSL002"]])
		})
		test("VCG002: the Now/Next request of a service", async () => {
			const errs = await validateSL(serviceList([[`${base}/pl1.xml`, `${base}/ait1.aitx`]], 0, `${base}/missing/schedule`), { maxTraversal: 3 })
			assert.deepEqual(codesOf(errs, isNowNext), [["VCG002"]])
		})
	})

	describe("a server that does not answer", () => {
		test("VPL001 and AIT030: the playlist and the XML AIT of a service list", async () => {
			const errs = await validateSL(serviceList([[`${closed}/pl1.xml`, `${closed}/ait1.aitx`]]))
			assert.deepEqual([codesOf(errs, isPlaylist), codesOf(errs, isAit)], [[["VPL001"]], [["AIT030"]]])
		})
		test("VSL001: the service list of a registry response", async () => {
			const errs = await validateSLR(registry([`${closed}/v8/sl1.xml`]))
			assert.deepEqual(codesOf(errs, isList), [["VSL001"]])
		})
		test("VCG001: the Now/Next request of a service", async () => {
			const errs = await validateSL(serviceList([[`${base}/pl1.xml`, `${base}/ait1.aitx`]], 0, `${closed}/cg/schedule`), { maxTraversal: 3 })
			assert.deepEqual(codesOf(errs, isNowNext), [["VCG001"]])
		})
	})
})
