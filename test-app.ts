/**
 * test-app.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * tests of the validator's web application (dvb-i-tools #89): loadConfig() reports a bad option by throwing a
 * ConfigError, and createApp() is exercised in-process on an ephemeral port, without the listeners, cluster workers or
 * process.exit() of the validator
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { deflateSync } from "node:zlib"
import { join, resolve } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

import { applyFetchPolicy, checkMarkets, flagProblems, loadConfig, ConfigError } from "../lib/config.ts"
import type { ValidatorConfig } from "../lib/config.ts"
import {
	ALL_IN_ONE_CONFIG,
	ALL_IN_ONE_LOCAL_CONFIG,
	ALL_IN_ONE_SETTINGS,
	CSR_CONFIG,
	CSR_LOCAL_CONFIG,
	CSR_SETTINGS,
	defaultOptions,
	readConfigFile,
	runningConfiguration,
	serverOptions,
} from "../lib/config_file.ts"
import { ALL_IN_ONE_OPTIONS, CSR_OPTIONS, commandLineOptions } from "../lib/command_line.ts"
import { DEFAULT_USER_AGENT, NODE_PRODUCT, fetch_options, setSystemSettings } from "dvb-i-common/internal/globals.ts"
import { DEFAULT_USER_AGENT_SETTINGS, defaultUserAgentRevision } from "dvb-i-validator/internal/user_agent.ts"
import SLEPR, { DEFAULT_PROCESSING, parse_UAS_loose, SLR_Processing_Modes } from "dvb-i-slepr"
import { reportProblem, setProblemReporter } from "dvb-i-common/internal/problem_reporter.ts"
import { LoadCountries, LoadGenres, LoadLanguages } from "dvb-i-common/internal/reference_data_loaders.ts"
import { LoadKnownCustomKeysRegistry } from "dvb-i-validator/internal/CMCD_custom_keys.ts"
import { HasProperty, readmyfile } from "dvb-i-common/internal/utils.ts"
import { createServices } from "../lib/services.ts"
import { createValidator } from "dvb-i-validator"
import ServiceListCheck from "dvb-i-validator/internal/sl_check.ts"
import ContentGuideCheck from "dvb-i-validator/internal/cg_check.ts"
import PlaylistCheck from "dvb-i-validator/internal/playlist_check.ts"
import ServiceListRegistryCheck from "dvb-i-validator/internal/slr_check.ts"
import XmlAitCheck from "dvb-i-validator/internal/ait_check.ts"
import { checkImageProperties, reportImage } from "dvb-i-validator/internal/image_checks.ts"
import { createApp } from "../lib/app.ts"
import { dvbRatingAge, manifestRatings } from "dvb-i-validator/internal/manifest_ratings.ts"
import { Default_SLEPR, SERVER_ROOT } from "../lib/server_root.ts"
import { NOT_INSTALLED, packageVersions } from "../lib/package_versions.ts"
import {
	currentFetchPolicy,
	configureFetchPolicy,
	lookupPermittedAddress,
	resolveHostsWith,
	safeFetch,
	setDocumentRevision,
	stopAllValidations,
	ValidationScope,
} from "dvb-i-validator/internal/safe_fetch.ts"
import { html, join as joinHTML, raw, text } from "../lib/HTML.ts"
import { PAGE_ASSETS } from "../lib/ui.ts"
import { NO_MARKET_LOGO, flagAsset } from "../lib/market_images.ts"
import { Script, runInNewContext } from "node:vm"
import { setFlagsFromString } from "node:v8"
import { createHash, createPrivateKey, randomBytes, sign, X509Certificate } from "node:crypto"
import { createServer as createHTTPSServer } from "node:https"
import ErrorList, { DEBUG, INFORMATION, WARNING } from "dvb-i-validator/internal/error_list.ts"
import { ScheduleCoverage } from "dvb-i-validator/internal/schedule_coverage.ts"
import { boxSetFormat, boxSetRequest, withBoxSetFormat } from "dvb-i-validator/internal/box_set_format.ts"
import { IMAGE_VARIANTS, isImageVariant, urlImageVariant, withImageVariant, withoutImageVariant } from "dvb-i-validator/internal/image_variants.ts"
import { imageChecking, imageVariantOf } from "../lib/routes/request_handling.ts"
import { measurePixels } from "dvb-i-validator/internal/image_format.ts"
import ImageValidator, { requestedWidth } from "dvb-i-validator/internal/image_validator.ts"
import { imageCharacteristics, type ImageDetails } from "dvb-i-validator/internal/image_details.ts"
import { jsonResult } from "../lib/JSON_results.ts"
import { SchemaLoad } from "dvb-i-validator/internal/schema_checks.ts"
import {
	MARKET_DEFAULTS,
	MarketsError,
	NOT_OVERRIDABLE,
	addMarkets,
	allowedMarkets,
	chooseMarket,
	definedMarkets,
	findMarket,
	marketSettings,
	marketSeverity,
	parseMarkets,
} from "dvb-i-validator/internal/markets.ts"
import { describeMarket } from "../lib/market_description.ts"
import { BAN_FILE, DEFAULT_SPAM_ENDPOINTS, LOG_FILE, SpamBlocker, endpointMatches, endpointProblem } from "../lib/spam_disruptions.ts"
import { A177Revision, TVARevision } from "dvb-i-common/internal/revisions.ts"
import { newestPermitted } from "dvb-i-validator/internal/market_checks.ts"
import { offeringMismatch, registryQueryOfURL } from "dvb-i-common/internal/slr_query.ts"
import { XmlDocument, type XmlElement } from "libxml2-wasm"
import express from "express"

// an 8-bit RGBA (or RGB) PNG of a size, filled with one colour, or with pseudo-random pixels so that it does not compress (for the
// image size checks of markets, dvb-i-tools #119)
function testPNG(width: number, height: number, noise = false, alpha = true): Buffer {
	const crc = (bytes: Buffer) => {
		let c = ~0
		for (const b of bytes) {
			c ^= b
			for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
		}
		return ~c >>> 0
	}
	const chunk = (kind: string, data: Buffer) => {
		const body = Buffer.concat([Buffer.from(kind, "latin1"), data])
		const out = Buffer.alloc(12 + data.length)
		out.writeUInt32BE(data.length, 0)
		body.copy(out, 4)
		out.writeUInt32BE(crc(body), 8 + data.length)
		return out
	}
	const header = Buffer.alloc(13)
	header.writeUInt32BE(width, 0)
	header.writeUInt32BE(height, 4)
	header.set([8, alpha ? 6 : 2, 0, 0, 0], 8) // RGBA, or RGB without an alpha channel (dvb-i-tools #153)
	const bytes = width * (alpha ? 4 : 3)
	const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), noise ? randomBytes(bytes) : Buffer.alloc(bytes, 0x80)])))
	return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))])
}

// the command line options as all-in-one.ts gives them by default
const defaults = {
	nosl: false,
	nopl: false,
	nocg: false,
	noslr: false,
	noait: false,
	noimage: false,
	nocsr: false,
	CSRfile: Default_SLEPR.file,
	urls: false,
	SLRmode: "default",
	workers: 0,
	port: 0,
	sport: 0,
	allow_traversal: false,
	spam_blocker: false,
}

// the flag of a market next to its name, which is decorative: an empty alt, with the name as its tooltip (dvb-i-tools #265)
const flagNextToName = (flag: string, name: string) => `<img class="flag" src="${flagAsset(flag)!.href}" alt="" title="${name}"> ${name}`

describe("Web application", () => {
	describe("loadConfig", () => {
		const rejects = (options: Record<string, unknown>, message: RegExp) =>
			assert.throws(
				() => loadConfig({ ...defaults, ...options }),
				(e: unknown) => e instanceof ConfigError && message.test((e as Error).message)
			)

		test("nothing enabled", () => rejects({ nosl: true, nopl: true, nocg: true, noslr: true, noait: true, noimage: true, nocsr: true }, /nothing to do/))
		test("invalid CORS mode", () => rejects({ CORSmode: "sideways" }, /CORSmode must be/))
		test("invalid fetch_concurrency", () => rejects({ fetch_concurrency: NaN }, /fetch_concurrency must be a positive whole number/))
		test("invalid fetch_per_host", () => rejects({ fetch_per_host: NaN }, /fetch_per_host must be a positive whole number/))
		test("no SLEPR file", () => {
			const withoutCSR: Record<string, unknown> = { ...defaults }
			delete withoutCSR.CSRfile
			assert.throws(() => loadConfig(withoutCSR), /SLEPR file not specified/)
		})
		test("defaults", () => {
			const config = loadConfig({ ...defaults })
			assert.equal(config.corsMode, "library")
			assert.ok(Object.isFrozen(config) && Object.isFrozen(config.features))
		})
		test("the master SLEPR is fetched with --urls", () => assert.equal(loadConfig({ ...defaults, urls: true }).csrFile, Default_SLEPR.url))
	})

	// the configuration files of the servers, in the program's folder: all-in-one.json and csr.json of the repository, then the
	// deployment's all-in-one.local.json and csr.local.json over them, then the command line options over both (dvb-i-tools
	// #147, #190)
	describe("Configuration files", () => {
		const folder = mkdtempSync(join(tmpdir(), "dvbi-config-"))
		after(() => rmSync(folder, { recursive: true, force: true }))
		let n = 0
		// a configuration file in the test's folder, or in a folder of its own (sub)
		const file = (content: unknown, sub?: string) => {
			const dir = sub ? join(folder, sub) : folder
			mkdirSync(dir, { recursive: true })
			const name = join(dir, `config-${++n}.json`)
			writeFileSync(name, typeof content == "string" ? content : JSON.stringify(content))
			return name
		}
		const NONE = join(folder, "none.json") // a configuration file that does not exist
		// the configuration files of a server in a folder of their own, by the names they have in the program's folder
		const serverFolder = (repository: unknown, local?: unknown) => {
			const dir = join(folder, `server-${++n}`)
			mkdirSync(dir, { recursive: true })
			const write = (name: string, content: unknown) => writeFileSync(join(dir, name), typeof content == "string" ? content : JSON.stringify(content))
			write("all-in-one.json", repository)
			if (local != undefined) write("all-in-one.local.json", local)
			return { repository: join(dir, "all-in-one.json"), local: join(dir, "all-in-one.local.json") }
		}
		const problemsOf = (content: unknown, settings = ALL_IN_ONE_SETTINGS) => {
			try {
				readConfigFile(file(content), settings)
			} catch (e) {
				assert.ok(e instanceof ConfigError)
				return (e as Error).message
					.split("\n")
					.slice(1)
					.map((line) => line.trim())
			}
			return []
		}

		test("every command line option is a setting of the server's file", () => {
			for (const [options, settings] of [
				[ALL_IN_ONE_OPTIONS, ALL_IN_ONE_SETTINGS],
				[CSR_OPTIONS, CSR_SETTINGS],
			] as const)
				for (const option of options.filter((o) => o.name != "help"))
					assert.ok(
						settings.some((s) => s.option == option.name),
						option.name
					)
		})
		// the ids of the markets of the repository's markets.json, without the testsuite's own (#213)
		const repositoryMarkets = () =>
			(JSON.parse(readFileSync(join(import.meta.dirname, "..", "packages", "validator", "markets.json"), "utf8")) as { id: string }[]).map((m) => m.id.toUpperCase())
		test("the repository's files give the values coded in the validator, including the User-Agent", () => {
			for (const [config, settings] of [
				[ALL_IN_ONE_CONFIG, ALL_IN_ONE_SETTINGS],
				[CSR_CONFIG, CSR_SETTINGS],
			] as const) {
				const { options, given } = readConfigFile(config, settings)
				// each setting of the file has the coded value
				const coded = defaultOptions(settings)
				// except the markets allowed, which the repository's file lists so that a deployment can hide them in its local file, while the
				// validator offers every market when the setting is not given (#213): the file lists every market of markets.json
				for (const setting of settings.filter((s) => HasProperty(options, s.option) && s.path != "markets.allowed"))
					assert.deepEqual(options[setting.option], coded[setting.option], `${setting.path} of ${config} is not the value coded in the validator (config_file.ts): change both`)
				if (settings == ALL_IN_ONE_SETTINGS)
					assert.deepEqual(options.allowed_markets, repositoryMarkets(), `markets.allowed of ${config} lists every market of markets.json: add a new market to it`)
				assert.equal(options.user_agent, "DVB-I validator", config)
				// every setting, except the spam blocker's endpoints, whose default list is only coded (DEFAULT_SPAM_ENDPOINTS), so that it
				// is kept in one place (dvb-i-tools #198), and the hardware version of the User-Agent, which is the server's (#208)
				const NOT_GIVEN = ["spamBlocker.endpoints", "fetch.dvbiUserAgent.hardwareVersion"]
				for (const setting of settings.filter((s) => !NOT_GIVEN.includes(s.path))) assert.ok(given.has(setting.path), `${config} ${setting.path}`)
				assert.ok(!given.has("spamBlocker.endpoints"), `${config} has no copy of the coded endpoints`)
			}
		})
		test("a configuration from the repository's file is the same as one from the coded values", () => {
			const { configFiles, allowedMarkets, settings, ...fromFile } = loadConfig(serverOptions(ALL_IN_ONE_SETTINGS, {}, ALL_IN_ONE_CONFIG, NONE))
			const { configFiles: none, allowedMarkets: every, settings: codedSettings, ...coded } = loadConfig(defaultOptions(ALL_IN_ONE_SETTINGS))
			assert.deepEqual(fromFile, coded)
			// the file lists every market, which is what the coded value (not set) offers (#213)
			assert.deepEqual([allowedMarkets, every], [repositoryMarkets(), undefined], "the markets allowed")
			assert.deepEqual({ ...settings, allowed_markets: undefined }, { ...codedSettings, allowed_markets: undefined }, "the settings")
			assert.deepEqual([configFiles, none], [[ALL_IN_ONE_CONFIG], []], "the files read")
		})
		test("the local files are in the program's folder, beside the repository's", () => {
			assert.deepEqual([ALL_IN_ONE_LOCAL_CONFIG, CSR_LOCAL_CONFIG], [ALL_IN_ONE_CONFIG.replace(/\.json$/, ".local.json"), CSR_CONFIG.replace(/\.json$/, ".local.json")])
		})
		test("the coded values, then the repository's file, then the local file, then the command line", () => {
			const repository = file({ server: { httpPort: 4000, httpsPort: 4001 }, fetch: { userAgent: "repository file" } })
			const local = file({ server: { httpsPort: 5001 }, fetch: { userAgent: "Private agent/1.0" } })
			const options = serverOptions(ALL_IN_ONE_SETTINGS, { port: 6000 }, repository, local)
			assert.deepEqual([options.port, options.sport, options.user_agent, options.fetch_concurrency], [6000, 5001, "Private agent/1.0", 16])
			assert.deepEqual(options.config_files, [repository, local], "both files read, in order")
			assert.deepEqual(serverOptions(ALL_IN_ONE_SETTINGS, {}, repository, NONE).user_agent, "repository file", "without a local file")
			assert.deepEqual(serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, local).user_agent, "Private agent/1.0", "a local file without the repository's")
			assert.deepEqual(serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, NONE), { ...defaultOptions(ALL_IN_ONE_SETTINGS), config_files: [] }, "with no file")
		})
		test("a flag given on the command line without a value is true, and a feature turned off is its --no option", () => {
			const options = serverOptions(ALL_IN_ONE_SETTINGS, { allow_private_fetch: null }, NONE, file({ features: { cg: false } }))
			assert.deepEqual([options.allow_private_fetch, options.nocg, options.nosl], [true, true, false])
			assert.deepEqual(loadConfig(options).features, { sl: true, pl: true, cg: false, slr: true, ait: true, image: true, csr: true })
		})
		test("a relative file name is relative to the folder of its configuration file", () => {
			const options = serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, file({ slr: { file: "registry.xml" }, server: { tls: { key: "../keys/server.key" } } }, "deployment"))
			assert.equal(options.CSRfile, resolve(folder, "deployment", "registry.xml"))
			assert.equal(options.tls_key, resolve(folder, "keys", "server.key"))
		})
		test("a local file that is not JSON, or has a setting that is not valid, is reported with its name", () => {
			const notJSON = file("{ not json")
			assert.throws(
				() => serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, notJSON),
				(e: unknown) => e instanceof ConfigError && (e as Error).message.startsWith(`${notJSON}: cannot be read as JSON`)
			)
			const bad = file({ server: { httpPort: 70000 } })
			assert.throws(
				() => serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, bad),
				(e: unknown) => e instanceof ConfigError && (e as Error).message == `${bad}:\n  server.httpPort must be a port number (0 to 65535)`
			)
		})
		// the Message Of The Day is a setting of the configuration files, the HTML itself (dvb-i-tools #190)
		test("the Message Of The Day is the HTML of a setting, and none when it is empty", () => {
			const motd = "<p>This validator is updated on <b>Mondays</b>.</p>"
			assert.equal(loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, file({ server: { motd } })) }).motd, motd)
			assert.equal(loadConfig({ ...defaults }).motd, undefined, "none by default")
			assert.equal(loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, file({ server: { motd: " " } })) }).motd, undefined, "none when it is blank")
			assert.deepEqual(problemsOf({ server: { motd: ["<p>"] } }), ["server.motd must be a string of HTML"])
			assert.ok(!ALL_IN_ONE_OPTIONS.some((o) => ["motd", "config"].includes(o.name)), "neither --motd nor --config is an option")
			assert.ok(!CSR_SETTINGS.some((s) => s.option == "motd"), "csr.ts shows no pages")
		})
		test("the Message Of The Day is shown at the top of the pages", async () => {
			const motd = '<p class="hint">Maintenance on Monday</p>'
			const app = createServer(createApp(loadConfig({ ...defaults, motd }), createServices(loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, noait: true }))))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const page = await (await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/check`)).text()
				assert.ok(page.includes(`<div class="motd">${motd}</div>`))
			} finally {
				app.close()
			}
		})
		test("every problem of a file is reported together", () => {
			assert.deepEqual(
				problemsOf({
					server: { httpPort: 70000, tls: "key.pem", unknown: 1 },
					fetch: { userAgent: "", timeoutMs: 0 },
					traversal: { allowed: "yes" },
					features: { sl: 1 },
					other: {},
				}),
				[
					"server.httpPort must be a port number (0 to 65535)",
					"server.tls must be an object",
					"server.unknown is not a setting",
					"fetch.userAgent must be a string that is not empty",
					"fetch.timeoutMs must be a positive whole number",
					"traversal.allowed must be true or false",
					"features.sl must be true or false",
					"other is not a setting",
				]
			)
			assert.deepEqual(problemsOf({ server: { corsMode: "sideways", workers: -1 }, slr: { mode: "x" } }), [
				'server.corsMode must be one of "manual", "library", "none"',
				"server.workers must be a whole number, 0 or more",
				`slr.mode must be one of ${SLR_Processing_Modes.map((m) => JSON.stringify(m)).join(", ")}`,
			])
			assert.deepEqual(problemsOf([1]), ["the file must be an object"])
		})
		test("csr.json has only the settings of csr.ts", () => {
			assert.deepEqual(problemsOf({ traversal: { allowed: true }, features: { sl: false }, server: { maxDocumentBytes: 1000 } }, CSR_SETTINGS), [
				"traversal is not a setting",
				"features is not a setting",
				"server.maxDocumentBytes is not a setting",
			])
			assert.deepEqual(problemsOf({ server: { workers: 2 }, fetch: { userAgent: "csr" }, slr: { mode: "default" } }, CSR_SETTINGS), [])
		})
		test("the settings that have no command line option are checked by loadConfig too", () => {
			assert.throws(
				() => loadConfig({ ...defaults, max_document_bytes: 0, user_agent: "" }),
				(e: unknown) =>
					e instanceof ConfigError && (e as Error).message == "server.maxDocumentBytes must be a positive whole number\nfetch.userAgent must be a string that is not empty"
			)
			const config = loadConfig({ ...defaults, user_agent: "Agent/2", max_traversal: 250, max_depth: 4, shutdown_grace_ms: 2000 })
			assert.deepEqual([config.fetch.userAgent, config.traversal.maxDocuments, config.traversal.maxDepth, config.shutdownGraceMs], ["Agent/2", 250, 4, 2000])
			assert.deepEqual([loadConfig({ ...defaults }).fetch.userAgent, loadConfig({ ...defaults }).maxDocumentBytes], ["DVB-I validator", 10 * 1024 * 1024], "the coded values")
		})
		test("the spam blocker's section", () => {
			const section = { enabled: true, endpoints: ["/api", "/wp-*"], banDays: 2 }
			const config = loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, file({ spamBlocker: section })) })
			assert.deepEqual(config.spamBlocker, { endpoints: ["/api", "/wp-*"], banDays: 2 })
			assert.equal(loadConfig({ ...defaults }).spamBlocker, undefined, "off")
			assert.deepEqual(
				loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, file({ spamBlocker: { enabled: true } })) }).spamBlocker,
				{ endpoints: [...DEFAULT_SPAM_ENDPOINTS], banDays: 7 },
				"the coded endpoints and ban (dvb-i-tools #198)"
			)
			assert.deepEqual(
				loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, file({ spamBlocker: { enabled: true, endpoints: [] } })) }).spamBlocker?.endpoints,
				[],
				"with no endpoints"
			)
			// spamBlocker.additionalEndpoints are added to spamBlocker.endpoints, the coded list unless a file gives its own
			const endpointsOf = (...files: unknown[]) => {
				const folder = `spam-${++n}`
				const [repository, local] = [files[0] ? file(files[0], folder) : NONE, files[1] ? file(files[1], folder) : NONE]
				return loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, repository, local) }).spamBlocker?.endpoints
			}
			assert.deepEqual(
				endpointsOf({ spamBlocker: { enabled: true, additionalEndpoints: ["/here", "/there*"] } }),
				[...DEFAULT_SPAM_ENDPOINTS, "/here", "/there*"],
				"added to the coded list"
			)
			assert.deepEqual(endpointsOf({ spamBlocker: { enabled: true, endpoints: [], additionalEndpoints: ["/here", "/there*"] } }), ["/here", "/there*"], "the coded list cleared")
			assert.deepEqual(endpointsOf({ spamBlocker: { enabled: true, endpoints: ["/a"], additionalEndpoints: ["/b", "/a"] } }), ["/a", "/b"], "each once")
			assert.deepEqual(
				endpointsOf({ spamBlocker: { enabled: true, additionalEndpoints: [] } }, { spamBlocker: { additionalEndpoints: ["/local"] } }),
				[...DEFAULT_SPAM_ENDPOINTS, "/local"],
				"the local file's additions, over the repository's file"
			)
			assert.deepEqual(problemsOf({ spamBlocker: { additionalEndpoints: ["/stats"] } }), [
				'spamBlocker.additionalEndpoints has paths that cannot be given: "/stats" would block "/stats", a path of the validator or one that legitimate clients ask for',
			])
		})
		test("the command line of each server", () => {
			const files = { repository: ALL_IN_ONE_CONFIG, local: file({ server: { httpPort: 4100 }, fetch: { userAgent: "from the local file" } }) }
			const options = commandLineOptions("all-in-one", ["--sport", "4200", "--nopl", "--allow_traversal"], files)
			assert.deepEqual(
				[options.port, options.sport, options.user_agent, options.nopl, options.allow_traversal, options.nosl],
				[4100, 4200, "from the local file", true, true, false]
			)
			const csr = commandLineOptions("csr", [], { repository: CSR_CONFIG, local: file({ server: { workers: 2 } }, "csr") })
			assert.deepEqual([csr.port, csr.workers, csr.user_agent], [3000, 2, "DVB-I validator"])
			assert.ok(!HasProperty(csr, "nosl"), "csr.ts has no validation settings")
		})
		test("the running configuration of /stats, without the values that are not to be published", async () => {
			const coded = runningConfiguration(ALL_IN_ONE_SETTINGS, loadConfig({ ...defaults, CSRfile: Default_SLEPR.file }).settings, [])
			assert.equal(coded["configuration files"], "none (the coded values)")
			assert.deepEqual([coded["server.httpPort"], coded["fetch.timeoutMs"], coded["features.sl"], coded["server.corsMode"]], [0, 3000, "true", "library"])
			for (const path of ["fetch.userAgent", "server.tls.key", "slr.file", "files.archive", "spamBlocker.endpoints", "server.motd"]) assert.equal(coded[path], "(default)", path)
			assert.equal(Object.keys(coded).length, ALL_IN_ONE_SETTINGS.length + 1, "every setting")
			// the combined configuration: the repository's file, a local file over it, and the command line over both
			const files = serverFolder(
				{ server: { httpPort: 3500, httpsPort: 3501 }, features: { pl: false } },
				{
					server: { httpPort: 4000, tls: { key: "private/server.key" }, motd: "<p>secret motd</p>" },
					fetch: { userAgent: "Secret agent/9.0" },
					features: { cg: false },
					spamBlocker: { enabled: true, endpoints: ["/hidden"], banDays: 3 },
				}
			)
			const config = loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, { sport: 4443 }, files.repository, files.local) })
			const running = runningConfiguration(ALL_IN_ONE_SETTINGS, config.settings, config.configFiles)
			assert.equal(running["configuration files"], "all-in-one.json, all-in-one.local.json")
			assert.deepEqual(
				[running["server.httpPort"], running["server.httpsPort"], running["features.pl"], running["features.cg"], running["spamBlocker.enabled"], running["spamBlocker.banDays"]],
				[4000, 4443, "false", "false", "true", 3],
				"the values in effect"
			)
			for (const path of ["fetch.userAgent", "server.tls.key", "spamBlocker.endpoints", "server.motd"]) assert.equal(running[path], "(set)", path)
			assert.equal(running["server.tls.certificate"], "(default)")
			// the page shows the table, and none of the values that are not to be published
			const app = createServer(createApp(config, createServices(loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, noait: true }))))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const page = await (await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/stats`)).text()
				assert.ok(
					page.includes("<h2>Configuration</h2>") &&
						page.includes("<tr><td>server.httpPort</td><td>4000</td></tr>") &&
						page.includes("<tr><td>fetch.userAgent</td><td>(set)</td></tr>")
				)
				for (const hidden of ["Secret agent", "server.key", "/hidden", "secret", folder]) assert.ok(!page.includes(hidden), hidden)
				// the Application table gives the versions of the packages too (dvb-i-tools #313)
				const version = (file: string) => JSON.parse(readFileSync(join(SERVER_ROOT, file), "utf-8")).version
				assert.ok(page.includes(`<tr><td>dvb-i-validator</td><td>${version("packages/validator/package.json")}</td></tr>`))
				assert.ok(page.includes(`<tr><td>express</td><td>${version("node_modules/express/package.json")}</td></tr>`))
			} finally {
				app.close()
			}
		})
		// the Application table of /stats (dvb-i-tools #313)
		describe("The versions of the packages", () => {
			const version = (file: string) => JSON.parse(readFileSync(join(SERVER_ROOT, file), "utf-8")).version
			const dependencies = (file: string): string[] => Object.keys(JSON.parse(readFileSync(join(SERVER_ROOT, file), "utf-8")).dependencies ?? {})
			test("those of dvb-i-tools come first, at the versions of their folders", () => {
				const versions = packageVersions()
				assert.deepEqual(Object.keys(versions).slice(0, 3), ["dvb-i-common", "dvb-i-validator", "dvb-i-slepr"])
				for (const name of ["common", "validator", "slepr"]) assert.equal(versions[`dvb-i-${name}`], version(`packages/${name}/package.json`), name)
			})
			test("then every npm package that the server or a package depends on at run time, as installed, in alphabetical order", () => {
				const versions = packageVersions()
				const expected = [...new Set(["package.json", "packages/common/package.json", "packages/validator/package.json", "packages/slepr/package.json"].flatMap(dependencies))]
					.filter((name) => !name.startsWith("dvb-i-"))
					.sort()
				assert.deepEqual(Object.keys(versions).slice(3), expected)
				for (const name of ["express", "sharp", "libxml2-wasm", "@datastructures-js/binary-search-tree"])
					assert.equal(versions[name], version(`node_modules/${name}/package.json`), name)
				assert.ok(!Object.keys(versions).some((name) => ["eslint", "typescript", "prettier"].includes(name)), "no development dependency")
			})
			test("a package that is not installed is shown as such", () => {
				const root = mkdtempSync(join(tmpdir(), "dvb-i-versions-"))
				try {
					writeFileSync(join(root, "package.json"), JSON.stringify({ name: "t", dependencies: { "dvb-i-validator": "*", "no-such-package-for-dvb-i-tools": "*" } }))
					assert.deepEqual(packageVersions(root), {
						"dvb-i-common": NOT_INSTALLED,
						"dvb-i-validator": NOT_INSTALLED,
						"dvb-i-slepr": NOT_INSTALLED,
						"no-such-package-for-dvb-i-tools": NOT_INSTALLED,
					})
				} finally {
					rmSync(root, { recursive: true, force: true })
				}
			})
		})
		test("the User-Agent and the size limit of a document are those configured", async () => {
			let agent: string | undefined
			const server = createServer((req, res) => {
				agent = req.headers["user-agent"]
				res.end("ok")
			})
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			configureFetchPolicy({ allowPrivateAddresses: true })
			try {
				setSystemSettings({ userAgent: loadConfig({ ...defaults, user_agent: "Configured agent/3.0" }).fetch.userAgent })
				// the plain User-Agent, of a validation that does not identify a DVB-I client (dvb-i-tools #208)
				await safeFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, undefined, undefined, { uaRevision: "none" })
				assert.equal(agent, `Configured agent/3.0 ${NODE_PRODUCT}`)
			} finally {
				setSystemSettings({ userAgent: DEFAULT_USER_AGENT })
				configureFetchPolicy({ allowPrivateAddresses: false })
				server.close()
			}
			const small = { ...defaults, nopl: true, nocg: true, noslr: true, noait: true, nocsr: true, max_document_bytes: 1000 }
			const app = createServer(createApp(loadConfig(small), createServices(loadConfig(small))))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const post = (size: number) =>
					fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/validate_sl_json`, {
						method: "POST",
						body: "x".repeat(size),
						headers: { "Content-Type": "application/xml" },
					})
				assert.equal((await post(2000)).status, 413, "larger than server.maxDocumentBytes")
				assert.equal((await post(500)).status, 200)
			} finally {
				app.close()
			}
		})
	})

	describe("createApp", () => {
		// the service list endpoints and the registry only
		const options = { ...defaults, nopl: true, nocg: true, noslr: true, noait: true }
		const services = createServices(loadConfig(options))
		const servers: Server[] = []
		const listen = async (corsMode?: string): Promise<string> => {
			const server = createServer(createApp(loadConfig(corsMode ? { ...options, CORSmode: corsMode } : options), services))
			servers.push(server)
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		}
		let base = ""
		before(async () => {
			base = await listen()
		})
		after(() => servers.forEach((s) => s.close()))
		const status = async (path: string, init?: RequestInit) => (await fetch(base + path, init)).status

		test("only the enabled features are built", () =>
			assert.ok(services.slcheck && services.csr && !services.cgcheck && !services.plcheck && !services.slrcheck && !services.aitcheck))
		test("the enabled routes respond", async () => {
			assert.equal(await status("/check"), 200)
			assert.equal(await status("/validate_sl_json?url=https://example.invalid/x"), 200)
			assert.equal(await status("/query"), 200)
			assert.equal(await status("/stats"), 200)
		})
		test("the routes of features not offered are not found", async () => {
			assert.equal(await status("/validate_cg_json"), 404)
			assert.equal(await status("/validate_pl"), 404)
			assert.equal(await status("/validate_ait_json"), 404)
		})
		test("a validation endpoint refuses other methods", async () => assert.equal(await status("/validate_sl", { method: "PUT" }), 405))
		test("an unknown path is not found, with any method", async () => {
			for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH"]) assert.equal(await status("/no/such/page", { method }), 404, method)
		})
		// a form that ends too soon makes the form parser fail. The error and its stack are logged on the server (captured here,
		// so that the test output does not show them), and the client is not told the details
		test("an unhandled error is reported without details", async () => {
			const logged: string[] = []
			const log = console.log
			console.log = (...args: unknown[]) => {
				logged.push(args.map(String).join(" "))
			}
			let r: Response
			try {
				r = await fetch(base + "/check", {
					method: "POST",
					headers: { "Content-Type": "multipart/form-data; boundary=zz" },
					body: "--zz\r\nContent-Disposition: form-data; name=x\r\n\r\n",
				})
			} finally {
				console.log = log
			}
			assert.equal(r.status, 500)
			assert.equal(await r.text(), "internal error while processing the request")
			assert.ok(
				logged.some((l) => l.includes("unhandled error for POST /check: Error: Unexpected end of form")),
				"the error is logged"
			)
		})
		test("CORS headers on every route in library mode", async () => assert.equal((await fetch(base + "/check")).headers.get("access-control-allow-origin"), "*"))
		test("CORS headers only for /query in manual mode", async () => {
			const manual = await listen("manual")
			assert.equal((await fetch(manual + "/query")).headers.get("access-control-allow-origin"), "*")
			assert.equal((await fetch(manual + "/check")).headers.get("access-control-allow-origin"), null)
		})

		// the form middleware, sessions and security headers (dvb-i-tools #89, items 7 and 8)
		test("no session cookie is set", async () => {
			for (const path of ["/check", "/validate_sl_json?url=https://example.invalid/x", "/query"]) assert.equal((await fetch(base + path)).headers.get("set-cookie"), null, path)
		})
		test("the standard security headers", async () => {
			const headers = (await fetch(base + "/check")).headers
			assert.equal(headers.get("x-content-type-options"), "nosniff")
			assert.equal(headers.get("x-frame-options"), "SAMEORIGIN")
			assert.equal(headers.get("cross-origin-resource-policy"), "cross-origin")
			assert.equal(headers.get("x-powered-by"), null)
			assert.equal(headers.get("strict-transport-security"), null)
			assert.ok(headers.get("content-security-policy"), "a content security policy")
		})
		test("the form shows the values submitted, and a new form the defaults", async () => {
			const url = "https://example.invalid/sl.xml?a=1&b=2"
			const body = new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: url, images: "no", signatureChecks: "none" })
			const submitted = await (await fetch(base + "/check", { method: "POST", body })).text()
			assert.ok(submitted.includes(`value="https://example.invalid/sl.xml?a=1&amp;b=2"`), "the URL")
			assert.ok(submitted.includes(`name="images" value="no" id="imgNo" checked`), "the image checking")
			assert.ok(submitted.includes(`name="signatureChecks" value="none" id="sigNone" checked`), "the signature checks")
			const fresh = await (await fetch(base + "/check")).text()
			assert.ok(fresh.includes(`placeholder="https://example.com/servicelist.xml" value=""`), "no URL")
			assert.ok(fresh.includes(`name="images" value="yes" id="imgYes" checked`), "the default image checking")
		})
		test("an uploaded document has the same size limit as a document sent to /validate_*", async () => {
			const form = (size: number) => {
				const body = new FormData()
				body.set("testtype", "sl")
				body.set("doclocation", "file")
				body.set("XMLfile", new Blob([" ".repeat(size)], { type: "application/xml" }), "sl.xml")
				return body
			}
			assert.equal((await fetch(base + "/check", { method: "POST", body: form(10 * 1024 * 1024 + 1) })).status, 413)
			assert.equal((await fetch(base + "/check", { method: "POST", body: form(1000) })).status, 200)
		})
		// the health endpoint (dvb-i-tools #89 item 11)
		test("the health endpoint", async () => {
			const health = async (app: ReturnType<typeof createApp>) => {
				const server = createServer(app)
				servers.push(server)
				await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
				const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/healthz`)
				return [r.status, await r.text(), r.headers.get("cache-control")]
			}
			const config = loadConfig(options)
			const app = createApp(config, services)
			assert.deepEqual(await health(app), [200, "ok", "no-store"])
			app.locals.stopping = true
			assert.deepEqual(await health(app), [503, "stopping", "no-store"])
			// the service list registry has not been read yet
			const starting = createApp(config, { ...services, csr: { loaded: false } as unknown as typeof services.csr })
			assert.deepEqual(await health(starting), [503, "starting", "no-store"])
		})
		// the bytes of a document reach the validator unchanged, which reads them in the encoding XML gives them (dvb-i-tools #294)
		test("a document sent or uploaded is read in the encoding that XML gives it", async () => {
			const basics = (name: string) => readFileSync(join(import.meta.dirname, "test-003", "00-Schema basics", name))
			const latin1 = basics("0007 ISO-8859-1 encoding.xml"),
				notUtf8 = basics("0008 Latin-1 bytes declared UTF-8.xml"),
				utf16 = basics("0018 UTF-16 with a byte order mark.xml")
			const posted = async (body: Buffer) =>
				(await fetch(`${base}/validate_sl_json?results=all`, { method: "POST", body: new Uint8Array(body), headers: { "Content-Type": "application/xml" } })).text()
			assert.ok((await posted(notUtf8)).includes('"SL001-3"'), "bytes that are not UTF-8")
			for (const [name, body] of [
				["ISO-8859-1", latin1],
				["UTF-16", utf16],
			] as const)
				assert.ok(!(await posted(body)).includes('"SL001-'), name)
			const uploaded = async (content: Buffer) => {
				const body = new FormData()
				body.set("testtype", "sl")
				body.set("doclocation", "file")
				body.set("XMLfile", new Blob([new Uint8Array(content)], { type: "application/xml" }), "sl.xml")
				return (await fetch(base + "/check", { method: "POST", body })).text()
			}
			assert.ok((await uploaded(notUtf8)).includes("SL001&#8209;3"), "an uploaded file that is not UTF-8")
			assert.ok(!(await uploaded(latin1)).includes("SL001&#8209;"), "an uploaded file in ISO-8859-1")
		})
		test("the form fields are only read by /check", async () => {
			// a form posted to a validation endpoint is not parsed, so it is answered as a POST without a document
			const result = async (body?: URLSearchParams) => (await fetch(base + "/validate_sl_json", { method: "POST", body })).text()
			assert.equal(await result(new URLSearchParams({ url: "https://example.invalid/x" })), await result())
		})
	})

	// the XML AIT validator (dvb-i-tools #134): the endpoints take the role of the AIT, and the form offers it
	describe("XML AIT", () => {
		const config = loadConfig({ ...defaults, nosl: true, nopl: true, nocg: true, noslr: true, nocsr: true })
		const services = createServices(config)
		// all its applications should have the same orgId and appId when it is a deep link or a template, but not as a linked application
		const differentIds = readFileSync(join(import.meta.dirname, "test-018", "deeplink", "0002 different appId.xml"), "utf8")
		let server: Server,
			base = ""
		before(async () => {
			server = createServer(createApp(config, services))
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		})
		after(() => server.close())
		const validate = async (query: string, body = differentIds) =>
			(await fetch(`${base}/validate_ait_json?results=all${query}`, { method: "POST", body, headers: { "Content-Type": "application/xml" } })).text()

		test("only the XML AIT checker is built", () =>
			assert.ok(services.aitcheck && !services.slcheck && !services.cgcheck && !services.plcheck && !services.slrcheck && !services.csr))
		test("the role decides the rules", async () => {
			assert.ok((await validate("&role=deeplink")).includes('"AIT015"'), "a deep link")
			assert.ok((await validate("&role=template")).includes('"AIT015"'), "a template")
			assert.ok(!(await validate("&role=linked")).includes('"AIT015"'), "a linked application")
			assert.ok(!(await validate("")).includes('"AIT015"'), "linked is the default")
		})
		test("an unknown role is reported", async () => assert.ok((await validate("&role=sideways")).includes('"AIT009"')))
		test("urn:dvb:mhp:2009 is out of date, urn:dvb:mhp:2026 is the ETSI version", async () => {
			const old = JSON.parse(await validate("")).errs
			assert.ok(
				old.warnings.some((w: { code: string }) => w.code == "AIT006a"),
				"2009 is reported as out of date, with a warning"
			)
			assert.ok(!old.errors.some((e: { code: string }) => e.code.startsWith("AIT006")), "an old schema is not an error")
			const current = await validate("", readFileSync(join(import.meta.dirname, "test-018", "linked", "0002 HbbTV application 2026.xml"), "utf8"))
			assert.ok(!current.includes('"AIT006a"') && !current.includes('"AIT006b"'), "2026 is neither out of date nor a draft")
		})
		test("the form offers XML AIT and its roles", async () => {
			const page = await (await fetch(`${base}/check`)).text()
			assert.ok(page.includes('id="radAIT" checked'), "XML AIT is the only, and so the selected, type")
			for (const role of ["linked", "deeplink", "template"]) assert.ok(page.includes(`name="aitRole" value="${role}"`), role)
			assert.ok(page.includes('name="aitRole" value="linked" id="ait-linked" checked'), "linked is the default role")
		})
		test("the form validates an uploaded AIT with the chosen role", async () => {
			const form = new FormData()
			form.set("testtype", "ait")
			form.set("doclocation", "file")
			form.set("aitRole", "template")
			form.set("XMLfile", new Blob([differentIds], { type: "application/xml" }), "ait.xml")
			const page = await (await fetch(`${base}/check`, { method: "POST", body: form })).text()
			assert.ok(page.includes("AIT015"), "the template rule is applied")
			assert.ok(page.includes('name="aitRole" value="template" id="ait-template" checked'), "the chosen role is shown again")
		})
		test("the form refuses an unknown role", async () => {
			const form = new FormData()
			form.set("testtype", "ait")
			form.set("doclocation", "file")
			form.set("aitRole", "sideways")
			form.set("XMLfile", new Blob([differentIds], { type: "application/xml" }), "ait.xml")
			assert.ok((await (await fetch(`${base}/check`, { method: "POST", body: form })).text()).includes("unknown XML AIT role"))
		})
	})

	// the XML AITs that service lists and content guides refer to are validated when the request asks for it (aits), with
	// the role of the element that refers to them (dvb-i-tools #134)
	describe("Referenced XML AITs", () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const withoutAIT = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true, noait: true }))
		const AIT = "application/vnd.dvb.ait+xml"
		// an XML AIT with one HbbTV application, in the 2026 namespace unless the 2009 one is asked for
		const ait = (options: { ns?: string; appId?: string; policy?: string; icon?: boolean; urlBase?: string; location?: string } = {}) => `<?xml version="1.0" encoding="UTF-8"?>
<mhp:ServiceDiscovery xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:mhp="${options.ns ?? "urn:dvb:mhp:2026"}">
	<mhp:ApplicationDiscovery DomainName="example.com">
		<mhp:ApplicationList>
			<mhp:Application>
				<mhp:appName Language="eng">Test application</mhp:appName>
				<mhp:applicationIdentifier><mhp:orgId>123</mhp:orgId><mhp:appId>${options.appId ?? "456"}</mhp:appId></mhp:applicationIdentifier>
				<mhp:applicationDescriptor>
					<mhp:type><mhp:OtherApp>application/vnd.hbbtv.xhtml+xml</mhp:OtherApp></mhp:type>
					<mhp:controlCode>AUTOSTART</mhp:controlCode>
					<mhp:visibility>VISIBLE_ALL</mhp:visibility>
					<mhp:serviceBound>false</mhp:serviceBound>
					<mhp:priority>1</mhp:priority>
					<mhp:version>01</mhp:version>
					<mhp:mhpVersion><mhp:profile>0</mhp:profile><mhp:versionMajor>1</mhp:versionMajor><mhp:versionMinor>8</mhp:versionMinor><mhp:versionMicro>1</mhp:versionMicro></mhp:mhpVersion>${
						options.icon
							? `
					<mhp:icon mhp:filename="icon.png" mhp:aspectRatio="4_3"/>`
							: ""
					}
				</mhp:applicationDescriptor>
				<mhp:applicationTransport xsi:type="mhp:HTTPTransportType"><mhp:URLBase>${options.urlBase ?? "https://www.example.com/"}</mhp:URLBase></mhp:applicationTransport>
				<mhp:applicationLocation${options.policy ? ` mhp:verificationPolicy="${options.policy}"` : ""}>${options.location ?? "app.html"}</mhp:applicationLocation>
			</mhp:Application>
		</mhp:ApplicationList>
	</mhp:ApplicationDiscovery>
</mhp:ServiceDiscovery>`
		// the documents of the server: the body, its Content-Type and any other headers
		const documents: Record<string, { body: string; type: string; headers?: Record<string, string> }> = {
			"/linked.aitx": { body: ait({ policy: "urn:dvb:policies:signature:1" }), type: AIT },
			"/undefined-policy.aitx": { body: ait({ policy: "urn:dvb:policies:signature:9" }), type: AIT },
			"/provider.aitx": { body: ait(), type: AIT },
			"/provider-icon.aitx": { body: ait({ icon: true }), type: AIT },
			"/wrong-type.aitx": { body: ait(), type: "text/xml" },
			"/deeplink.aitx": { body: ait({ ns: "urn:dvb:mhp:2009" }), type: `${AIT}; charset=utf-8` },
			"/template.aitx": { body: ait(), type: AIT },
			"/template-max-age.aitx": { body: ait(), type: AIT, headers: { "Cache-Control": "public, max-age=3600" } },
			"/template-expires.aitx": { body: ait(), type: AIT, headers: { Expires: "Wed, 21 Oct 2037 07:28:00 GMT" } },
		}

		// the launch locations of applications, signed with the test key of res/jws/ (a detached Ed25519 JWS with an unencoded
		// payload, A177r8 clause 7.7.1.2), whose certificate is the trust anchor of urn:dvb:policies:signature:test
		const signingKey = createPrivateKey(readFileSync(join(import.meta.dirname, "res", "jws", "test-signing.key")))
		const signingCertificate = new X509Certificate(readFileSync(join(import.meta.dirname, "res", "jws", "test-signing.crt")))
		const jws = (body: string, header: object = { alg: "Ed25519", crit: ["b64"], b64: false, x5c: [signingCertificate.raw.toString("base64")] }) => {
			const protectedHeader = Buffer.from(JSON.stringify(header)).toString("base64url")
			return `${protectedHeader}..${sign(null, Buffer.concat([Buffer.from(`${protectedHeader}.`), Buffer.from(body)]), signingKey).toString("base64url")}`
		}
		const PAGE = "<!DOCTYPE html><html><head><title>Test application</title></head><body></body></html>"
		const REPORTING = { "Reporting-Endpoints": 'dvbi-signature-validation="https://reports.example.com/dvbi"' }
		const HTML = "text/html"
		Object.assign(documents, {
			"/app/signed.html": { body: PAGE, type: HTML, headers: { "X-JWS-Signature": jws(PAGE), ...REPORTING } },
			"/app/unsigned.html": { body: PAGE, type: HTML },
			"/app/tampered.html": { body: PAGE, type: HTML, headers: { "X-JWS-Signature": jws(PAGE.replace("Test", "Other")), ...REPORTING } },
			"/app/wrong-algorithm.html": { body: PAGE, type: HTML, headers: { "X-JWS-Signature": jws(PAGE, { alg: "HS256", crit: ["b64"], b64: false }), ...REPORTING } },
		})
		const launchAIT = (location: string, policy = "urn:dvb:policies:signature:test") => ({ body: ait({ policy, urlBase: "{base}/app/", location }), type: AIT })
		Object.assign(documents, {
			"/launch-signed.aitx": launchAIT("signed.html"),
			"/launch-unsigned.aitx": launchAIT("unsigned.html"),
			"/launch-tampered.aitx": launchAIT("tampered.html"),
			"/launch-wrong-algorithm.aitx": launchAIT("wrong-algorithm.html"),
			"/launch-other-anchor.aitx": launchAIT("signed.html", "urn:dvb:policies:signature:other"),
		})

		// the HTTPS test servers, with the certificates of res/tls/ (a valid one, and an expired one), and an https: port that is
		// not listening. The launch locations on them are "{tls}/app.html", "{expired}/app.html" and "{closed}/app.html"
		const tlsFile = (name: string) => readFileSync(join(import.meta.dirname, "res", "tls", name))
		const serverCertificate = new X509Certificate(tlsFile("test-server.crt")),
			expiredCertificate = new X509Certificate(tlsFile("test-expired.crt"))
		const tlsAIT = (host: string, policy: string) => ({ body: ait({ policy, urlBase: `{${host}}/`, location: "app.html" }), type: AIT })
		Object.assign(documents, {
			"/launch-tls.aitx": tlsAIT("tls", "urn:dvb:policies:signature:tls"),
			"/launch-tls-other-anchor.aitx": tlsAIT("tls", "urn:dvb:policies:signature:other"),
			"/launch-tls-expired.aitx": tlsAIT("expired", "urn:dvb:policies:signature:tls-expired"),
			"/launch-tls-host.aitx": tlsAIT("tls", "urn:dvb:policies:signature:tls-host"),
			"/launch-tls-closed.aitx": tlsAIT("closed", "urn:dvb:policies:signature:tls"),
			"/counted.aitx": { body: ait(), type: AIT },
		})
		// the requests the test server receives, by path
		const requests: Record<string, number> = {}
		const servers: Server[] = []
		const hosts: Record<string, string> = {}
		let server: Server,
			base = ""
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true })
			const listen = async (s: Server) => {
				servers.push(s)
				await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve))
				return (s.address() as AddressInfo).port
			}
			hosts.tls = `https://127.0.0.1:${await listen(createHTTPSServer({ key: tlsFile("test-server.key"), cert: tlsFile("test-server.crt") }, (_req, res) => res.end(PAGE)))}`
			hosts.expired = `https://127.0.0.1:${await listen(createHTTPSServer({ key: tlsFile("test-expired.key"), cert: tlsFile("test-expired.crt") }, (_req, res) => res.end(PAGE)))}`
			const closed = createServer()
			hosts.closed = `https://127.0.0.1:${await new Promise<number>((resolve) => closed.listen(0, "127.0.0.1", () => resolve((closed.address() as AddressInfo).port)))}`
			closed.close()
			server = createServer((req, res) => {
				requests[req.url ?? ""] = (requests[req.url ?? ""] ?? 0) + 1
				const doc = documents[req.url ?? ""]
				if (!doc) {
					res.statusCode = 404
					res.end()
					return
				}
				res.writeHead(200, { "Content-Type": doc.type, ...doc.headers })
				res.end(Object.entries({ base, ...hosts }).reduce((body, [name, url]) => body.replaceAll(`{${name}}`, url), doc.body))
			})
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		})
		after(() => {
			server.close()
			servers.forEach((s) => s.close())
			configureFetchPolicy({ allowPrivateAddresses: false })
		})

		// a service list with a signature policy, linked applications in its service instances, and a service provider application
		const serviceList = (instanceApps: string[], providerApp?: string) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:ait" version="1" xml:lang="en" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:tva="urn:tva:metadata:2027" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Referenced XML AITs</Name>
	<ProviderName>Regression Test</ProviderName>
	<SignaturePolicies>
		<dt:SignaturePolicy policyId="urn:dvb:policies:signature:1">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>www.dvb.org</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
		<dt:SignaturePolicy policyId="urn:dvb:policies:signature:test">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">${signingCertificate.fingerprint256}</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>127.0.0.1</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
		<dt:SignaturePolicy policyId="urn:dvb:policies:signature:tls">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">${serverCertificate.fingerprint256}</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>127.0.0.1</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
		<dt:SignaturePolicy policyId="urn:dvb:policies:signature:tls-expired">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">${expiredCertificate.fingerprint256}</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>127.0.0.1</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
		<dt:SignaturePolicy policyId="urn:dvb:policies:signature:tls-host">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">${serverCertificate.fingerprint256}</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>www.example.com</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
		<dt:SignaturePolicy policyId="urn:dvb:policies:signature:other">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>127.0.0.1</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
	</SignaturePolicies>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:ait:svc1</UniqueIdentifier>${instanceApps
			.map(
				(path, i) => `
		<ServiceInstance>
			<RelatedMaterial>
				<tva:HowRelated href="urn:dvb:metadata:cs:LinkedApplicationCS:2019:1.${i + 1}"/>
				<tva:MediaLocator><tva:MediaUri contentType="${AIT}">${base}${path}</tva:MediaUri></tva:MediaLocator>
			</RelatedMaterial>
		</ServiceInstance>`
			)
			.join("")}
		<ServiceName>AIT service</ServiceName>
		<ProviderName>Regression Test</ProviderName>${
			providerApp
				? `
		<RelatedMaterial>
			<tva:HowRelated href="urn:dvb:metadata:cs:LinkedApplicationCS:2019:3"/>
			<tva:MediaLocator><tva:MediaUri contentType="${AIT}">${base}${providerApp}</tva:MediaUri></tva:MediaLocator>
		</RelatedMaterial>`
				: ""
		}
	</Service>
</ServiceList>`
		// the results of each referenced AIT: its URL path, type, and codes
		const referenced = (errs: ErrorList) =>
			errs.nestedErrors
				.filter((e) => e.type?.startsWith("XML AIT"))
				.map((e) => ({
					path: (e.source ?? "").replace(base, ""),
					type: e.type,
					references: e.references,
					codes: (["errors", "warnings", "informationals"] as const).flatMap((list) => e.codesReported(list).map(([code]) => code)),
				}))
		const validateSL = async (text: string, aits = true, checker = services.slcheck!) => {
			const errs = new ErrorList()
			await checker.doValidateServiceList(text, errs, { aits, images: "no", report_schema_version: false })
			return { errs, aits: referenced(errs) }
		}

		test("the AITs are only validated when the request asks for it", async () => {
			assert.equal((await validateSL(serviceList(["/linked.aitx"]), false)).aits.length, 0)
			assert.equal((await validateSL(serviceList(["/linked.aitx"]), true, withoutAIT.slcheck!)).aits.length, 0, "nor when the server offers no XML AIT validation")
		})
		test("a linked application's AIT is validated, and its signature policy is that of the service list", async () => {
			const { aits } = await validateSL(serviceList(["/linked.aitx"]))
			assert.deepEqual(aits, [{ path: "/linked.aitx", type: "XML AIT-linked", references: 1, codes: [] }])
		})
		test("a signature policy that the service list does not define", async () => {
			const { aits } = await validateSL(serviceList(["/undefined-policy.aitx"]))
			assert.deepEqual(aits[0].codes, ["AIT027-2"])
		})
		test("an AIT delivered with another Content-Type, and one that is not found", async () => {
			const { aits } = await validateSL(serviceList(["/wrong-type.aitx", "/missing.aitx"]))
			assert.deepEqual(
				aits.map((a) => a.codes),
				[["AIT020"], ["AIT031"]]
			)
		})
		test("an AIT is validated once, however often it is referenced", async () => {
			const { aits } = await validateSL(serviceList(["/linked.aitx", "/linked.aitx"]))
			assert.equal(aits.length, 1)
			assert.equal(aits[0].references, 2)
		})
		test("a service provider application may have icons", async () => {
			assert.deepEqual((await validateSL(serviceList([], "/provider.aitx"))).aits[0].codes, ["AIT029"])
			assert.deepEqual((await validateSL(serviceList([], "/provider-icon.aitx"))).aits[0].codes, [], "with an icon")
			assert.deepEqual((await validateSL(serviceList(["/provider.aitx"]))).aits[0].codes, [], "not for an application of a service instance")
		})
		test("the AITs of an On Demand programme are a deep link and a template, and the template's caching is checked", async () => {
			const dpi = readFileSync(join(import.meta.dirname, "test-004", "0001r8 DPI.xml"), "utf8")
			const validateDPI = async (deeplink: string, template: string) => {
				const errs = new ErrorList()
				const text = dpi.replace("https://channel7.co.uk/ait.aitx?pid=b01myjsy", `${base}${deeplink}`).replace("https://channel7.co.uk/ait.aitx?template", `${base}${template}`)
				await services.cgcheck!.doValidateContentGuide(text, "ProgInfo", errs, { aits: true, images: "no", report_schema_version: false })
				return referenced(errs)
			}
			assert.deepEqual(await validateDPI("/deeplink.aitx", "/template.aitx"), [
				{ path: "/deeplink.aitx", type: "XML AIT-deeplink", references: 1, codes: [] },
				{ path: "/template.aitx", type: "XML AIT-template", references: 1, codes: ["AIT021"] },
			])
			assert.deepEqual((await validateDPI("/deeplink.aitx", "/template-max-age.aitx"))[1].codes, [], "with Cache-Control: max-age")
			assert.deepEqual((await validateDPI("/deeplink.aitx", "/template-expires.aitx"))[1].codes, [], "with Expires")
		})
		test("a restart link is a deep link and a template, also without @contentType", async () => {
			const restart = async (file: string) => {
				const text = readFileSync(join(import.meta.dirname, "test-008", file), "utf8")
					.replace("https://channel7.co.uk/restart/programme.aitx", `${base}/deeplink.aitx`)
					.replace("https://channel7.co.uk/restart/template.aitx", `${base}/template-max-age.aitx`)
				const errs = new ErrorList()
				await services.cgcheck!.doValidateContentGuide(text, "NowNext", errs, { aits: true, images: "no", report_schema_version: false })
				return { aits: referenced(errs), warnings: errs.codesReported("warnings") }
			}
			const both = [
				{ path: "/deeplink.aitx", type: "XML AIT-deeplink", references: 1, codes: [] },
				{ path: "/template-max-age.aitx", type: "XML AIT-template", references: 1, codes: [] },
			]
			assert.deepEqual((await restart("0101r8 NN restart check.xml")).aits, both)
			const omitted = await restart("0104r8 NN restart without contentType.xml")
			assert.deepEqual(omitted.aits, both, "application/vnd.dvb.ait+xml is assumed")
			assert.deepEqual(omitted.warnings, [["RR004", 2]])
			assert.deepEqual((await restart("0106r8 NN restart other contentType.xml")).aits, [both[1]], "a MediaUri of another type is not retrieved")
		})
		test("the AITs of box sets are templates", async () => {
			const lists = readFileSync(join(import.meta.dirname, "test-010", "0001r8 bsList.xml"), "utf8")
				.replace("https://www.live.mybroadcastertvapps.co.uk/tap/iplayer/ait/launch/iplayer.aitx", `${base}/template-max-age.aitx`)
				.replace("https://ait.channel4.com/ait/template", `${base}/template.aitx`)
			const errs = new ErrorList()
			await services.cgcheck!.doValidateContentGuide(lists, "bsLists", errs, { aits: true, images: "no", report_schema_version: false })
			assert.deepEqual(referenced(errs), [
				{ path: "/template-max-age.aitx", type: "XML AIT-template", references: 1, codes: [] },
				{ path: "/template.aitx", type: "XML AIT-template", references: 1, codes: ["AIT021"] },
			])
		})
		test("a /validate_* endpoint asks for it with aits / X-aits", async () => {
			const app = createServer(createApp(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }), services))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/validate_sl_json?results=all`
				const post = async (headers: Record<string, string>) =>
					(await fetch(url, { method: "POST", body: serviceList(["/wrong-type.aitx"]), headers: { "Content-Type": "application/xml", ...headers } })).text()
				assert.ok((await post({ "X-aits": "true" })).includes('"AIT020"'))
				assert.ok(!(await post({})).includes('"AIT020"'))
			} finally {
				app.close()
			}
		})
		test("the traversed documents of the HTML results open each AIT's validation, with its role", async () => {
			const app = createServer(createApp(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }), services))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const server = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
				const page = await (
					await fetch(`${server}/validate_sl`, {
						method: "POST",
						body: serviceList(["/wrong-type.aitx"], "/provider.aitx"),
						headers: { "Content-Type": "application/xml", "X-aits": "true" },
					})
				).text()
				const link = (path: string) => `${server}/validate_ait?url=${encodeURIComponent(base + path)}&role=linked`
				// the links always name the market, none included, so that they do not depend on a default market (dvb-i-tools #209)
				for (const path of ["/wrong-type.aitx", "/provider.aitx"])
					assert.ok(page.includes(`href="${(link(path) + "&market=none&ua_revision=r8").replaceAll("&", "&amp;")}"`), `a link to the validation of ${path}`)
				// the link validates the AIT on its own, as the traversal did (the Content-Type is only checked when it is referenced)
				const own = await (await fetch(link("/provider.aitx"))).text()
				assert.ok(own.includes("mhp:ServiceDiscovery") && own.includes('class="all-clear"'), "with a role the endpoint accepts")
				// the links keep the market of the validation, so that the document is validated with the same settings
				addMarkets(parseMarkets(JSON.stringify([{ id: "APP-LINKS", name: "Links", revisions: [{ from: "r0", to: "latest" }] }]), "test-app"))
				const forMarket = await (
					await fetch(`${server}/validate_sl`, {
						method: "POST",
						body: serviceList(["/wrong-type.aitx"]),
						headers: { "Content-Type": "application/xml", "X-aits": "true", "X-market": "APP-LINKS" },
					})
				).text()
				assert.ok(forMarket.includes(`href="${(link("/wrong-type.aitx") + "&market=APP-LINKS&ua_revision=r8").replaceAll("&", "&amp;")}"`), "the market of the validation")
			} finally {
				app.close()
			}
		})
		test("for the market DE, an AIT in urn:dvb:mhp:2009 is not a warning: AIT006a is suppressed", async () => {
			const OLD = ait({ ns: "urn:dvb:mhp:2009" })
			const validate = async (market?: string) => {
				const errs = new ErrorList()
				await services.aitcheck!.doValidateXmlAit(OLD, "linked", errs, { market, report_schema_version: true })
				return errs
			}
			const without = await validate()
			assert.deepEqual([without.warnings.some((e) => e.code == "AIT006a"), without.numSuppressed()], [true, 0], "a warning without a market")
			assert.equal(
				(without.errorDescriptions as { code: string; clause?: string }[]).find((d) => d.code == "AIT006a")?.clause,
				"ETSI TS 102 809 clause 5.4, and A177r8 clause 5.2.14"
			)
			const de = await validate("DE")
			assert.ok(!de.warnings.some((e) => e.code == "AIT006a"), "not a warning for DE")
			assert.deepEqual(
				de.suppressed.map((e) => e.code),
				["AIT006a"]
			)
			assert.ok(de.suppressed[0].message.endsWith("(a warning in A177, suppressed for the market DE)"), de.suppressed[0].message)
			// the HTML results show it in its own table, and the JSON results count it
			const app = createServer(createApp(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }), services))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const server = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
				const post = async (path: string) =>
					(await fetch(`${server}${path}?role=linked`, { method: "POST", body: OLD, headers: { "Content-Type": "application/xml", "X-market": "DE" } })).text()
				const page = await post("/validate_ait")
				assert.ok(page.includes('<details class="section s-supp" id="suppressed"'), "a table of the suppressed findings")
				assert.ok(page.includes(`Suppressed by the market ${flagNextToName("de", "Germany")} (DE)`))
				assert.ok(page.includes('href="#suppressed"><span class="n">1</span><span class="label">suppressed by the market</span>'), "and its count")
				assert.ok(page.includes("Suppressed AIT006a"), "marked as suppressed in the listing")
				// long lines of the listing wrap, unless the checkbox directly before it (which the stylesheet reads) is cleared (dvb-i-tools #205)
				assert.match(
					page,
					/<div class="listing-options"><label><input type="checkbox" id="wrapLines" checked>Wrap long lines<\/label><\/div><pre class="listing"><span id="line-1"/
				)
				const json = JSON.parse(await post("/validate_ait_json"))
				assert.equal(json.suppressed, 1)
				assert.ok(
					!(await (await fetch(`${server}/validate_ait?role=linked`, { method: "POST", body: OLD, headers: { "Content-Type": "application/xml" } })).text()).includes(
						'id="suppressed"'
					),
					"nothing suppressed without the market"
				)
			} finally {
				app.close()
			}
		})
		test("the response of a launch location is checked against its signature policy", async () => {
			// response signatures are checked by the server (not by default for direct validations), for the launch locations
			// of this test only: the other test AITs have launch locations on www.example.com, which are not retrieved
			configureFetchPolicy({ checkResponseSignatures: true })
			try {
				const codes = async (path: string, responseSignatures = true) => {
					const errs = new ErrorList()
					await services.slcheck!.doValidateServiceList(serviceList([path]), errs, { aits: true, images: "no", report_schema_version: false, responseSignatures })
					return referenced(errs)[0].codes.sort()
				}
				// the test server is http, so each launch location also has AIT027-3
				assert.deepEqual(await codes("/launch-signed.aitx"), ["AIT027-3"], "a valid signature")
				assert.deepEqual(await codes("/launch-unsigned.aitx"), ["AIT027-3", "JWS001"], "no X-JWS-Signature")
				assert.deepEqual(await codes("/launch-tampered.aitx"), ["AIT027-3", "JWS005"], "a signature of another body")
				assert.deepEqual(await codes("/launch-wrong-algorithm.aitx"), ["AIT027-3", "JWS003"], "an algorithm that is not allowed")
				assert.deepEqual(await codes("/launch-other-anchor.aitx"), ["AIT027-3", "JWS007"], "a certificate that is not the policy's trust anchor")
				assert.deepEqual(await codes("/launch-unsigned.aitx", false), ["AIT027-3"], "the request turns the check off")
			} finally {
				configureFetchPolicy({ checkResponseSignatures: false })
			}
			// a validation not made through the server does not check response signatures
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(serviceList(["/launch-unsigned.aitx"]), errs, { aits: true, images: "no", report_schema_version: false })
			assert.deepEqual(referenced(errs)[0].codes, ["AIT027-3"])
		})
		test("the certificate chain of a launch location's server is checked against its signature policy", async () => {
			// connection certificates are checked by the server (not by default for direct validations), for this test only.
			// Response signatures are not checked: the test servers' certificates are not trusted, so their pages are not retrieved
			configureFetchPolicy({ checkConnectionCertificates: true })
			try {
				const codes = async (path: string, connectionCertificates = true) => {
					const errs = new ErrorList()
					await services.slcheck!.doValidateServiceList(serviceList([path]), errs, {
						aits: true,
						images: "no",
						report_schema_version: false,
						responseSignatures: false,
						connectionCertificates,
					})
					return referenced(errs)[0].codes.sort()
				}
				assert.deepEqual(await codes("/launch-tls.aitx"), [], "a chain with the policy's trust anchor")
				assert.deepEqual(await codes("/launch-tls-other-anchor.aitx"), ["TLS001"], "a chain without the policy's trust anchor")
				assert.deepEqual(await codes("/launch-tls-expired.aitx"), ["TLS003"], "an expired certificate")
				assert.deepEqual(await codes("/launch-tls-host.aitx"), ["TLS004"], "a host that the SubjectConstraint does not permit")
				assert.deepEqual(await codes("/launch-tls-closed.aitx"), ["TLS002"], "a chain that cannot be obtained")
				assert.deepEqual(await codes("/launch-tls-other-anchor.aitx", false), [], "the request turns the check off")
			} finally {
				configureFetchPolicy({ checkConnectionCertificates: false })
			}
		})
		test("an AIT with a content digest is retrieved once for the digest and its validation", async () => {
			const digestOf = (algorithm: string, encoding: "base64" | "hex") => createHash(algorithm).update(documents["/counted.aitx"].body).digest(encoding)
			const digest = `sha-256=:${digestOf("sha256", "base64")}:`
			const withDigest = (value: string) =>
				serviceList(["/counted.aitx"]).replace(`contentType="${AIT}">${base}/counted.aitx`, `contentType="${AIT}" integrity="${value}">${base}/counted.aitx`)
			const validate = async (text: string, aits: boolean) => {
				requests["/counted.aitx"] = 0
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(text, errs, { aits, images: "no", report_schema_version: false })
				return { requests: requests["/counted.aitx"], aits: referenced(errs), digestErrors: errs.codesReported("errors").filter(([code]) => code.startsWith("SA015")) }
			}
			assert.deepEqual(
				await validate(withDigest(digest), true),
				{ requests: 1, aits: [{ path: "/counted.aitx", type: "XML AIT-linked", references: 1, codes: [] }], digestErrors: [] },
				"validated, and the digest matches"
			)
			assert.deepEqual(await validate(withDigest(digest), false), { requests: 1, aits: [], digestErrors: [] }, "only the digest, without aits")
			const wrong = await validate(withDigest(`sha-256=:${Buffer.alloc(32).toString("base64")}:`), true)
			assert.equal(wrong.requests, 1)
			assert.equal(wrong.aits.length, 1, "the AIT is validated")
			assert.equal(wrong.digestErrors.length, 1, "the wrong digest is reported")
			assert.equal((await validate(serviceList(["/counted.aitx"]), true)).requests, 1, "without a digest")

			// each algorithm of A177r8 clause 7.5.2, and the form accepted before dvb-i-tools #285, which is a warning
			const digestCodes = async (value: string) => {
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(withDigest(value), errs, { aits: false, images: "no", report_schema_version: false })
				return (["errors", "warnings", "informationals"] as const).flatMap((type) =>
					errs
						.codesReported(type)
						.filter(([code]) => code.startsWith("SA015"))
						.map(([code, count]) => `${type} ${code} ${count}`)
				)
			}
			for (const [name, algorithm, code] of [
				["sha-1", "sha1", "SA015c"],
				["sha-256", "sha256", "SA015d"],
				["sm3", "sm3", "SA015g"],
			]) {
				const hex = digestOf(algorithm, "hex"),
					other = createHash(algorithm).update("another resource")
				assert.deepEqual(await digestCodes(`${name}=:${digestOf(algorithm, "base64")}:`), [], `${name} matches`)
				assert.deepEqual(await digestCodes(`${name}=:${other.copy().digest("base64")}:`), [`errors ${code} 1`], `${name} does not match`)
				assert.deepEqual(await digestCodes(`${algorithm}=:${hex}:`), ["warnings SA015f 1"], `${algorithm} in the old form matches`)
				assert.deepEqual(await digestCodes(`${algorithm}=:${hex.toUpperCase()}:`), ["warnings SA015f 1"], "in upper case")
				assert.deepEqual(await digestCodes(`${algorithm}=:${other.digest("hex")}:`), [`errors ${code} 1`, "warnings SA015f 1"], `${algorithm} in the old form does not match`)
			}
			assert.deepEqual(await digestCodes(`${digest},sha-512=:${digestOf("sha512", "base64")}:`), ["warnings SA015a 1"], "an algorithm that is not compared")
			const missing = new ErrorList()
			await services.slcheck!.doValidateServiceList(withDigest(digest).replace("/counted.aitx", "/not-there.aitx"), missing, { images: "no", report_schema_version: false })
			assert.ok(
				missing.informationals.some((e) => e.code == "SA015u"),
				"a resource that cannot be retrieved"
			)
		})
		test("the form offers it for service lists, registries and content guides", async () => {
			const app = createServer(createApp(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }), services))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const page = await (await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/check`)).text()
				assert.ok(page.includes('class="check ait-options"><input type="checkbox" id="cbAITs" name="aits">'))
			} finally {
				app.close()
			}
		})
	})

	// the service list registry returns its response, and the route sends it (dvb-i-tools #89, item 4). The registry is a
	// test document whose ServiceListURIs are each for A177r6 or r7, so a request from an r8 client is answered according
	// to its User-Agent
	describe("Service list registry responses", () => {
		const options = { ...defaults, nopl: true, nocg: true, noslr: true, nosl: true, CSRfile: join(import.meta.dirname, "test-005", "0001r8 - Simple Signature.xml") }
		const config = loadConfig(options)
		const services = createServices(config)
		const csr = services.csr!
		const r8 = "DVB-I/A177r8 (;Vendor;Model;1.0;1.0;TV;)"
		let server: Server,
			base = ""
		before(async () => {
			assert.ok(await csr.loadServiceListRegistry(options.CSRfile))
			server = createServer(createApp(config, services))
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		})
		after(() => {
			server.close()
		})

		test("a query is answered with the registry", () => {
			const response = csr.processServiceListRequest({}, undefined)
			assert.equal(response.status, 200)
			assert.equal(response.contentType, "application/xml")
			assert.deepEqual(response.vary, [])
			assert.ok(response.body.includes("standardversion:6") && response.body.includes("standardversion:7"))
		})
		test("the response depends on the A177 version in the User-Agent", async () => {
			const response = csr.processServiceListRequest({}, r8)
			assert.deepEqual(response.vary, ["User-Agent"])
			assert.ok(!response.body.includes("ServiceListOffering"), "no service list is for A177r8")
			const r = await fetch(base + "/query", { headers: { "User-Agent": r8 } })
			assert.equal(r.status, 200)
			assert.ok(r.headers.get("vary")?.includes("User-Agent"))
		})
		test("a User-Agent with or without spaces after each ;, and with another product after it (dvb-i-tools #208)", () => {
			const forms = [
				r8,
				"DVB-I/A177r8 (; Vendor; Model; 1.0; 1.0; TV;)",
				"DVB-I/A177r8 (;Vendor; Model;1.0 ; 1.0;TV; )",
				`DVB-I/A177r8 (; Vendor; Model; 1.0; 1.0; TV;) ${NODE_PRODUCT}`,
				`${r8} Other/1.0 (a comment)`,
			]
			const expected = csr.processServiceListRequest({}, r8)
			for (const form of forms) {
				assert.deepEqual(
					parse_UAS_loose(form),
					{ ok: true, version: 8, capabilities: "", vendorName: "Vendor", modelName: "Model", softwareVersion: "1.0", hardwareVersion: "1.0", family: "TV", reserved: "" },
					form
				)
				const response = csr.processServiceListRequest({}, form)
				assert.deepEqual([response.status, response.body, response.vary], [200, expected.body, ["User-Agent"]], form)
			}
			assert.equal(parse_UAS_loose("DVB-I/A177r6").version, 6, "only the product")
			assert.equal(parse_UAS_loose(`DVB-I validator ${NODE_PRODUCT}`).ok, false, "the plain User-Agent")
		})
		test("a query that is not valid is answered with its errors", async () => {
			const response = csr.processServiceListRequest({ nonsense: "1", regulatorListFlag: "maybe" }, undefined)
			assert.equal(response.status, 400)
			assert.deepEqual(response.parseErr, ["invalid argument - nonsense", "invalid regulatorListFlag [maybe]"])
			const r = await fetch(base + "/query?TargetCountry=XXX")
			assert.equal(r.status, 400)
			assert.equal(r.headers.get("x-content-type-options"), "nosniff")
			assert.equal(await r.text(), "[invalid TargetCountry [XXX]]")
		})
		test("the query capabilities", () => {
			const response = csr.processServiceListRequest({ queryCapabilities: "" }, undefined)
			assert.equal(response.status, 200)
			assert.equal(response.contentType, "text/plain")
		})
		// A177r8 clause 5.2.8.2.1: every endpoint accepts the image variants of table 8, and refuses other values (issue #153)
		test("an image variant is accepted, and gives the same response", async () => {
			const plain = csr.processServiceListRequest({}, undefined).body
			for (const variant of ["16x9_colour", "square_colour_light", "2x3_colour_dark"]) {
				const response = csr.processServiceListRequest({ image_variant: variant }, undefined)
				assert.equal(response.status, 200, variant)
				assert.equal(response.body, plain, variant)
			}
			assert.equal((await fetch(base + "/query?TargetCountry=DEU&image_variant=16x9_colour_dark")).status, 200)
		})
		test("an image variant that is not in table 8 is refused", async () => {
			assert.deepEqual(csr.processServiceListRequest({ image_variant: "16x9_grey" }, undefined).parseErr, ["invalid image_variant [16x9_grey]"])
			assert.equal(csr.processServiceListRequest({ image_variant: "16X9_COLOUR" }, undefined).status, 400, "the values are in lower case")
			assert.deepEqual(csr.processServiceListRequest({ image_variant: ["16x9_colour", "square_colour"] }, undefined).parseErr, ["only a single &image_variant can be specified"])
			assert.equal((await fetch(base + "/query?image_variant=none")).status, 400)
		})
	})

	// the live view of /check (dvb-i-tools #104): with traversal, the form asks for the progress of the validation as events
	// (application/x-ndjson), then the HTML of the results. The service list is the SAT-IP example with a content guide
	// source whose schedules come from a local server, which answers 404, so each traversed schedule has a VCG002 error
	describe("Live view of /check", () => {
		const options = { ...defaults, nopl: true, noslr: true, allow_traversal: true }
		const config = loadConfig(options)
		const services = createServices(config)
		const servers: Server[] = []
		let base = "",
			slURL = "",
			requests = 0,
			delay = 0
		const start = async (handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> => {
			const server = createServer(handler)
			servers.push(server)
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		}
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true })
			const cg = await start(async (_req, res) => {
				requests++
				if (delay) await sleep(delay)
				res.statusCode = 404
				res.end()
			})
			const sl = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8").replace(
				'\t<Service version="1">',
				`\t<ContentGuideSource CGSID="cgs1"><ProviderName>Example</ProviderName><ScheduleInfoEndpoint contentType="application/xml"><URI>${cg}/schedule</URI></ScheduleInfoEndpoint></ContentGuideSource>\n\t<Service version="1">`
			)
			slURL =
				(await start((_req, res) => {
					res.setHeader("Content-Type", "application/xml")
					res.end(sl)
				})) + "/sl.xml"
			base = await start(createApp(config, services))
		})
		after(() => {
			servers.forEach((s) => s.close())
			configureFetchPolicy({ allowPrivateAddresses: false })
		})
		const form = (fields: Record<string, string> = {}) => {
			const f = new FormData()
			for (const [k, v] of Object.entries({ testtype: "sl", doclocation: "url", XMLurl: slURL, traverse: "on", maxTraversal: "5", images: "no", ...fields })) f.append(k, v)
			return f
		}
		const LIVE = { Accept: "application/x-ndjson" }
		// the events, and the HTML after {"event":"results"}
		const read = (text: string) => {
			const marker = text.indexOf('{"event":"results"}\n')
			assert.ok(marker >= 0, "the results follow the events")
			const events = text
				.slice(0, marker)
				.split("\n")
				.filter((l) => l.length > 0)
				.map((l) => JSON.parse(l))
			return { events, html: text.slice(marker + '{"event":"results"}\n'.length) }
		}

		// the live view is in the page script, which the form turns on with data-live (dvb-i-tools #89)
		test("the form has the live view only when traversal is allowed", async () => {
			const formTag = async (server: string) => (await (await fetch(server + "/check")).text()).match(/<form [^>]*id="check-form"[^>]*>/)?.[0] ?? ""
			assert.ok((await formTag(base)).includes(" data-live"))
			const noTraversal = await start(createApp(loadConfig({ ...options, allow_traversal: false }), services))
			assert.ok(!(await formTag(noTraversal)).includes("data-live"))
			assert.ok((await (await fetch(base + PAGE_ASSETS[1].path)).text()).includes("application/x-ndjson"))
		})
		test("events: the document's results, then the traversed documents", async () => {
			const r = await fetch(base + "/check", { method: "POST", body: form(), headers: LIVE })
			assert.equal(r.status, 200)
			assert.match(r.headers.get("content-type") ?? "", /^application\/x-ndjson/)
			assert.equal(r.headers.get("x-accel-buffering"), "no")
			const { events, html } = read(await r.text())
			assert.equal(events[0].event, "root")
			assert.ok(events[0].html.includes('class="badges"') && !events[0].html.includes('class="listing"'), "the document's own results, without its listing")
			const documents = new Map<number, { parent: number; state: string; codes?: Record<string, Record<string, number>> }>()
			for (const e of events.slice(1)) {
				assert.equal(e.event, "progress")
				for (const d of e.documents) {
					assert.ok(d.parent == 0 || documents.has(d.parent), "a document is listed after the document that referenced it")
					documents.set(d.id, d)
				}
			}
			const done = [...documents.values()]
			assert.equal(done.length, 5)
			for (const d of done) assert.deepEqual([d.state, d.codes?.errors], ["done", { VCG002: 1 }])
			const counts = events.at(-1).counts
			assert.equal(counts.validated, 5)
			assert.equal(counts.waiting, 0)
			assert.equal(counts.requested, counts.validated + counts.skipped)
			// the final results: the results part of the page, with the traversed documents table
			assert.ok(html.includes('id="trav"') && html.includes('class="listing"') && !html.includes("<footer>"))
			assert.equal((html.match(/<tr class="s-[a-z]+ d1"/g) ?? []).length, counts.requested)
		})
		// the market of the validation is shown in the live view, as in the final results (dvb-i-tools #119). The German market
		// permits A177r6 and later: the service list is the r6 SAT-IP example
		test("the root event has the market of the validation", async () => {
			const r6 = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr6.xml"), "utf-8")
			const r6URL =
				(await start((_req, res) => {
					res.setHeader("Content-Type", "application/xml")
					res.end(r6)
				})) + "/sl.xml"
			const root = async (fields: Record<string, string>) =>
				read(await (await fetch(base + "/check", { method: "POST", body: form({ XMLurl: r6URL, ...fields }), headers: LIVE })).text()).events.find((e) => e.event == "root")
			assert.deepEqual((await root({ market: "DE" })).market, { id: "DE", name: "Germany", flag: flagAsset("de")!.href }, "with the address of its flag (dvb-i-tools #265)")
			assert.equal((await root({})).market, undefined, "none without a market")
			const script = await (await fetch(base + PAGE_ASSETS[1].path)).text()
			assert.ok(script.includes("live-market") && script.includes("for the market "), "the page script shows it")
		})
		test("the page without the live view is unchanged", async () => {
			const page = await (await fetch(base + "/check", { method: "POST", body: form() })).text()
			assert.ok(page.startsWith("<!DOCTYPE html>") && page.includes('<div id="results">') && page.includes('id="trav"'))
			assert.equal((page.match(/<footer>/g) ?? []).length, 1)
		})
		test("a form that is not valid gives only the results", async () => {
			const text = await (await fetch(base + "/check", { method: "POST", body: form({ maxTraversal: "lots" }), headers: LIVE })).text()
			const { events, html } = read(text)
			assert.deepEqual(events, [])
			assert.ok(html.includes("the maximum number of documents to traverse must be a positive whole number"))
		})
		for (const live of [true, false])
			test(`the validation stops when the client goes away (${live ? "live view" : "page"})`, async () => {
				requests = 0
				delay = 50
				const abort = new AbortController()
				const response = fetch(base + "/check", { method: "POST", body: form({ maxTraversal: "unlimited" }), headers: live ? LIVE : {}, signal: abort.signal })
					.then((r) => r.body?.getReader().read())
					.catch(() => undefined)
				while (requests < 20) await sleep(20)
				abort.abort()
				await response
				const atAbort = requests
				// the server sees the client go when the connection's close event is handled, which on a busy machine can
				// be a few retrievals later: what matters is that the traversal stops, where it would otherwise make about
				// 160 requests a second (8 at a time, 50 ms each)
				await sleep(500)
				const settled = requests
				await sleep(1000)
				delay = 0
				assert.equal(requests, settled, "no retrieval is started once the validation has stopped")
				assert.ok(settled - atAbort <= 16, `${settled - atAbort} requests after the client went away`)
			})

		// a shutdown (SIGTERM, dvb-i-tools #89 item 11) stops the validations in progress, which finish with the results so far
		test("a shutdown stops the validations in progress", async () => {
			requests = 0
			delay = 50
			const response = fetch(base + "/check", { method: "POST", body: form({ maxTraversal: "unlimited" }) }).then((r) => r.text())
			while (requests < 20) await sleep(20)
			assert.equal(stopAllValidations(), 1)
			const atStop = requests
			const page = await response
			delay = 0
			assert.ok(requests - atStop <= 8, `${requests - atStop} requests after the validation was stopped`)
			assert.ok(page.includes('id="trav"') && page.includes("<footer>"), "the results so far are sent")
		})
	})
	// the html`` template (dvb-i-tools #89 item 9): what is interpolated is escaped unless it is already HTML
	// the markets of markets.json, and how a validation is made for one (dvb-i-tools #119)
	describe("Markets", () => {
		const options = { ...defaults, nopl: true, nocg: true, noslr: true, noait: true, nocsr: true }
		const services = createServices(loadConfig(options))
		let server: Server,
			base = ""
		before(async () => {
			server = createServer(createApp(loadConfig(options), services))
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		})
		after(() => server.close())

		// each market is shown by its flag (dvb-i-tools #265), and no market by the DVB-I logo, which a deployment supplies
		test("the flags of the markets", async () => {
			const names: Record<string, string> = { DE: "de", IT: "it", NZ: "nz" }
			const form = await (await fetch(`${base}/check`)).text()
			for (const market of definedMarkets().filter((m) => names[m.id])) {
				assert.equal(market.flag, names[market.id], `the flag of ${market.id}`)
				const flag = flagAsset(market.flag)!
				assert.ok(form.includes(`<img class="flag" src="${flag.href}" alt="${market.name}" title="${market.name}">${market.id}`), `the form shows ${market.id} by its flag`)
				const r = await fetch(base + flag.href)
				assert.equal(r.status, 200, flag.href)
				assert.match(r.headers.get("content-type") ?? "", /^image\/svg\+xml/)
				assert.equal(await r.text(), readFileSync(join(import.meta.dirname, "..", "icon", "flags", `${market.flag}.svg`), "utf8"))
			}
			assert.equal(flagAsset("de")!.path, "/ui/flags/de.svg")
			const markets = await (await fetch(`${base}/markets`)).text()
			assert.ok(markets.includes(`<li><a href="/markets#DE">${flagNextToName("de", "Germany")} (DE)</a>`), "the list of markets shows each flag")
			// the DVB-I logo is not in the repository: without it, no market is shown by its name
			assert.equal(NO_MARKET_LOGO, undefined)
			assert.ok(form.includes("<span>None (A177 baseline)</span>") && !form.includes('class="logo"'), "no market by its name")
			assert.equal((await fetch(`${base}/ui/dvb-i-logo.svg`)).status, 404)
		})
		test("the markets of markets.json", () => {
			assert.deepEqual(
				JSON.parse(readFileSync(join(import.meta.dirname, "..", "packages", "validator", "markets.json"), "utf8")).map((m: { id: string }) => m.id),
				["DE", "IT", "NZ"]
			)
			assert.ok(definedMarkets().some((m) => m.id == "DE"))
			assert.equal(findMarket("de")?.id, "DE", "an id is found in any case")
			assert.equal(findMarket(" DE "), findMarket("DE"))
			assert.equal(findMarket("XX"), undefined)
		})
		test("the German market: A177r6 and later, with 7 days of schedule, and its own schemas for A177r6", () => {
			const de = findMarket("DE")!
			assert.deepEqual(de.permitted, [A177Revision.r6, A177Revision.r7, A177Revision.r8])
			for (const revision of A177Revision.all) {
				const settings = de.settings(revision)
				assert.equal(settings.market, "DE")
				const r6 = revision == A177Revision.r6,
					permitted = revision >= A177Revision.r6
				assert.equal(de.permits(revision), permitted, String(revision))
				assert.deepEqual(settings.parameters.schedule, permitted ? { daysBefore: 7, daysAfter: 7 } : { daysBefore: 28, daysAfter: 28 }, String(revision))
				assert.equal(settings.schemas.serviceList?.filename.endsWith("dvbi_v6.0+hls+hbbtv-(DE).xsd") ?? false, r6, String(revision))
				assert.equal(settings.schemas.serviceListRegistry?.filename.endsWith("dvbi_service_list_discovery_v1.6+hls-(DE).xsd") ?? false, r6, String(revision))
				assert.ok(Object.isFrozen(settings) && Object.isFrozen(settings.parameters.schedule))
			}
			assert.deepEqual(de.settings(A177Revision.unknown).parameters.schedule, { daysBefore: 28, daysAfter: 28 }, "a document whose revision is not known has the A177 baseline")
		})
		test("the German market says what every MKT code and its image sizes mean, with its page of the DTVP profile (dvb-i-tools #139)", () => {
			// every module of the validator, as the rules that report them move between modules (dvb-i-tools #328, #313)
			const lib = join(import.meta.dirname, "..", "packages", "validator", "lib")
			const modules = readdirSync(lib).filter((f) => f.endsWith(".ts"))
			const codes = new Set(modules.flatMap((f) => [...readFileSync(join(lib, f), "utf8").matchAll(/"(MKT[0-9]{3})"/g)].map((found) => found[1])))
			const { findings } = findMarket("DE")!
			// the codes of the settings that only the Italian market has (dvb-i-tools #143)
			const ITALIAN = ["MKT017", "MKT018"]
			assert.deepEqual(
				Object.keys(findings).filter((code) => code.startsWith("MKT")),
				[...codes].filter((code) => !ITALIAN.includes(code)).sort()
			)
			// and the image sizes of its profile (#242)
			assert.deepEqual(
				Object.keys(findings).filter((code) => !code.startsWith("MKT")),
				["IMG020", "IMG021"]
			)
			for (const [code, { clause, url }] of Object.entries(findings)) {
				const page = clause.match(/^DTVP DVB-I Implementierungsprofil v1\.1\.0 \(3 June 2026\), IT-[0-9]+[:,] .+, page ([0-9]+)$/)?.[1]
				assert.ok(page && Number(page) <= 42 && url.endsWith(`_CLEAN.pdf#page=${page}`), `${code}: ${clause} ${url}`)
			}
		})
		test("the Italian market: A177r7 only, and what its codes mean in the UHD Book (dvb-i-tools #143)", () => {
			const it = findMarket("IT")!
			assert.deepEqual(it.permitted, [A177Revision.r7])
			const settings = it.settings(A177Revision.r7)
			assert.deepEqual(settings.parameters.lcn, { min: 1, max: 999 }, "IT-7")
			assert.deepEqual(settings.parameters.dvbt, { originalNetworkIds: [0x217c] }, "IT-13")
			assert.deepEqual(settings.images, { serviceLogo: { aspect: "16:9" } }, "IT-3")
			assert.deepEqual(settings.rules, { terrestrialBroadcastOnly: true }, "IT-10")
			assert.deepEqual(settings.parameters.schedule, MARKET_DEFAULTS.parameters.schedule, "the rest is A177's")
			assert.deepEqual(Object.keys(it.findings).sort(), ["IMG024", "MKT001", "MKT017", "MKT018", "SL264", "SL266", "SL267"])
			for (const [code, { clause, url }] of Object.entries(it.findings)) {
				const page = clause.match(/^HD Forum Italia UHD Book 2\.2 \(March 2026\), .+, page ([0-9]+)$/)?.[1]
				assert.ok(page && Number(page) <= 142 && url.endsWith(`UHD-Book-2.2-Final.pdf#page=${page}`), `${code}: ${clause} ${url}`)
			}
			const [r7, ...others] = describeMarket(it).revisions
			assert.equal(others.length, 0)
			assert.deepEqual(r7.images, [{ kind: "service logo", aspect: "16:9" }], "on the /markets page")
			assert.deepEqual(
				r7.parameters.map((p) => [p.name, p.value, p.a177]),
				[
					["lcn.max", "999", "9999"],
					["dvbt.originalNetworkIds", "8572", "none"],
				]
			)
		})
		test("the New Zealand market: every revision, with the channel numbers and DVB-T original_network_id of the Freeview Specification (dvb-i-tools #263)", () => {
			const nz = findMarket("NZ")!
			assert.equal(nz.permitted, undefined, "the DVB-I addendum does not say which revisions yet")
			for (const revision of A177Revision.all) {
				assert.ok(nz.permits(revision), String(revision))
				const settings = nz.settings(revision)
				assert.deepEqual(settings.parameters.lcn, { min: 1, max: 799 }, `clause 5.16.2, ${revision}`)
				assert.deepEqual(settings.parameters.dvbt, { originalNetworkIds: [0x222a] }, `clause 5.14.1, ${revision}`)
				assert.deepEqual(settings.severity, { MKT017: "error" }, `"shall", ${revision}`)
				assert.deepEqual(settings.rules, {}, String(revision))
				assert.deepEqual(settings.parameters.schedule, MARKET_DEFAULTS.parameters.schedule, "the rest is A177's")
			}
			assert.deepEqual(Object.keys(nz.findings).sort(), ["MKT017", "SL264", "SL266", "SL267"])
			for (const [code, { clause, url }] of Object.entries(nz.findings)) {
				const page = clause.match(/^Freeview Specification 2022, version 1\.5 \(8 April 2022\), .+, page ([0-9]+)$/)?.[1]
				assert.ok(page && url.endsWith(`freeview-specification-2022-v15.pdf#page=${page}`), `${code}: ${clause} ${url}`)
			}
			const [all, ...others] = describeMarket(nz).revisions
			assert.equal(others.length, 0)
			assert.deepEqual(
				all.parameters.map((p) => [p.name, p.value, p.a177]),
				[
					["lcn.max", "799", "9999"],
					["dvbt.originalNetworkIds", "8746", "none"],
				]
			)
		})
		// an Italian service list is of A177r7, which is out of date for A177 but the newest that the market permits (dvb-i-tools #143)
		describe("the newest revision that a market permits is not out of date", () => {
			const all = createServices(loadConfig({ ...defaults, nocsr: true }))
			const outOfDate = async (validate: (errs: ErrorList, market?: string) => Promise<void>, market?: string) => {
				const errs = new ErrorList()
				await validate(errs, market)
				return errs.errors.filter((e) => e.message.startsWith("schema version is out of date")).map((e) => e.code)
			}
			const SL = readFileSync(join(import.meta.dirname, "test-016", "IT", "0005r7 original network id.xml"), "utf8"),
				PL = readFileSync(join(import.meta.dirname, "test-007", "0001r7 simple Playlist.xml"), "utf8"),
				SLR = `<ServiceListEntryPoints xmlns="urn:dvb:metadata:servicelistdiscovery:2025" xml:lang="en"/>`
			const documents: [string, string, (errs: ErrorList, market?: string) => Promise<void>][] = [
				["a service list", "SL005:a", (errs, market) => all.slcheck!.doValidateServiceList(SL, errs, { market, images: "no", report_schema_version: true })],
				["a playlist", "PL005:a", (errs, market) => all.plcheck!.doValidatePlaylist(PL, errs, { market, report_schema_version: true })],
				["a registry response", "SR005:a", (errs, market) => all.slrcheck!.doValidateServiceListRegistry(SLR, errs, { market, images: "no", report_schema_version: true })],
			]
			for (const [name, code, validate] of documents)
				test(name, async () => {
					assert.deepEqual(await outOfDate(validate, "IT"), [], "the newest that IT permits")
					assert.deepEqual(await outOfDate(validate, "DE"), [code], "DE also permits A177r8")
					assert.deepEqual(await outOfDate(validate), [code], "without a market")
				})
			test("a content guide document has its own TV-Anytime revision, whatever refers to it", async () => {
				const newest = async (market?: string) => {
					using scope = ValidationScope.open({ market })
					setDocumentRevision(A177Revision.r7)
					const found = TVARevision.all.filter((r) => newestPermitted(r))
					await scope.finish()
					return found
				}
				assert.deepEqual(await newest("IT"), [TVARevision.r2], "the TV-Anytime revision of A177r7, not an older one")
				assert.deepEqual(await newest("DE"), [TVARevision.r3])
				assert.deepEqual(await newest(), [])
			})
			test("a market that permits every revision", async () => {
				addMarkets(parseMarkets(JSON.stringify([{ id: "APP-ALL", name: "Test", revisions: [{ from: "r7", to: "r7" }] }]), "test-app"))
				assert.deepEqual(await outOfDate(documents[0][2], "APP-ALL"), ["SL005:a"])
			})
		})
		test("without a market the settings are those of A177", () => {
			assert.equal(marketSettings(undefined, A177Revision.r6), MARKET_DEFAULTS)
			assert.deepEqual(MARKET_DEFAULTS.parameters.schedule, { daysBefore: 28, daysAfter: 28 }, "A177r8 clause 6.1")
			assert.deepEqual(MARKET_DEFAULTS.parameters.icecast, {}, "A177 gives no Icecast media types")
			assert.deepEqual(MARKET_DEFAULTS.schemas, {})
			assert.deepEqual(MARKET_DEFAULTS.parameters.lcn, { min: 1, max: 9999 }, "A177 table 23")
			assert.deepEqual(MARKET_DEFAULTS.severity, {})
		})

		describe("a markets file that cannot be used", () => {
			const problems = (markets: unknown): string[] => {
				try {
					parseMarkets(JSON.stringify(markets), "test.json")
				} catch (err) {
					assert.ok(err instanceof MarketsError)
					return (err as Error).message
						.split("\n")
						.slice(1)
						.map((p) => p.trim())
				}
				assert.fail("the markets are accepted")
			}
			const market = (revisions: unknown[], more: Record<string, unknown> = {}) => [{ id: "XX", name: "Test", revisions, ...more }]
			const where = 'test.json: market "XX", revision range 1:'
			// "none" asks for no market, and ids are matched in any case (dvb-i-tools #209)
			test("a reserved id, and ids that differ only in case", () => {
				const revisions = [{ from: "r8", to: "r8" }]
				for (const id of ["none", "None", "NONE"])
					assert.deepEqual(problems([{ id, name: "Test", revisions }]), [`test.json: market "${id}": the id "none" is reserved, for a validation for no market`])
				assert.deepEqual(
					problems([
						{ id: "XX", name: "Test", revisions },
						{ id: "xx", name: "Test", revisions },
					]),
					['test.json: market "xx" is defined more than once']
				)
				assert.equal(parseMarkets(JSON.stringify([{ id: "NONE-1", name: "Test", revisions }]), "test.json").length, 1, "only the id itself is reserved")
			})
			test("a file that is not JSON, or not an array", () => {
				assert.throws(
					() => parseMarkets("[{", "test.json"),
					(e: unknown) => e instanceof MarketsError && /not valid JSON/.test((e as Error).message)
				)
				assert.throws(
					() => parseMarkets("{}", "test.json"),
					(e: unknown) => e instanceof MarketsError && /must be an array of markets/.test((e as Error).message)
				)
			})
			// the description of a market on the /markets page (decision 31)
			test("references and notes", () => {
				const [m] = parseMarkets(
					JSON.stringify(market([{ from: "r8", to: "r8" }], { references: [{ title: "Profile", url: "https://example.tv/profile.pdf" }], notes: ["A consideration."] })),
					"test.json"
				)
				assert.deepEqual([m.references, m.notes], [[{ title: "Profile", url: "https://example.tv/profile.pdf" }], ["A consideration."]])
				const at = 'test.json: market "XX"'
				assert.deepEqual(problems(market([{ from: "r8", to: "r8" }], { references: "Profile" })), [`${at}: references must be a list of { "title", "url" }`])
				assert.deepEqual(problems(market([{ from: "r8", to: "r8" }], { references: [{ title: "", url: "javascript:alert(1)", page: 3 }] })), [
					`${at}: reference 1: unknown property "page"`,
					`${at}: reference 1: title must be given`,
					`${at}: reference 1: url must be an http(s) URL`,
				])
				assert.deepEqual(problems(market([{ from: "r8", to: "r8" }], { notes: ["", 3] })), [`${at}: notes must be a list of paragraphs of text`])
			})
			// what the codes mean for a market, and the clause of its references that says so (dvb-i-tools #139)
			test("findings", () => {
				const references = [{ id: "profile", title: "Profile", url: "https://example.tv/profile.pdf" }]
				const withFindings = (findings: unknown, refs: unknown = references) => market([{ from: "r8", to: "r8" }], { references: refs, findings })
				const good = { reference: "profile", clause: "clause 4", description: "What it means." }
				const [m] = parseMarkets(JSON.stringify(withFindings({ MKT002: { ...good, page: 1 }, MKT003: good })), "test.json")
				assert.deepEqual(m.findings, {
					MKT002: { description: "What it means.", clause: "Profile, clause 4, page 1", url: "https://example.tv/profile.pdf#page=1" },
					MKT003: { description: "What it means.", clause: "Profile, clause 4", url: "https://example.tv/profile.pdf" },
				})
				assert.ok(Object.isFrozen(m.findings) && Object.isFrozen(m.findings.MKT002))
				assert.deepEqual(parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8" }])), "test.json")[0].findings, {}, "none")
				const at = 'test.json: market "XX"'
				assert.deepEqual(problems(withFindings([])), [`${at}: findings must be an object`])
				assert.deepEqual(problems(withFindings({ MKT002: "text" })), [`${at}: finding "MKT002" must be an object`])
				assert.deepEqual(problems(withFindings({ "MKT*": good })), [`${at}: finding "MKT*" is not a code`])
				assert.deepEqual(problems(withFindings({ MKT002: { ...good, page: 0 } })), [`${at}: finding "MKT002": page must be a positive whole number`])
				assert.deepEqual(problems(withFindings({ MKT002: { reference: "other", clause: "", url: "x" } })), [
					`${at}: finding "MKT002": unknown property "url"`,
					`${at}: finding "MKT002": reference must be the id of one of the references`,
					`${at}: finding "MKT002": clause must be given`,
					`${at}: finding "MKT002": description must be given`,
				])
				assert.deepEqual(problems(withFindings({}, [...references, ...references, { ...references[0], id: "" }])), [
					`${at}: reference 2: the id "profile" is used more than once`,
					`${at}: reference 3: id must be text`,
				])
			})
			// the flag that shows a market in the pages: a file of icon/flags (dvb-i-tools #265)
			test("flag", () => {
				const at = 'test.json: market "XX"'
				assert.equal(parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8" }], { flag: "de" })), "test.json")[0].flag, "de")
				assert.equal(parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8" }])), "test.json")[0].flag, undefined, "a market without a flag")
				// whether the file is there is checked by the server (checkMarkets(), flagProblems()), not by parseMarkets() (dvb-i-tools #313)
				const [withoutFile] = parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8" }], { flag: "xx" })), "test.json")
				assert.equal(withoutFile.flag, "xx", "a flag that is not in icon/flags is read")
				const [withFile] = parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8" }], { flag: "de" })), "test.json")
				assert.deepEqual(flagProblems([withFile]), [])
				const [missing] = flagProblems([withoutFile, withFile])
				assert.ok(missing.startsWith('market "XX": the flag "xx" is not in '), missing)
				assert.equal(flagProblems([withoutFile, withFile]).length, 1)
				assert.deepEqual(flagProblems(definedMarkets()), [], "every market of markets.json has its flag")
				for (const flag of ["../de", "de.svg", "", 3])
					assert.deepEqual(problems(market([{ from: "r8", to: "r8" }], { flag })), [`${at}: flag must be the name of a file of icon/flags, without .svg`], JSON.stringify(flag))
			})
			test("a legitimate market, and an empty list", () => {
				const [m] = parseMarkets(JSON.stringify(market([{ from: "r7", to: "latest", parameters: { schedule: { daysBefore: 1, daysAfter: 2 } } }])), "test.json")
				assert.deepEqual(m.settings(A177Revision.r6).parameters.schedule, { daysBefore: 28, daysAfter: 28 }, "before the range")
				assert.deepEqual(m.settings(A177Revision.r7).parameters.schedule, { daysBefore: 1, daysAfter: 2 }, "the lowest value")
				assert.deepEqual(m.settings(A177Revision.r8).parameters.schedule, { daysBefore: 1, daysAfter: 2 }, "latest")
				assert.deepEqual(parseMarkets("[]", "test.json"), [])
			})
			test("a later range wins", () => {
				const ranges = [
					{ from: "r0", to: "latest", parameters: { schedule: { daysBefore: 7, daysAfter: 7 } } },
					{ from: "r8", to: "r8", parameters: { schedule: { daysAfter: 14 } } },
				]
				const [m] = parseMarkets(JSON.stringify(market(ranges)), "test.json")
				assert.deepEqual(m.settings(A177Revision.r7).parameters.schedule, { daysBefore: 7, daysAfter: 7 })
				assert.deepEqual(m.settings(A177Revision.r8).parameters.schedule, { daysBefore: 7, daysAfter: 14 }, "only the days after are replaced")
			})
			test("the id, the name and the description", () => {
				const range = [{ from: "r0", to: "r8" }]
				assert.deepEqual(problems([{ name: "Test", revisions: range }]), ["test.json: market 1: id must be letters, digits, - or _"])
				assert.deepEqual(problems([{ id: "a b", name: "Test", revisions: range }]), ["test.json: market 1: id must be letters, digits, - or _"])
				assert.deepEqual(problems([{ id: "XX", revisions: range }]), ['test.json: market "XX": name must be given'])
				assert.deepEqual(problems([...market(range), { id: "xx", name: "Again", revisions: range }]), ['test.json: market "xx" is defined more than once'])
				assert.deepEqual(problems(market(range, { description: 1 })), ['test.json: market "XX": description must be text'])
				assert.deepEqual(problems(["DE"]), ["test.json: market 1 is not an object"])
			})
			test("unknown properties", () => {
				assert.deepEqual(problems(market([{ from: "r0", to: "r8" }], { severity: {} })), ['test.json: market "XX": unknown property "severity"'])
				assert.deepEqual(problems(market([{ from: "r0", to: "r8", colours: {} }])), [`${where} unknown property "colours"`])
			})
			test("the revision ranges", () => {
				assert.deepEqual(problems(market([])), ['test.json: market "XX": revisions must be a list of revision ranges'])
				assert.deepEqual(problems(market([{ from: "r9", to: "latest" }])), [`${where} from must be a revision of A177 (r0 to r8, or latest)`])
				assert.deepEqual(problems(market([{ from: "r0", to: 8 }])), [`${where} to must be a revision of A177 (r0 to r8, or latest)`])
				assert.deepEqual(problems(market([{ from: "r7", to: "r6" }])), [`${where} from is after to`])
				assert.deepEqual(problems(market(["r6"])), ['test.json: market "XX", revision range 1 is not an object'])
			})
			test("the parameters", () => {
				const range = (parameters: unknown) => problems(market([{ from: "r0", to: "r8", parameters }]))
				assert.deepEqual(range({ logo: { width: 1 } }), [`${where} unknown parameter "logo"`])
				assert.deepEqual(range({ schedule: { days: 7 } }), [`${where} "schedule.days" is not a parameter`])
				assert.deepEqual(range({ schedule: 7 }), [`${where} parameter "schedule" must be an object`])
				assert.deepEqual(range({ postcode: { digits: 0 } }), [`${where} "postcode.digits" must be a positive whole number`])
				assert.deepEqual(
					parseMarkets(JSON.stringify(market([{ from: "r0", to: "r8", parameters: { postcode: { digits: 4 } } }])), "test.json")[0].settings(A177Revision.r8).parameters.postcode,
					{ digits: 4 }
				)
				assert.deepEqual(MARKET_DEFAULTS.parameters.postcode, {}, "A177 gives no postcode format")
				assert.deepEqual(range([]), [`${where} parameters must be an object`])
				// the days before and after today: 0 or more (today itself is always needed)
				for (const name of ["daysBefore", "daysAfter"]) {
					for (const value of [-1, 1.5, "7", null])
						assert.deepEqual(range({ schedule: { [name]: value } }), [`${where} "schedule.${name}" must be a whole number`], `${name} ${String(value)}`)
					assert.equal(
						parseMarkets(JSON.stringify(market([{ from: "r0", to: "r8", parameters: { schedule: { [name]: 0 } } }])), "test.json")[0].settings(A177Revision.r8).parameters.schedule[
							name as "daysBefore" | "daysAfter"
						],
						0,
						`${name} 0`
					)
				}
				assert.deepEqual(range({ schedule: { daysEitherSide: 7 } }), [`${where} "schedule.daysEitherSide" is not a parameter`], "replaced by daysBefore and daysAfter")
				// the media types of an Icecast service instance (#139 DE-6)
				const icecast = (contentTypes: string[]) =>
					parseMarkets(JSON.stringify(market([{ from: "r0", to: "r8", parameters: { icecast: { contentTypes } } }])), "test.json")[0].settings(A177Revision.r8).parameters.icecast
				assert.deepEqual(icecast(["audio/mpeg", "audio/aac"]), { contentTypes: ["audio/mpeg", "audio/aac"] })
				assert.deepEqual(icecast(["audio/ogg"]), { contentTypes: ["audio/ogg"] }, "one media type")
				for (const value of [[], "audio/mpeg", ["audio"], ["audio/mpeg", 3], ["audio/ mpeg"], null])
					assert.deepEqual(range({ icecast: { contentTypes: value } }), [`${where} "icecast.contentTypes" must be a list of media types`], JSON.stringify(value))
			})
			test("the LCN range", () => {
				const settings = (ranges: unknown[]) => parseMarkets(JSON.stringify(market(ranges)), "test.json")[0]
				assert.deepEqual(settings([{ from: "r0", to: "latest", parameters: { lcn: { min: 10, max: 99 } } }]).settings(A177Revision.r8).parameters.lcn, { min: 10, max: 99 })
				assert.deepEqual(settings([{ from: "r8", to: "r8", parameters: { lcn: { max: 99 } } }]).settings(A177Revision.r8).parameters.lcn, { min: 1, max: 99 }, "only the maximum")
				assert.deepEqual(settings([{ from: "r0", to: "r8", parameters: { lcn: { min: 5, max: 5 } } }]).settings(A177Revision.r0).parameters.lcn, { min: 5, max: 5 }, "one number")
				assert.deepEqual(problems(market([{ from: "r0", to: "r8", parameters: { lcn: { min: 0 } } }])), [`${where} "lcn.min" must be a positive whole number`])
				assert.deepEqual(problems(market([{ from: "r7", to: "r8", parameters: { lcn: { min: 100, max: 99 } } }])), [
					'test.json: market "XX": "lcn.min" is above "lcn.max" for r7 (100 > 99), r8 (100 > 99)',
				])
				assert.deepEqual(
					problems(market([{ from: "r8", to: "r8", parameters: { lcn: { min: 10000 } } }])),
					['test.json: market "XX": "lcn.min" is above "lcn.max" for r8 (10000 > 9999)'],
					"above A177's maximum"
				)
			})
			test("the severities", () => {
				const range = (severity: unknown) => problems(market([{ from: "r8", to: "r8", severity }]))
				const [m] = parseMarkets(
					JSON.stringify(market([{ from: "r8", to: "r8", severity: { SL264: "warning", "SI020-1-*": "off", "AV051-53": "information", SL244: "error", SL262: "suppressed" } }])),
					"test.json"
				)
				assert.deepEqual(m.settings(A177Revision.r8).severity, { SL264: "warning", "SI020-1-*": "off", "AV051-53": "information", SL244: "error", SL262: "suppressed" })
				assert.deepEqual(m.settings(A177Revision.r7).severity, {}, "outside the range")
				assert.deepEqual(range([]), [`${where} severity must be an object`])
				for (const key of ["sl264", "SL26", "SL*", "*", "SL264 ", "SL2645*x"])
					assert.deepEqual(range({ [key]: "warning" }), [`${where} severity ${JSON.stringify(key)} is not a code, or a prefix of codes followed by *`], key)
				for (const value of ["fatal", "Error", "", 1, null])
					assert.deepEqual(range({ SL264: value }), [`${where} severity "SL264" must be one of "error", "warning", "information", "suppressed", "off"`], String(value))
			})
			test("the severities of fatal and XSD findings cannot be changed", () => {
				const range = (severity: unknown) => problems(market([{ from: "r8", to: "r8", severity }]))
				for (const key of [...NOT_OVERRIDABLE, "SL005:8", "SL005a", "SL001-1", "CG003:3", "SL005*", "SL005:*", "AIT005*"])
					assert.deepEqual(range({ [key]: "warning" }), [`${where} the severity of ${JSON.stringify(key)} cannot be changed (a fatal or XSD finding)`], key)
				const other = parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8", severity: { SL0051: "warning", "SL00511*": "off" } }])), "test.json")[0]
				assert.deepEqual(other.settings(A177Revision.r8).severity, { SL0051: "warning", "SL00511*": "off" }, "other codes that start with the same digits")
			})
			test("a later range wins for a severity", () => {
				const [m] = parseMarkets(
					JSON.stringify(
						market([
							{ from: "r0", to: "latest", severity: { SL264: "warning" } },
							{ from: "r8", to: "r8", severity: { SL264: "off" } },
						])
					),
					"test.json"
				)
				assert.equal(m.settings(A177Revision.r7).severity.SL264, "warning")
				assert.equal(m.settings(A177Revision.r8).severity.SL264, "off")
			})
			test("the permitted revisions", () => {
				const [m] = parseMarkets(JSON.stringify(market([{ from: "r6", to: "r7" }], { permitted: ["r7", "r6"] })), "test.json")
				assert.deepEqual(m.permitted, [A177Revision.r6, A177Revision.r7], "in the order of the revisions")
				assert.ok(!m.permits(A177Revision.r5) && m.permits(A177Revision.r6) && m.permits(A177Revision.r7) && !m.permits(A177Revision.r8), "only those listed")
				const [all] = parseMarkets(JSON.stringify(market([{ from: "r0", to: "r8" }])), "test.json")
				assert.ok(A177Revision.all.every((r) => all.permits(r)) && all.permitted == undefined, "every revision without a list")
				assert.deepEqual(parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8" }], { permitted: ["latest"] })), "test.json")[0].permitted, [A177Revision.r8], "latest")
				assert.deepEqual(problems(market([{ from: "r6", to: "r6" }], { permitted: [] })), ['test.json: market "XX": permitted must be a list of A177 revisions'])
				assert.deepEqual(problems(market([{ from: "r6", to: "r6" }], { permitted: "r6" })), ['test.json: market "XX": permitted must be a list of A177 revisions'])
				assert.deepEqual(problems(market([{ from: "r6", to: "r6" }], { permitted: ["r6", "r9"] })), [
					'test.json: market "XX": permitted revision "r9" is not a revision of A177 (r0 to r8, or latest)',
				])
				assert.deepEqual(
					problems(
						market(
							[
								{ from: "r6", to: "r6" },
								{ from: "r7", to: "latest" },
							],
							{ permitted: ["r6"] }
						)
					),
					['test.json: market "XX", revision range 2: includes no revision that the market permits']
				)
				assert.deepEqual(
					problems(market([{ from: "r8", to: "r8", severity: { MKT001: "off" } }])),
					[`${where} the severity of "MKT001" cannot be changed (a fatal or XSD finding)`],
					"the refusal cannot be turned off"
				)
			})
			test("the images", () => {
				const range = (images: unknown) => problems(market([{ from: "r8", to: "r8", images }]))
				const images = (images: unknown, ranges: unknown[] = []) => parseMarkets(JSON.stringify(market([{ from: "r0", to: "r8", images }, ...ranges])), "test.json")[0]
				assert.deepEqual(
					images({
						serviceLogo: { width: 320 },
						promotionalStillImage: { width: 640, maxBytes: 102400 },
						serviceListLogo: { width: 1, height: 1 },
						contentGuideSourceLogo: { maxBytes: 1 },
					}).settings(A177Revision.r8).images,
					{
						serviceLogo: { width: 320 },
						promotionalStillImage: { width: 640, maxBytes: 102400 },
						serviceListLogo: { width: 1, height: 1 },
						contentGuideSourceLogo: { maxBytes: 1 },
					},
					"width only, width and file size, the smallest size, file size only"
				)
				assert.deepEqual(
					images({ serviceLogo: { width: 320, maxBytes: 100 } }, [{ from: "r8", to: "r8", images: { serviceLogo: { width: 256 } } }]).settings(A177Revision.r8).images,
					{ serviceLogo: { width: 256 } },
					"a later range replaces a kind"
				)
				assert.deepEqual(range([]), [`${where} images must be an object`])
				assert.deepEqual(range({ serviceBanner: { width: 1 } }), [`${where} unknown kind of image "serviceBanner"`])
				assert.deepEqual(range({ serviceLogo: 320 }), [`${where} image "serviceLogo" must be an object`])
				assert.deepEqual(range({ serviceLogo: { height: 9 } }), [`${where} image "serviceLogo": a height needs a width`])
				assert.deepEqual(range({ serviceLogo: {} }), [`${where} image "serviceLogo": needs a width, maxBytes or aspect`])
				assert.deepEqual(range({ serviceLogo: { width: 16, depth: 8 } }), [`${where} image "serviceLogo": unknown property "depth"`])
				for (const value of [0, -1, 1.5, "16"])
					assert.deepEqual(range({ serviceLogo: { width: value } }), [`${where} image "serviceLogo": width must be a positive whole number`], String(value))
				assert.deepEqual(range({ serviceLogo: { width: 16, maxBytes: 0 } }), [`${where} image "serviceLogo": maxBytes must be a positive whole number`])
				// the aspect ratio (dvb-i-tools #143)
				assert.deepEqual(images({ serviceLogo: { aspect: "16:9" }, serviceListLogo: { width: 1, aspect: "1:1" } }).settings(A177Revision.r8).images, {
					serviceLogo: { aspect: "16:9" },
					serviceListLogo: { width: 1, aspect: "1:1" },
				})
				for (const value of ["16x9", "0:9", "16:0", "16:9:1", "", 1.78])
					assert.deepEqual(range({ serviceLogo: { width: 16, aspect: value } }), [`${where} image "serviceLogo": aspect must be a ratio, such as "16:9"`], String(value))
				assert.deepEqual(range({ serviceLogo: { width: 16, height: 9, aspect: "16:9" } }), [`${where} image "serviceLogo": has a height or an aspect, not both`])
			})
			test("the original_network_ids of DVB-T (dvb-i-tools #143)", () => {
				const range = (originalNetworkIds: unknown) => [{ from: "r0", to: "r8", parameters: { dvbt: { originalNetworkIds } } }]
				assert.deepEqual(
					parseMarkets(JSON.stringify(market(range([0, 65535]))), "test.json")[0].settings(A177Revision.r8).parameters.dvbt,
					{ originalNetworkIds: [0, 65535] },
					"the limits"
				)
				for (const value of [[], 8572, [65536], [-1], [1.5], ["8572"], [8572, 8572]])
					assert.deepEqual(problems(market(range(value))), [`${where} "dvbt.originalNetworkIds" must be a list of whole numbers up to 65535, each once`], JSON.stringify(value))
			})
			test("the rules", () => {
				const range = (rules: unknown) => problems(market([{ from: "r8", to: "r8", rules }]))
				const [m] = parseMarkets(
					JSON.stringify(
						market([
							{ from: "r0", to: "r8", rules: { serviceLogoRequired: true } },
							{ from: "r8", to: "r8", rules: { serviceLogoRequired: false } },
						])
					),
					"test.json"
				)
				assert.equal(m.settings(A177Revision.r7).rules.serviceLogoRequired, true)
				assert.equal(m.settings(A177Revision.r8).rules.serviceLogoRequired, false, "a later range turns it off")
				assert.deepEqual(range([]), [`${where} rules must be an object`])
				assert.deepEqual(range({ presentableTextLanguage: true }), [`${where} unknown rule "presentableTextLanguage"`])
				assert.deepEqual(range({ serviceLogoRequired: "yes" }), [`${where} rule "serviceLogoRequired" must be true or false`])
				assert.equal(
					parseMarkets(JSON.stringify(market([{ from: "r8", to: "r8", rules: { dvbsDirectTuning: true } }])), "test.json")[0].settings(A177Revision.r8).rules.dvbsDirectTuning,
					true,
					"dvbsDirectTuning"
				)
			})
			test("the schemas", () => {
				const range = (schemas: unknown) => problems(market([{ from: "r6", to: "r6", schemas }]))
				assert.deepEqual(range({ playlist: "x.xsd" }), [`${where} unknown schema "playlist"`])
				assert.deepEqual(range({ serviceList: "" }), [`${where} schema "serviceList" must be a file name`])
				assert.deepEqual(range([]), [`${where} schemas must be an object`])
				const missing = range({ serviceList: "no-such-schema.xsd" })
				assert.equal(missing.length, 1)
				assert.ok(missing[0].startsWith(`${where} the schema "no-such-schema.xsd" is not in`), missing[0])
			})
			test("every problem is listed", () => {
				assert.equal(problems([{ id: "XX", revisions: [{ from: "r9", to: "r0", parameters: { schedule: { daysBefore: -1 } } }] }]).length, 3)
			})
		})

		test("the severity of a code: its own entry, or else the longest prefix", () => {
			const [m] = parseMarkets(
				JSON.stringify([
					{ id: "XX", name: "Test", revisions: [{ from: "r8", to: "r8", severity: { "SI020-*": "warning", "SI020-1-*": "off", "SI020-1-2": "error", "SI0*": "information" } }] },
				]),
				"test.json"
			)
			const settings = m.settings(A177Revision.r8)
			assert.equal(marketSeverity(settings, "SI020-1-2"), "error", "its own entry")
			assert.equal(marketSeverity(settings, "SI020-1-3"), "off", "the longest prefix")
			assert.equal(marketSeverity(settings, "SI020-2"), "warning")
			assert.equal(marketSeverity(settings, "SI0201"), "information", "a shorter prefix")
			assert.equal(marketSeverity(settings, "SL264"), undefined)
			assert.equal(marketSeverity(MARKET_DEFAULTS, "SI020-1-2"), undefined)
		})

		describe("the findings of a validation for a market", () => {
			// a market defined for these tests: every finding of SL263 off, SL262 a warning, and SL244 an error (r8 only)
			addMarkets(
				parseMarkets(
					JSON.stringify([{ id: "APP-TEST", name: "Test", revisions: [{ from: "r8", to: "r8", severity: { SL263: "off", SL262: "warning", SL244: "error" } }] }]),
					"test-app"
				)
			)
			const list = (lcn: string, ns = "2026") => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:app" version="1" xmlns="urn:dvb:metadata:servicediscovery:${ns}" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:${ns == "2026" ? 8 : 7}</StandardVersion>
	<Name>Market</Name>
	<ProviderName>Regression Test</ProviderName>
	<LCNTableList><LCNTable${ns == "2026" ? ' version="1"' : ""}><SubscriptionPackage>Gold</SubscriptionPackage>${lcn}</LCNTable></LCNTableList>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:svc1</UniqueIdentifier>
		<!-- a service instance, as a linear service has one (A177r8 table 15, note 3, dvb-i-tools #235) -->
		<ServiceInstance><DASHDeliveryParameters><UriBasedLocation contentType="application/dash+xml"><URI xmlns="urn:dvb:metadata:servicediscovery-types:${ns}">https://dvb.org/dash/service.mpd</URI></UriBasedLocation></DASHDeliveryParameters></ServiceInstance>
		<ServiceName>Test</ServiceName>
		<ProviderName>Paul Higgs</ProviderName>
	</Service>
	<SubscriptionPackageList><SubscriptionPackage>Gold</SubscriptionPackage></SubscriptionPackageList>
</ServiceList>`
			const LCNS =
				'<LCN channelNumber="1" serviceRef="tag:dvb.org,2026:svc1"/><LCN channelNumber="1" serviceRef="tag:dvb.org,2026:svc1"/><LCN channelNumber="2" serviceRef="tag:dvb.org,2026:none"/>'
			const validate = async (market: string | undefined, ns?: string) => {
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(list(LCNS, ns), errs, { market, images: "no", report_schema_version: false })
				return errs
			}
			const codes = (errs: ErrorList) => ({ errors: errs.errors.map((e) => e.code).sort(), warnings: errs.warnings.map((e) => e.code).sort() })
			test("without the market", async () => assert.deepEqual(codes(await validate(undefined)), { errors: ["SL262", "SL263"], warnings: ["SL244"] }))
			test("with the market: changed, turned off and raised, with the code kept", async () => {
				const errs = await validate("APP-TEST")
				assert.deepEqual(codes(errs), { errors: ["SL244"], warnings: ["SL262"] })
				assert.equal(errs.informationals.length, 0)
				assert.ok(errs.warnings[0].message.endsWith("(an error in A177, a warning for the market APP-TEST)"), errs.warnings[0].message)
				assert.ok(errs.errors[0].message.endsWith("(a warning in A177, an error for the market APP-TEST)"), errs.errors[0].message)
				assert.ok(!JSON.stringify(jsonResult(errs, "all")).includes("SL263"), "a finding turned off is not reported at all")
			})
			test("with the market, for a revision it does not change", async () =>
				assert.deepEqual(codes(await validate("APP-TEST", "2025")), { errors: ["SL262", "SL263"], warnings: ["SL244"] }))
			test("suppressed by the market: listed, with its type in A177, but not counted", async () => {
				// an error (SL262) and a warning (SL244) of A177 suppressed, and SL263 kept
				addMarkets(
					parseMarkets(
						JSON.stringify([{ id: "APP-SUPP", name: "Suppressing", revisions: [{ from: "r8", to: "r8", severity: { SL262: "suppressed", SL244: "suppressed" } }] }]),
						"test-app"
					)
				)
				const errs = await validate("APP-SUPP")
				assert.deepEqual(codes(errs), { errors: ["SL263"], warnings: [] })
				assert.deepEqual(errs.suppressed.map((e) => e.code).sort(), ["SL244", "SL262"])
				assert.ok(errs.suppressed.find((e) => e.code == "SL262")!.message.endsWith("(an error in A177, suppressed for the market APP-SUPP)"))
				assert.ok(errs.suppressed.find((e) => e.code == "SL244")!.message.endsWith("(a warning in A177, suppressed for the market APP-SUPP)"))
				assert.equal(errs.numSuppressed(), 2)
				assert.equal(errs.severity(), 4, "the result is that of the errors it still has")
				const summary = jsonResult(errs, "summary")
				assert.deepEqual([summary.errors, summary.warnings, summary.suppressed], [1, 0, 2])
				assert.deepEqual((jsonResult(errs, "tree").document as { codes: object }).codes, { errors: { SL263: 1 }, suppressed: { SL262: 1, SL244: 1 } })
				// a document whose only findings are suppressed has no result to report, and the summary of a traversed document counts them
				const only = ErrorList.summaryOnly("https://example.invalid/a", "SL", "a")
				{
					using scope = ValidationScope.open({ market: "APP-SUPP" })
					setDocumentRevision(A177Revision.r8)
					only.addError({ type: WARNING, code: "SL244", message: "w" })
					await scope.finish()
				}
				assert.deepEqual([only.severity(), only.numWarnings(), only.codesReported("suppressed")], [0, 0, [["SL244", 1]]])
			})
			test("a finding added outside a validation is not changed", () => {
				const errs = new ErrorList()
				errs.addError({ code: "SL263", message: "outside" })
				assert.equal(errs.errors.length, 1)
			})
		})

		describe("the revisions a market permits", () => {
			const LCN = join(import.meta.dirname, "test-003", "05-LCN tables")
			const list = (revision: string) => readFileSync(join(LCN, `0061${revision} deprecated SubscriptionPackage in LCNTable.xml`), "utf8")
			const validate = async (text: string, market: string | undefined) => {
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(text, errs, { market, images: "no", report_schema_version: false })
				return errs
			}
			test("a revision the market does not permit: only MKT001, and the document is not validated", async () => {
				const errs = await validate(list("r5"), "DE")
				assert.deepEqual(
					errs.errors.map((e) => e.code),
					["MKT001"]
				)
				assert.equal(errs.warnings.length + errs.informationals.length, 0)
				assert.equal(errs.errors[0].message, "A177r5 is not permitted for the market DE (permitted: A177r6, A177r7, A177r8), so the document is not validated")
			})
			test("later revisions are validated, with the rules of the market", async () => {
				for (const revision of ["r7", "r8"]) {
					const codes = (await validate(list(revision), "DE")).errors.map((e) => e.code)
					assert.ok(!codes.includes("MKT001") && codes.includes("MKT002") && codes.includes("MKT013"), `${revision}: ${codes}`)
				}
			})
			// the German schemas of A177r6 allow a DVB-C service instance without a NetworkID, as A177 does from r7
			test("what the German schemas relax in A177r6 is permitted by the schemas of A177r7", async () => {
				const r6 = readFileSync(join(import.meta.dirname, "test-016", "DE", "0001r6 tc-62-DE.xml"), "utf8"),
					r7 = r6
						.replace('xmlns="urn:dvb:metadata:servicediscovery:2024"', 'xmlns="urn:dvb:metadata:servicediscovery:2025"')
						.replace("servicediscovery-types:2023", "servicediscovery-types:2025")
				const xsd = async (text: string, market?: string) => (await validate(text, market)).errors.filter((e) => e.code.startsWith("SL005")).length
				assert.ok((await xsd(r6)) > 0, "not in A177r6 itself")
				assert.deepEqual([await xsd(r6, "DE"), await xsd(r7, "DE"), await xsd(r7)], [0, 0, 0])
			})
			test("the revision the market permits is validated", async () => {
				// the German testbed document, an A177r6 service list
				const errs = await validate(readFileSync(join(import.meta.dirname, "test-016", "DE", "0001r6 tc-62-DE.xml"), "utf8"), "DE")
				// only the market's rules (#139 IT-6): it has no logos, banners, content guide source, DisplayName or LCN range
				assert.deepEqual([...new Set(errs.errors.map((e) => e.code))].sort(), ["MKT002", "MKT008", "MKT010", "MKT011", "MKT013"])
			})
			test("without the market, every revision is validated", async () => {
				for (const revision of ["r5", "r7", "r8"]) assert.ok(!(await validate(list(revision), undefined)).errors.some((e) => e.code == "MKT001"), revision)
			})
			test("a namespace that is not known keeps its own error", async () => {
				const errs = await validate(list("r8").replace("urn:dvb:metadata:servicediscovery:2026", "urn:example:unknown"), "DE")
				assert.deepEqual(
					errs.errors.map((e) => e.code),
					["SL010"]
				)
			})
			describe("a content guide document validated on its own", () => {
				const cg = createServices(loadConfig({ ...defaults, nosl: true, nopl: true, noslr: true, noait: true, nocsr: true })).cgcheck!
				const DPI = (revision: string) => readFileSync(join(import.meta.dirname, "test-004", `0001${revision} DPI.xml`), "utf8")
				const codes = async (revision: string, market: string | undefined) => {
					const errs = new ErrorList()
					await cg.doValidateContentGuide(DPI(revision), "ProgInfo", errs, { market, images: "no", report_schema_version: false })
					return errs.errors.map((e) => e.code)
				}
				test("TV-Anytime 2024, which A177r6 uses, is validated", async () => assert.ok(!(await codes("r7", "DE")).includes("MKT001")))
				test("TV-Anytime 2027, which A177r8 uses, is validated", async () => assert.ok(!(await codes("r8", "DE")).includes("MKT001")))
				test("TV-Anytime 2027 is not, for a market that permits no revision that uses it", async () => {
					addMarkets(parseMarkets(JSON.stringify([{ id: "ONLY-R6", name: "Only A177r6", permitted: ["r6"], revisions: [{ from: "r6", to: "r6" }] }]), "test-app"))
					assert.ok(!(await codes("r7", "ONLY-R6")).includes("MKT001"))
					assert.deepEqual(await codes("r8", "ONLY-R6"), ["MKT001"])
				})
				test("without the market it is validated", async () => assert.ok(!(await codes("r8", undefined)).includes("MKT001")))
			})
		})

		describe("the images of a market", () => {
			// a market defined for these tests: a service logo exactly 16 pixels wide and at most the size of the image below
			const png = (width: number, height: number) => {
				const crc = (bytes: Buffer) => {
					let c = ~0
					for (const b of bytes) {
						c ^= b
						for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
					}
					return ~c >>> 0
				}
				const chunk = (kind: string, data: Buffer) => {
					const body = Buffer.concat([Buffer.from(kind, "latin1"), data])
					const out = Buffer.alloc(12 + data.length)
					out.writeUInt32BE(data.length, 0)
					body.copy(out, 4)
					out.writeUInt32BE(crc(body), 8 + data.length)
					return out
				}
				const header = Buffer.alloc(13)
				header.writeUInt32BE(width, 0)
				header.writeUInt32BE(height, 4)
				header.set([8, 6, 0, 0, 0], 8)
				const rows = Buffer.concat(Array.from({ length: height }, () => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 4, 0x80)])))
				return Buffer.concat([
					Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
					chunk("IHDR", header),
					chunk("IDAT", deflateSync(rows)),
					chunk("IEND", Buffer.alloc(0)),
				])
			}
			const image = png(16, 9)
			addMarkets(
				parseMarkets(
					JSON.stringify([{ id: "APP-IMG", name: "Test", revisions: [{ from: "r8", to: "r8", images: { serviceLogo: { width: 16, maxBytes: image.length } } }] }]),
					"test-app"
				)
			)
			const list = (logo: Buffer) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:app-img" version="1" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:tva="urn:tva:metadata:2027" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Images</Name>
	<ProviderName>Regression Test</ProviderName>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:app-img-svc1</UniqueIdentifier>
		<ServiceInstance><DASHDeliveryParameters><UriBasedLocation contentType="application/dash+xml"><URI xmlns="urn:dvb:metadata:servicediscovery-types:2026">https://dvb.org/dash/service.mpd</URI></UriBasedLocation></DASHDeliveryParameters></ServiceInstance>
		<ServiceName>Test</ServiceName>
		<ProviderName>Paul Higgs</ProviderName>
		<RelatedMaterial>
			<tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/>
			<tva:MediaLocator><tva:MediaUri contentType="image/png">data:image/png;base64,${logo.toString("base64")}</tva:MediaUri></tva:MediaLocator>
		</RelatedMaterial>
	</Service>
</ServiceList>`
			const validate = async (logo: Buffer, images: "yes" | "no" = "yes", market: string | null = "APP-IMG") => {
				const errs = new ErrorList()
				configureFetchPolicy({ checkImages: true })
				try {
					await services.slcheck!.doValidateServiceList(list(logo), errs, { market: market ?? undefined, images, report_schema_version: false })
				} finally {
					configureFetchPolicy({ checkImages: false })
				}
				return [...errs.errors, ...errs.warnings].map((e) => `${e.code}${e.type == WARNING ? " (W)" : ""}`)
			}
			test("the width and the file size of the market", async () => assert.deepEqual(await validate(image), []))
			test("one byte more than maxBytes is a warning", async () => {
				// the same image, with a byte after its end (a PNG decoder ignores it)
				assert.deepEqual(await validate(Buffer.concat([image, Buffer.from([0])])), ["IMG021 (W)"])
			})
			test("a width one pixel either side", async () => {
				assert.deepEqual(await validate(png(15, 9)), ["IMG020"])
				assert.deepEqual(await validate(png(17, 9)).then((c) => c.filter((x) => x.startsWith("IMG020"))), ["IMG020"])
			})
			test("not checked without image checks, or without the market", async () => {
				assert.deepEqual(await validate(png(15, 9), "no"), [])
				assert.deepEqual(await validate(png(15, 9), "yes", null), [])
			})
		})

		// the German market's checks of dvb-i-tools #139, on a German A177r6 list (test-002/SAT-IPr6.xml, which has no findings
		// without a market)
		describe("the German market", () => {
			const SATIP = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr6.xml"), "utf8")
			// what the market requires of every service (#139 IT-6), as inline images before the <ServiceType>, where A177r6 puts
			// the RelatedMaterial of a Service: a service logo 320 pixels wide (DE-2) and an out-of-service banner
			const image = (term: string, png: Buffer) =>
				`<RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:${term}"/><tva:MediaLocator><tva:MediaUri contentType="image/png">data:image/png;base64,${png.toString("base64")}</tva:MediaUri></tva:MediaLocator></RelatedMaterial>`
			const LOGO = image("1001.2", testPNG(320, 180)),
				BANNER = image("1000.1", testPNG(1280, 720))
			// and a content guide source, the default of the ServiceList, before its first <Service>
			const CG_SOURCE =
				'<ContentGuideSource CGSID="cgs1"><ProviderName>ARD</ProviderName><ScheduleInfoEndpoint contentType="application/xml"><dvbi-types:URI>https://cg.example.com/schedule</dvbi-types:URI></ScheduleInfoEndpoint></ContentGuideSource>'
			// and an LCN range for broadcast services in each LCN table, after its LCNs
			const RANGE = '<LCNRange start="100" end="199" serviceOrigin="targetBroadcast"/>'
			const requirements = (text: string, logo = true) =>
				text
					.replace('\t<Service version="1">', `\t${CG_SOURCE}\n\t<Service version="1">`)
					.replace(/<ServiceType /, `${logo ? LOGO : ""}${BANNER}<ServiceType `)
					.replaceAll("</LCNTable>", `${RANGE}</LCNTable>`)
			const FULL = requirements(SATIP)
			// with the direct tuning parameters complete
			const TUNED = FULL.replaceAll("</Polarization>", "</Polarization>\n\t\t\t\t<SymbolRate>27500</SymbolRate>")
			// (null for no market: undefined would give the default)
			const validate = async (text: string, market: string | null = "DE", images: "yes" | "no" = "no") => {
				const errs = new ErrorList()
				configureFetchPolicy({ checkImages: images == "yes" })
				try {
					await services.slcheck!.doValidateServiceList(text, errs, { market: market ?? undefined, images, report_schema_version: false })
				} finally {
					configureFetchPolicy({ checkImages: false })
				}
				return errs
			}
			const codes = async (text: string, market: string | null = "DE", images: "yes" | "no" = "no") => {
				const errs = await validate(text, market, images)
				return [...errs.errors.map((e) => e.code), ...errs.warnings.map((e) => `${e.code} (W)`)].sort()
			}
			test("the settings of DE", () => {
				const settings = findMarket("DE")!.settings(A177Revision.r6)
				assert.deepEqual(settings.images, { serviceLogo: { width: 320, maxBytes: 64000 }, promotionalStillImage: { width: 640, maxBytes: 100000 } })
				assert.deepEqual(settings.parameters.postcode, { digits: 5 })
				assert.deepEqual(settings.parameters.schedule, { daysBefore: 7, daysAfter: 7 })
				assert.deepEqual(settings.parameters.icecast, { contentTypes: ["audio/mpeg", "audio/aac"] })
				assert.deepEqual(settings.severity, { AIT006a: "suppressed", SL202: "error" }, "the days ahead are needed (DE-1)")
				assert.deepEqual(settings.rules, {
					dvbsDirectTuning: true,
					hbbtvInControl: true,
					serviceLogoRequired: true,
					outOfServiceBannerRequired: true,
					serviceTypeRequired: true,
					displayNameRequired: true,
					contentGuideSourceRequired: true,
					serviceInstanceRequired: true,
					lcnRangeRequired: true,
				})
			})
			test("the base document has no findings for the market", async () => {
				assert.deepEqual(await codes(TUNED), [])
				assert.deepEqual(await codes(TUNED, "DE", "yes"), [], "with the images checked")
				assert.deepEqual(await codes(TUNED, null), [], "without the market")
			})
			// the rules for each Service and ServiceInstance, from the provider column of the IT-6 table (#139)
			describe("what every service has (IT-6)", () => {
				const marketCodes = async (text: string, market: string | null = "DE") => (await codes(text, market)).filter((c) => c.startsWith("MKT"))
				const SERVICE_ID = "tag:daserste.de,2019:DasErste"
				test("a service logo (MKT002)", async () => {
					const errs = await validate(TUNED.replace(LOGO, ""))
					assert.deepEqual(
						errs.errors.map((e) => e.code),
						["MKT002"]
					)
					assert.equal(errs.errors[0].message, `service "${SERVICE_ID}" has no service logo in its <Service>, which the market DE requires`)
				})
				test("a service logo only in a service instance does not count", async () =>
					assert.deepEqual(await marketCodes(TUNED.replace(LOGO, "").replace("<DisplayName>Das Erste HD</DisplayName>", `<DisplayName>Das Erste HD</DisplayName>${LOGO}`)), [
						"MKT002",
					]))
				test("an out-of-service banner (MKT008)", async () => {
					const errs = await validate(TUNED.replace(BANNER, ""))
					assert.deepEqual(
						errs.errors.map((e) => e.code),
						["MKT008"]
					)
					assert.equal(errs.errors[0].message, `service "${SERVICE_ID}" has no out-of-service banner in its <Service>, which the market DE requires`)
				})
				test("another kind of banner does not count", async () => assert.deepEqual(await marketCodes(TUNED.replace(BANNER, image("1001.3", testPNG(1280, 720)))), ["MKT008"]))
				test("a ServiceType (MKT009)", async () => {
					const errs = await validate(TUNED.replace(/[ \t]*<ServiceType [^>]*\/>\r?\n?/, ""))
					assert.deepEqual(
						errs.errors.map((e) => e.code),
						["MKT009"]
					)
					assert.equal(errs.errors[0].message, `service "${SERVICE_ID}" has no <ServiceType>, which the market DE requires`)
				})
				test("a DisplayName in every service instance (MKT010)", async () => {
					const errs = await validate(TUNED.replace("<DisplayName>Das Erste HD</DisplayName>", ""))
					assert.deepEqual(
						errs.errors.map((e) => e.code),
						["MKT010"]
					)
					assert.equal(errs.errors[0].message, `a <ServiceInstance> (priority 1) of service "${SERVICE_ID}" has no <DisplayName>, which the market DE requires`)
					assert.deepEqual(await marketCodes(TUNED.replaceAll(/<DisplayName>[^<]*<\/DisplayName>/g, "")), ["MKT010", "MKT010", "MKT010"], "once for each instance")
				})
				describe("a content guide source (MKT011)", () => {
					const NO_DEFAULT = TUNED.replace(`\t${CG_SOURCE}\n`, "")
					test("the default of the service list", async () => assert.deepEqual(await marketCodes(TUNED), []))
					test("none", async () => {
						const errs = await validate(NO_DEFAULT)
						assert.deepEqual(
							errs.errors.map((e) => e.code),
							["MKT011"]
						)
						assert.equal(
							errs.errors[0].message,
							`service "${SERVICE_ID}" has no content guide source (<ContentGuideSource> or <ContentGuideSourceRef>, or a default in the <ServiceList>), which the market DE requires`
						)
					})
					test("the service's own ContentGuideSource", async () => assert.deepEqual(await marketCodes(NO_DEFAULT.replace(/(<ServiceType [^>]*\/>)/, `$1${CG_SOURCE}`)), []))
					test("a ContentGuideSourceRef", async () => {
						const withList = NO_DEFAULT.replace('\t<Service version="1">', `\t<ContentGuideSourceList>${CG_SOURCE}</ContentGuideSourceList>\n\t<Service version="1">`)
						assert.deepEqual(await marketCodes(withList.replace(/(<ServiceType [^>]*\/>)/, "$1<ContentGuideSourceRef>cgs1</ContentGuideSourceRef>")), [])
					})
				})
				test("a ServiceInstance (MKT012)", async () => {
					const errs = await validate(TUNED.replaceAll(/[ \t]*<ServiceInstance[ >][\s\S]*?<\/ServiceInstance>\r?\n?/g, ""))
					assert.deepEqual(
						errs.errors.filter((e) => e.code.startsWith("MKT")).map((e) => e.code),
						["MKT012"]
					)
					assert.equal(errs.errors.find((e) => e.code == "MKT012")!.message, `service "${SERVICE_ID}" has no <ServiceInstance>, which the market DE requires`)
				})
				test("all of them missing", async () => {
					const bare = SATIP.replace(/[ \t]*<ServiceType [^>]*\/>\r?\n?/, "").replaceAll(/[ \t]*<ServiceInstance[ >][\s\S]*?<\/ServiceInstance>\r?\n?/g, "")
					assert.deepEqual(await marketCodes(bare), ["MKT002", "MKT008", "MKT009", "MKT011", "MKT012", "MKT013", "MKT013"])
				})
				describe("an LCN range in every LCN table (MKT013)", () => {
					const withRanges = (...ranges: string[]) => TUNED.replaceAll(RANGE, ranges.join(""))
					const range = (origin?: string) => `<LCNRange start="100" end="199"${origin ? ` serviceOrigin="${origin}"` : ""}/>`
					// the profile does not say which services the range is for
					for (const origin of [undefined, "dvbi", "targetBroadcast", "otherBroadcast", "otherIP", "any"])
						test(`legitimate: ${origin ? `serviceOrigin ${origin}` : "no serviceOrigin"}`, async () => assert.deepEqual(await marketCodes(withRanges(range(origin))), []))
					test("legitimate: more than one range", async () =>
						assert.deepEqual(await marketCodes(withRanges(range("dvbi"), '<LCNRange start="200" end="299" serviceOrigin="otherBroadcast"/>')), []))
					test("invalid: no LCNRange", async () => {
						const errs = await validate(withRanges())
						assert.deepEqual(
							errs.errors.map((e) => e.code),
							["MKT013", "MKT013"],
							"each of the two tables"
						)
						assert.equal(errs.errors[0].message, 'the <LCNTable> for "Deutschland" has no <LCNRange>, which the market DE requires')
						assert.ok(errs.errors[1].message.startsWith('the <LCNTable> for "Saarland" '), errs.errors[1].message)
					})
					test("only the table without one is reported", async () => {
						const second = TUNED.lastIndexOf(RANGE)
						const errs = await validate(TUNED.slice(0, second) + TUNED.slice(second + RANGE.length))
						assert.deepEqual(
							errs.errors.map((e) => e.code),
							["MKT013"]
						)
						assert.ok(errs.errors[0].message.includes('"Saarland"'), errs.errors[0].message)
					})
					test("not required without the market", async () => assert.deepEqual(await marketCodes(withRanges(), null), []))
				})
				test("without the market, none of them is required", async () => {
					const bare = SATIP.replace(/[ \t]*<ServiceType [^>]*\/>\r?\n?/, "").replaceAll(/<DisplayName>[^<]*<\/DisplayName>/g, "")
					assert.deepEqual(await marketCodes(bare, null), [])
				})
			})
			// the third service instance, with Icecast delivery instead of DASH (A177r8 annex K)
			const DASH = TUNED.slice(TUNED.indexOf("\t\t\t<DASHDeliveryParameters>"), TUNED.indexOf("</DASHDeliveryParameters>") + "</DASHDeliveryParameters>".length)
			const ICECAST_URL = "urn:dvb:icecast:v1:https%3A%2F%2Fstream.example.com%2Fradio.mp3"
			const withIcecast = (attributes: string, identifier = ICECAST_URL) =>
				TUNED.replace(DASH, `\t\t\t<IdentifierBasedDeliveryParameters${attributes}>${identifier}</IdentifierBasedDeliveryParameters>`)
			describe("Icecast media types (DE-6)", () => {
				const icecastCodes = async (text: string, market: string | null = "DE") => (await codes(text, market)).filter((c) => c.startsWith("MKT"))
				test("the document has a place for Icecast delivery", () => assert.ok(DASH.length > 0 && withIcecast("") != TUNED))
				test("legitimate: audio/mpeg and audio/aac", async () => {
					assert.deepEqual(await icecastCodes(withIcecast(' contentType="audio/mpeg"')), [])
					assert.deepEqual(await icecastCodes(withIcecast(' contentType="audio/aac"')), [])
				})
				test("boundary: the media type in capitals", async () => assert.deepEqual(await icecastCodes(withIcecast(' contentType="Audio/AAC"')), []))
				test("invalid: another media type", async () => {
					const errs = await validate(withIcecast(' contentType="audio/ogg"'))
					const found = errs.errors.filter((e) => e.code == "MKT005")
					assert.equal(found.length, 1)
					assert.equal(found[0].message, 'the Icecast <IdentifierBasedDeliveryParameters> has @contentType "audio/ogg", but the market DE requires "audio/mpeg" or "audio/aac"')
				})
				test("invalid: no media type", async () => {
					const errs = await validate(withIcecast(""))
					const found = errs.errors.filter((e) => e.code == "MKT005")
					assert.equal(found.length, 1)
					assert.equal(found[0].message, 'the Icecast <IdentifierBasedDeliveryParameters> has no @contentType, which the market DE requires to be "audio/mpeg" or "audio/aac"')
				})
				test("an identifier that is not Icecast is not checked", async () =>
					assert.deepEqual(await icecastCodes(withIcecast(' contentType="audio/ogg"', "urn:example:stream:1")), []))
				test("without the market, any media type", async () => assert.deepEqual(await icecastCodes(withIcecast(' contentType="audio/ogg"'), null), []))
			})
			describe("an HbbTV application for a linked application that controls the presentation (DE-8)", () => {
				// a service with the AIT checker, which the markets' services do not have
				const withAITs = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
				const AIT = "application/vnd.dvb.ait+xml"
				const aitOf = (...types: string[]) => `<?xml version="1.0" encoding="UTF-8"?>
<mhp:ServiceDiscovery xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:mhp="urn:dvb:mhp:2026">
	<mhp:ApplicationDiscovery DomainName="example.com">
		<mhp:ApplicationList>${types
			.map(
				(type, i) => `
			<mhp:Application>
				<mhp:appName Language="eng">Test application</mhp:appName>
				<mhp:applicationIdentifier><mhp:orgId>123</mhp:orgId><mhp:appId>${456 + i}</mhp:appId></mhp:applicationIdentifier>
				<mhp:applicationDescriptor>
					<mhp:type><mhp:OtherApp>${type}</mhp:OtherApp></mhp:type>
					<mhp:controlCode>AUTOSTART</mhp:controlCode>
					<mhp:visibility>VISIBLE_ALL</mhp:visibility>
					<mhp:serviceBound>false</mhp:serviceBound>
					<mhp:priority>${i + 1}</mhp:priority>
					<mhp:version>01</mhp:version>
					<mhp:mhpVersion><mhp:profile>0</mhp:profile><mhp:versionMajor>1</mhp:versionMajor><mhp:versionMinor>8</mhp:versionMinor><mhp:versionMicro>1</mhp:versionMicro></mhp:mhpVersion>
				</mhp:applicationDescriptor>
				<mhp:applicationTransport xsi:type="mhp:HTTPTransportType"><mhp:URLBase>https://www.example.com/</mhp:URLBase></mhp:applicationTransport>
				<mhp:applicationLocation>app.html</mhp:applicationLocation>
			</mhp:Application>`
			)
			.join("")}
		</mhp:ApplicationList>
	</mhp:ApplicationDiscovery>
</mhp:ServiceDiscovery>`
				const AITS: Record<string, string> = {
					"/hbbtv.aitx": aitOf("application/vnd.hbbtv.xhtml+xml"),
					"/html5-and-hbbtv.aitx": aitOf("text/html", "application/vnd.hbbtv.xhtml+xml"),
					"/html5.aitx": aitOf("text/html"),
				}
				let server: Server,
					base = ""
				before(async () => {
					configureFetchPolicy({ allowPrivateAddresses: true })
					server = createServer((req, res) => {
						const body = AITS[req.url ?? ""]
						if (!body) {
							res.statusCode = 404
							return res.end()
						}
						res.writeHead(200, { "Content-Type": AIT })
						res.end(body)
					})
					await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
					base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
				})
				after(() => {
					server.close()
					configureFetchPolicy({ allowPrivateAddresses: false })
				})
				// a linked application in the first service instance, after its DisplayName (where A177r6 puts its RelatedMaterial)
				const withApp = (path: string, contentType: string | null = AIT, type = "1.2") =>
					TUNED.replace(
						"<DisplayName>Das Erste HD</DisplayName>",
						`<DisplayName>Das Erste HD</DisplayName>\n\t\t\t<RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:LinkedApplicationCS:2019:${type}"/><tva:MediaLocator><tva:MediaUri${contentType ? ` contentType="${contentType}"` : ""}>${base}${path}</tva:MediaUri></tva:MediaLocator></RelatedMaterial>`
					)
				// the MKT codes of the service list, and of the AITs it refers to
				const appCodes = async (text: string, market: string | null = "DE", aits = true) => {
					const errs = new ErrorList()
					await withAITs.slcheck!.doValidateServiceList(text, errs, { market: market ?? undefined, aits, images: "no", report_schema_version: false })
					const own = errs.errors.map((e) => e.code)
					const nested = errs.nestedErrors.flatMap((n) => n.codesReported("errors").map(([code]) => `${code} (AIT)`))
					return { codes: [...own, ...nested].filter((c) => c.startsWith("MKT")).sort(), errs }
				}
				test("the document has a place for a linked application", () => assert.notEqual(withApp("/hbbtv.aitx"), TUNED))
				test("legitimate: an XML AIT with an HbbTV application", async () => assert.deepEqual((await appCodes(withApp("/hbbtv.aitx"))).codes, []))
				test("legitimate: an HbbTV application and another", async () => assert.deepEqual((await appCodes(withApp("/html5-and-hbbtv.aitx"))).codes, []))
				test("invalid: an XML AIT without an HbbTV application", async () => {
					const { codes, errs } = await appCodes(withApp("/html5.aitx"))
					assert.deepEqual(codes, ["MKT007 (AIT)"])
					const nested = errs.nestedErrors.find((n) => n.codesReported("errors").some(([code]) => code == "MKT007"))
					assert.ok(nested, "reported in the results of the AIT")
				})
				test("invalid: a linked application that is not an XML AIT", async () => {
					const { codes, errs } = await appCodes(withApp("/app.html", "text/html"))
					assert.deepEqual(codes, ["MKT006"])
					assert.equal(
						errs.errors.find((e) => e.code == "MKT006")!.message,
						`the linked application "urn:dvb:metadata:cs:LinkedApplicationCS:2019:1.2" is of type "text/html", but the market DE requires an XML AIT ("${AIT}")`
					)
				})
				test("invalid: a linked application without a media type", async () => assert.deepEqual((await appCodes(withApp("/hbbtv.aitx", null))).codes, ["MKT006"]))
				test("the AIT is only checked when the AITs are", async () => assert.deepEqual((await appCodes(withApp("/html5.aitx"), "DE", false)).codes, []))
				test("other linked applications are not checked", async () => {
					assert.deepEqual((await appCodes(withApp("/html5.aitx", AIT, "1.1"))).codes, [], "an application in parallel")
					assert.deepEqual((await appCodes(withApp("/app.html", "text/html", "1.1"))).codes, [])
				})
				test("without the market there are no findings", async () => {
					assert.deepEqual((await appCodes(withApp("/html5.aitx"), null)).codes, [])
					assert.deepEqual((await appCodes(withApp("/app.html", "text/html"), null)).codes, [])
				})
			})
			describe("DVB-S direct tuning (DE-15)", () => {
				test("without the market there are no findings", async () => assert.deepEqual(await codes(FULL, null), []))
				test("a DVB-S service instance without SymbolRate", async () => {
					const errs = await validate(FULL)
					assert.deepEqual(
						errs.errors.map((e) => e.code),
						["MKT004", "MKT004"]
					)
					assert.equal(errs.errors[0].message, "<DVBSDeliveryParameters> has no <SymbolRate>, which the market DE requires for direct tuning")
				})
				test("with all of OrbitalPosition, Frequency, Polarization and SymbolRate", async () => assert.deepEqual(await codes(TUNED), []))
				test("without several", async () => {
					const errs = await validate(FULL.replace(/[ \t]*<OrbitalPosition>19\.2<\/OrbitalPosition>\r?\n/, ""))
					assert.ok(
						errs.errors.some((e) => e.message.startsWith("<DVBSDeliveryParameters> has no <OrbitalPosition>, <SymbolRate>")),
						JSON.stringify(errs.errors.map((e) => e.message))
					)
				})
			})
			describe("postcodes of 5 digits (DE-18)", () => {
				const withPostcode = (element: string) => TUNED.replace("<Postcode>66265</Postcode>", element)
				const postcodeCodes = async (element: string) => (await codes(withPostcode(element))).filter((c) => c.startsWith("MKT003"))
				for (const element of [
					"<Postcode>86150</Postcode>",
					"<Postcode>00000</Postcode>",
					"<Postcode>99999</Postcode>",
					'<PostcodeRange from="86150" to="86199"/>',
					'<PostcodeRange from="86150" to="86150"/>',
					"<WildcardPostcode>86*</WildcardPostcode>",
					"<WildcardPostcode>8615*</WildcardPostcode>",
					"<WildcardPostcode>8*150</WildcardPostcode>",
					"<WildcardPostcode>*6150</WildcardPostcode>",
				])
					test(`legitimate: ${element}`, async () => assert.deepEqual(await postcodeCodes(element), []))
				for (const element of [
					"<Postcode>8615</Postcode>",
					"<Postcode>861500</Postcode>",
					"<Postcode>8615A</Postcode>",
					"<Postcode>86 150</Postcode>",
					'<PostcodeRange from="8615" to="86199"/>',
					'<PostcodeRange from="86199" to="86150"/>',
					"<WildcardPostcode>86150*</WildcardPostcode>",
					"<WildcardPostcode>8*1500</WildcardPostcode>",
				])
					test(`invalid: ${element}`, async () => assert.deepEqual(await postcodeCodes(element), ["MKT003"]))
				test("without the market, any postcode A177 allows", async () =>
					assert.deepEqual(
						(await codes(withPostcode("<Postcode>8615A</Postcode>"), null)).filter((c) => c.startsWith("MKT")),
						[]
					))
			})
			describe("service logos of 320 pixels and at most 64000 bytes (DE-2)", () => {
				// in place of the base document's logo
				const withLogo = (logo: Buffer) => TUNED.replace(LOGO, image("1001.2", logo))
				test("the document has a place for a logo", () => assert.notEqual(withLogo(testPNG(1, 1)), TUNED))
				test("320 pixels wide, of any height", async () => {
					assert.deepEqual(await codes(withLogo(testPNG(320, 180)), "DE", "yes"), [])
					assert.deepEqual(await codes(withLogo(testPNG(320, 320)), "DE", "yes"), [])
				})
				test("319 and 321 pixels wide", async () => {
					assert.deepEqual(await codes(withLogo(testPNG(319, 180)), "DE", "yes"), ["IMG020"])
					assert.deepEqual(await codes(withLogo(testPNG(321, 180)), "DE", "yes"), ["IMG020"])
				})
				test("larger than 64000 bytes", async () => {
					const large = testPNG(320, 60, true)
					assert.ok(large.length > 64000, String(large.length))
					assert.deepEqual(await codes(withLogo(large), "DE", "yes"), ["IMG021 (W)"])
				})
				test("not checked without the market", async () => assert.deepEqual(await codes(withLogo(testPNG(319, 180)), null, "yes"), []))
			})
		})

		// the market of a validation in its results (phase 4)
		describe("the market in the results", () => {
			const SL = readFileSync(join(import.meta.dirname, "test-016", "DE", "0001r6 tc-62-DE.xml"), "utf8")
			const post = (path: string, headers: Record<string, string> = {}) =>
				fetch(`${base}${path}`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", "X-images": "no", ...headers } })
			test("the JSON summary names the market", async () => {
				assert.deepEqual((await (await post("/validate_sl_json", { "X-market": "de" })).json()).market, { id: "DE", name: "Germany" })
				assert.equal((await (await post("/validate_sl_json")).json()).market, undefined, "none without a market")
			})
			test("the HTML results name the market", async () => {
				assert.ok(
					(await (await post("/validate_sl", { "X-market": "DE" })).text()).includes(`for the market <a href="/markets#DE">${flagNextToName("de", "Germany")} (DE)</a>`),
					"linked to its section of /markets"
				)
				assert.ok(!(await (await post("/validate_sl")).text()).includes("for the market"))
			})
			test("what the MKT codes mean for the market, with a link to the profile (dvb-i-tools #139)", async () => {
				const described = async (body: string, market?: string) => {
					const init = { method: "POST", body, headers: { "Content-Type": "application/xml" } },
						query = `images=no${market ? `&market=${market}` : ""}`
					const page = await (await fetch(`${base}/validate_sl?${query}`, init)).text()
					const { errs } = await (await fetch(`${base}/validate_sl_json?results=all&${query}`, init)).json()
					return { page, descriptions: (errs.errorDescriptions as { code: string }[]).filter((d) => d.code.startsWith("MKT")) }
				}
				const { MKT001, MKT010 } = findMarket("DE")!.findings
				const de = await described(SL, "DE")
				assert.deepEqual(
					de.descriptions.filter((d) => d.code == "MKT010"),
					[{ code: "MKT010", ...MKT010 }],
					"once, however many findings"
				)
				assert.ok(de.page.includes(`Reference: <a href="${MKT010.url}" target="_blank" rel="noopener noreferrer">${MKT010.clause}</a>`), "linked in the HTML results")
				// a document that is refused, before the revision of its rules is set
				const refused = await described(readFileSync(join(import.meta.dirname, "test-016", "DE", "0002r5 A177r5 is not permitted.xml"), "utf8"), "DE")
				assert.deepEqual(refused.descriptions, [{ code: "MKT001", ...MKT001 }])
				assert.deepEqual((await described(SL)).descriptions, [], "none without the market")
			})
			test("the ErrorList of a direct validation", async () => {
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(SL, errs, { market: "DE", images: "no" })
				assert.deepEqual(errs.market, { id: "DE", name: "Germany" })
				assert.deepEqual((jsonResult(errs, "all") as { errs: { market: unknown } }).errs.market, { id: "DE", name: "Germany" }, "results=all")
			})
		})

		describe("a validation for a market", () => {
			const folder = join(import.meta.dirname, "test-016", "DE")
			const SL = readFileSync(
				join(
					folder,
					readdirSync(folder)
						.filter((f) => f.endsWith(".xml"))
						.sort()[0]
				),
				"utf8"
			)
			const post = (headers: Record<string, string>) =>
				fetch(`${base}/validate_sl_json`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", "X-images": "no", ...headers } })
			test("an undefined market is answered with 400", async () => {
				for (const headers of [{ "X-market": "XX" }, { "X-variants": "XX" }] as Record<string, string>[]) {
					const response = await post(headers)
					assert.equal(response.status, 400, JSON.stringify(headers))
					const { parseErr } = await response.json()
					assert.equal(parseErr.length, 1)
					assert.ok(parseErr[0].startsWith('the market "XX" is not defined: the markets are "DE"'), parseErr[0])
				}
				const page = await fetch(`${base}/validate_sl?url=https://example.invalid/sl.xml&market=XX`)
				assert.equal(page.status, 400, "a GET, and the HTML results")
				assert.ok((await page.text()).includes("is not defined"))
			})
			test("a market that is defined, in any case, the deprecated variants, and none", async () => {
				for (const headers of [{ "X-market": "DE" }, { "X-market": "de" }, { "X-variants": "DE" }, { "X-market": "" }, {}] as Record<string, string>[])
					assert.equal((await post(headers)).status, 200, JSON.stringify(headers))
			})
			test("market wins over variants", async () => assert.equal((await post({ "X-market": "DE", "X-variants": "XX" })).status, 200))
			test("a direct validation for a market that is not defined", async () => {
				await assert.rejects(services.slcheck!.doValidateServiceList(SL, new ErrorList(), { market: "XX", images: "no" }), /the market "XX" is not defined/)
			})
			test("the /check form offers the markets", async () => {
				const page = await (await fetch(`${base}/check`)).text()
				assert.ok(page.includes('name="market" value="none" id="marketNone" checked><span>None (A177 baseline)</span>'), "none, by default")
				assert.ok(page.includes('name="market" value="DE" id="marketDE"'), "the German market")
				const body = new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: "https://example.invalid/sl.xml", images: "no", market: "XX" })
				const result = await (await fetch(`${base}/check`, { method: "POST", body })).text()
				assert.ok(result.includes("the market &quot;XX&quot; is not defined"), "a market that is not defined")
			})
		})
	})

	describe("HTML template", () => {
		test("values are escaped", () => assert.equal(String(html`<td title="${'a"b'}">${"<script>&"}</td>`), '<td title="a&quot;b">&lt;script&gt;&amp;</td>'))
		test("HTML is not escaped again", () => assert.equal(String(html`<tr>${html`<td>${"<"}</td>`}</tr>`), "<tr><td>&lt;</td></tr>"))
		test("arrays are joined, and undefined, null and false give nothing", () => {
			assert.equal(String(html`${["<a>", html`<b/>`]}|${undefined}|${null}|${false}|${0}|${true}`), "&lt;a&gt;<b/>||||0|true")
		})
		test("text() makes hyphens non-breaking", () => assert.equal(String(text("SL-005 a=b <x>")), "SL&#8209;005 a&#x3D;b &lt;x&gt;"))
		test("raw() and join()", () => assert.equal(String(joinHTML(["<", raw("<i>x</i>")], raw("<br/>"))), "&lt;<br/><i>x</i>"))
		test("a value from a request is escaped on the page", async () => {
			const services = createServices(loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true }))
			const server = createServer(createApp(loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true }), services))
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			try {
				const url = 'https://example.invalid/"><script>alert(1)</script>'
				const body = new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: url, images: "no" })
				const page = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/check`, { method: "POST", body })).text()
				assert.ok(!page.includes("<script>alert(1)"), "the URL is not written as markup")
				assert.ok(page.includes("&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;"), "the URL is shown escaped")
			} finally {
				server.close()
			}
		})
	})
	// the content security policy (dvb-i-tools #89): the pages load their stylesheet and script from the validator, and have
	// no inline scripts, styles or event handlers
	describe("Content security policy", () => {
		const POLICY = "default-src 'none';script-src 'self';style-src 'self';img-src 'self';connect-src 'self';form-action 'self';frame-ancestors 'self';base-uri 'none'"
		const options = { ...defaults, nopl: true, noslr: true, allow_traversal: true }
		const services = createServices(loadConfig(options))
		let server: Server,
			base = ""
		before(async () => {
			server = createServer(createApp(loadConfig(options), services))
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		})
		after(() => server.close())
		const [STYLESHEET, SCRIPT, THEME] = PAGE_ASSETS
		const PAGES = ["/check", "/stats", "/langs", "/validate_sl?url=https://example.invalid/sl.xml", "/validate_cg?url=https://example.invalid/cg.xml&type=Time"]
		// markup that the policy would refuse: a script or style in the page, a style attribute, an event handler, a javascript: URL
		const INLINE = [/<script(?![^>]*\ssrc=)[^>]*>/i, /<style[\s>]/i, /\sstyle=/i, /\son[a-z]+=/i, /javascript:/i]
		const page = async (path: string, init?: RequestInit) => (await fetch(base + path, init)).text()

		test("every response has the policy", async () => {
			for (const path of [...PAGES, "/validate_sl_json?url=https://example.invalid/x", "/query", "/healthz", "/no-such-page", STYLESHEET.path])
				assert.equal((await fetch(base + path)).headers.get("content-security-policy"), POLICY, path)
		})
		test("the policy does not upgrade requests to HTTPS", async () => {
			assert.ok(!(await fetch(base + "/check")).headers.get("content-security-policy")!.includes("upgrade-insecure-requests"))
		})
		test("the pages have no inline scripts, styles or event handlers", async () => {
			for (const path of PAGES) {
				const text = await page(path)
				for (const pattern of INLINE) assert.doesNotMatch(text, pattern, `${path}: ${pattern}`)
			}
		})
		test("the results of a /check validation have no inline scripts, styles or event handlers", async () => {
			const body = new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: "https://example.invalid/sl.xml", images: "no" })
			const text = await page("/check", { method: "POST", body })
			assert.ok(text.includes('id="results"'))
			for (const pattern of INLINE) assert.doesNotMatch(text, pattern, String(pattern))
		})
		test("each page loads the stylesheet and the script once", async () => {
			for (const path of PAGES) {
				const text = await page(path)
				assert.equal(text.split(`<link rel="stylesheet" href="${STYLESHEET.href}">`).length, 2, `${path}: the stylesheet`)
				assert.equal(text.split(`<script src="${SCRIPT.href}"`).length, 2, `${path}: the script`)
				assert.equal(text.split(`<script src="${THEME.href}"`).length, 2, `${path}: the theme script`)
			}
		})
		test("the /check page loads the script after the form, and the other pages from the head", async () => {
			assert.ok((await page("/check")).includes(`</form><script src="${SCRIPT.href}"></script>`))
			assert.ok((await page("/stats")).includes(`<script src="${SCRIPT.href}" defer></script></head>`))
		})
		test("the stylesheet and script are served, and can be cached", async () => {
			for (const [asset, type] of [
				[STYLESHEET, "text/css; charset=utf-8"],
				[SCRIPT, "text/javascript; charset=utf-8"],
				[THEME, "text/javascript; charset=utf-8"],
			] as const) {
				const r = await fetch(base + asset.href)
				assert.equal(r.status, 200)
				assert.equal(r.headers.get("content-type"), type)
				assert.equal(r.headers.get("cache-control"), "public, max-age=31536000, immutable")
				assert.equal(await r.text(), asset.body)
			}
		})
		test("the address of each file has a hash of its content", () => {
			assert.match(STYLESHEET.href, /^\/ui\/validator\.css\?v=[0-9a-f]{12}$/)
			assert.match(SCRIPT.href, /^\/ui\/validator\.js\?v=[0-9a-f]{12}$/)
			assert.match(THEME.href, /^\/ui\/theme\.js\?v=[0-9a-f]{12}$/)
			assert.notEqual(STYLESHEET.href.split("?v=")[1], SCRIPT.href.split("?v=")[1])
		})
		test("the script is valid JavaScript", () => assert.doesNotThrow(() => new Script(SCRIPT.body)))
		test("the theme script is valid JavaScript", () => assert.doesNotThrow(() => new Script(THEME.body)))
		// the theme the user chose (issue #275)
		describe("Theme", () => {
			// runs the theme script with the choice kept in localStorage, and gives the data-theme it sets and the theme control
			const runTheme = (kept: string | null, storage = true) => {
				const dataset: Record<string, string> = {},
					label = { hidden: true },
					listeners: Record<string, (e?: unknown) => void> = {},
					items: Record<string, string> = kept == null ? {} : { "dvbi-theme": kept }
				const select = { value: "", closest: () => label, addEventListener: (name: string, fn: () => void) => (listeners[name] = fn) }
				const localStorage = {
					getItem: (k: string) => {
						if (!storage) throw new Error("blocked")
						return items[k] ?? null
					},
					setItem: (k: string, v: string) => (items[k] = v),
					removeItem: (k: string) => delete items[k],
				}
				const context = {
					localStorage,
					document: { documentElement: { dataset }, readyState: "complete", getElementById: (id: string) => (id == "theme" ? select : null) },
					window: { addEventListener: () => {} },
				}
				new Script(THEME.body).runInNewContext(context)
				return { dataset, label, select, items, change: (value: string) => ((select.value = value), listeners.change()) }
			}
			test("the page follows the system setting until a theme is chosen", () => {
				const { dataset, label, select } = runTheme(null)
				assert.equal(dataset.theme, undefined)
				assert.equal(select.value, "system")
				assert.equal(label.hidden, false)
			})
			test("the theme kept in localStorage is set", () => {
				assert.equal(runTheme("dark").dataset.theme, "dark")
				assert.equal(runTheme("light").dataset.theme, "light")
				assert.equal(runTheme("light").select.value, "light")
			})
			test("an unknown or unreadable theme is the system setting", () => {
				assert.equal(runTheme("sepia").dataset.theme, undefined)
				assert.equal(runTheme("dark", false).dataset.theme, undefined)
			})
			test("choosing a theme sets it and keeps it, and choosing System forgets it", () => {
				const run = runTheme(null)
				run.change("dark")
				assert.equal(run.dataset.theme, "dark")
				assert.equal(run.items["dvbi-theme"], "dark")
				run.change("system")
				assert.equal(run.dataset.theme, undefined)
				assert.equal(run.items["dvbi-theme"], undefined)
			})
			test("each page loads the theme script from the head, not deferred, before the stylesheet is used", async () => {
				for (const path of PAGES) {
					const text = await page(path)
					assert.ok(text.includes(`<link rel="stylesheet" href="${STYLESHEET.href}"><script src="${THEME.href}"></script>`), path)
					assert.ok(text.indexOf(THEME.href) < text.indexOf("</head>"), path)
				}
			})
			test("the theme choice is in the masthead, and hidden until the script shows it", async () => {
				for (const path of PAGES) assert.match(await page(path), /<header class="masthead">.*<label class="theme" hidden>Theme <select id="theme">.*<\/header>/s, path)
			})
			test("the dark colours apply with the system setting and with the dark theme, but not with the light theme", () => {
				// each colour has its light and its dark value, chosen by the colour scheme: the system setting, unless a theme is chosen
				assert.match(STYLESHEET.body, /\n:root \{\n--bg: light-dark\(#f5f7f9, #0f141a\);\n/)
				assert.match(STYLESHEET.body, /\ncolor-scheme: light dark;\n\}\n/)
				assert.match(STYLESHEET.body, /\n:root\[data-theme="light"\] \{\ncolor-scheme: light;\n\}/)
				assert.match(STYLESHEET.body, /\n:root\[data-theme="dark"\] \{\ncolor-scheme: dark;\n\}/)
			})
		})
		// the compact form of a narrow screen (issue #275)
		test("the options other than the market and the kind of image can be folded away", async () => {
			const text = await page("/check")
			const more = text.indexOf('<details class="more" id="more-options" open><summary>More options</summary>')
			assert.ok(more > 0)
			assert.ok(text.indexOf('id="market-label"') < more)
			assert.ok(text.indexOf('id="imageKind-label"') < more)
			for (const id of ['id="uaRevision"', 'id="cbTraverse"', 'id="cbAITs"', 'id="images-label"', 'id="cbImageDetails"', 'id="sigchecks-label"'])
				assert.ok(text.indexOf(id) > more, id)
			assert.ok(SCRIPT.body.includes('"narrowScreen":"(max-width: 720px)"'), "the page script has the media query of a narrow screen")
			assert.match(SCRIPT.body, /matchMedia\(SETTINGS\.narrowScreen\)/)
			assert.match(STYLESHEET.body, /@media \(max-width: 720px\) \{/)
		})
		test("the stylesheet has no imports or external resources", () => assert.doesNotMatch(STYLESHEET.body, /@import|url\(/))
		test("other files are not served", async () => {
			assert.equal((await fetch(base + "/ui/other.js")).status, 404)
			assert.equal((await fetch(base + "/ui/")).status, 404)
			assert.equal((await fetch(base + "/ui/%2e%2e/package.json")).status, 404)
			assert.equal((await fetch(base + SCRIPT.path, { method: "POST" })).status, 404)
		})
		test("the traversed documents filter is hidden until the script shows it", () => {
			assert.match(SCRIPT.body, /\.filters\[hidden\]/)
			assert.match(SCRIPT.body, /closest\("\.filters button"\)/)
		})
	})
	// what a validation keeps once it has finished (dvb-i-tools #99). The results of every traversed document are kept by the
	// caller's ErrorList, so they must be released when the caller lets go of it. Before, a keep-alive connection (or the DNS
	// resolver) opened during the validation kept its scope, and through it all of its results, for as long as it lasted
	describe("Memory after a validation", () => {
		setFlagsFromString("--expose-gc")
		const gc = runInNewContext("gc") as () => void
		const collect = async () => {
			for (let i = 0; i < 3; i++) {
				await sleep(10)
				gc()
			}
		}
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, allow_traversal: true }))
		let cgServer: Server,
			slText = ""
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true })
			// a content guide source whose schedules are not found (VCG002), on a server that keeps its connections open
			cgServer = createServer((_req, res) => {
				res.statusCode = 404
				res.end()
			})
			cgServer.keepAliveTimeout = 60000
			await new Promise<void>((resolve) => cgServer.listen(0, "127.0.0.1", resolve))
			const cg = `http://127.0.0.1:${(cgServer.address() as AddressInfo).port}`
			slText = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8").replace(
				'\t<Service version="1">',
				`\t<ContentGuideSource CGSID="cgs1"><ProviderName>Example</ProviderName><ScheduleInfoEndpoint contentType="application/xml"><URI>${cg}/schedule</URI></ScheduleInfoEndpoint></ContentGuideSource>\n\t<Service version="1">`
			)
		})
		after(() => {
			cgServer.closeAllConnections()
			cgServer.close()
			configureFetchPolicy({ allowPrivateAddresses: false })
		})
		// validate with traversal, and return weak references to the results and to the first traversed document's results
		const validate = async (maxTraversal: number) => {
			const errs = ErrorList.withMarkup()
			await services.slcheck!.doValidateServiceList(slText, errs, { traverse: true, maxTraversal, images: "no" })
			const traversed = errs.nestedErrors.filter((e) => e.codesReported("errors").some(([code]) => code == "VCG002")).length
			return { results: new WeakRef(errs), nested: new WeakRef(errs.nestedErrors[0]), lists: errs.nestedErrors.length, traversed }
		}
		const openConnections = () => new Promise<number>((resolve) => cgServer.getConnections((_e, n) => resolve(n)))

		test("the results of the traversed documents are released with the results", async () => {
			const { results, nested, lists, traversed } = await validate(5)
			assert.equal(traversed, 5, "5 schedules are traversed")
			assert.ok(lists > traversed, "the skipped documents also have results")
			assert.ok((await openConnections()) > 0, "a connection made during the validation is still open")
			await collect()
			assert.equal(results.deref(), undefined, "the results are released")
			assert.equal(nested.deref(), undefined, "the results of a traversed document are released")
		})
		test("with one document traversed, over a connection opened by an earlier validation", async () => {
			const { nested, traversed } = await validate(1)
			assert.equal(traversed, 1)
			await collect()
			assert.equal(nested.deref(), undefined)
		})
		test("the results are kept while the caller has them", async () => {
			const errs = ErrorList.withMarkup()
			await services.slcheck!.doValidateServiceList(slText, errs, { traverse: true, maxTraversal: 5, images: "no" })
			const nested = new WeakRef(errs.nestedErrors[0])
			await collect()
			assert.ok(nested.deref() === errs.nestedErrors[0], "the results of a traversed document are still there")
			assert.ok(errs.timing && errs.timing.requests >= 5, "with the timing of the validation")
		})
		test("a validation started after one has finished traverses its own documents", async () => {
			const first = await validate(5)
			const second = await validate(5)
			assert.equal(second.traversed, first.traversed)
		})

		// a summary list (for a traversed document) shares one empty array for the findings it never keeps
		describe("Summary lists", () => {
			const SHARED = ["countsFatal", "countsErr", "countsWarn", "countsInfo", "fatals", "errors", "warnings", "informationals", "suppressed", "errorDescriptions"] as const
			test("share the arrays they do not use", () => {
				const a = ErrorList.summaryOnly("https://example.invalid/a", "Time", "a"),
					b = ErrorList.summaryOnly("https://example.invalid/b", "Time", "b")
				for (const field of SHARED) {
					assert.equal(a[field], b[field], field)
					assert.ok(Object.isFrozen(a[field]) && a[field].length == 0, field)
				}
			})
			test("count the codes reported, and leave the shared arrays empty", () => {
				const a = ErrorList.summaryOnly("https://example.invalid/a", "Time", "a")
				a.addError({ code: "VCG002", message: "not found" })
				a.addError({ code: "VCG002", message: "not found" })
				a.addError({ type: WARNING, code: "CG021", message: "w", key: "k", description: "d" })
				assert.deepEqual(a.codesReported("errors"), [["VCG002", 2]])
				assert.deepEqual(a.codesReported("warnings"), [["CG021", 1]])
				assert.equal(a.numErrors(), 2)
				for (const field of SHARED) assert.equal(a[field].length, 0, field)
			})
			// item 3 of dvb-i-tools #99: the debug messages, nested lists and code counts are also shared until the list has some
			const summary = (name: string) => ErrorList.summaryOnly(`https://example.invalid/${name}`, "Time", name)
			test("share their debug messages, nested lists and code counts while they have none", () => {
				const a = summary("a"),
					b = summary("b")
				assert.equal(a.debugs, b.debugs)
				assert.equal(a.nestedErrors, b.nestedErrors)
				assert.equal(a.codeCounts, b.codeCounts)
				assert.ok(Object.isFrozen(a.debugs) && Object.isFrozen(a.nestedErrors) && Object.isFrozen(a.codeCounts))
				assert.equal(a.numErrors() + a.numWarnings(), 0)
			})
			test("lists with one code, reported once, share its count", () => {
				// as every document skipped because a traversal limit was reached does
				const a = summary("a"),
					b = summary("b"),
					c = summary("c")
				for (const list of [a, b]) list.addError({ type: WARNING, code: "TRAV003", message: "limit reached", key: "traversal" })
				c.addError({ type: WARNING, code: "TRAV002", message: "depth reached", key: "traversal" })
				assert.equal(a.codeCounts, b.codeCounts)
				assert.notEqual(a.codeCounts, c.codeCounts)
				assert.deepEqual(a.codesReported("warnings"), [["TRAV003", 1]])
				assert.deepEqual(c.codesReported("warnings"), [["TRAV002", 1]])
			})
			test("a second report gives the list its own counts, and the others are not changed", () => {
				const a = summary("a"),
					b = summary("b")
				for (const list of [a, b]) list.addError({ code: "VCG002", message: "not found" })
				a.addError({ code: "VCG002", message: "not found" })
				b.addError({ type: WARNING, code: "CG021", message: "w" })
				assert.notEqual(a.codeCounts, b.codeCounts)
				assert.deepEqual(a.codesReported("errors"), [["VCG002", 2]])
				assert.deepEqual(a.codesReported("warnings"), [])
				assert.deepEqual(b.codesReported("errors"), [["VCG002", 1]])
				assert.deepEqual(b.codesReported("warnings"), [["CG021", 1]])
				assert.deepEqual(summary("c").codesReported("errors"), [])
				const d = summary("d")
				d.addError({ code: "VCG002", message: "not found" })
				assert.deepEqual(d.codesReported("errors"), [["VCG002", 1]], "the shared count of VCG002 is unchanged")
			})
			test("the first debug message or nested list gives the list its own", () => {
				const a = summary("a"),
					b = summary("b"),
					c = summary("c")
				a.addError({ type: DEBUG, code: "D1", message: "debug" })
				a.addNested(b)
				assert.equal(a.debugs.length, 1)
				assert.deepEqual(a.nestedErrors, [b])
				assert.ok(!Object.isFrozen(a.debugs) && !Object.isFrozen(a.nestedErrors))
				assert.equal(b.debugs.length + b.nestedErrors.length + c.debugs.length + c.nestedErrors.length, 0, "the other lists are not changed")
				a.addNested(c)
				assert.deepEqual(a.nestedErrors, [b, c])
			})
			test("are serialised as before", () => {
				const none = summary("none"),
					one = summary("one"),
					more = summary("more")
				one.addError({ code: "VCG002", message: "not found" })
				for (const code of ["VCG002", "VCG002"]) more.addError({ code, message: "not found" })
				more.addError({ type: INFORMATION, code: "I1", message: "i" })
				const json = (list: ErrorList) => JSON.parse(JSON.stringify(list))
				for (const field of [...SHARED, "debugs", "nestedErrors"]) assert.deepEqual(json(none)[field], [], field)
				assert.equal(JSON.stringify(json(none).codeCounts), JSON.stringify({ fatals: {}, errors: {}, warnings: {}, informationals: {}, suppressed: {} }))
				assert.equal(JSON.stringify(json(one).codeCounts), JSON.stringify({ fatals: {}, errors: { VCG002: 1 }, warnings: {}, informationals: {}, suppressed: {} }))
				assert.equal(JSON.stringify(json(more).codeCounts), JSON.stringify({ fatals: {}, errors: { VCG002: 2 }, warnings: {}, informationals: { I1: 1 }, suppressed: {} }))
			})
			test("a code named __proto__ is counted like any other", () => {
				const a = summary("a")
				for (const code of ["X", "__proto__", "__proto__"]) a.addError({ code, message: "m" })
				assert.deepEqual(Object.fromEntries(a.codesReported("errors")), { X: 1, ["__proto__"]: 2 })
				assert.equal(a.numErrors(), 3)
				assert.equal(Object.getPrototypeOf({}), Object.prototype)
				assert.equal(JSON.stringify(JSON.parse(JSON.stringify(a)).codeCounts.errors), '{"X":1,"__proto__":2}')
			})
			test("a full list has its own arrays", () => {
				const a = new ErrorList(),
					b = ErrorList.withMarkup()
				for (const field of SHARED) {
					assert.notEqual(a[field], b[field], field)
					assert.ok(!Object.isFrozen(a[field]), field)
				}
			})
			test("adding to a shared array by mistake fails", () => {
				const a = ErrorList.summaryOnly("https://example.invalid/a", "Time", "a")
				assert.throws(() => a.errors.push({ code: "X", message: "y" } as never), TypeError)
				assert.throws(() => a.nestedErrors.push(summary("n")), TypeError)
				assert.throws(() => {
					a.codeCounts!.errors.X = 1
				}, TypeError)
				assert.equal(ErrorList.summaryOnly("https://example.invalid/b", "Time", "b").errors.length, 0)
			})
		})
	})
	// the coverage of the schedule of each service (dvb-i-tools #122)
	describe("Schedule coverage", () => {
		const MIN = 60_000,
			HOUR = 60 * MIN,
			DAY = 24 * HOUR
		const DAY0 = Date.UTC(2026, 10, 10)

		describe("The state of a day", () => {
			// a coverage of 3 days from DAY0 (one day either side of DAY0 + 1 day)
			const coverage = () => new ScheduleCoverage("sid", DAY0 + DAY, 1, 1)
			const states = (c: ScheduleCoverage) => c.evaluate().days.map((d) => d.state)
			test("no events: none", () => assert.deepEqual(states(coverage()), ["none", "none", "none"]))
			test("an event that covers the whole period: full, with the minutes covered", () => {
				const c = coverage()
				c.addEvent(DAY0 - HOUR, DAY0 + 3 * DAY + HOUR)
				const result = c.evaluate()
				assert.deepEqual(
					result.days.map((d) => d.state),
					["full", "full", "full"]
				)
				assert.deepEqual(
					result.days.map((d) => d.coveredMinutes),
					[1440, 1440, 1440]
				)
				assert.deepEqual(
					result.days.map((d) => d.date),
					["2026-11-10", "2026-11-11", "2026-11-12"]
				)
				assert.deepEqual(result.counts, { full: 3, partial: 0, none: 0, indeterminate: 0 })
			})
			test("an event over midnight covers both days", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0 + DAY + 12 * HOUR)
				c.addEvent(DAY0 + DAY + 12 * HOUR, DAY0 + 3 * DAY)
				assert.deepEqual(states(c), ["full", "full", "full"])
			})
			test("overlapping events are counted once", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0 + 20 * HOUR)
				c.addEvent(DAY0 + 10 * HOUR, DAY0 + DAY)
				assert.equal(c.evaluate().days[0].state, "full")
				assert.equal(c.evaluate().days[0].coveredMinutes, 1440)
			})
			test("a gap of the tolerance (5 minutes) is not counted", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0 + 12 * HOUR)
				c.addEvent(DAY0 + 12 * HOUR + 5 * MIN, DAY0 + DAY)
				assert.equal(c.evaluate().days[0].state, "full")
				assert.equal(c.evaluate().days[0].coveredMinutes, 1435)
			})
			test("a gap just longer than the tolerance is: partial", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0 + 12 * HOUR)
				c.addEvent(DAY0 + 12 * HOUR + 5 * MIN + 1000, DAY0 + DAY)
				assert.equal(c.evaluate().days[0].state, "partial")
			})
			test("a short gap at the start or end of the day is not counted", () => {
				const c = coverage()
				c.addEvent(DAY0 + 4 * MIN, DAY0 + DAY - 4 * MIN)
				assert.equal(c.evaluate().days[0].state, "full")
			})
			test("an event with no length, or ending before it starts, is left out", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0)
				c.addEvent(DAY0 + DAY, DAY0)
				c.addEvent(NaN, DAY0)
				assert.deepEqual(states(c), ["none", "none", "none"])
			})
			test("a skipped window with no gap in the others: indeterminate", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0 + 18 * HOUR)
				c.skipped(c.window(DAY0 + 18 * HOUR, DAY0 + DAY))
				assert.equal(c.evaluate().days[0].state, "indeterminate")
			})
			test("a skipped window and a gap in another window: partial", () => {
				const c = coverage()
				c.addEvent(DAY0, DAY0 + 4 * HOUR)
				c.skipped(c.window(DAY0 + 18 * HOUR, DAY0 + DAY))
				assert.equal(c.evaluate().days[0].state, "partial")
			})
			test("all of a day's windows skipped: indeterminate", () => {
				const c = coverage()
				for (let h = 0; h < 24; h += 6) c.skipped(c.window(DAY0 + h * HOUR, DAY0 + (h + 6) * HOUR))
				assert.equal(c.evaluate().days[0].state, "indeterminate")
			})
			test("a skipped window covered by events from the others: full", () => {
				const c = coverage()
				c.addEvent(DAY0 - HOUR, DAY0 + DAY + HOUR)
				c.skipped(c.window(DAY0 + 6 * HOUR, DAY0 + 12 * HOUR))
				assert.equal(c.evaluate().days[0].state, "full")
			})
			test("the days are those either side of today", () => {
				const result = new ScheduleCoverage("sid", DAY0, 28, 28).evaluate()
				assert.equal(result.days.length, 57)
				assert.equal(result.days[28].date, "2026-11-10")
				assert.equal(result.days[28].offset, 0, "today")
				assert.equal(result.days[0].offset, -28)
				assert.equal(result.days[56].offset, 28)
				assert.equal(result.daysBefore, 28)
				assert.equal(result.daysAfter, 28)
			})
			test("different numbers of days before and after today (#139 DE-1)", () => {
				const result = new ScheduleCoverage("sid", DAY0, 2, 5).evaluate()
				assert.deepEqual(
					result.days.map((d) => d.offset),
					[-2, -1, 0, 1, 2, 3, 4, 5]
				)
				assert.equal(result.days[0].date, "2026-11-08")
				assert.equal(result.days[7].date, "2026-11-15")
				assert.deepEqual([result.daysBefore, result.daysAfter], [2, 5])
			})
			test("no days before or after: only today", () => {
				const result = new ScheduleCoverage("sid", DAY0, 0, 0).evaluate()
				assert.deepEqual(
					result.days.map((d) => [d.date, d.offset]),
					[["2026-11-10", 0]]
				)
			})
		})

		// a market for these tests, with 7 days of schedule for every revision (the German market permits only A177r6 and later)
		// SHORT has 2 days before and 5 after, and WEEK-AHEAD needs the days ahead as the German market does (SL202 an error, #139 DE-1)
		addMarkets(
			parseMarkets(
				JSON.stringify([
					{ id: "WEEK", name: "7 days", revisions: [{ from: "r0", to: "latest", parameters: { schedule: { daysBefore: 7, daysAfter: 7 } } }] },
					{ id: "SHORT", name: "2 days back, 5 ahead", revisions: [{ from: "r0", to: "latest", parameters: { schedule: { daysBefore: 2, daysAfter: 5 } } }] },
					{
						id: "WEEK-AHEAD",
						name: "7 days, needed ahead",
						revisions: [{ from: "r0", to: "latest", parameters: { schedule: { daysBefore: 7, daysAfter: 7 } }, severity: { SL202: "error" } }],
					},
					{ id: "NEAR", name: "1 day back, 2 ahead", revisions: [{ from: "r0", to: "latest", parameters: { schedule: { daysBefore: 1, daysAfter: 2 } } }] },
					{ id: "TODAY", name: "today only", revisions: [{ from: "r0", to: "latest", parameters: { schedule: { daysBefore: 0, daysAfter: 0 } } }] },
				]),
				"test-app"
			)
		)
		// a service list with one service, whose schedules come from a local server. The market WEEK asks for 7 days either
		// side of today, in 60 windows of 6 hours. The schedule has a gap on some days (see timeline())
		describe("Traversal", () => {
			const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, allow_traversal: true }))
			const today = (() => {
				const d = Temporal.Now.plainDateISO()
				return Date.UTC(d.year, d.month - 1, d.day)
			})()
			const first = today - 7 * DAY
			// the events of the service: 2 hour events from 1:00, so that they cross the 6 hour windows (the event at 23:00 is in
			// two parts, so that no event crosses midnight and a day's events are only in its own windows), except
			//   day 3: none; day 5: none from 10:00 to 14:00; day 9: every request fails (404);
			//   day 10: a gap of 5 minutes (the tolerance); day 11: a gap of 6 minutes
			const timeline = (): [number, number][] => {
				const events: [number, number][] = []
				for (let t = first - DAY + HOUR; t < first + 16 * DAY; t += 2 * HOUR) {
					const hour = ((((t - first) % DAY) + DAY) % DAY) / HOUR,
						day = Math.floor((t - first) / DAY)
					const short = day == 10 && hour == 11 ? 5 * MIN : day == 11 && hour == 11 ? 6 * MIN : 0
					if (hour == 23) events.push([t, t + HOUR], [t + HOUR, t + 2 * HOUR])
					else events.push([t, t + 2 * HOUR - short])
				}
				const dayOf = (ms: number) => Math.floor((ms - first) / DAY),
					hourOf = (ms: number) => ((((ms - first) % DAY) + DAY) % DAY) / HOUR
				return (
					events
						.filter(([s]) => dayOf(s) != 3 && !(dayOf(s) == 5 && [9, 11, 13].includes(hourOf(s))))
						// day 5: from 9:00 to 10:00, and 14:00 to 15:00, so that the gap is from 10:00 to 14:00
						.concat([
							[first + 5 * DAY + 9 * HOUR, first + 5 * DAY + 10 * HOUR],
							[first + 5 * DAY + 14 * HOUR, first + 5 * DAY + 15 * HOUR],
						])
				)
			}
			const EVENTS = timeline()
			const iso = (ms: number) => new Date(ms).toISOString().replace(".000", "")
			const schedule = (start: number, end: number, events: [number, number][]) =>
				`<?xml version="1.0" encoding="UTF-8"?><TVAMain xmlns="urn:tva:metadata:2027" xml:lang="en"><ProgramDescription><ProgramInformationTable xml:lang="en"/>` +
				`<ProgramLocationTable xml:lang="en"><Schedule serviceIDRef="tag:example.com,2026:svc" start="${iso(start)}" end="${iso(end)}">` +
				events
					.map(
						([s, e]) =>
							`<ScheduleEvent><Program crid="crid://example.com/p${s}"/><PublishedStartTime>${iso(s)}</PublishedStartTime><PublishedDuration>PT${(e - s) / 1000}S</PublishedDuration></ScheduleEvent>`
					)
					.join("") +
				`</Schedule></ProgramLocationTable></ProgramDescription></TVAMain>`
			const servers: Server[] = []
			let slText = "",
				requested: string[] = [],
				honourInclusive = true
			before(async () => {
				configureFetchPolicy({ allowPrivateAddresses: true })
				const cg = createServer((req, res) => {
					const url = new URL(req.url ?? "", "http://localhost")
					requested.push(url.search)
					const start = Number(url.searchParams.get("start")) * 1000,
						end = Number(url.searchParams.get("end")) * 1000
					if (!url.searchParams.get("start") || Math.floor((start - first) / DAY) == 9) {
						res.statusCode = 404
						return res.end()
					}
					const inclusive = honourInclusive && url.searchParams.get("inclusive") == "true"
					const events = EVENTS.filter(([s, e]) => s < end && (inclusive ? e > start : s >= start))
					res.setHeader("Content-Type", "application/xml")
					res.end(schedule(inclusive ? Math.min(start, ...events.map(([s]) => s)) : start, end, events))
				})
				servers.push(cg)
				await new Promise<void>((resolve) => cg.listen(0, "127.0.0.1", resolve))
				slText = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8").replace(
					'\t<Service version="1">',
					`\t<ContentGuideSource CGSID="cgs1"><ProviderName>Example</ProviderName><ScheduleInfoEndpoint contentType="application/xml"><URI>http://127.0.0.1:${(cg.address() as AddressInfo).port}/schedule</URI></ScheduleInfoEndpoint></ContentGuideSource>\n\t<Service version="1">`
				)
			})
			after(() => {
				servers.forEach((s) => {
					s.closeAllConnections()
					s.close()
				})
				configureFetchPolicy({ allowPrivateAddresses: false })
			})
			const validate = async (maxTraversal: number, market: string = "WEEK") => {
				const errs = ErrorList.withMarkup()
				requested = []
				await services.slcheck!.doValidateServiceList(slText, errs, { traverse: true, maxTraversal, images: "no", market })
				return errs
			}
			const day = (n: number) => new Date(first + n * DAY).toISOString().slice(0, 10)
			const stateOf = (errs: ErrorList) => errs.scheduleCoverage![0].days.map((d) => d.state)
			const EXPECTED = ["full", "full", "full", "none", "full", "partial", "full", "full", "full", "none", "full", "partial", "full", "full", "full"]

			test("the coverage of each day", async () => {
				const errs = await validate(Infinity)
				assert.equal(errs.scheduleCoverage?.length, 1)
				assert.deepEqual(stateOf(errs), EXPECTED)
				assert.deepEqual(errs.scheduleCoverage![0].counts, { full: 11, partial: 2, none: 2, indeterminate: 0 })
				assert.equal(errs.scheduleCoverage![0].days[5].coveredMinutes, 20 * 60)
				assert.equal(errs.scheduleCoverage![0].days[10].coveredMinutes, 1440 - 5)
			})
			test("a warning for the days before today, with the dates (SL201)", async () => {
				const errs = await validate(Infinity)
				const warnings = errs.warnings.filter((w) => w.code == "SL201")
				assert.equal(warnings.length, 1)
				assert.ok(
					warnings[0].message.includes("does not cover every day before today: of the 7 days from 7 days before today to yesterday, 5 fully covered, 1 partly, 1 not at all."),
					warnings[0].message
				)
				assert.ok(warnings[0].message.endsWith(`Not covered: ${day(3)}. Partly covered: ${day(5)}`), warnings[0].message)
			})
			test("a warning for today and the days after, with the dates (SL202)", async () => {
				const errs = await validate(Infinity)
				const warnings = errs.warnings.filter((w) => w.code == "SL202")
				assert.equal(warnings.length, 1)
				assert.ok(
					warnings[0].message.includes("does not cover every day from today: of the 8 days from today to 7 days after today, 6 fully covered, 1 partly, 1 not at all."),
					warnings[0].message
				)
				assert.ok(warnings[0].message.endsWith(`Not covered: ${day(9)}. Partly covered: ${day(11)}`), warnings[0].message)
				assert.equal(errs.errors.filter((e) => e.code.startsWith("SL20")).length, 0, "both are warnings in A177")
			})
			test("a market that needs the days ahead: SL202 is an error, SL201 still a warning (#139 DE-1)", async () => {
				const errs = await validate(Infinity, "WEEK-AHEAD")
				assert.deepEqual(
					errs.errors.filter((e) => e.code.startsWith("SL20")).map((e) => e.code),
					["SL202"]
				)
				assert.deepEqual(
					errs.warnings.filter((e) => e.code.startsWith("SL20")).map((e) => e.code),
					["SL201"]
				)
			})
			test("different numbers of days before and after today (#139 DE-1)", async () => {
				// 2 days before and 5 after: days 5 to 12 of the timeline
				const errs = await validate(Infinity, "SHORT")
				assert.deepEqual(stateOf(errs), EXPECTED.slice(5, 13))
				assert.deepEqual(
					errs.scheduleCoverage![0].days.map((d) => d.offset),
					[-2, -1, 0, 1, 2, 3, 4, 5]
				)
				assert.equal(requested.filter((q) => q.includes("start=")).length, 32, "4 windows for each of the 8 days")
				const message = (code: string) => errs.warnings.find((w) => w.code == code)?.message ?? ""
				assert.ok(message("SL201").includes("of the 2 days from 2 days before today to yesterday, 1 fully covered, 1 partly, 0 not at all."), message("SL201"))
				assert.ok(message("SL202").includes("of the 6 days from today to 5 days after today, 4 fully covered, 1 partly, 1 not at all."), message("SL202"))
			})
			test("only the side of today with a gap is reported", async () => {
				// 1 day before (day 6, covered) and 2 after (days 7 and 8 covered, day 9 not)
				const ahead = await validate(Infinity, "NEAR")
				assert.deepEqual(stateOf(ahead), ["full", "full", "full", "none"])
				assert.deepEqual(
					ahead.warnings.filter((w) => w.code.startsWith("SL20")).map((w) => w.code),
					["SL202"]
				)
				assert.ok(ahead.warnings.find((w) => w.code == "SL202")!.message.includes("of the 3 days from today to 2 days after today"))
				// today only (day 7, covered)
				const todayOnly = await validate(Infinity, "TODAY")
				assert.deepEqual(stateOf(todayOnly), ["full"])
				assert.equal(todayOnly.warnings.filter((w) => w.code.startsWith("SL20")).length, 0)
			})
			test("the schedules are requested with inclusive=true", async () => {
				await validate(Infinity)
				const windows = requested.filter((q) => q.includes("start="))
				assert.equal(windows.length, 60)
				assert.ok(windows.every((q) => q.endsWith("&inclusive=true")))
			})
			test("a server that ignores inclusive gives the same coverage", async () => {
				honourInclusive = false
				try {
					assert.deepEqual(stateOf(await validate(Infinity)), EXPECTED)
				} finally {
					honourInclusive = true
				}
			})
			test("days whose windows a traversal limit skipped are indeterminate", async () => {
				// the now/next request and 29 windows: days 0 to 6, and the first window of day 7
				const errs = await validate(30)
				const states = stateOf(errs)
				assert.deepEqual(states.slice(0, 7), EXPECTED.slice(0, 7))
				assert.ok(
					states.slice(7).every((s) => s == "indeterminate"),
					states.join()
				)
				assert.deepEqual(errs.scheduleCoverage![0].counts, { full: 5, partial: 1, none: 1, indeterminate: 8 })
				// the days before today were all validated, and today and the days after are all indeterminate
				assert.ok(!errs.warnings.find((w) => w.code == "SL201")!.message.includes("indeterminate"))
				assert.equal(errs.warnings.filter((w) => w.code == "SL202").length, 0)
			})
			test("indeterminate days are counted in the message", async () => {
				// the now/next request and 25 windows: days 0 to 5, and the first window of day 6
				const errs = await validate(26)
				assert.match(errs.warnings.find((w) => w.code == "SL201")!.message, /, and 1 indeterminate because a traversal limit was reached\./)
			})
			test("no warning when every day is covered or indeterminate", async () => {
				// days 0 to 2 are covered, and the rest skipped
				const errs = await validate(13)
				assert.ok(
					stateOf(errs)
						.slice(0, 3)
						.every((s) => s == "full")
				)
				assert.ok(
					stateOf(errs)
						.slice(3)
						.every((s) => s == "indeterminate")
				)
				assert.equal(errs.warnings.filter((w) => w.code.startsWith("SL20")).length, 0)
			})
			test("two services with the same service ID share one schedule, reported once", async () => {
				// a second service, whose ContentGuideServiceRef is the service ID of the first
				const service = slText.slice(slText.indexOf('\t<Service version="1">'), slText.indexOf("</Service>") + "</Service>".length)
				const second = service
					.replace("<UniqueIdentifier>tag:daserste.de,2019:DasErste</UniqueIdentifier>", "<UniqueIdentifier>tag:daserste.de,2019:DasErsteHD</UniqueIdentifier>")
					.replace("</ServiceName>", "</ServiceName>\n\t\t<ContentGuideServiceRef>tag:daserste.de,2019:DasErste</ContentGuideServiceRef>")
				assert.ok(second.includes("DasErsteHD") && second.includes("<ContentGuideServiceRef>"))
				const errs = ErrorList.withMarkup()
				requested = []
				await services.slcheck!.doValidateServiceList(slText.replace(service, `${service}\n${second}`), errs, {
					traverse: true,
					maxTraversal: Infinity,
					images: "no",
					market: "WEEK",
				})
				assert.equal(errs.scheduleCoverage?.length, 1)
				assert.deepEqual(errs.scheduleCoverage![0].services, ["tag:daserste.de,2019:DasErste", "tag:daserste.de,2019:DasErsteHD"])
				assert.deepEqual(stateOf(errs), EXPECTED)
				assert.equal(requested.filter((q) => q.includes("start=")).length, 60, "the windows are requested once")
				const warnings = errs.warnings.filter((w) => w.code.startsWith("SL20"))
				assert.deepEqual(
					warnings.map((w) => w.code),
					["SL201", "SL202"]
				)
				for (const warning of warnings) assert.ok(warning.message.includes('of services "tag:daserste.de,2019:DasErste", "tag:daserste.de,2019:DasErsteHD"'), warning.message)
			})
			test("the JSON summary and the HTML report", async () => {
				const errs = await validate(Infinity)
				const json = jsonResult(errs, "summary") as { scheduleCoverage: { service: string; counts: unknown }[] }
				assert.equal(json.scheduleCoverage.length, 1)
				assert.deepEqual(json.scheduleCoverage[0].counts, { full: 11, partial: 2, none: 2, indeterminate: 0 })
				// with a POST, the choices are in X- headers
				const headers = { "Content-Type": "application/xml", "X-traverse": "true", "X-max-traversal": "unlimited", "X-market": "WEEK", "X-images": "no" }
				const page = await (await fetch(`${await listenApp()}/validate_sl`, { method: "POST", body: slText, headers })).text()
				assert.ok(page.includes('id="coverage"'), "the section")
				assert.equal(page.split('class="cov ').length - 1, 15 + 4, "a cell for each day, and the legend")
				assert.ok(page.includes('class="cov none"') && page.includes('class="cov partial"') && page.includes('class="cov full'))
			})
			// the validator's application, to check the HTML report
			const listenApp = async () => {
				const server = createServer(createApp(loadConfig({ ...defaults, nopl: true, noslr: true, allow_traversal: true }), services))
				servers.push(server)
				await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
				return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
			}
		})
	})
})

// the image_variant query parameter (A177r8 clause 5.2.8.2.1, dvb-i-tools #153): a document given by a URL with an
// image_variant is validated with that variant, which is added to every request the validation makes for a service list,
// registry response or content guide, and the images in the responses are checked against it
describe("Image variants", () => {
	describe("the variants and the URLs", () => {
		test("the 13 variants of table 8, with the revision, shape and transparency of each", () => {
			assert.equal(IMAGE_VARIANTS.length, 13)
			assert.deepEqual(
				IMAGE_VARIANTS.filter((v) => v.since == A177Revision.r8).map((v) => v.value),
				["2x3_colour", "2x3_white", "2x3_colour_light", "2x3_colour_dark"],
				"the 2:3 variants are from A177r8"
			)
			assert.deepEqual(
				IMAGE_VARIANTS.filter((v) => v.since == A177Revision.r0).map((v) => v.value),
				["16x9_colour", "square_colour", "4x3_colour", "16x9_white", "square_white", "16x9_colour_light", "square_colour_light", "16x9_colour_dark", "square_colour_dark"],
				"the variants of the first version of A177 (table 35, and 4x3_colour of its ImageVariantCS)"
			)
			const of = (value: string) => IMAGE_VARIANTS.find((v) => v.value == value)!
			assert.deepEqual(
				[of("16x9_colour").shape, of("square_white").shape, of("4x3_colour").shape, of("2x3_colour_dark").shape],
				[
					{ width: 16, height: 9 },
					{ width: 1, height: 1 },
					{ width: 4, height: 3 },
					{ width: 2, height: 3 },
				]
			)
			assert.deepEqual(
				IMAGE_VARIANTS.filter((v) => !v.transparent).map((v) => v.value),
				["16x9_colour", "square_colour", "4x3_colour", "2x3_colour"],
				"only the colour variants are not on transparent"
			)
			for (const value of ["16x9_colour", "square_white", "4x3_colour", "16x9_colour_dark"]) assert.ok(isImageVariant(value), value)
			for (const value of ["", "16x9", "16X9_COLOUR", "4x3_white", "16x9_colour "]) assert.ok(!isImageVariant(value), JSON.stringify(value))
		})
		test("withImageVariant() adds the parameter", () => {
			assert.equal(withImageVariant("https://example.com/sl", "16x9_colour"), "https://example.com/sl?image_variant=16x9_colour")
			assert.equal(
				withImageVariant("https://example.com/s?sid=tag:a,2026:b&now_next=true", "square_white"),
				"https://example.com/s?sid=tag:a,2026:b&now_next=true&image_variant=square_white"
			)
			assert.equal(withImageVariant("https://example.com/s?", "4x3_colour"), "https://example.com/s?image_variant=4x3_colour")
			assert.equal(withImageVariant("https://example.com/s?a=1&", "4x3_colour"), "https://example.com/s?a=1&image_variant=4x3_colour")
			assert.equal(withImageVariant("https://example.com/s?a=1#top", "4x3_colour"), "https://example.com/s?a=1&image_variant=4x3_colour#top", "before a fragment")
			const url = "https://example.com/gi?groupId=crid://example.com/a%20b&regionID[]=r1"
			assert.equal(withImageVariant(url, "16x9_colour"), `${url}&image_variant=16x9_colour`, "the rest of the URL is kept as it is")
		})
		test("withImageVariant() leaves a URL without a variant, or with one, unchanged", () => {
			assert.equal(withImageVariant("https://example.com/sl", undefined), "https://example.com/sl")
			assert.equal(withImageVariant("https://example.com/sl?image_variant=square_colour", "16x9_colour"), "https://example.com/sl?image_variant=square_colour")
			assert.equal(withImageVariant("https://example.com/sl"), "https://example.com/sl", "outside a validation, there is no variant")
		})
		test("withoutImageVariant() and urlImageVariant()", () => {
			assert.equal(withoutImageVariant("https://example.com/s?a=1&image_variant=16x9_white&b=2"), "https://example.com/s?a=1&b=2")
			assert.equal(withoutImageVariant("https://example.com/s?image_variant=16x9_white"), "https://example.com/s")
			assert.equal(withoutImageVariant("https://example.com/s?a=1&image_variant=x#top"), "https://example.com/s?a=1#top")
			assert.equal(withoutImageVariant("https://example.com/s"), "https://example.com/s")
			assert.equal(urlImageVariant("https://example.com/sl?a=1&image_variant=16x9_white"), "16x9_white")
			assert.equal(urlImageVariant("https://example.com/sl?a=1"), undefined)
			assert.equal(urlImageVariant("not a URL"), undefined)
		})
		test("the image variant of a URL must be one of table 8", () => {
			assert.deepEqual(imageVariantOf(undefined), {})
			assert.deepEqual(imageVariantOf("https://example.com/sl"), {})
			assert.deepEqual(imageVariantOf("https://example.com/sl?image_variant=square_colour"), { imageVariant: "square_colour" })
			for (const value of ["16x9_grey", "16X9_COLOUR", "4x3_white", ""])
				assert.ok(
					imageVariantOf(`https://example.com/sl?image_variant=${value}`).parseErr?.[0].startsWith(
						`the image_variant "${value}" of the URL is not one of the image variants of A177`
					),
					value
				)
		})
	})

	// the service list of the SAT-IP example, with a content guide source whose endpoints are on a local server. The server
	// records each request and answers the schedules with 404 (so each request is one traversed document). With "refuse",
	// it answers a request with an image_variant with 400, and the same request without it with 200; with "refuseAll" it
	// answers both with 400
	describe("the requests of a validation", () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, nocsr: true, allow_traversal: true }))
		const requested: string[] = []
		let refuse = false,
			refuseAll = false,
			base = "",
			slText = "",
			slrText = ""
		const servers: Server[] = []
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true })
			const server = createServer((req, res) => {
				requested.push(req.url ?? "")
				const url = new URL(req.url ?? "", "http://localhost")
				if (refuseAll || (refuse && url.searchParams.has("image_variant"))) {
					res.statusCode = 400
					return res.end()
				}
				if (url.pathname == "/sl.xml" || refuse) {
					res.setHeader("Content-Type", "application/xml")
					return res.end(slText)
				}
				res.statusCode = 404
				res.end()
			})
			servers.push(server)
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
			slText = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8").replace(
				'\t<Service version="1">',
				`\t<ContentGuideSource CGSID="cgs1"><ProviderName>Example</ProviderName><ScheduleInfoEndpoint contentType="application/xml"><URI>${base}/schedule</URI></ScheduleInfoEndpoint><GroupInfoEndpoint contentType="application/xml"><URI>${base}/groups/</URI></GroupInfoEndpoint></ContentGuideSource>\n\t<Service version="1">`
			)
			const slrDir = join(import.meta.dirname, "test-005")
			slrText = readFileSync(
				join(
					slrDir,
					readdirSync(slrDir).find((f) => f.startsWith("0001") && f.endsWith(".xml"))!
				),
				"utf-8"
			)
		})
		after(() => {
			servers.forEach((s) => {
				s.closeAllConnections()
				s.close()
			})
			configureFetchPolicy({ allowPrivateAddresses: false })
		})
		const validateSL = async (options: Record<string, unknown>) => {
			const errs = new ErrorList()
			requested.length = 0
			await services.slcheck!.doValidateServiceList(slText, errs, { traverse: true, maxTraversal: Infinity, images: "no", report_schema_version: false, ...options })
			return errs
		}
		const traversed = (errs: ErrorList): ErrorList[] => errs.nestedErrors.flatMap((n) => [n, ...traversed(n)])
		const errorCodes = (errs: ErrorList) => errs.codesReported("errors").map(([code]) => code)

		test("every content guide request of a service list has the variant", async () => {
			await validateSL({ imageVariant: "16x9_colour_dark" })
			const schedules = requested.filter((u) => u.startsWith("/schedule")),
				groups = requested.filter((u) => u.startsWith("/groups/"))
			assert.equal(schedules.length, 1 + 57 * 4, "now/next and the windows of 28 days either side")
			assert.ok(schedules.some((u) => u.includes("now_next=true")))
			assert.ok(groups.some((u) => u.startsWith("/groups/categories?sid=")) && groups.includes("/groups/categories?image_variant=16x9_colour_dark"), groups.join())
			assert.deepEqual(
				[...schedules, ...groups].filter((u) => !u.endsWith("image_variant=16x9_colour_dark")),
				[]
			)
			assert.ok(
				schedules.filter((u) => u.includes("start=")).every((u) => u.includes("&inclusive=true&image_variant=")),
				"added at the end of the query"
			)
		})
		test("without a variant, no request has one", async () => {
			const errs = await validateSL({})
			assert.ok(requested.length > 200 && requested.every((u) => !u.includes("image_variant")))
			assert.equal(errs.imageVariant, undefined)
		})
		test("a valid variant refused with 400, when the request succeeds without it, is IMV001", async () => {
			refuse = true
			try {
				const errs = await validateSL({ imageVariant: "square_colour", maxTraversal: 3 })
				const nowNext = traversed(errs).find((n) => n.type == "NowNext")!
				assert.deepEqual(errorCodes(nowNext), ["IMV001"])
				assert.ok(
					requested.some((u) => u.startsWith("/schedule?") && u.endsWith("now_next=true")),
					"requested again without the variant"
				)
			} finally {
				refuse = false
			}
		})
		test("a request refused with or without the variant is VCG002, not IMV001", async () => {
			refuseAll = true
			try {
				const errs = await validateSL({ imageVariant: "square_colour", maxTraversal: 3 })
				const nowNext = traversed(errs).find((n) => n.type == "NowNext")!
				assert.deepEqual(errorCodes(nowNext), ["VCG002"], "the server refuses the request for another reason")
			} finally {
				refuseAll = false
			}
		})
		test("other failures keep their own codes", async () => {
			const errs = await validateSL({ imageVariant: "square_colour", maxTraversal: 3 })
			const nowNext = traversed(errs).find((n) => n.type == "NowNext")!
			assert.deepEqual(errorCodes(nowNext), ["VCG002"], "a 404")
		})
		test("the variant is in the results", async () => {
			const errs = await validateSL({ imageVariant: "4x3_colour", maxTraversal: 1 })
			assert.equal(errs.imageVariant, "4x3_colour")
			assert.equal((jsonResult(errs, "summary") as { imageVariant?: string }).imageVariant, "4x3_colour")
		})
		test("a variant that the revision does not define is IMV002, on the outermost document only", async () => {
			const r6 = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr6.xml"), "utf-8")
			const validate = async (text: string, imageVariant: string) => {
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(text, errs, { imageVariant, images: "no", report_schema_version: false })
				return errs.informationals.filter((e) => e.code == "IMV002")
			}
			const found = await validate(r6, "2x3_colour")
			assert.equal(found.length, 1)
			assert.equal(found[0].message, 'the image variant "2x3_colour" is not defined in A177r6 (it is from A177r8), so a server of this revision may refuse it')
			assert.deepEqual(await validate(r6, "16x9_colour"), [], "the 16:9 variants are in A177r6")
			assert.deepEqual(await validate(slText, "2x3_colour"), [], "an A177r8 list")
		})
		test("the variants of the first version of A177", async () => {
			const r0 = readFileSync(join(import.meta.dirname, "test-003", "12-Service Instances", "0104r0 deprecated SourceType.xml"), "utf-8")
			const validate = async (imageVariant: string) => {
				const errs = new ErrorList()
				await services.slcheck!.doValidateServiceList(r0, errs, { imageVariant, images: "no", report_schema_version: false })
				return errs.informationals.filter((e) => e.code == "IMV002").map((e) => e.message)
			}
			for (const variant of ["16x9_colour", "4x3_colour", "square_white", "16x9_colour_light", "square_colour_dark"]) assert.deepEqual(await validate(variant), [], variant)
			assert.deepEqual(await validate("2x3_colour"), ['the image variant "2x3_colour" is not defined in A177 (it is from A177r8), so a server of this revision may refuse it'])
		})
		test("the service lists of a registry response are requested with the variant", async () => {
			// every service list of the response is on the local server, a different one for each (the elements of the response have
			// namespace prefixes, e.g. <slr:ServiceListURI> and <dt:URI>)
			let n = 0
			const withLists = slrText.replace(
				/(<(?:\w+:)?ServiceListURI[^>]*>\s*<(?:\w+:)?URI\b[^>]*>)[^<]*(<\/(?:\w+:)?URI>)/g,
				(_m, open, close) => `${open}${base}/sl.xml?n=${++n}${close}`
			)
			assert.ok(n >= 2, "the response has service list URIs")
			const errs = new ErrorList()
			requested.length = 0
			await services.slrcheck!.doValidateServiceListRegistry(withLists, errs, { traverse: true, maxTraversal: 2, images: "no", imageVariant: "square_colour" })
			const lists = errs.nestedErrors.map((nested) => nested.source ?? "")
			assert.equal(lists.length, n, "each is traversed, or skipped at the limit")
			assert.ok(
				lists.every((url) => url.endsWith("&image_variant=square_colour")),
				lists.join()
			)
			assert.deepEqual(
				requested.filter((u) => u.startsWith("/sl.xml")),
				["/sl.xml?n=1&image_variant=square_colour", "/sl.xml?n=2&image_variant=square_colour"],
				"the two within the limit are requested"
			)
		})
	})

	// the images of a document requested with a variant: inline service logos in the SAT-IP example, with the images checked
	describe("the images of a variant", () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const SL = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8")
		const withLogo = (png: Buffer) =>
			SL.replace(
				/<ServiceType /,
				`<RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/><tva:MediaLocator><tva:MediaUri contentType="image/png">data:image/png;base64,${png.toString("base64")}</tva:MediaUri></tva:MediaLocator></RelatedMaterial><ServiceType `
			)
		const variantCodes = async (png: Buffer, imageVariant?: string) => {
			const errs = new ErrorList()
			configureFetchPolicy({ checkImages: true })
			try {
				await services.slcheck!.doValidateServiceList(withLogo(png), errs, { imageVariant, images: "yes", report_schema_version: false })
			} finally {
				configureFetchPolicy({ checkImages: false })
			}
			return [...errs.errors, ...errs.warnings]
				.map((e) => e.code)
				.filter((c) => c.startsWith("IMV") || c.startsWith("IMG"))
				.sort()
		}
		test("the document has a place for a logo", () => assert.notEqual(withLogo(testPNG(1, 1)), SL))
		test("legitimate: the shape of the variant, and transparency for one on transparent", async () => {
			assert.deepEqual(await variantCodes(testPNG(320, 180), "16x9_colour_dark"), [])
			assert.deepEqual(await variantCodes(testPNG(200, 200), "square_white"), [])
			assert.deepEqual(await variantCodes(testPNG(320, 240), "4x3_colour"), [])
			assert.deepEqual(await variantCodes(testPNG(200, 300), "2x3_colour_light"), [])
			assert.deepEqual(await variantCodes(testPNG(320, 180, false, false), "16x9_colour"), [], "a colour variant needs no transparency")
		})
		test("boundary: within 1% of the shape", async () => {
			assert.deepEqual(await variantCodes(testPNG(321, 180), "16x9_colour"), [], "0.3%")
			assert.deepEqual(await variantCodes(testPNG(199, 200), "square_colour"), [], "0.5%, narrower than the shape")
		})
		test("invalid: another shape (IMV004)", async () => {
			assert.deepEqual(await variantCodes(testPNG(320, 320), "16x9_colour"), ["IMV004"])
			assert.deepEqual(await variantCodes(testPNG(320, 180), "square_colour"), ["IMV004"])
			assert.deepEqual(await variantCodes(testPNG(330, 180), "16x9_colour"), ["IMV004"], "3%")
		})
		test("invalid: no transparency for a variant on transparent (IMV005)", async () => {
			assert.deepEqual(await variantCodes(testPNG(320, 180, false, false), "16x9_colour_dark"), ["IMV005"])
			assert.deepEqual(await variantCodes(testPNG(320, 320, false, false), "16x9_white"), ["IMV004", "IMV005"])
		})
		test("not checked without a variant", async () => assert.deepEqual(await variantCodes(testPNG(320, 320, false, false)), []))
	})

	describe("the requests of a content guide", () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true, allow_traversal: true }))
		const BSCAT = readFileSync(join(import.meta.dirname, "test-009", "0001r8 bsCat.xml"), "utf-8")
		const NEXT = "urn:fvc:metadata:cs:HowRelatedCS:2015-12:pagination:next"
		const withNext = (url: string) =>
			BSCAT.replace(
				"<Title>Category Group</Title>",
				`<Title>Category Group</Title><RelatedMaterial><HowRelated href="${NEXT}"/><MediaLocator><MediaUri contentType="application/xml">${url.replaceAll("&", "&amp;")}</MediaUri></MediaLocator></RelatedMaterial>`
			)
		const validate = async (text: string, imageVariant?: string) => {
			const errs = new ErrorList()
			await services.cgcheck!.doValidateContentGuide(text, "bsCategories", errs, {
				traverse: true,
				maxTraversal: 10,
				images: "no",
				imageVariant,
				grpInfo_ep: "https://cg.example.invalid/groups/",
			})
			return errs
		}
		const urls = (errs: ErrorList) => errs.nestedErrors.map((n) => n.source ?? "")
		test("the box set lists of the categories are requested with the variant", async () => {
			const found = urls(await validate(BSCAT, "16x9_white"))
			assert.ok(found.length >= 2, found.join())
			assert.ok(
				found.every((u) => u.startsWith("https://cg.example.invalid/groups/?groupId=") && u.endsWith("&image_variant=16x9_white")),
				found.join()
			)
			assert.ok(urls(await validate(BSCAT)).every((u) => !u.includes("image_variant")))
		})
		test("a pagination link without the variant is IMV003, and is requested with it", async () => {
			const errs = await validate(withNext("https://cg.example.invalid/groups/categories?page=2"), "16x9_white")
			assert.equal(errs.informationals.filter((e) => e.code == "IMV003").length, 1)
			assert.ok(urls(errs).includes("https://cg.example.invalid/groups/categories?page=2&image_variant=16x9_white"), urls(errs).join())
		})
		test("a pagination link with another variant is IMV003, and is followed as it is", async () => {
			const errs = await validate(withNext("https://cg.example.invalid/groups/categories?page=2&image_variant=square_colour"), "16x9_white")
			assert.ok(errs.informationals.find((e) => e.code == "IMV003")!.message.includes('has the image variant "square_colour", but the request had "16x9_white"'))
			assert.ok(urls(errs).includes("https://cg.example.invalid/groups/categories?page=2&image_variant=square_colour"))
		})
		test("a pagination link that keeps the variant, and none without a variant", async () => {
			assert.equal(
				(await validate(withNext("https://cg.example.invalid/groups/categories?page=2&image_variant=16x9_white"), "16x9_white")).informationals.filter((e) => e.code == "IMV003")
					.length,
				0
			)
			assert.equal((await validate(withNext("https://cg.example.invalid/groups/categories?page=2"))).informationals.filter((e) => e.code == "IMV003").length, 0)
		})
	})

	// the endpoints: /validate_* and /check, with a local server for the documents given by URL
	describe("the endpoints", () => {
		const config = loadConfig({ ...defaults, nocsr: true })
		const services = createServices(config)
		const requested: string[] = []
		const SL = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8")
		const servers: Server[] = []
		let docs = "",
			base = ""
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true })
			const docServer = createServer((req, res) => {
				requested.push(req.url ?? "")
				res.setHeader("Content-Type", "application/xml")
				res.end(SL)
			})
			const app = createServer(createApp(config, services))
			servers.push(docServer, app)
			await new Promise<void>((resolve) => docServer.listen(0, "127.0.0.1", resolve))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			docs = `http://127.0.0.1:${(docServer.address() as AddressInfo).port}`
			base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
		})
		after(() => {
			servers.forEach((s) => {
				s.closeAllConnections()
				s.close()
			})
			configureFetchPolicy({ allowPrivateAddresses: false })
		})
		const slURL = (query = "") => encodeURIComponent(`${docs}/sl.xml${query}`)
		const json = async (query: string) => {
			requested.length = 0
			const r = await fetch(`${base}/validate_sl_json?url=${slURL(query)}`)
			return { status: r.status, body: (await r.json()) as { imageVariant?: string; parseErr?: string[] } }
		}
		test("the variant is that of the URL of the document, which is requested as it is", async () => {
			const { status, body } = await json("?image_variant=16x9_colour_light")
			assert.equal(status, 200)
			assert.deepEqual(requested, ["/sl.xml?image_variant=16x9_colour_light"])
			assert.equal(body.imageVariant, "16x9_colour_light")
		})
		test("without image_variant in the URL, there is none", async () => {
			const { body } = await json("")
			assert.deepEqual(requested, ["/sl.xml"])
			assert.equal(body.imageVariant, undefined)
		})
		test("an image_variant that is not in table 8 is refused with 400, and the document is not retrieved", async () => {
			for (const value of ["16x9_grey", "16X9_COLOUR", ""]) {
				const { status, body } = await json(`?image_variant=${value}`)
				assert.equal(status, 400, value)
				assert.ok(body.parseErr?.[0].startsWith(`the image_variant "${value}" of the URL is not one of the image variants of A177`), JSON.stringify(body.parseErr))
				assert.deepEqual(requested, [], value)
			}
		})
		test("image_variant= and X-image-variant are not choices of the request", async () => {
			requested.length = 0
			const own = (await (await fetch(`${base}/validate_sl_json?url=${slURL()}&image_variant=16x9_colour`)).json()) as { imageVariant?: string }
			assert.equal(own.imageVariant, undefined)
			assert.deepEqual(requested, ["/sl.xml"])
			const post = await fetch(`${base}/validate_sl_json`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", "X-image-variant": "4x3_colour" } })
			assert.equal(((await post.json()) as { imageVariant?: string }).imageVariant, undefined, "a POSTed document has no URL")
		})
		test("the HTML results name the variant", async () => {
			const page = await (await fetch(`${base}/validate_sl?url=${slURL("?image_variant=16x9_colour")}`)).text()
			assert.ok(page.includes("with image variant 16x9_colour"))
		})
		test("not applied to a playlist or an XML AIT, nor refused for them", async () => {
			requested.length = 0
			assert.equal((await fetch(`${base}/validate_pl_json?url=${encodeURIComponent(`${docs}/pl.xml?image_variant=bogus`)}`)).status, 200)
			const ait = (await (await fetch(`${base}/validate_ait_json?url=${encodeURIComponent(`${docs}/a.aitx?image_variant=16x9_colour`)}`)).json()) as { imageVariant?: string }
			assert.equal(ait.imageVariant, undefined)
			assert.deepEqual(requested, ["/pl.xml?image_variant=bogus", "/a.aitx?image_variant=16x9_colour"])
		})
		test("the /check form takes the variant from the URL", async () => {
			const form = await (await fetch(`${base}/check`)).text()
			assert.ok(
				form.split('name="imageVariant"').length == 2 && /<div class="choice image-options"><label class="choice-label" for="imageVariant">/.test(form),
				"the form only asks for it for an image (#203)"
			)
			requested.length = 0
			const body = new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: `${docs}/sl.xml?image_variant=16x9_colour_dark`, images: "no" })
			const page = await (await fetch(`${base}/check`, { method: "POST", body })).text()
			assert.deepEqual(requested, ["/sl.xml?image_variant=16x9_colour_dark"])
			assert.ok(page.includes("with image variant 16x9_colour_dark"))
			requested.length = 0
			const bad = await (
				await fetch(`${base}/check`, { method: "POST", body: new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: `${docs}/sl.xml?image_variant=dark` }) })
			).text()
			assert.ok(
				bad.includes("the image_variant &quot;dark&quot; of the URL is not one of") || bad.includes("the image_variant &#34;dark&#34; of the URL is not one of"),
				"the URL is refused"
			)
			assert.deepEqual(requested, [], "and not requested")
		})
	})
})

// the image variants a market requires (dvb-i-tools #153 phase 2, #139 DE-3): a service list is also requested with each
// of them, and each service with a service logo must have one in each. The service list of the SAT-IP example, with a
// service logo, is served by a local server, which gives each variant a document of its own (see "variants")
describe("Image variants required by a market", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocsr: true, allow_traversal: true }))
	addMarkets(
		parseMarkets(
			JSON.stringify([
				{
					id: "VARIANTS",
					name: "light and dark logos",
					revisions: [{ from: "r0", to: "latest", parameters: { imageVariants: { required: ["16x9_colour_light", "16x9_colour_dark"] } } }],
				},
			]),
			"test-app"
		)
	)
	const SL = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8")
	const SERVICE = "tag:daserste.de,2019:DasErste"
	const withLogo = (url: string) =>
		SL.replace(
			/<ServiceType /,
			`<RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/><tva:MediaLocator><tva:MediaUri contentType="image/png">${url}</tva:MediaUri></tva:MediaLocator></RelatedMaterial><ServiceType `
		)
	// how the server answers the request for each variant: "logo" (a service list whose logo is /logo-<variant>.png), "none"
	// (the service list without a logo), "absent" (without the service), "refuse" (400), "text" (not a service list) or
	// "default" (the same service list as without a variant, as a server that ignores the parameter gives)
	let variants: Record<string, string> = {}
	// the logos: "good" (320x180 with an alpha channel), "square" (those of the variants RGB, 320x320), "opaque" (all RGB,
	// 320x180) or "missing" (those of the variants 404)
	let logos = "good"
	const requested: string[] = []
	const servers: Server[] = []
	let base = ""
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		const server = createServer((req, res) => {
			requested.push(req.url ?? "")
			const url = new URL(req.url ?? "", "http://localhost")
			if (url.pathname.startsWith("/logo")) {
				if (logos == "missing" && url.pathname != "/logo.png") {
					res.statusCode = 404
					return res.end()
				}
				res.setHeader("Content-Type", "image/png")
				if (logos == "opaque") return res.end(testPNG(320, 180, false, false))
				return res.end(logos == "square" && url.pathname != "/logo.png" ? testPNG(320, 320, false, false) : testPNG(320, 180))
			}
			const variant = url.searchParams.get("image_variant")
			const how = variant ? (variants[variant] ?? "logo") : "default"
			if (how == "refuse") {
				res.statusCode = 400
				return res.end()
			}
			res.setHeader("Content-Type", "application/xml")
			if (how == "text") return res.end("not a service list")
			if (how == "none") return res.end(SL)
			if (how == "absent")
				return res.end(
					withLogo(`${base}/logo-${variant}.png`).replace(`<UniqueIdentifier>${SERVICE}</UniqueIdentifier>`, "<UniqueIdentifier>tag:example.com,2026:another</UniqueIdentifier>")
				)
			res.end(withLogo(`${base}/logo${how == "default" ? "" : `-${variant}`}.png`))
		})
		servers.push(server)
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		servers.forEach((s) => {
			s.closeAllConnections()
			s.close()
		})
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	// the service list as retrieved from the server (with its logo /logo.png), validated with its URL
	const validate = async (options: { images?: "yes" | "no"; market?: string; documentUrl?: string } = {}) => {
		const errs = new ErrorList()
		requested.length = 0
		configureFetchPolicy({ checkImages: options.images == "yes" })
		try {
			await services.slcheck!.doValidateServiceList(withLogo(`${base}/logo.png`), errs, {
				market: options.market ?? "VARIANTS",
				images: options.images ?? "no",
				report_schema_version: false,
				documentUrl: options.documentUrl ?? `${base}/sl.xml`,
			})
		} finally {
			configureFetchPolicy({ checkImages: false })
		}
		return errs
	}
	const codes = (errs: ErrorList) =>
		[...errs.errors, ...errs.warnings, ...errs.informationals]
			.map((e) => e.code)
			.filter((c) => c.startsWith("MKT") || c.startsWith("IMV"))
			.sort()
	const listRequests = () => requested.filter((u) => u.startsWith("/sl.xml"))

	test("the parameter in a markets file", () => {
		const settings = (required: unknown) =>
			parseMarkets(JSON.stringify([{ id: "XX", name: "Test", revisions: [{ from: "r0", to: "r8", parameters: { imageVariants: { required } } }] }]), "test.json")[0].settings(
				A177Revision.r8
			).parameters.imageVariants
		assert.deepEqual(settings(["16x9_colour_dark"]), { required: ["16x9_colour_dark"] })
		for (const value of [[], ["16x9_grey"], ["16x9_colour_dark", "16x9_colour_dark"], "16x9_colour_dark", [3]])
			assert.throws(
				() => settings(value),
				(e: unknown) => e instanceof MarketsError && /"imageVariants.required" must be a list of image variants/.test((e as Error).message),
				JSON.stringify(value)
			)
		assert.deepEqual(MARKET_DEFAULTS.parameters.imageVariants, {}, "A177 makes no variant mandatory")
		assert.deepEqual(findMarket("DE")!.settings(A177Revision.r6).parameters.imageVariants, { required: ["16x9_colour_light", "16x9_colour_dark"] }, "DE-3")
	})
	test("legitimate: a service logo in each variant", async () => {
		variants = {}
		const errs = await validate()
		assert.deepEqual(codes(errs), [])
		assert.deepEqual(listRequests().sort(), ["/sl.xml?image_variant=16x9_colour_dark", "/sl.xml?image_variant=16x9_colour_light"])
	})
	test("invalid: no service logo in a variant (MKT014)", async () => {
		variants = { "16x9_colour_dark": "none" }
		const errs = await validate()
		assert.deepEqual(codes(errs), ["MKT014"])
		assert.equal(errs.errors[0].message, `service "${SERVICE}" has a service logo, but none in the image variant "16x9_colour_dark", which the market VARIANTS requires`)
	})
	test("invalid: the service is not in the service list of a variant (MKT014)", async () => {
		variants = { "16x9_colour_light": "absent" }
		const errs = await validate()
		assert.deepEqual(codes(errs), ["MKT014"])
		assert.ok(errs.errors[0].message.includes("(the service is not in the service list of that variant)"))
	})
	test("invalid: a variant refused, or not a service list (MKT015)", async () => {
		variants = { "16x9_colour_light": "refuse", "16x9_colour_dark": "text" }
		const errs = await validate()
		assert.deepEqual(codes(errs), ["MKT015", "MKT015"])
		assert.ok(errs.errors.some((e) => e.message.includes("was answered with 400")))
		assert.ok(errs.errors.some((e) => e.message.includes("is not a service list")))
	})
	test("with images checked, the logos of each variant are checked against it", async () => {
		variants = {}
		logos = "good"
		try {
			assert.deepEqual(codes(await validate({ images: "yes" })), [])
			assert.ok(requested.includes("/logo-16x9_colour_light.png") && requested.includes("/logo-16x9_colour_dark.png"))
			logos = "square"
			const errs = await validate({ images: "yes" })
			assert.deepEqual(codes(errs), ["IMV004", "IMV004", "IMV005", "IMV005"], "a square logo without transparency, in each variant")
			assert.ok(
				errs.warnings.some(
					(e) => e.message == `the service logo ${base}/logo-16x9_colour_dark.png of service "${SERVICE}" is 320x320, which is not 16:9 as the image variant "16x9_colour_dark" is`
				)
			)
			logos = "missing"
			const missing = await validate({ images: "yes" })
			assert.deepEqual(codes(missing), ["MKT016", "MKT016"])
		} finally {
			logos = "good"
		}
	})
	test("a server that ignores the parameter gives the default logos, which are checked against the variants", async () => {
		variants = { "16x9_colour_light": "default", "16x9_colour_dark": "default" }
		logos = "opaque"
		try {
			assert.deepEqual(codes(await validate()), [], "without images, the logos are there")
			const errs = await validate({ images: "yes" })
			assert.deepEqual(codes(errs), ["IMV005", "IMV005"], "the default logo, which has no transparency, in each variant")
			assert.equal(requested.filter((u) => u == "/logo.png").length, 1, "retrieved once in the validation")
		} finally {
			logos = "good"
		}
	})
	test("without images checked, the logos are not retrieved", async () => {
		variants = {}
		await validate()
		assert.deepEqual(
			requested.filter((u) => u.startsWith("/logo")),
			[]
		)
	})
	test("the variant that the service list was requested with is not requested again", async () => {
		variants = {}
		await validate({ documentUrl: `${base}/sl.xml?image_variant=16x9_colour_dark` })
		assert.deepEqual(listRequests(), ["/sl.xml?image_variant=16x9_colour_light"])
	})
	test("a service list without a URL is not compared (#163), and its results say so (#271), unless it has no service logo", async () => {
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(withLogo(`${base}/logo.png`), errs, { market: "VARIANTS", images: "no", report_schema_version: false })
		assert.deepEqual(codes(errs), [])
		assert.deepEqual(errs.informationals, [], "the checks not made are not a finding")
		assert.deepEqual(errs.checksNotMade, ['the service list in the image variants "16x9_colour_light", "16x9_colour_dark" that the market VARIANTS requires (MKT014-MKT016)'])
		const noLogo = new ErrorList()
		await services.slcheck!.doValidateServiceList(SL, noLogo, { market: "VARIANTS", images: "no", report_schema_version: false })
		assert.equal(noLogo.checksNotMade, undefined)
	})
	test("without the market, no variant is requested", async () => {
		const errs = await validate({ market: "" })
		assert.deepEqual(codes(errs), [])
		assert.deepEqual(listRequests(), [])
	})
	test("a service list traversed from a registry response is compared too", async () => {
		variants = { "16x9_colour_dark": "none" }
		const slrDir = join(import.meta.dirname, "test-005")
		const slr = readFileSync(
			join(
				slrDir,
				readdirSync(slrDir).find((f) => f.startsWith("0001") && f.endsWith(".xml"))!
			),
			"utf-8"
		)
		const withList = slr.replace(/(<(?:\w+:)?ServiceListURI[^>]*>\s*<(?:\w+:)?URI\b[^>]*>)[^<]*(<\/(?:\w+:)?URI>)/, `$1${base}/sl.xml$2`)
		const errs = new ErrorList()
		requested.length = 0
		await services.slrcheck!.doValidateServiceListRegistry(withList, errs, { traverse: true, maxTraversal: 1, market: "VARIANTS", images: "no" })
		const nested = errs.nestedErrors.find((n) => n.source == `${base}/sl.xml`)!
		assert.ok(nested, errs.nestedErrors.map((n) => n.source).join())
		assert.deepEqual(
			nested
				.codesReported("errors")
				.map(([code]) => code)
				.filter((c) => c.startsWith("MKT")),
			["MKT014"]
		)
		assert.ok(requested.includes("/sl.xml?image_variant=16x9_colour_light"))
	})
	test("POST and the /check form pass the URL of the service list", async () => {
		variants = { "16x9_colour_dark": "none" }
		const app = createServer(createApp(loadConfig({ ...defaults, nocsr: true }), services))
		servers.push(app)
		await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
		const appBase = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
		const json = (await (await fetch(`${appBase}/validate_sl_json?url=${encodeURIComponent(`${base}/sl.xml`)}&market=VARIANTS&images=no`)).json()) as { errors: number }
		assert.ok(json.errors >= 1, "MKT014 for the dark variant")
		assert.ok(requested.includes("/sl.xml?image_variant=16x9_colour_dark"))
		requested.length = 0
		const page = await (
			await fetch(`${appBase}/check`, {
				method: "POST",
				body: new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: `${base}/sl.xml`, market: "VARIANTS", images: "no" }),
			})
		).text()
		assert.ok(page.includes("MKT014"))
		assert.ok(requested.includes("/sl.xml?image_variant=16x9_colour_light"))
	})
})

// the "next" pages of a paginated More Episodes or Box Set response are followed until there are no more, so that every
// programme of the response is validated, and are not limited by the traversal depth (A177 clause 6.9, dvb-i-tools #156)
describe("Pagination (A177 clause 6.9)", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true, allow_traversal: true }))
	const PAGINATION = "urn:fvc:metadata:cs:HowRelatedCS:2015-12:pagination:"
	const ME = readFileSync(join(import.meta.dirname, "test-012", "0007r8 ME pagination prev+next.xml"), "utf-8")
	const BSC = readFileSync(join(import.meta.dirname, "test-011", "0001r8 bsContents.xml"), "utf-8")
	const BSCAT = readFileSync(join(import.meta.dirname, "test-009", "0001r8 bsCat.xml"), "utf-8")
	const link = (rel: string, url: string) =>
		`<RelatedMaterial><HowRelated href="${PAGINATION}${rel}"/><MediaLocator><MediaUri>${url.replaceAll("&", "&amp;")}</MediaUri></MediaLocator></RelatedMaterial>`
	const servers: Server[] = []
	let base = "",
		requested: string[] = []
	// the URL of a page, of a response of a number of pages. With the mode "loop", the last page's next page is the first. With
	// "empty", the last page has next and last links to a page after it, which has no results: a server whose last link is one
	// page too many (dvb-i-tools #156)
	type Mode = "" | "loop" | "empty"
	const pageURL = (kind: string, page: number, pages: number, mode: Mode) => `${base}/${kind}?page=${page}&of=${pages}${mode ? `&mode=${mode}` : ""}`
	// the pagination links of a page: next and last on the first, previous and next on the others, and none on the last (or
	// first and previous on the page without results)
	const links = (kind: string, page: number, pages: number, mode: Mode) => {
		const last = mode == "empty" ? pages + 1 : pages,
			url = (p: number) => pageURL(kind, p, pages, mode)
		if (page < last) return page == 1 ? link("next", url(2)) + link("last", url(last)) : link("prev", url(page - 1)) + link("next", url(page + 1))
		if (mode == "loop") return link("prev", url(page - 1)) + link("next", url(1))
		return mode == "empty" ? link("first", url(1)) + link("prev", url(page - 1)) : ""
	}
	// a page without its programmes, and their locations
	const withoutProgrammes = (text: string) =>
		text
			.replace(/<ProgramInformation [\s\S]*?<\/ProgramInformation>/g, "")
			.replace(/<OnDemandProgram [\s\S]*?<\/OnDemandProgram>/g, "")
			.replace(/<BroadcastEvent[\s\S]*?<\/BroadcastEvent>/g, "")
	// a page of More Episodes, with two programmes of its own (none on a page after the last)
	const moreEpisodes = (page: number, pages: number, mode: Mode = "") => {
		const text = ME.replaceAll("n19alrr1", `p${page}e1`)
			.replaceAll("n19alrr2", `p${page}e2`)
			.replace(
				/<BasicDescription>\s*<RelatedMaterial>\s*<HowRelated href="urn:fvc[\s\S]*?<\/BasicDescription>/,
				`<BasicDescription>${links("me", page, pages, mode)}</BasicDescription>`
			)
		return page > pages ? withoutProgrammes(text) : text
	}
	// a page of Box Set Contents, whose links are in the box set's (first) group
	const boxSetContents = (page: number, pages: number, mode: Mode = "") => {
		const text = BSC.replace("<BasicDescription/>", `<BasicDescription>${links("bsc", page, pages, mode)}</BasicDescription>`)
		return page > pages ? withoutProgrammes(text) : text
	}
	// a page of Box Set Categories, whose links are in the parent group. A page after the last has only the parent group
	const boxSetCategories = (page: number, pages: number, mode: Mode = "") => {
		const text = BSCAT.replace("<Title>Category Group</Title>", `<Title>Category Group</Title>${links("bscat", page, pages, mode)}`)
		return page > pages ? text.replace(/<GroupInformation (?:(?!<\/GroupInformation>)[\s\S])*?<MemberOf[\s\S]*?<\/GroupInformation>/g, "") : text
	}
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		const cg = createServer((req, res) => {
			const url = new URL(req.url ?? "", "http://localhost")
			requested.push(`${url.pathname}${url.search}`)
			const page = Number(url.searchParams.get("page")),
				pages = Number(url.searchParams.get("of")),
				mode = (url.searchParams.get("mode") ?? "") as Mode
			const body =
				url.pathname == "/me"
					? moreEpisodes(page, pages, mode)
					: url.pathname == "/bsc"
						? boxSetContents(page, pages, mode)
						: url.pathname == "/bscat"
							? boxSetCategories(page, pages, mode)
							: undefined
			if (!body) {
				res.statusCode = 404
				return res.end()
			}
			res.setHeader("Content-Type", "application/xml")
			res.end(body)
		})
		servers.push(cg)
		await new Promise<void>((resolve) => cg.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(cg.address() as AddressInfo).port}`
	})
	after(() => {
		for (const s of servers) s.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	const validate = async (text: string, type: string, options: Record<string, unknown> = {}) => {
		requested = []
		const errs = new ErrorList()
		await services.cgcheck!.doValidateContentGuide(text, type, errs, { traverse: true, maxTraversal: 100, images: "no", report_schema_version: false, ...options })
		return errs
	}
	// the warnings, or the errors, of every document traversed into
	const nestedWarnings = (errs: ErrorList): string[] => errs.nestedErrors.flatMap((n) => [...n.codesReported("warnings").map(([code]) => code), ...nestedWarnings(n)])
	const nestedErrors = (errs: ErrorList): string[] =>
		errs.nestedErrors.flatMap((n) => [...n.codesReported("errors").flatMap(([code, count]) => Array(count).fill(code)), ...nestedErrors(n)])
	// the URL of each traversed document with a code, and the errors of the validation itself
	const pagesWith = (errs: ErrorList, code: string): string[] =>
		errs.nestedErrors.flatMap((n) => [
			...(n.codesReported("errors").some(([c]) => c == code) ? [new URL(n.source ?? "", base).searchParams.get("page") ?? ""] : []),
			...pagesWith(n, code),
		])
	const pagesRequested = (kind: string) => requested.filter((r) => r.startsWith(`/${kind}?`)).map((r) => Number(new URL(r, base).searchParams.get("page")))
	const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

	test("legitimate: every page of More Episodes, and the programmes of each page", async () => {
		const errs = await validate(moreEpisodes(1, 3), "MoreEpisodes", { progInfo_ep: `${base}/pi` })
		assert.deepEqual(pagesRequested("me"), [2, 3])
		const programmes = requested
			.filter((r) => r.startsWith("/pi?"))
			.map((r) => new URL(r, base).searchParams.get("pid"))
			.sort()
		assert.deepEqual(
			programmes,
			["p1e1", "p1e2", "p2e1", "p2e2", "p3e1", "p3e2"].map((p) => `crid://channel7.co.uk/${p}`)
		)
		assert.deepEqual(
			nestedWarnings(errs).filter((c) => c.startsWith("TRAV")),
			[]
		)
	})
	test("legitimate: the next pages of Box Set Contents, without a group information endpoint", async () => {
		await validate(boxSetContents(1, 3), "bsContents")
		assert.deepEqual(pagesRequested("bsc"), [2, 3])
	})
	test("boundary: more pages than the traversal depth are all followed", async () => {
		const errs = await validate(boxSetContents(1, 15), "bsContents", { maxTraversalDepth: 10 })
		assert.deepEqual(pagesRequested("bsc"), range(2, 15))
		assert.deepEqual(
			nestedWarnings(errs).filter((c) => c == "TRAV002"),
			[]
		)
	})
	test("boundary: the pages are counted against the number of documents", async () => {
		const errs = await validate(boxSetContents(1, 15), "bsContents", { maxTraversal: 5 })
		assert.deepEqual(pagesRequested("bsc"), range(2, 6))
		assert.deepEqual(
			nestedWarnings(errs).filter((c) => c == "TRAV003"),
			["TRAV003"]
		)
	})
	test("boundary: a next page is at the depth of its page, but the documents it refers to are deeper", async () => {
		const errs = await validate(moreEpisodes(1, 3), "MoreEpisodes", { progInfo_ep: `${base}/pi`, maxTraversalDepth: 0 })
		assert.deepEqual(pagesRequested("me"), [2, 3])
		assert.deepEqual(
			requested.filter((r) => r.startsWith("/pi?")),
			[]
		)
		// the two programmes of the first page, and of each of the two next pages
		assert.deepEqual(
			nestedWarnings(errs).filter((c) => c == "TRAV002"),
			Array(6).fill("TRAV002")
		)
	})
	test("invalid: pages that link back to the first are each requested once", async () => {
		await validate(moreEpisodes(1, 3, "loop"), "MoreEpisodes")
		assert.deepEqual(pagesRequested("me").sort(), [1, 2, 3])
	})
	// a next page without results (VP030): the page before it was the last page, so it should not have had next and last links
	describe("a next page without results (VP030)", () => {
		test("legitimate: every next page has programmes", async () => {
			const errs = await validate(moreEpisodes(1, 3), "MoreEpisodes")
			assert.deepEqual(
				nestedErrors(errs).filter((c) => c == "VP030"),
				[]
			)
		})
		test("boundary: a first page without programmes is a response without results", async () => {
			const errs = await validate(withoutProgrammes(moreEpisodes(1, 1)), "MoreEpisodes")
			assert.equal(
				errs.codesReported("errors").find(([c]) => c == "VP030"),
				undefined
			)
			assert.deepEqual(
				nestedErrors(errs).filter((c) => c == "VP030"),
				[]
			)
		})
		test("invalid: More Episodes, whose last page links to a page without programmes", async () => {
			const errs = await validate(moreEpisodes(1, 3, "empty"), "MoreEpisodes")
			assert.deepEqual(pagesRequested("me"), [2, 3, 4])
			assert.deepEqual(pagesWith(errs, "VP030"), ["4"])
		})
		test("invalid: Box Set Contents, a single page whose next page has no programmes", async () => {
			const errs = await validate(boxSetContents(1, 1, "empty"), "bsContents")
			assert.deepEqual(pagesWith(errs, "VP030"), ["2"])
		})
		test("invalid: Box Set Categories, whose next page has no categories", async () => {
			const legitimate = await validate(boxSetCategories(1, 2), "bsCategories")
			assert.deepEqual(
				nestedErrors(legitimate).filter((c) => c == "VP030"),
				[]
			)
			const errs = await validate(boxSetCategories(1, 2, "empty"), "bsCategories")
			assert.deepEqual(pagesWith(errs, "VP030"), ["3"])
		})
	})
	test("the next pages are not followed without traversal", async () => {
		await validate(moreEpisodes(1, 3), "MoreEpisodes", { traverse: false })
		assert.deepEqual(requested, [])
	})
})

// the format of a Box Set Contents request (A177r8bis clause 6.8.4.2 and 6.8.4.3, dvb-i-tools #162): paginated (the
// default) allows a single GroupInformation; grouped allows series groups, of one of which each ProgramInformation is a
// member as well as of the Contents group
describe("Box Set Contents format", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true, allow_traversal: true }))
	// the example of A177: a Contents group and two series groups (the grouped format)
	const GROUPED = readFileSync(join(import.meta.dirname, "test-011", "0001r8 bsContents.xml"), "utf-8")
	const SERIES_GROUP = /\s*<GroupInformation groupId="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_\d"[\s\S]*?<\/GroupInformation>/g
	const SERIES_MEMBER = /\s*<MemberOf xsi:type="MemberOfType" index="\d+"\s*crid="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_\d"\/>/g
	const CONTENTS_MEMBER = /\s*<MemberOf xsi:type="MemberOfType" index="\d+"\s*crid="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee"\/>/
	// the same Box Set as a paginated response: the Contents group only
	const PAGINATED = GROUPED.replace(SERIES_GROUP, "").replace(SERIES_MEMBER, "")
	const validate = async (text: string, documentUrl?: string) => {
		const errs = new ErrorList()
		await services.cgcheck!.doValidateContentGuide(text, "bsContents", errs, { images: "no", report_schema_version: false, documentUrl })
		return errs
	}
	const formatCodes = async (text: string, documentUrl?: string) =>
		[...(await validate(text, documentUrl)).errors]
			.map((e) => e.code)
			.filter((c) => /^GIC11[3678]$/.test(c))
			.sort()
	const URL = "https://cg.example.com/groups/contents?groupId=crid://mdata.co.uk/collections/boxsets/stewart_lee"

	describe("the format of a URL", () => {
		test("boxSetFormat(): the default, paginated, grouped, and others", () => {
			assert.equal(boxSetFormat(URL), "paginated", "the default")
			assert.equal(boxSetFormat(`${URL}&format=paginated`), "paginated")
			assert.equal(boxSetFormat(`${URL}&format=grouped`), "grouped")
			for (const value of ["bogus", "Grouped", ""]) assert.equal(boxSetFormat(`${URL}&format=${value}`), undefined, value)
		})
		test("withBoxSetFormat() adds the default when there is no format", () => {
			assert.equal(withBoxSetFormat(URL), `${URL}&format=paginated`)
			assert.equal(withBoxSetFormat("https://cg.example.com/groups/contents"), "https://cg.example.com/groups/contents?format=paginated")
			assert.equal(withBoxSetFormat(`${URL}&format=grouped`), `${URL}&format=grouped`)
			assert.equal(withBoxSetFormat(`${URL}#top`), `${URL}&format=paginated#top`)
		})
		test("boxSetRequest() refuses a format that is not paginated or grouped", () => {
			assert.deepEqual(boxSetRequest(URL), { url: `${URL}&format=paginated` })
			assert.deepEqual(boxSetRequest(`${URL}&format=grouped`), { url: `${URL}&format=grouped` })
			assert.deepEqual(boxSetRequest(`${URL}&format=bogus`).parseErr, ['the format "bogus" of the URL is not "paginated" or "grouped" (A177 clause 6.8.4.2)'])
		})
	})

	describe("the rules of the response", () => {
		test("the test documents", () => {
			assert.equal(GROUPED.match(/<GroupInformation /g)?.length, 3)
			assert.equal(PAGINATED.match(/<GroupInformation /g)?.length, 1)
			assert.equal(PAGINATED.match(/series_/g), null)
		})
		test("legitimate: a grouped response for format=grouped, or without a URL", async () => {
			assert.deepEqual(await formatCodes(GROUPED, `${URL}&format=grouped`), [])
			assert.deepEqual(await formatCodes(GROUPED), [], "the format is not known")
		})
		test("legitimate: a single group for any format", async () => {
			for (const url of [`${URL}&format=paginated`, URL, `${URL}&format=grouped`, undefined]) assert.deepEqual(await formatCodes(PAGINATED, url), [], String(url))
		})
		test("invalid: series groups in a paginated response (GIC113)", async () => {
			const errs = await validate(GROUPED, `${URL}&format=paginated`)
			const found = errs.errors.filter((e) => e.code == "GIC113")
			assert.equal(found.length, 2, "for each group after the first")
			assert.equal(
				found[0].message,
				"only a single <GroupInformation> is permitted in a paginated Box Set Contents response (the request has format=paginated, or no format), but 3 are given"
			)
			assert.deepEqual(await formatCodes(GROUPED, URL), ["GIC113", "GIC113"], "no format is the default")
		})
		test("invalid: a ProgramInformation that is not a member of the Contents group (GIC116)", async () => {
			for (const [text, url] of [
				[GROUPED, `${URL}&format=grouped`],
				[PAGINATED, URL],
				[GROUPED, undefined],
			] as [string, string | undefined][]) {
				const codes = await formatCodes(text.replace(CONTENTS_MEMBER, ""), url)
				assert.deepEqual(codes, ["GIC116"], String(url))
			}
			const errs = await validate(PAGINATED.replace(CONTENTS_MEMBER, ""), URL)
			assert.equal(
				errs.errors.find((e) => e.code == "GIC116")!.message,
				'<ProgramInformation> "crid://mybroadcaster.co.uk/mdata/episode/b00jd8gp" is not a member of the Contents group "crid://mdata.co.uk/collections/boxsets/stewart_lee"'
			)
		})
		test("invalid: a ProgramInformation of a grouped response in no series group (GIC117)", async () => {
			const noSeries = GROUPED.replace(/\s*<MemberOf xsi:type="MemberOfType" index="1"\s*crid="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_1"\/>/, "")
			assert.notEqual(noSeries, GROUPED)
			assert.deepEqual(await formatCodes(noSeries, `${URL}&format=grouped`), ["GIC117"])
			assert.deepEqual(await formatCodes(noSeries), ["GIC117"], "series groups are only allowed when grouped, so without a URL too")
		})
		test("invalid: a ProgramInformation in two series groups (GIC118)", async () => {
			const twoSeries = GROUPED.replace(
				'crid="crid://mdata.co.uk/collections/boxsets/stewart_lee/series_1"/>',
				'crid="crid://mdata.co.uk/collections/boxsets/stewart_lee/series_1"/><MemberOf xsi:type="MemberOfType" index="9" crid="crid://mdata.co.uk/collections/boxsets/stewart_lee/series_2"/>'
			)
			assert.deepEqual(await formatCodes(twoSeries, `${URL}&format=grouped`), ["GIC118"])
		})
		test("the series membership is not checked for a paginated response, where GIC113 reports the groups", async () => {
			const noSeries = GROUPED.replace(SERIES_MEMBER, "")
			assert.deepEqual(await formatCodes(noSeries, URL), ["GIC113", "GIC113"])
		})
		test("an unknown format in the URL of a traversed document is not checked", async () => assert.deepEqual(await formatCodes(GROUPED, `${URL}&format=bogus`), []))
	})

	// the box set lists of a Box Set Lists response are traversed into with format=paginated, and the documents given by URL to
	// /validate_cg and /check are requested with it. The local server records each request, and answers a Box Set Contents
	// request with the grouped example
	describe("the requests", () => {
		const requested: string[] = []
		const servers: Server[] = []
		let base = "",
			app = ""
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true })
			const server = createServer((req, res) => {
				requested.push(req.url ?? "")
				res.setHeader("Content-Type", "application/xml")
				res.end(GROUPED)
			})
			const appServer = createServer(createApp(loadConfig({ ...defaults, nocsr: true }), services))
			servers.push(server, appServer)
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve))
			base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
			app = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`
		})
		after(() => {
			servers.forEach((s) => {
				s.closeAllConnections()
				s.close()
			})
			configureFetchPolicy({ allowPrivateAddresses: false })
		})
		test("the traversal asks for the default format, and checks the response with it", async () => {
			const lists = readFileSync(join(import.meta.dirname, "test-010", "0001r8 bsList.xml"), "utf-8")
			const errs = new ErrorList()
			requested.length = 0
			await services.cgcheck!.doValidateContentGuide(lists, "bsLists", errs, { traverse: true, maxTraversal: 1, images: "no", grpInfo_ep: `${base}/groups/` })
			const nested = errs.nestedErrors.find((n) => n.type == "bsContents")!
			assert.ok(nested, errs.nestedErrors.map((n) => `${n.type} ${n.source}`).join())
			assert.ok(nested.source?.endsWith("&format=paginated"), String(nested.source))
			assert.ok(
				requested.some((u) => u.startsWith("/groups/contents?groupId=") && u.endsWith("&format=paginated")),
				requested.join()
			)
			assert.deepEqual(
				nested
					.codesReported("errors")
					.map(([code]) => code)
					.filter((c) => c == "GIC113"),
				["GIC113"],
				"the grouped response to a paginated request"
			)
		})
		const cgJson = async (url: string, type = "bsContents") => {
			requested.length = 0
			const r = await fetch(`${app}/validate_cg_json?type=${type}&url=${encodeURIComponent(url)}`)
			return { status: r.status, body: (await r.json()) as { parseErr?: string[] } }
		}
		test("/validate_cg requests a Box Set Contents URL with the default format, and keeps a format given", async () => {
			assert.equal((await cgJson(`${base}/contents?groupId=g1`)).status, 200)
			assert.deepEqual(requested, ["/contents?groupId=g1&format=paginated"])
			await cgJson(`${base}/contents?groupId=g1&format=grouped`)
			assert.deepEqual(requested, ["/contents?groupId=g1&format=grouped"])
		})
		test("/validate_cg refuses a format that is not paginated or grouped with 400, without a request", async () => {
			const { status, body } = await cgJson(`${base}/contents?groupId=g1&format=bogus`)
			assert.equal(status, 400)
			assert.deepEqual(body.parseErr, ['the format "bogus" of the URL is not "paginated" or "grouped" (A177 clause 6.8.4.2)'])
			assert.deepEqual(requested, [])
		})
		test("the format is only for Box Set Contents requests", async () => {
			await cgJson(`${base}/schedule?sid=s1&format=bogus`, "Time")
			assert.deepEqual(requested, ["/schedule?sid=s1&format=bogus"])
		})
		test("the /check form does the same", async () => {
			const check = (XMLurl: string) =>
				fetch(`${app}/check`, { method: "POST", body: new URLSearchParams({ testtype: "cg", requestType: "bsContents", doclocation: "url", XMLurl, images: "no" }) }).then((r) =>
					r.text()
				)
			requested.length = 0
			const page = await check(`${base}/contents?groupId=g1`)
			assert.deepEqual(requested, ["/contents?groupId=g1&format=paginated"])
			assert.ok(page.includes("GIC113"), "the grouped example in response to the default")
			requested.length = 0
			const bad = await check(`${base}/contents?groupId=g1&format=bogus`)
			assert.ok(bad.includes("is not &quot;paginated&quot; or &quot;grouped&quot;") || bad.includes("is not &#34;paginated&#34; or &#34;grouped&#34;"))
			assert.deepEqual(requested, [])
		})
	})
})

// the number of results of a page of a paginated response (A177r8 clause 6.9): "The DVB-I client shall be capable of
// handling page sizes containing up to a maximum of 30 results" (VP031), unless the request asked for more with page_size
describe("Page size", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
	const read = (dir: string, file: string) => readFileSync(join(import.meta.dirname, dir, file), "utf-8")
	// the grouped example of Box Set Contents without its series groups: a single group, with 4 programmes
	const BSCONTENTS = read("test-011", "0001r8 bsContents.xml")
		.replace(/\s*<GroupInformation groupId="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_\d"[\s\S]*?<\/GroupInformation>/g, "")
		.replace(/\s*<MemberOf xsi:type="MemberOfType" index="\d+"\s*crid="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_\d"\/>/g, "")
	const PROGRAMME = /<ProgramInformation programId="[^"]*">[\s\S]*?<\/ProgramInformation>/g
	// a group that is a member of the parent group (a box set of Box Set Lists, a category of Box Set Categories)
	const MEMBER_GROUP = /<GroupInformation\b(?:(?!<\/GroupInformation>)[\s\S])*?<MemberOf[\s\S]*?<\/GroupInformation>/g
	// a page with a number of results: the first result is copied, each copy with its own identifier and MemberOf index
	const page = (text: string, entry: RegExp, results: number) => {
		const entries = [...text.matchAll(entry)]
		assert.ok(entries.length > 0 && entries.length <= results, `${entries.length} results`)
		const copies = Array.from({ length: results - entries.length }, (_, i) =>
			entries[0][0].replace(/(programId|groupId)="([^"]*)"/, `$1="$2-copy${i + 1}"`).replace(/index="\d+"/g, `index="${100 + i}"`)
		)
		const last = entries.at(-1)!
		const end = last.index! + last[0].length
		return text.slice(0, end) + copies.map((c) => `\n\t\t\t${c}`).join("") + text.slice(end)
	}
	const pageCodes = async (text: string, requestType: string, documentUrl?: string) => {
		const errs = new ErrorList()
		await services.cgcheck!.doValidateContentGuide(text, requestType, errs, { images: "no", report_schema_version: false, documentUrl })
		return errs.errors.filter((e) => e.code == "VP031")
	}
	const CONTENTS_URL = "https://cg.example.com/groups/contents?groupId=crid://mdata.co.uk/collections/boxsets/stewart_lee"

	test("the pages of the tests have the results they are made with", () => {
		assert.equal([...page(BSCONTENTS, PROGRAMME, 31).matchAll(PROGRAMME)].length, 31)
		assert.equal([...page(read("test-010", "0001r8 bsList.xml"), MEMBER_GROUP, 31).matchAll(MEMBER_GROUP)].length, 31)
	})
	for (const [requestType, dir, file, entry, kind] of [
		["bsContents", "test-011", undefined, PROGRAMME, "programmes"],
		["MoreEpisodes", "test-012", "0001r8 ME.xml", PROGRAMME, "programmes"],
		["bsLists", "test-010", "0001r8 bsList.xml", MEMBER_GROUP, "box sets"],
		["bsCategories", "test-009", "0001r8 bsCat.xml", MEMBER_GROUP, "categories"],
	] as [string, string, string | undefined, RegExp, string][]) {
		const text = file ? read(dir, file) : BSCONTENTS
		describe(requestType, () => {
			test("legitimate: 30 results (the boundary)", async () => assert.deepEqual(await pageCodes(page(text, entry, 30), requestType), []))
			test("invalid: 31 results (VP031)", async () => {
				const found = await pageCodes(page(text, entry, 31), requestType)
				assert.equal(found.length, 1)
				assert.equal(found[0].message, `this page has 31 ${kind}, more than the 30 results of a page that a DVB-I client is required to handle`)
			})
		})
	}
	describe("page_size in the request", () => {
		const url = (query: string) => `${CONTENTS_URL}&format=paginated${query}`
		test("page_size=all allows any number of results", async () => assert.deepEqual(await pageCodes(page(BSCONTENTS, PROGRAMME, 40), "bsContents", url("&page_size=all")), []))
		test("page_size above 30 allows that many results", async () => {
			assert.deepEqual(await pageCodes(page(BSCONTENTS, PROGRAMME, 40), "bsContents", url("&page_size=40")), [])
			assert.equal((await pageCodes(page(BSCONTENTS, PROGRAMME, 41), "bsContents", url("&page_size=40"))).length, 1, "but not more")
		})
		test("page_size below 30 does not lower the limit", async () => {
			assert.deepEqual(await pageCodes(page(BSCONTENTS, PROGRAMME, 30), "bsContents", url("&page_size=10")), [])
			const found = await pageCodes(page(BSCONTENTS, PROGRAMME, 31), "bsContents", url("&page_size=10"))
			assert.ok(found[0].message.endsWith("(the request has page_size=10)"), found[0].message)
		})
		test("an invalid page_size is the default", async () => assert.equal((await pageCodes(page(BSCONTENTS, PROGRAMME, 31), "bsContents", url("&page_size=lots"))).length, 1))
		test("without page_size, the limit is 30", async () => assert.equal((await pageCodes(page(BSCONTENTS, PROGRAMME, 31), "bsContents", url(""))).length, 1))
	})
	describe("a grouped Box Set Contents response is not paginated", () => {
		const GROUPED = read("test-011", "0001r8 bsContents.xml")
		test("format=grouped", async () => assert.deepEqual(await pageCodes(page(GROUPED, PROGRAMME, 31), "bsContents", `${CONTENTS_URL}&format=grouped`), []))
		test("series groups when the format is not known", async () => assert.deepEqual(await pageCodes(page(GROUPED, PROGRAMME, 31), "bsContents"), []))
		test("but a paginated request is checked", async () => assert.equal((await pageCodes(page(GROUPED, PROGRAMME, 31), "bsContents", CONTENTS_URL)).length, 1))
	})
	test("other request types are not checked", async () => {
		const schedule = read(
			"test-014",
			readdirSync(join(import.meta.dirname, "test-014")).find((f) => f.startsWith("0001r8") && f.endsWith(".xml"))!
		)
		assert.deepEqual(await pageCodes(page(schedule, PROGRAMME, 31), "Time"), [])
	})
})

// a POST to a /validate_* endpoint takes the same query string as a GET (dvb-i-tools #163): the choices, and url=, which is
// the URL the document in the body was requested with: context only, never retrieved. The X- headers are deprecated aliases
describe("POST requests", () => {
	const config = loadConfig({ ...defaults, nocsr: true })
	const services = createServices(config)
	const SL = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"), "utf-8")
	// the grouped example of Box Set Contents (a Contents group and two series groups)
	const GROUPED = readFileSync(join(import.meta.dirname, "test-011", "0001r8 bsContents.xml"), "utf-8")
	const requested: string[] = []
	const servers: Server[] = []
	let app = "",
		docs = ""
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		// a server for the URLs given as url=, which a POST never retrieves
		const docServer = createServer((req, res) => {
			requested.push(req.url ?? "")
			res.setHeader("Content-Type", "application/xml")
			res.end(SL)
		})
		const appServer = createServer(createApp(config, services))
		servers.push(docServer, appServer)
		await new Promise<void>((resolve) => docServer.listen(0, "127.0.0.1", resolve))
		await new Promise<void>((resolve) => appServer.listen(0, "127.0.0.1", resolve))
		docs = `http://127.0.0.1:${(docServer.address() as AddressInfo).port}`
		app = `http://127.0.0.1:${(appServer.address() as AddressInfo).port}`
	})
	after(() => {
		servers.forEach((s) => {
			s.closeAllConnections()
			s.close()
		})
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	type Result = {
		errors: number
		informationals: number
		market?: { id: string }
		imageVariant?: string
		parseErr?: string[]
		checksNotMade?: string[]
		document?: { codes: Record<string, Record<string, number>> }
	}
	const post = async (path: string, body: string, headers: Record<string, string> = {}) => {
		requested.length = 0
		const r = await fetch(`${app}${path}`, { method: "POST", body, headers: { "Content-Type": "application/xml", ...headers } })
		return { status: r.status, body: (await r.json()) as Result }
	}
	// the codes of the document, with results=tree
	const codesOf = (result: Result) => Object.values(result.document?.codes ?? {}).flatMap((byCode) => Object.keys(byCode))
	// the German market permits A177r6 and later
	const SL6 = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr6.xml"), "utf-8")

	describe("the choices in the query", () => {
		test("market= in the query of a POST", async () => {
			const { status, body } = await post("/validate_sl_json?market=DE", SL6)
			assert.equal(status, 200)
			assert.equal(body.market?.id, "DE")
		})
		test("X-market is still accepted, as a deprecated alias", async () => assert.equal((await post("/validate_sl_json", SL6, { "X-market": "DE" })).body.market?.id, "DE"))
		test("the query wins over the header", async () => {
			const { status, body } = await post("/validate_sl_json?market=DE", SL6, { "X-market": "NO-SUCH-MARKET" })
			assert.equal(status, 200, "the header is not used")
			assert.equal(body.market?.id, "DE")
		})
		test("an undefined market in the query is refused", async () => assert.equal((await post("/validate_sl_json?market=NO-SUCH-MARKET", SL)).status, 400))
		test("traverse= in the query of a POST (traversal is not allowed on this server: TRAV004)", async () => {
			assert.ok(codesOf((await post("/validate_sl_json?traverse=true&results=tree", SL)).body).includes("TRAV004"))
		})
		test("a header is not read for a GET", async () => {
			requested.length = 0
			const r = await fetch(`${app}/validate_sl_json?url=${encodeURIComponent(`${docs}/sl.xml`)}`, { headers: { "X-market": "DE" } })
			assert.equal(((await r.json()) as Result).market, undefined)
		})
	})

	describe("url= of a POST is the URL the document was requested with", () => {
		test("it is not retrieved", async () => {
			const { status } = await post(`/validate_sl_json?url=${encodeURIComponent(`${docs}/sl.xml`)}`, SL)
			assert.equal(status, 200)
			assert.deepEqual(requested, [], "the document is the body")
		})
		test("its image_variant is the variant of the validation", async () => {
			const { body } = await post(`/validate_sl_json?url=${encodeURIComponent(`${docs}/sl.xml?image_variant=16x9_colour_dark`)}`, SL)
			assert.equal(body.imageVariant, "16x9_colour_dark")
			assert.deepEqual(requested, [])
		})
		test("an image_variant that is not in table 8 is refused", async () => {
			const { status, body } = await post(`/validate_sl_json?url=${encodeURIComponent(`${docs}/sl.xml?image_variant=16x9_grey`)}`, SL)
			assert.equal(status, 400)
			assert.ok(body.parseErr?.[0].startsWith('the image_variant "16x9_grey" of the URL is not one of'))
		})
		test("a url= that is not an http(s) URL is refused", async () => {
			const { status, body } = await post("/validate_sl_json?url=servicelist.xml", SL)
			assert.equal(status, 400)
			assert.deepEqual(body.parseErr, ['the url "servicelist.xml" of a POST must be the http(s) URL the document was requested with'])
		})
		test("without url=, there is no variant", async () => assert.equal((await post("/validate_sl_json", SL, { "X-image-variant": "16x9_colour" })).body.imageVariant, undefined))
		describe("the format of a Box Set Contents request (#162)", () => {
			const contents = (url?: string) => post(`/validate_cg_json?type=bsContents&results=tree${url ? `&url=${encodeURIComponent(url)}` : ""}`, GROUPED)
			test("no format is the default, paginated: the grouped example gives GIC113", async () =>
				assert.ok(codesOf((await contents(`${docs}/contents?groupId=g1`)).body).includes("GIC113")))
			test("format=grouped", async () => assert.ok(!codesOf((await contents(`${docs}/contents?groupId=g1&format=grouped`)).body).includes("GIC113")))
			test("without url=, the format is not known", async () => assert.ok(!codesOf((await contents()).body).includes("GIC113")))
			test("an invalid format is refused", async () => assert.equal((await contents(`${docs}/contents?groupId=g1&format=bogus`)).status, 400))
			test("nothing is retrieved", async () => {
				await contents(`${docs}/contents?groupId=g1`)
				assert.deepEqual(requested, [])
			})
		})
		// the checks that depend on the request and were not made are part of the results, not a finding (#271)
		describe("the checks not made without url= (#271)", () => {
			const contents = (url?: string) => post(`/validate_cg_json?type=bsContents&results=tree${url ? `&url=${encodeURIComponent(url)}` : ""}`, GROUPED)
			test("without url=: checksNotMade, and no REQ001", async () => {
				const { body } = await contents()
				assert.deepEqual(body.checksNotMade, [
					"the format of the Box Set Contents request, of which a paginated response has only one <GroupInformation> (GIC113)",
					"the box set and the type of the request (REQ007, REQ009)",
				])
				assert.ok(!codesOf(body).includes("REQ001"))
			})
			test("with url=: no checksNotMade", async () => assert.equal((await contents(`${docs}/contents?groupId=g1&format=grouped`)).body.checksNotMade, undefined))
			test("the HTML results show them, above the counts", async () => {
				const page = await (await fetch(`${app}/validate_cg?type=bsContents`, { method: "POST", body: GROUPED, headers: { "Content-Type": "application/xml" } })).text()
				const note = page.indexOf('<div class="not-made" role="note">')
				assert.ok(note > 0 && note < page.indexOf('<div class="badges">'), "the note is before the badges")
				assert.ok(page.includes("<li>the box set and the type of the request (REQ007, REQ009)</li>"))
				assert.ok(!page.includes(">REQ001<"))
			})
		})
		test("the page_size of a content guide request (#165)", async () => {
			// a page of 31 programmes, from the Box Set Contents test documents
			const page = readFileSync(join(import.meta.dirname, "test-011", "0048r8 bsContents page of 31 programmes.xml"), "utf-8")
			const vp031 = async (query: string) => codesOf((await post(`/validate_cg_json?type=bsContents&results=tree${query}`, page)).body).includes("VP031")
			assert.ok(await vp031(""), "without url=, the limit is 30")
			assert.ok(!(await vp031(`&url=${encodeURIComponent(`${docs}/contents?groupId=g1&page_size=all`)}`)), "page_size=all")
		})
	})

	describe("an uploaded file on the /check form", () => {
		const upload = async (fields: Record<string, string>) => {
			const form = new FormData()
			form.append("testtype", "sl")
			form.append("doclocation", "file")
			form.append("images", "no")
			for (const [name, value] of Object.entries(fields)) form.append(name, value)
			form.append("XMLfile", new Blob([SL], { type: "application/xml" }), "servicelist.xml")
			requested.length = 0
			return (await fetch(`${app}/check`, { method: "POST", body: form })).text()
		}
		test("the form has the field, with the file", async () => {
			const page = await (await fetch(`${app}/check`)).text()
			assert.ok(page.includes('<input type="url" id="requestedFrom" name="requestedFrom"'))
		})
		test("the URL it was requested from gives the variant, and is not retrieved", async () => {
			const page = await upload({ requestedFrom: `${docs}/sl.xml?image_variant=square_colour` })
			assert.ok(page.includes("with image variant square_colour"))
			assert.deepEqual(requested, [])
			assert.ok(page.includes(`value="${docs}/sl.xml?image_variant=square_colour"`), "the form keeps it")
		})
		test("without it, there is no variant", async () => assert.ok(!(await upload({})).includes("with image variant")))
		test("a URL that is not http(s), or with an invalid variant, is refused", async () => {
			assert.ok((await upload({ requestedFrom: "servicelist.xml" })).includes("that the file was requested from must be an http(s) URL"))
			const bad = await upload({ requestedFrom: `${docs}/sl.xml?image_variant=dark` })
			assert.ok(bad.includes("the image_variant &quot;dark&quot; of the URL is not one of") || bad.includes("the image_variant &#34;dark&#34; of the URL is not one of"))
		})
	})
})

// the request of a document (dvb-i-tools #163): without the URL it was requested with, the checks that depend on it and
// apply to the document are recorded as not made (ErrorList.checksNotMade, #271); with it, the request type is compared
// with the URL (REQ002)
describe("The request of a document", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
	const read = (dir: string, file: string) => readFileSync(join(import.meta.dirname, dir, file), "utf-8")
	const first = (dir: string) =>
		read(
			dir,
			readdirSync(join(import.meta.dirname, dir)).find((f) => f.startsWith("0001r8") && f.endsWith(".xml"))!
		)
	const validate = async (text: string, requestType: string, documentUrl?: string) => {
		const errs = new ErrorList()
		await services.cgcheck!.doValidateContentGuide(text, requestType, errs, { images: "no", report_schema_version: false, documentUrl })
		return errs
	}
	const reqCodes = async (text: string, requestType: string, documentUrl?: string) =>
		[...(await validate(text, requestType, documentUrl)).warnings, ...(await validate(text, requestType, documentUrl)).informationals]
			.map((e) => e.code)
			.filter((c) => c.startsWith("REQ"))
			.sort()

	// the checks not made, as one text, and that they are not a finding (#271)
	const notMade = async (text: string, requestType: string) => {
		const errs = await validate(text, requestType)
		assert.ok(!errs.informationals.some((e) => e.code == "REQ001"), "REQ001 is not reported")
		return (errs.checksNotMade ?? []).join("; ")
	}

	describe("the checks not made without the URL (#271)", () => {
		const GROUPED = read("test-011", "0001r8 bsContents.xml")
		const SINGLE = GROUPED.replace(/\s*<GroupInformation groupId="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_\d"[\s\S]*?<\/GroupInformation>/g, "").replace(
			/\s*<MemberOf xsi:type="MemberOfType" index="\d+"\s*crid="crid:\/\/mdata\.co\.uk\/collections\/boxsets\/stewart_lee\/series_\d"\/>/g,
			""
		)
		const URL = "https://cg.example.tv/groups/contents?groupId=crid://mdata.co.uk/collections/boxsets/stewart_lee"
		test("a Box Set Contents response with several groups: its format", async () => {
			const found = await notMade(GROUPED, "bsContents")
			assert.ok(found.includes("the format of the Box Set Contents request, of which a paginated response has only one <GroupInformation> (GIC113)"), found)
			assert.deepEqual(await reqCodes(GROUPED, "bsContents", `${URL}&format=grouped`), [], "with the URL")
		})
		test("a single group: nothing depends on the format", async () => {
			const found = await notMade(SINGLE, "bsContents")
			assert.ok(found.length > 0 && !found.includes("GIC113"), found)
		})
		test("a page of more than 30 results: its page_size", async () => {
			const page = read("test-012", "0022r8 ME page of 31 programmes.xml")
			const found = await notMade(page, "MoreEpisodes")
			assert.ok(found.endsWith("the page_size of the request: the limit of 30 results is applied (VP031)"), found)
			assert.deepEqual(await reqCodes(read("test-012", "0021r8 ME page of 30 programmes.xml"), "MoreEpisodes"), [], "30 results")
		})
		test("Box Set Categories: nothing", async () => assert.deepEqual(await reqCodes(first("test-009"), "bsCategories"), []))
		// the response against the parameters of its request (issue #173), for the checks with something to check
		const message = notMade
		test("the service and the window of a schedule (REQ003-REQ005)", async () => {
			assert.ok((await message(first("test-014"), "Time")).endsWith("the service and the window of the request (REQ003, REQ004, REQ005)"))
			assert.ok((await message(first("test-008"), "NowNext")).endsWith("the service of the request (REQ003)"))
		})
		test("the programme of a Programme Information response (REQ006)", async () =>
			assert.ok((await message(first("test-004"), "ProgInfo")).endsWith("the programme of the request (REQ006)")))
		test("the category and services of a Box Set Lists response (REQ007, REQ008)", async () =>
			assert.ok((await message(first("test-010"), "bsLists")).endsWith("the category and the services of the request (REQ007, REQ008)")))
		test("the box set and type of a Box Set Contents response (REQ007, REQ009)", async () =>
			assert.ok((await message(GROUPED, "bsContents")).endsWith("the box set and the type of the request (REQ007, REQ009)")))
		test("an empty Programme Information response: nothing", async () => {
			const empty = first("test-004").replace(/<ProgramInformationTable([^>]*)>[\s\S]*<\/ProgramInformationTable>/, "<ProgramInformationTable$1></ProgramInformationTable>")
			assert.ok(!(await message(empty, "ProgInfo")).includes("REQ006"))
		})
	})

	describe("REQ002: the request type against the URL", () => {
		const CG = "https://cg.example.tv"
		const cases: [string, string, string, string[]][] = [
			// type, test document directory, URL, expected
			["NowNext", "test-008", `${CG}/schedule?sid=s1&now_next=true`, []],
			["NowNext", "test-008", `${CG}/schedule?sid=s1&start=1&end=2`, ["REQ002"]],
			["NowNext", "test-008", `${CG}/schedule?sid=s1&now_next=window`, ["REQ002"]],
			["Window", "test-013", `${CG}/schedule?sid=s1&now_next=window`, []],
			["Window", "test-013", `${CG}/schedule?sid=s1&now_next=true`, ["REQ002"]],
			["Time", "test-014", `${CG}/schedule?sid=s1&start=1&end=2&inclusive=true`, []],
			["Time", "test-014", `${CG}/schedule?sid=s1&now_next=true`, ["REQ002"]],
			["Time", "test-014", `${CG}/schedule?sid=s1&start=1`, ["REQ002"]],
			["ProgInfo", "test-004", `${CG}/program?pid=crid://example.tv/p1`, []],
			["ProgInfo", "test-004", `${CG}/program?sid=s1`, ["REQ002"]],
			["MoreEpisodes", "test-012", `${CG}/more?pid=crid://example.tv/p1`, []],
			["bsCategories", "test-009", `${CG}/groups/categories`, []],
			["bsCategories", "test-009", `${CG}/groups/categories/`, []],
			["bsCategories", "test-009", `${CG}/groups/contents?groupId=g1`, ["REQ002"]],
			["bsLists", "test-010", `${CG}/groups/?groupId=g1`, []],
			["bsLists", "test-010", `${CG}/groups/contents?groupId=g1`, ["REQ002"]],
			["bsLists", "test-010", `${CG}/groups/`, ["REQ002"]],
			["bsContents", "test-011", `${CG}/groups/contents?groupId=g1&format=grouped`, []],
			["bsContents", "test-011", `${CG}/groups/?groupId=g1&format=grouped`, ["REQ002"]],
		]
		for (const [type, dir, url, expected] of cases)
			test(`${type}: ${url.replace(CG, "")}${expected.length ? " (REQ002)" : ""}`, async () =>
				assert.deepEqual(
					(await reqCodes(first(dir), type, url)).filter((c) => c == "REQ002"),
					expected
				))
		test("the message", async () => {
			const found = (await validate(first("test-008"), "NowNext", `${CG}/schedule?sid=s1&start=1&end=2`)).warnings.find((e) => e.code == "REQ002")!
			assert.equal(
				found.message,
				`the request type "NowNext" does not match the URL that the document was requested with (${CG}/schedule?sid=s1&start=1&end=2): it has start and end, which is a timestamp (Time) request`
			)
		})
		// the clause that defines the request of the type given (dvb-i-tools #242)
		test("the clause of the request type", async () => {
			const clause = async (dir: string, type: string, url: string) =>
				((await validate(first(dir), type, url)).errorDescriptions as { code: string; clause?: string }[]).find((d) => d.code == "REQ002")?.clause
			assert.equal(await clause("test-008", "NowNext", `${CG}/schedule?sid=s1&start=1&end=2`), "A177r8 clause 6.5.3")
			assert.equal(await clause("test-014", "Time", `${CG}/schedule?sid=s1&now_next=true`), "A177r8 clause 6.5.2")
			assert.equal(await clause("test-004", "ProgInfo", `${CG}/program?sid=s1`), "A177r8 clause 6.6.2")
			assert.equal(await clause("test-010", "bsLists", `${CG}/groups/`), "A177r8 clause 6.8.3.2")
		})
		test("not checked without a URL", async () =>
			assert.deepEqual(
				(await reqCodes(first("test-008"), "NowNext")).filter((c) => c == "REQ002"),
				[]
			))
	})
	// the response against the parameters of its request (issue #173)
	describe("REQ003-REQ009: the response against the parameters of its request", () => {
		const CG = "https://cg.example.tv"
		// the codes of a response requested with a URL, of those given
		const found = async (text: string, requestType: string, url: string | undefined, codes: string[]) => {
			const errs = await validate(text, requestType, url)
			return [...errs.errors, ...errs.warnings]
				.map((e) => e.code)
				.filter((c) => codes.includes(c))
				.sort()
		}
		const SCHEDULE = read("test-014", "0001r8 Schedule.xml") // events at 2013-09-25T11:15Z (45 minutes) and 12:00Z (30 minutes)
		const SID = "tag:broadcaster.com,2025:3039"
		const DAY = Date.UTC(2013, 8, 25) / 1000
		const at = (hours: number) => DAY + hours * 3600
		const window = (from: number, to: number, extra = "") => `${CG}/schedule?sid=${encodeURIComponent(SID)}&start=${at(from)}&end=${at(to)}${extra}`

		describe("REQ003: the service of a schedule", () => {
			test("legitimate: the sid", async () => assert.deepEqual(await found(SCHEDULE, "Time", window(9, 15), ["REQ003"]), []))
			test("invalid: another sid", async () =>
				assert.deepEqual(await found(SCHEDULE, "Time", `${CG}/schedule?sid=tag:example.tv,2026:other&start=${at(9)}&end=${at(15)}`, ["REQ003"]), ["REQ003"]))
			test("now/next", async () => {
				const NN = first("test-008")
				assert.deepEqual(await found(NN, "NowNext", `${CG}/schedule?sid=tag:dvb.org,2023:example-cgsid_1&now_next=true`, ["REQ003"]), [])
				assert.deepEqual(await found(NN, "NowNext", `${CG}/schedule?sid=tag:dvb.org,2023:example-cgsid_2&now_next=true`, ["REQ003"]), ["REQ003"])
			})
			test("no sid: not checked", async () => assert.deepEqual(await found(SCHEDULE, "Time", `${CG}/schedule?start=${at(9)}&end=${at(15)}`, ["REQ003"]), []))
			test("the message", async () => {
				const url = `${CG}/schedule?sid=other&start=${at(9)}&end=${at(15)}`
				const e = (await validate(SCHEDULE, "Time", url)).errors.find((e) => e.code == "REQ003")!
				assert.equal(e.message, `Schedule@serviceIDRef "${SID}" is not the service requested (sid=other) (requested with ${url})`)
			})
		})

		describe("REQ004: the events of a timestamp filtered schedule", () => {
			test("legitimate: every event in the window", async () => assert.deepEqual(await found(SCHEDULE, "Time", window(9, 15), ["REQ004"]), []))
			test("boundary: an event at the start of the window", async () =>
				assert.deepEqual(await found(SCHEDULE, "Time", window(12, 18), ["REQ004"]).then((c) => c.length), 1, "only the 11:15 event"))
			test("boundary: an event at the end of the window is outside it", async () =>
				assert.deepEqual(await found(SCHEDULE, "Time", window(6, 12), ["REQ004"]), ["REQ004"], "the 12:00 event"))
			test("invalid: every event outside the window", async () => assert.deepEqual(await found(SCHEDULE, "Time", window(0, 6), ["REQ004"]), ["REQ004", "REQ004"]))
			test("inclusive=true: an event that overlaps the start", async () => {
				const overlapping = SCHEDULE.replace("<PublishedDuration>PT45M</PublishedDuration>", "<PublishedDuration>PT1H</PublishedDuration>")
				assert.deepEqual(await found(overlapping, "Time", window(12, 18, "&inclusive=true"), ["REQ004"]), [], "11:15 to 12:15 overlaps 12:00")
				assert.deepEqual(await found(overlapping, "Time", window(12, 18), ["REQ004"]), ["REQ004"], "but is not in the window without inclusive")
				assert.deepEqual(await found(SCHEDULE, "Time", window(12, 18, "&inclusive=true"), ["REQ004"]), ["REQ004"], "11:15 to 12:00 ends at the start")
			})
			test("inclusive=true: a server that does not support it", async () => assert.deepEqual(await found(SCHEDULE, "Time", window(9, 15, "&inclusive=true"), ["REQ004"]), []))
			test("not for now/next", async () =>
				assert.deepEqual(await found(first("test-008"), "NowNext", `${CG}/schedule?sid=tag:dvb.org,2023:example-cgsid_1&now_next=true`, ["REQ004"]), []))
		})

		describe("REQ005: the start and end of the request", () => {
			const today = Math.floor(Date.now() / 86400000) * 86400
			const request = (start: number, end: number) => `${CG}/schedule?sid=s1&start=${start}&end=${end}`
			const warned = (start: number, end: number) => found(first("test-014"), "Time", request(start, end), ["REQ005"])
			test("legitimate: 6 and 12 hours on a 3 hour boundary", async () => {
				assert.deepEqual(await warned(today + 3 * 3600, today + 9 * 3600), [])
				assert.deepEqual(await warned(today, today + 12 * 3600), [])
			})
			test("boundary: 28 days either side of today", async () => {
				assert.deepEqual(await warned(today - 28 * 86400, today - 28 * 86400 + 21600), [])
				assert.deepEqual(await warned(today + 29 * 86400 - 21600, today + 29 * 86400), [])
			})
			test("invalid: not on a 3 hour boundary", async () => assert.deepEqual(await warned(today + 3600, today + 3600 + 21600), ["REQ005"]))
			test("invalid: 9 hours", async () => assert.deepEqual(await warned(today, today + 9 * 3600), ["REQ005"]))
			test("invalid: more than 28 days before or after", async () => {
				assert.deepEqual(await warned(today - 28 * 86400 - 10800, today - 28 * 86400 - 10800 + 21600), ["REQ005"])
				assert.deepEqual(await warned(today + 29 * 86400 - 10800, today + 29 * 86400 + 10800), ["REQ005"])
			})
			test("the message lists each problem", async () => {
				const e = (await validate(first("test-014"), "Time", request(today + 3600, today + 3600 + 9 * 3600))).warnings.find((e) => e.code == "REQ005")!
				assert.match(e.message, /start is not a multiple of 10 800.*end is not a multiple of 10 800.*end is not 6 or 12 hours after start/)
			})
		})

		describe("REQ006: the programme of a Programme Information response", () => {
			const DPI = read("test-004", "0001r8 DPI.xml")
			test("legitimate: the pid", async () => assert.deepEqual(await found(DPI, "ProgInfo", `${CG}/program?pid=crid://channel7.co.uk/b01myjsy`, ["REQ006"]), []))
			test("legitimate: the pid, percent-encoded and in another case", async () =>
				assert.deepEqual(await found(DPI, "ProgInfo", `${CG}/program?pid=${encodeURIComponent("CRID://channel7.co.uk/b01myjsy")}`, ["REQ006"]), []))
			test("invalid: another pid", async () => assert.deepEqual(await found(DPI, "ProgInfo", `${CG}/program?pid=crid://channel7.co.uk/other`, ["REQ006"]), ["REQ006"]))
		})

		describe("REQ007: the group of a Box Set Lists or Contents response", () => {
			const LISTS = read("test-010", "0001r8 bsList.xml"),
				CONTENTS = read("test-011", "0001r8 bsContents.xml")
			test("legitimate: Box Set Lists for the category", async () =>
				assert.deepEqual(await found(LISTS, "bsLists", `${CG}/groups/?groupId=crid://mdata.co.uk/collections/boxsets/categories/decent_comedy`, ["REQ007"]), []))
			test("invalid: Box Set Lists for another category", async () =>
				assert.deepEqual(await found(LISTS, "bsLists", `${CG}/groups/?groupId=crid://mdata.co.uk/collections/boxsets/categories/other`, ["REQ007"]), ["REQ007"]))
			test("legitimate: Box Set Contents for the box set", async () =>
				assert.deepEqual(await found(CONTENTS, "bsContents", `${CG}/groups/contents?groupId=crid://mdata.co.uk/collections/boxsets/stewart_lee&format=grouped`, ["REQ007"]), []))
			test("invalid: Box Set Contents for another box set", async () =>
				assert.deepEqual(await found(CONTENTS, "bsContents", `${CG}/groups/contents?groupId=crid://mdata.co.uk/collections/boxsets/other&format=grouped`, ["REQ007"]), ["REQ007"]))
		})

		describe("REQ008: the services of a Box Set Lists response", () => {
			const LISTS = read("test-010", "0001r8 bsList.xml") // box sets for tag:broadcasters.org,2025:broadcast_two and c4
			const url = (sids: string[]) => `${CG}/groups/?groupId=crid://mdata.co.uk/collections/boxsets/categories/decent_comedy${sids.map((s) => `&sid[]=${s}`).join("")}`
			test("legitimate: no sid[]", async () => assert.deepEqual(await found(LISTS, "bsLists", url([]), ["REQ008"]), []))
			test("legitimate: both services", async () =>
				assert.deepEqual(await found(LISTS, "bsLists", url(["tag:broadcasters.org,2025:broadcast_two", "tag:broadcasters.org,2025:c4"]), ["REQ008"]), []))
			test("invalid: one service", async () => assert.deepEqual(await found(LISTS, "bsLists", url(["tag:broadcasters.org,2025:c4"]), ["REQ008"]), ["REQ008"]))
		})

		describe("REQ009: the type of a Box Set Contents request", () => {
			const CONTENTS = read("test-011", "0001r8 bsContents.xml") // two BroadcastEvents and two OnDemandPrograms
			const url = (type?: string) => `${CG}/groups/contents?groupId=crid://mdata.co.uk/collections/boxsets/stewart_lee&format=grouped${type ? `&type=${type}` : ""}`
			test("legitimate: no type", async () => assert.deepEqual(await found(CONTENTS, "bsContents", url(), ["REQ009"]), []))
			test("invalid: type=ondemand with broadcast events", async () => assert.deepEqual(await found(CONTENTS, "bsContents", url("ondemand"), ["REQ009"]), ["REQ009", "REQ009"]))
			test("invalid: type=linear with on demand programmes", async () => assert.deepEqual(await found(CONTENTS, "bsContents", url("linear"), ["REQ009"]), ["REQ009", "REQ009"]))
		})

		test("none of these without a URL", async () => {
			const codes = ["REQ003", "REQ004", "REQ005", "REQ006", "REQ007", "REQ008", "REQ009"]
			assert.deepEqual(await found(SCHEDULE, "Time", undefined, codes), [])
			assert.deepEqual(await found(read("test-011", "0001r8 bsContents.xml"), "bsContents", undefined, codes), [])
		})
	})
})

// the response of a document (dvb-i-tools #172): its Content-Type, and for a Template XML AIT its caching, checked for a document
// given by URL as for the same document reached by traversal or reference. A POSTed document has no response to check
describe("The response of a document", () => {
	const config = loadConfig({ ...defaults, nopl: true, nocsr: true })
	const services = createServices(config)
	const read = (dir: string, file: string) => readFileSync(join(import.meta.dirname, dir, file), "utf-8")
	const first = (dir: string) =>
		read(
			dir,
			readdirSync(join(import.meta.dirname, dir)).find((f) => f.startsWith("0001r8") && f.endsWith(".xml"))!
		)
	const SL = read("test-002", "SAT-IPr8.xml")
	const SLR = first("test-005")
	const LINKED = read("test-018/linked", "0001 HbbTV application.xml")
	const TEMPLATE = read("test-018/template", "0001 HbbTV template.xml")
	const SCHEDULE = first("test-008")
	const AIT_TYPE = "application/vnd.dvb.ait+xml"
	// the local server: /<document>?type=<Content-Type> ("none" for no Content-Type) and &cache=<Cache-Control>
	const documents: Record<string, () => string> = {
		"/sl.xml": () => SL,
		"/slr.xml": () => SLR,
		"/linked.aitx": () => LINKED,
		"/template.aitx": () => TEMPLATE,
		"/schedule": () => SCHEDULE,
	}
	let docs = "",
		app = ""
	const servers: Server[] = []
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		const listen = async (s: Server) => {
			servers.push(s)
			await new Promise<void>((resolve) => s.listen(0, "127.0.0.1", resolve))
			return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
		}
		docs = await listen(
			createServer((req, res) => {
				const url = new URL(req.url ?? "", "http://localhost")
				// or /as/<Content-Type>/<document>, for a URL that the validator adds a query to
				const as = /^\/as\/([^/]+)(\/.*)$/.exec(url.pathname)
				if (as) url.searchParams.set("type", decodeURIComponent(as[1]))
				const doc = documents[as ? as[2] : url.pathname]
				if (!doc) {
					res.statusCode = 404
					return res.end()
				}
				const type = url.searchParams.get("type") ?? "application/xml"
				if (type != "none") res.setHeader("Content-Type", type)
				const cache = url.searchParams.get("cache")
				if (cache) res.setHeader("Cache-Control", cache)
				res.end(doc())
			})
		)
		app = await listen(createServer(createApp(config, services)))
	})
	after(() => {
		servers.forEach((s) => {
			s.closeAllConnections()
			s.close()
		})
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	const response = (contentType: string | null, cacheControl: string | null = null) => ({ contentType, expires: null, cacheControl })
	// the codes of a list of results, with their list, that start with a prefix
	const codesOf = (errs: ErrorList, prefix: RegExp) =>
		(["errors", "warnings", "informationals"] as const)
			.flatMap((list) => errs.codesReported(list).map(([code]) => `${code} (${list})`))
			.filter((c) => prefix.test(c))
			.sort()
	// the codes the JSON results of a GET give the outermost document
	const getCodes = async (endpoint: string, url: string, query = "") => {
		const body = (await (await fetch(`${app}/${endpoint}?results=tree&images=no&url=${encodeURIComponent(url)}${query}`)).json()) as {
			document?: { codes?: Record<string, Record<string, number>> }
		}
		return Object.entries(body.document?.codes ?? {}).flatMap(([list, byCode]) => Object.keys(byCode).map((code) => `${code} (${list})`))
	}
	const only = (found: string[], prefix: RegExp) => found.filter((c) => prefix.test(c)).sort()

	describe("RSP001: a service list's Content-Type (A177r8 clause 5.1.2)", () => {
		const slCodes = async (contentType: string | null) => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(SL, errs, {
				images: "no",
				report_schema_version: false,
				documentUrl: "https://sl.example.tv/sl.xml",
				documentResponse: response(contentType),
			})
			return codesOf(errs, /^RSP/)
		}
		for (const type of ["application/xml", "application/vnd.dvb.dvbisl+xml", "application/xml; charset=utf-8", "Application/XML"])
			test(`legitimate: ${type}`, async () => assert.deepEqual(await slCodes(type), []))
		for (const type of ["text/plain", "text/xml", "application/vnd.dvb.dvbisd+xml", null])
			test(`invalid: ${type ?? "no Content-Type"} (an error)`, async () => assert.deepEqual(await slCodes(type), ["RSP001 (errors)"]))
		test("the message", async () => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(SL, errs, {
				images: "no",
				report_schema_version: false,
				documentUrl: "https://sl.example.tv/sl.xml",
				documentResponse: response("text/plain"),
			})
			const found = errs.errors.find((e) => e.code == "RSP001")!
			assert.match(found.message, /text\/plain/)
			assert.match(found.message, /application\/vnd\.dvb\.dvbisl\+xml/)
		})
		test("not checked without a response", async () => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(SL, errs, { images: "no", report_schema_version: false, documentUrl: "https://sl.example.tv/sl.xml" })
			assert.deepEqual(codesOf(errs, /^RSP/), [])
		})
		test("by GET to /validate_sl_json", async () => {
			assert.deepEqual(only(await getCodes("validate_sl_json", `${docs}/sl.xml?type=text/plain`), /^RSP/), ["RSP001 (errors)"])
			assert.deepEqual(only(await getCodes("validate_sl_json", `${docs}/sl.xml?type=none`), /^RSP/), ["RSP001 (errors)"])
			assert.deepEqual(only(await getCodes("validate_sl_json", `${docs}/sl.xml`), /^RSP/), [])
		})
		test("not for a POST, which has no response", async () => {
			const url = `${app}/validate_sl_json?results=all&images=no&url=${encodeURIComponent(`${docs}/sl.xml?type=text/plain`)}`
			const text = await (await fetch(url, { method: "POST", body: SL, headers: { "Content-Type": "text/plain" } })).text()
			assert.ok(!text.includes('"RSP001"'))
		})
		test("by URL on the /check form", async () => {
			const check = async (type: string) =>
				(
					await fetch(`${app}/check`, { method: "POST", body: new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: `${docs}/sl.xml?type=${type}`, images: "no" }) })
				).text()
			assert.ok((await check("text/plain")).includes("RSP001"))
			assert.ok(!(await check("application/xml")).includes("RSP001"))
		})
		test("a service list traversed from a registry response", async () => {
			const slr = (type: string) => SLR.replace(/(<(?:\w+:)?ServiceListURI\b[^>]*>\s*<(?:\w+:)?URI\b[^>]*>)[^<]*(<\/(?:\w+:)?URI>)/g, `$1${docs}/sl.xml?type=${type}$2`)
			const traversed = async (type: string) => {
				const errs = new ErrorList()
				await services.slrcheck!.doValidateServiceListRegistry(slr(type), errs, { traverse: true, maxTraversal: 1, images: "no", report_schema_version: false })
				assert.ok(errs.nestedErrors.length > 0, "a service list is traversed")
				return errs.nestedErrors.flatMap((n) => codesOf(n, /^RSP/))
			}
			assert.ok((await traversed("text/plain")).includes("RSP001 (errors)"))
			assert.deepEqual(await traversed("application/xml"), [])
		})
	})

	describe("RSP003: a service list registry response's Content-Type (A177r8 clause 5.1.3.2)", () => {
		const slrCodes = async (contentType: string | null) => {
			const errs = new ErrorList()
			await services.slrcheck!.doValidateServiceListRegistry(SLR, errs, {
				images: "no",
				report_schema_version: false,
				documentUrl: "https://slr.example.tv/query",
				documentResponse: response(contentType),
			})
			return codesOf(errs, /^RSP/)
		}
		for (const type of ["application/xml", "text/xml", "application/vnd.dvb.dvbisd+xml", "application/xml; charset=UTF-8"])
			test(`legitimate: ${type}`, async () => assert.deepEqual(await slrCodes(type), []))
		for (const type of ["text/plain", "application/json", "text/html", null])
			test(`invalid: ${type ?? "no Content-Type"} (a warning)`, async () => assert.deepEqual(await slrCodes(type), ["RSP003 (warnings)"]))
		test("by GET to /validate_slr_json", async () => {
			assert.deepEqual(only(await getCodes("validate_slr_json", `${docs}/slr.xml?type=application/json`), /^RSP/), ["RSP003 (warnings)"])
			assert.deepEqual(only(await getCodes("validate_slr_json", `${docs}/slr.xml`), /^RSP/), [])
		})
	})

	describe("RSP002: a content guide response against the @contentType of its endpoint", () => {
		const withSchedule = (type: string, endpointType = "application/xml") =>
			SL.replace(
				'\t<Service version="1">',
				`\t<ContentGuideSource CGSID="cgs1"><ProviderName>Example</ProviderName><ScheduleInfoEndpoint contentType="${endpointType}"><URI>${docs}/as/${encodeURIComponent(type)}/schedule</URI></ScheduleInfoEndpoint></ContentGuideSource>\n\t<Service version="1">`
			)
		const traversed = async (text: string) => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(text, errs, { traverse: true, maxTraversal: 1, images: "no", report_schema_version: false })
			assert.ok(errs.nestedErrors.length > 0, "a schedule is traversed")
			return [...new Set(errs.nestedErrors.flatMap((n) => codesOf(n, /^RSP/)))]
		}
		test("legitimate: the endpoint's type", async () => assert.deepEqual(await traversed(withSchedule("application/xml")), []))
		test("legitimate: with a parameter, in another case", async () => assert.deepEqual(await traversed(withSchedule("Application/XML; charset=utf-8")), []))
		test("invalid: another type (a warning)", async () => assert.deepEqual(await traversed(withSchedule("text/plain")), ["RSP002 (warnings)"]))
		test("invalid: no Content-Type (a warning)", async () => assert.deepEqual(await traversed(withSchedule("none")), ["RSP002 (warnings)"]))
	})

	describe("AIT020 and AIT021: an XML AIT given by URL, as when it is referenced", () => {
		const aitCodes = async (text: string, role: string, contentType: string | null, cacheControl: string | null = null) => {
			const errs = new ErrorList()
			await services.aitcheck!.doValidateXmlAit(text, role, errs, {
				report_schema_version: false,
				documentUrl: "https://ait.example.tv/app.aitx",
				documentResponse: response(contentType, cacheControl),
			})
			return codesOf(errs, /^AIT02[01]/)
		}
		test("legitimate: application/vnd.dvb.ait+xml", async () => assert.deepEqual(await aitCodes(LINKED, "linked", AIT_TYPE), []))
		test("invalid: another Content-Type (AIT020)", async () => assert.deepEqual(await aitCodes(LINKED, "linked", "application/xml"), ["AIT020 (warnings)"]))
		test("a Template AIT without Expires or max-age (AIT021)", async () => assert.deepEqual(await aitCodes(TEMPLATE, "template", AIT_TYPE), ["AIT021 (informationals)"]))
		test("legitimate: a Template AIT with Cache-Control: max-age", async () => assert.deepEqual(await aitCodes(TEMPLATE, "template", AIT_TYPE, "max-age=3600"), []))
		test("not checked without a response", async () => {
			const errs = new ErrorList()
			await services.aitcheck!.doValidateXmlAit(TEMPLATE, "template", errs, { report_schema_version: false })
			assert.deepEqual(codesOf(errs, /^AIT02[01]/), [])
		})
		test("by GET to /validate_ait_json", async () => {
			assert.deepEqual(only(await getCodes("validate_ait_json", `${docs}/linked.aitx?type=text/xml`, "&role=linked"), /^AIT02[01]/), ["AIT020 (warnings)"])
			assert.deepEqual(
				only(await getCodes("validate_ait_json", `${docs}/template.aitx?type=${encodeURIComponent(AIT_TYPE)}&cache=max-age%3D60`, "&role=template"), /^AIT02[01]/),
				[]
			)
		})
		test("not for a POST", async () => {
			const text = await (await fetch(`${app}/validate_ait_json?role=template&results=all`, { method: "POST", body: TEMPLATE, headers: { "Content-Type": "text/plain" } })).text()
			assert.ok(!text.includes('"AIT020"') && !text.includes('"AIT021"'))
		})
	})
})

// a service list registry response against the query it was requested with (dvb-i-tools #173): REQ010-REQ012, with the
// matching shared with the validator's own registry (slr_query.ts)
describe("The query of a service list registry response", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocg: true, nocsr: true }))
	// the response to TargetCountry[]=AUT&TargetCountry[]=DEU&Language=en: TVfromTheWorld has an offering in English for
	// any country and one in German and English for DEU, and British DVB-I one in English for GBR, FRA, ITA, DEU and AUT. All
	// have DASH delivery, and British DVB-I's application delivery too. None has regulatorListFlag (false) or a Genre
	const SLR = readFileSync(join(import.meta.dirname, "test-006", "SLR", "0001r8 Service List Registry Response (DE or AT and English).xml"), "utf-8")
	const QUERY = "https://slr.example.tv/query"
	const codesOf = async (text: string, query: string | undefined, codes = ["REQ010", "REQ011", "REQ012"]) => {
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(text, errs, { report_schema_version: false, documentUrl: query == undefined ? undefined : `${QUERY}${query}` })
		return {
			codes: [...errs.errors, ...errs.warnings, ...errs.informationals]
				.map((e) => e.code)
				.filter((c) => codes.includes(c))
				.sort(),
			errs,
		}
	}
	const req010 = async (query: string) => (await codesOf(SLR, query, ["REQ010"])).codes.length

	describe("REQ010: the offerings against the query", () => {
		test("legitimate: the query of the response", async () => assert.equal(await req010("?TargetCountry%5B%5D=AUT&TargetCountry%5B%5D=DEU&Language=en"), 0))
		test("legitimate: no query", async () => assert.equal(await req010(""), 0))
		test("TargetCountry: an offering for another country, and one with none", async () => assert.equal(await req010("?TargetCountry=ITA"), 1, "the DEU offering"))
		test("TargetCountry: without regard to case", async () => assert.equal(await req010("?TargetCountry=deu"), 0))
		test("Language: alternatives, and without regard to case", async () => {
			assert.equal(await req010("?Language=fr"), 3)
			assert.equal(await req010("?Language=de"), 2, "the English-only offerings")
			assert.equal(await req010("?Language%5B%5D=de&Language%5B%5D=en"), 0)
			assert.equal(await req010("?Language=EN"), 0)
		})
		test("Delivery", async () => {
			assert.equal(await req010("?Delivery=dvb-t"), 3)
			assert.equal(await req010("?Delivery=application"), 2)
			assert.equal(await req010("?Delivery%5B%5D=application&Delivery%5B%5D=dvb-dash"), 0)
		})
		test("regulatorListFlag (false when not given)", async () => {
			assert.equal(await req010("?regulatorListFlag=true"), 3)
			assert.equal(await req010("?regulatorListFlag=false"), 0)
		})
		test("ProviderName: the provider offering", async () => {
			assert.equal(await req010("?ProviderName=British%20DVB-I"), 1, "TVfromTheWorld")
			assert.equal(await req010("?ProviderName%5B%5D=British%20DVB-I&ProviderName%5B%5D=TVfromTheWorld"), 0)
		})
		test("the message", async () => {
			const e = (await codesOf(SLR, "?TargetCountry=ITA")).errs.errors.find((e) => e.code == "REQ010")!
			assert.match(
				e.message,
				/^the service list offering .* does not match the TargetCountry of the query \(TargetCountry=ITA\) \(requested with https:\/\/slr\.example\.tv\/query\?TargetCountry=ITA\)$/
			)
		})
	})

	describe("REQ011: inline images", () => {
		const withImage = SLR.replace(
			"<dvbi-types:Language>de</dvbi-types:Language>",
			'<dvbi-types:Language>de</dvbi-types:Language><dvbi-types:RelatedMaterial xmlns:tva="urn:tva:metadata:2027"><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.1"/><tva:MediaLocator><tva:MediaUri contentType="image/png">data:image/png;base64,iVBORw0KGgo=</tva:MediaUri></tva:MediaLocator></dvbi-types:RelatedMaterial>'
		)
		test("the document has an inline image", () => assert.notEqual(withImage, SLR))
		test("invalid: without inlineImages", async () => assert.deepEqual((await codesOf(withImage, "", ["REQ011"])).codes, ["REQ011"]))
		test("invalid: with inlineImages=false", async () => assert.deepEqual((await codesOf(withImage, "?inlineImages=false", ["REQ011"])).codes, ["REQ011"]))
		test("legitimate: with inlineImages=true", async () => assert.deepEqual((await codesOf(withImage, "?inlineImages=true", ["REQ011"])).codes, []))
		test("legitimate: no inline image", async () => assert.deepEqual((await codesOf(SLR, "", ["REQ011"])).codes, []))
	})

	describe("REQ012: the query itself", () => {
		const req012 = async (query: string) => (await codesOf(SLR, query, ["REQ012"])).codes
		test("legitimate: defined parameters and values", async () =>
			assert.deepEqual(await req012("?TargetCountry=DEU&regulatorListFlag=false&Delivery%5B%5D=dvb-dash&Language=en&inlineImages=true&image_variant=16x9_colour_dark"), []))
		test("invalid: an undefined parameter", async () => assert.deepEqual(await req012("?Colour=red"), ["REQ012"]))
		test("invalid: a value that is not valid", async () => {
			assert.deepEqual(await req012("?TargetCountry=XXX"), ["REQ012"])
			assert.deepEqual(await req012("?regulatorListFlag=maybe"), ["REQ012"])
			assert.deepEqual(await req012("?Delivery=dvb-x"), ["REQ012"])
			assert.deepEqual(await req012("?Genre=urn:example:genre"), ["REQ012"])
		})
		test("invalid: two regulatorListFlag", async () => assert.deepEqual(await req012("?regulatorListFlag=true&regulatorListFlag=false"), ["REQ012"]))
		test("the message lists each problem", async () => {
			const e = (await codesOf(SLR, "?Colour=red&TargetCountry=XXX")).errs.warnings.find((e) => e.code == "REQ012")!
			assert.match(e.message, /invalid argument - Colour; invalid TargetCountry \[XXX\], so a Service List Registry should answer it with 400/)
		})
	})

	describe("without the URL: the checks not made (#271)", () => {
		test("the offerings", async () => {
			const { errs } = await codesOf(SLR, undefined, ["REQ001"])
			assert.deepEqual(errs.checksNotMade, ["the offerings against the query of the request (REQ010)"])
			assert.ok(!errs.informationals.some((e) => e.code == "REQ001"), "REQ001 is not reported")
		})
		test("with the URL, nothing", async () => assert.equal((await codesOf(SLR, "?TargetCountry=AUT")).errs.checksNotMade, undefined))
		test("none of REQ010-REQ012", async () => assert.deepEqual((await codesOf(SLR, undefined)).codes, []))
	})

	// the matching itself, which the validator's own registry uses to answer a query
	describe("the shared matching (slr_query.ts)", () => {
		const offering = (children: string, attributes = "") =>
			XmlDocument.fromString(
				`<ServiceListOffering xmlns="urn:dvb:metadata:servicelistdiscovery:2026" xmlns:tva="urn:tva:metadata:2027"${attributes}><Delivery><DASHDelivery/></Delivery>${children}</ServiceListOffering>`
			)
		const mismatch = (children: string, query: string, attributes = "") => {
			using doc = offering(children, attributes)
			return offeringMismatch(doc.root as XmlElement, registryQueryOfURL(new URL(`${QUERY}?${query}`)).values)
		}
		test("Genre is matched with its @href", () => {
			const GENRE = '<Genre href="urn:tva:metadata:cs:ContentCS:2011:3.1.1"/>'
			assert.equal(mismatch(GENRE, "Genre=urn:tva:metadata:cs:ContentCS:2011:3.1.1"), undefined)
			assert.equal(mismatch(GENRE, "Genre=urn:tva:metadata:cs:ContentCS:2011:3.1.2"), "Genre")
			assert.equal(mismatch("", "Genre=urn:tva:metadata:cs:ContentCS:2011:3.1.2"), undefined, "no Genre matches")
		})
		test("a TargetCountry with several countries", () => {
			assert.equal(mismatch("<TargetCountry>GBR,FRA</TargetCountry>", "TargetCountry=FRA"), undefined)
			assert.equal(mismatch("<TargetCountry>GBR,FRA</TargetCountry>", "TargetCountry=DEU"), "TargetCountry")
		})
		test("regulatorListFlag", () => {
			assert.equal(mismatch("", "regulatorListFlag=true", ' regulatorListFlag="true"'), undefined)
			assert.equal(mismatch("", "regulatorListFlag=true"), "regulatorListFlag")
		})
		test("the parameters, in either form", () => {
			const { values, unknown } = registryQueryOfURL(new URL(`${QUERY}?Delivery=dvb-t&Delivery%5B%5D=dvb-c&Other=1`))
			assert.deepEqual([values.Delivery, unknown], [["dvb-t", "dvb-c"], ["Other"]])
		})
	})
	// the validator's own registry answers each query with only the offerings that match it, so its responses have none of
	// REQ010 and REQ011 for the same query
	describe("the validator's own registry agrees with the check", () => {
		const withCSR = createServices(loadConfig({ ...defaults, nopl: true, nocg: true, nosl: true }))
		const csr = withCSR.csr!
		before(async () => {
			assert.ok(await csr.loadServiceListRegistry(Default_SLEPR.file))
		})
		const queries: Record<string, string | string[]>[] = [
			{},
			{ TargetCountry: "DEU" },
			{ TargetCountry: "ita" },
			{ "TargetCountry[]": ["AUT", "DEU"], Language: "en" },
			{ Language: "EN" },
			{ "Delivery[]": ["dvb-s", "dvb-t"] },
			{ regulatorListFlag: "true" },
			{ inlineImages: "true" },
		]
		for (const query of queries) {
			const search = new URLSearchParams(Object.entries(query).flatMap(([name, value]) => (Array.isArray(value) ? value : [value]).map((v) => [name, v]))).toString()
			test(`?${search}`, async () => {
				const response = csr.processServiceListRequest(query, undefined)
				assert.equal(response.status, 200)
				const { codes } = await codesOf(response.body, search ? `?${search}` : "", ["REQ010", "REQ011"])
				assert.deepEqual(codes, [])
			})
		}
		test("Language without regard to case", () =>
			assert.equal(csr.processServiceListRequest({ Language: "EN" }, undefined).body, csr.processServiceListRequest({ Language: "en" }, undefined).body))
	})
})

// playlists (dvb-i-tools #174): a service list validated with traversal validates the playlists its DASH service instances
// refer to; the Content-Type of a playlist is checked (RSP004); and its entries have their content digests and signature
// policies checked
describe("Playlists", () => {
	const services = createServices(loadConfig({ ...defaults, nocg: true, noslr: true, nocsr: true }))
	const PLAYLIST_TYPE_R8 = "application/vnd.dvb.dash-playlist+xml"
	const MPD = "<MPD/>"
	// a playlist of the local server's MPD, with the attributes of its entry
	const playlist = (entry = "", ns = "urn:dvb:metadata:servicediscovery:2026") =>
		`<?xml version="1.0" encoding="UTF-8"?>\n<Playlist xmlns="${ns}">\n\t<PlaylistEntry${entry}>{base}/clip.mpd</PlaylistEntry>\n</Playlist>`
	// the local server: /<document>?type=<Content-Type>
	const documents: Record<string, () => string> = {
		"/playlist.xml": () => playlist(),
		"/bad-entry.xml": () => playlist().replace("{base}/clip.mpd", "not a URL"),
		"/clip.mpd": () => MPD,
	}
	let base = ""
	let server: Server
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const url = new URL(req.url ?? "", "http://localhost")
			const doc = documents[url.pathname]
			if (!doc) {
				res.statusCode = 404
				return res.end()
			}
			res.setHeader("Content-Type", url.searchParams.get("type") ?? (url.pathname.endsWith(".mpd") ? "application/dash+xml" : PLAYLIST_TYPE_R8))
			res.end(doc().replaceAll("{base}", base))
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	// a service list with a DASH service instance that refers to a playlist, and a signature policy "urn:example:policy:1"
	const serviceList = (path: string, contentType = PLAYLIST_TYPE_R8) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" id="tag:dvb.org,2026:playlists" version="1" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Playlists</Name>
	<ProviderName>Regression Test</ProviderName>
	<SignaturePolicies>
		<dt:SignaturePolicy policyId="urn:example:policy:1">
			<dt:Enforcement>warn</dt:Enforcement>
			<dt:TrustAnchor><dt:CAFingerprint algorithm="sha256">12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef:12:34:56:78:90:ab:cd:ef</dt:CAFingerprint></dt:TrustAnchor>
			<dt:SubjectConstraint><dt:CN>www.example.tv</dt:CN></dt:SubjectConstraint>
		</dt:SignaturePolicy>
	</SignaturePolicies>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:playlist:1</UniqueIdentifier>
		<ServiceInstance>
			<DisplayName>Playlist</DisplayName>
			<DASHDeliveryParameters>
				<UriBasedLocation contentType="${contentType}">
					<dt:URI>${base}${path}</dt:URI>
				</UriBasedLocation>
			</DASHDeliveryParameters>
		</ServiceInstance>
		<ServiceName>Playlist</ServiceName>
		<ProviderName>Regression Test</ProviderName>
	</Service>
</ServiceList>`
	const validateSL = async (text: string, traverse = true) => {
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(text, errs, { traverse, images: "no", report_schema_version: false })
		return errs
	}
	const playlistsOf = (errs: ErrorList) => errs.nestedErrors.filter((e) => e.type == "PL")
	const codesOf = (errs: ErrorList) => (["errors", "warnings", "informationals"] as const).flatMap((list) => errs.codesReported(list).map(([code]) => code)).sort()

	describe("traversal from a service list", () => {
		test("the playlist is validated as a traversed document", async () => {
			const found = playlistsOf(await validateSL(serviceList("/playlist.xml")))
			assert.equal(found.length, 1)
			assert.equal(found[0].source, `${base}/playlist.xml`)
			assert.equal(found[0].description, "Playlist of service tag:dvb.org,2026:playlist:1")
			assert.deepEqual(codesOf(found[0]), [])
		})
		test("its findings are with its results", async () => assert.deepEqual(codesOf(playlistsOf(await validateSL(serviceList("/bad-entry.xml")))[0]), ["PL012"]))
		test("not without traverse", async () => assert.equal(playlistsOf(await validateSL(serviceList("/playlist.xml"), false)).length, 0))
		test("not for an MPD", async () => assert.equal(playlistsOf(await validateSL(serviceList("/clip.mpd", "application/dash+xml"))).length, 0))
		test("a playlist that cannot be retrieved (VPL002)", async () => assert.deepEqual(codesOf(playlistsOf(await validateSL(serviceList("/missing.xml")))[0]), ["VPL002"]))
		test("the HTML results link to its validation", async () => {
			const app = createServer(createApp(loadConfig({ ...defaults, nocg: true, noslr: true, nocsr: true, allow_traversal: true }), services))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const url = `http://127.0.0.1:${(app.address() as AddressInfo).port}/validate_sl?traverse=true&images=no`
				const page = await (await fetch(url, { method: "POST", body: serviceList("/playlist.xml"), headers: { "Content-Type": "application/xml" } })).text()
				assert.ok(page.includes(`/validate_pl?url=${encodeURIComponent(`${base}/playlist.xml`)}`), "a link to validate the playlist")
			} finally {
				app.close()
			}
		})
	})

	describe("RSP004: the Content-Type of a playlist", () => {
		const traversed = async (type: string) => codesOf(playlistsOf(await validateSL(serviceList(`/playlist.xml?type=${encodeURIComponent(type)}`)))[0]).filter((c) => c == "RSP004")
		test("legitimate: the @contentType of the reference", async () => assert.deepEqual(await traversed(PLAYLIST_TYPE_R8), []))
		test("legitimate: with a parameter", async () => assert.deepEqual(await traversed(`${PLAYLIST_TYPE_R8}; charset=utf-8`), []))
		test("invalid: another type", async () => assert.deepEqual(await traversed("application/xml"), ["RSP004"]))
		const given = async (text: string, contentType: string | null) => {
			const errs = new ErrorList()
			await services.plcheck!.doValidatePlaylist(text.replaceAll("{base}", base), errs, {
				report_schema_version: false,
				documentUrl: "https://pl.example.tv/playlist.xml",
				documentResponse: { contentType, expires: null, cacheControl: null },
			})
			return { codes: codesOf(errs).filter((c) => c == "RSP004"), errs }
		}
		test("given by URL: application/vnd.dvb.dash-playlist+xml for A177r8", async () => {
			assert.deepEqual((await given(playlist(), PLAYLIST_TYPE_R8)).codes, [])
			assert.deepEqual((await given(playlist(), "application/xml")).codes, ["RSP004"], "application/xml is deprecated")
			assert.deepEqual((await given(playlist(), null)).codes, ["RSP004"], "no Content-Type")
		})
		test("given by URL: application/xml before A177r8", async () => {
			const r6 = playlist("", "urn:dvb:metadata:servicediscovery:2024")
			assert.deepEqual((await given(r6, "application/xml")).codes, [])
			assert.deepEqual((await given(r6, PLAYLIST_TYPE_R8)).codes, ["RSP004"])
		})
		test("the message", async () => {
			const e = (await given(playlist(), "text/plain")).errs.warnings.find((e) => e.code == "RSP004")!
			assert.equal(e.message, `the playlist "https://pl.example.tv/playlist.xml" is delivered with Content-Type "text/plain", not "${PLAYLIST_TYPE_R8}"`)
		})
		test("not for a POST", async () => {
			const errs = new ErrorList()
			await services.plcheck!.doValidatePlaylist(playlist().replaceAll("{base}", base), errs, { report_schema_version: false })
			assert.deepEqual(codesOf(errs), [])
		})
	})

	// a PlaylistEntry is a uriWithVerificationPolicy in A177r8bis (A.3), whose @verificationPolicy names a signature policy of
	// the service list that refers to the playlist. The A177r8 schema the validator has (dvbi_v8.0.xsd) does not yet allow it, so
	// only the PL014 codes are compared here
	describe("the entries: signature policies (PL014)", () => {
		const policyCodes = (errs: ErrorList) => codesOf(errs).filter((c) => c.startsWith("PL014"))
		test("a policy on its own: not known without the service list (PL014-1)", async () => {
			const errs = new ErrorList()
			await services.plcheck!.doValidatePlaylist(playlist(' verificationPolicy="urn:example:policy:1"').replaceAll("{base}", base), errs, { report_schema_version: false })
			assert.deepEqual(policyCodes(errs), ["PL014-1"])
		})
		const traversed = async (policy: string) => {
			documents["/policy.xml"] = () => playlist(` verificationPolicy="${policy}"`)
			return policyCodes(playlistsOf(await validateSL(serviceList("/policy.xml")))[0])
		}
		test("a policy of the service list that refers to it", async () => assert.deepEqual(await traversed("urn:example:policy:1"), ["PL014-3"], "only that the entry is not https"))
		test("invalid: a policy the service list does not define (PL014-2)", async () => assert.deepEqual(await traversed("urn:example:policy:2"), ["PL014-2", "PL014-3"]))
		test("no policy: nothing", async () => assert.deepEqual(policyCodes(playlistsOf(await validateSL(serviceList("/playlist.xml")))[0]), []))
	})
})

// a market's permitted revisions apply to the documents a validation traverses into too (dvb-i-tools #119): a registry
// response validated for the German market (which permits A177r6 and later) refers to an A177r5 service list, which is refused
// with MKT001 and not validated, and to an A177r6 one, which is validated
describe("A market's permitted revisions in traversal", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocg: true, nocsr: true }))
	const read = (...path: string[]) => readFileSync(join(import.meta.dirname, ...path), "utf-8")
	const LISTS: Record<string, string> = {
		"/r5.xml": read("test-003", "05-LCN tables", "0061r5 deprecated SubscriptionPackage in LCNTable.xml"),
		"/r6.xml": read("test-002", "SAT-IPr6.xml"),
	}
	let server: Server,
		base = ""
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const list = LISTS[new URL(req.url ?? "", "http://localhost").pathname]
			if (!list) {
				res.statusCode = 404
				return res.end()
			}
			res.setHeader("Content-Type", "application/xml")
			res.end(list)
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	// the A177r6 registry response of test-006, whose four service lists are the r5 list, then the r6 list (three times, with
	// different queries so that each is requested)
	const registry = () => {
		const paths = ["/r5.xml", "/r6.xml?n=1", "/r6.xml?n=2", "/r6.xml?n=3"]
		let n = 0
		return read("test-006", "SLR", "0001r6 Service List Registry Response (DE or AT and English).xml").replace(
			/(<dvbi-types:URI>)[^<]*(<\/dvbi-types:URI>)/g,
			(_m, open, close) => `${open}${base}${paths[n++]}${close}`
		)
	}
	const traversed = async (market?: string) => {
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(registry(), errs, { market, traverse: true, images: "no", report_schema_version: false })
		const lists = errs.nestedErrors.filter((nested) => nested.type == "SL")
		assert.equal(lists.length, 4, `the four service lists are traversed (${errs.nestedErrors.map((n) => n.type).join(", ")})`)
		return lists.map((nested) => ({
			source: (nested.source ?? "").replace(base, ""),
			refused: nested.codesReported("errors").some(([code]) => code == "MKT001"),
			codes: nested.codesReported("errors").length,
		}))
	}
	test("the registry response is permitted", async () => {
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(registry(), errs, { market: "DE", images: "no", report_schema_version: false })
		assert.ok(!errs.errors.some((e) => e.code == "MKT001"))
	})
	test("with the German market, the A177r5 service list is refused, and only MKT001 is reported for it", async () => {
		const [r5, ...r6] = await traversed("DE")
		assert.deepEqual([r5.source, r5.refused, r5.codes], ["/r5.xml", true, 1])
		assert.deepEqual(
			r6.map((list) => list.refused),
			[false, false, false],
			"the A177r6 service lists are validated"
		)
	})
	test("without a market, none is refused", async () => assert.ok((await traversed()).every((list) => !list.refused)))
})

// the /markets page (dvb-i-tools #119, decision 31): each market, described from its settings, with its references and notes. The
// /check form links to it instead of giving each market's description, and so do the results of a validation for a market
describe("The /markets page", () => {
	const config = loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, nocsr: true })
	let server: Server,
		base = ""
	before(async () => {
		server = createServer(createApp(config, createServices(config)))
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => server.close())
	test("the description of a market, from its settings", () => {
		const de = describeMarket(findMarket("DE")!)
		assert.deepEqual([de.id, de.name, de.permitted], ["DE", "Germany", ["A177r6", "A177r7", "A177r8"]])
		assert.equal(de.revisions.length, 2)
		const [r6, later] = de.revisions
		assert.deepEqual([r6.revisions, later.revisions], ["A177r6", "A177r7 to A177r8"])
		assert.deepEqual([r6.schemas.length, later.schemas.length], [2, 0], "its own schemas are for A177r6")
		assert.deepEqual({ ...later, revisions: "", schemas: [] }, { ...r6, revisions: "", schemas: [] }, "the rest is the same")
		assert.deepEqual(
			r6.parameters.find((p) => p.name == "schedule.daysAfter"),
			{ name: "schedule.daysAfter", text: "the days of programme guide needed after today, which is always needed (SL202)", value: "7", a177: "28" }
		)
		assert.ok(!r6.parameters.some((p) => p.name.startsWith("lcn.")), "only the values that differ from A177")
		assert.deepEqual(
			r6.images.find((i) => i.kind == "service logo"),
			{ kind: "service logo", width: 320, maxBytes: 64000 }
		)
		assert.deepEqual(r6.severity, [
			{ code: "AIT006a", severity: "suppressed" },
			{ code: "SL202", severity: "error" },
		])
		assert.deepEqual(r6.rules.find((r) => r.rule == "hbbtvInControl")?.codes, ["MKT006", "MKT007"])
		assert.ok(de.references.some((r) => r.url.startsWith("https://www.tv-plattform.de/")) && de.notes.length > 0, "its references and notes")
	})
	test("the revisions of a market without permitted revisions are grouped, and those of A177 left out", () => {
		const [m] = parseMarkets(
			JSON.stringify([
				{
					id: "XX",
					name: "Test",
					revisions: [
						{ from: "r3", to: "r5", parameters: { lcn: { max: 999 } } },
						{ from: "r6", to: "latest", parameters: { lcn: { max: 99 } } },
					],
				},
			]),
			"test.json"
		)
		const d = describeMarket(m)
		assert.equal(d.permitted, undefined)
		assert.deepEqual(
			d.revisions.map((r) => [r.revisions, r.parameters.map((p) => p.value)]),
			[
				["A177r3 to A177r5", ["999"]],
				["A177r6 to A177r8", ["99"]],
			]
		)
	})
	test("the HTML page", async () => {
		const r = await fetch(`${base}/markets`)
		assert.equal(r.status, 200)
		assert.match(r.headers.get("content-type") ?? "", /^text\/html/)
		const page = await r.text()
		assert.ok(page.includes(`<section class="panel market" id="DE"><h2>${flagNextToName("de", "Germany")} (DE)</h2>`), "a section for each market, with its flag")
		assert.ok(page.includes('href="/markets#DE"'), "the list of markets links to it")
		assert.ok(
			page.includes('href="https://www.tv-plattform.de/wp-content/uploads/2026/06/DTVP_DVB-I_-Implementierungsprofil_V1-1-0_approved_03062026_CLEAN.pdf"'),
			"its references"
		)
		assert.ok(page.includes("<h3>Considerations</h3>"), "its notes")
		assert.ok(page.includes("<h3>What the codes mean for this market</h3>") && page.includes("_CLEAN.pdf#page=34"), "and what its codes mean, linked to the page of the profile")
		assert.ok(page.includes("Only A177r6, A177r7, A177r8: a document of another revision is reported with MKT001 and not validated."))
		assert.ok(page.includes("<code>serviceLogoRequired</code>") && page.includes("<code>schedule.daysAfter</code>"), "its rules and parameters")
	})
	test("JSON, with format=json or Accept: application/json", async () => {
		const expected = JSON.parse(JSON.stringify(definedMarkets().map((m) => describeMarket(m))))
		assert.deepEqual(await (await fetch(`${base}/markets?format=json`)).json(), expected)
		const r = await fetch(`${base}/markets`, { headers: { Accept: "application/json" } })
		assert.match(r.headers.get("content-type") ?? "", /^application\/json/)
		assert.deepEqual(await r.json(), expected)
		assert.ok(r.headers.get("vary")?.includes("Accept"))
	})
	test("the /check form links to each market's section, instead of giving its description", async () => {
		const page = await (await fetch(`${base}/check`)).text()
		assert.ok(page.includes("What each market checks: <a href=") && page.includes('<a href="/markets#DE" target="_blank">Germany</a>'), "a link for each market")
		assert.ok(!page.includes(findMarket("DE")!.description!), "not the description")
	})
})

// the market of a validation whose request names none: markets.default of the configuration files (dvb-i-tools #209)
describe("Default market", () => {
	const options = { ...defaults, noslr: true, nocsr: true }
	const services = createServices(loadConfig(options))
	const SL = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr6.xml"), "utf-8")
	const servers: Server[] = []
	const start = async (default_market?: string) => {
		const server = createServer(createApp(loadConfig({ ...options, default_market }), services))
		servers.push(server)
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	}
	let forDE = "",
		forNone = ""
	before(async () => {
		forDE = await start("de") // matched in any case, as the ids of requests are
		forNone = await start()
	})
	after(() =>
		servers.forEach((s) => {
			s.closeAllConnections()
			s.close()
		})
	)
	const marketOf = async (base: string, query = "", headers: Record<string, string> = {}) => {
		const r = await fetch(`${base}/validate_sl_json?images=no${query}`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", ...headers } })
		assert.equal(r.status, 200, query)
		return ((await r.json()) as { market?: { id: string } }).market?.id
	}

	describe("the setting", () => {
		test("no default market: nothing, an empty value, or none in any case", () => {
			for (const default_market of [undefined, "", " ", "none", "None", "NONE"]) {
				const config = loadConfig({ ...options, default_market })
				assert.equal(config.defaultMarket, undefined, String(default_market))
				checkMarkets(config)
				assert.equal(runningConfiguration(ALL_IN_ONE_SETTINGS, config.settings, [])["markets.default"], "none", "as shown on /stats")
			}
		})
		test("a market, in any case", () => {
			for (const default_market of ["DE", "de", " De "]) {
				const config = loadConfig({ ...options, default_market })
				checkMarkets(config)
				assert.equal(runningConfiguration(ALL_IN_ONE_SETTINGS, config.settings, [])["markets.default"], "DE")
			}
		})
		test("a market that is not defined stops the start-up", () => {
			const config = loadConfig({ ...options, default_market: "XX" })
			const refused = (e: unknown) =>
				e instanceof ConfigError && /^markets\.default: the market "XX" is not defined: the markets are "DE".*, or "none" for no market$/.test((e as Error).message)
			assert.throws(() => checkMarkets(config), refused)
			assert.throws(() => createServices(config), refused)
		})
		test("a value that is not text", () => assert.throws(() => loadConfig({ ...options, default_market: 49 }), /markets\.default must be the id of a market, or "none"/))
		test("it is only in the files of all-in-one.ts", () => {
			assert.ok(!ALL_IN_ONE_OPTIONS.some((o) => o.name == "default_market"), "no command line option")
			assert.ok(!CSR_SETTINGS.some((s) => s.path == "markets.default"), "csr.ts has no markets")
		})
	})

	describe("the /validate_* endpoints", () => {
		test("a request that names no market is for the default market", async () => {
			for (const query of ["", "&market=", "&variants="]) assert.equal(await marketOf(forDE, query), "DE", query)
			assert.equal(await marketOf(forDE, "", { "X-market": "" }), "DE")
		})
		test("market=none is for no market, in any case, with the header and the deprecated names too", async () => {
			for (const base of [forDE, forNone]) {
				for (const query of ["&market=none", "&market=None", "&market=NONE", "&variants=none"]) assert.equal(await marketOf(base, query), undefined, query)
				for (const header of ["X-market", "X-variants"]) assert.equal(await marketOf(base, "", { [header]: "none" }), undefined, header)
			}
		})
		test("without a default market, a request that names no market is for none", async () => {
			for (const query of ["", "&market="]) assert.equal(await marketOf(forNone, query), undefined, query)
		})
		test("a request that names a market is for that market", async () => {
			const [other] = parseMarkets(JSON.stringify([{ id: "APP-OTHER", name: "Other", revisions: [{ from: "r0", to: "latest" }] }]), "test-app")
			addMarkets([other])
			assert.equal(await marketOf(forDE, "&market=app-other"), "APP-OTHER")
			assert.equal(await marketOf(forNone, "&market=de"), "DE")
		})
		test("an undefined market is refused, not replaced by the default", async () => {
			const r = await fetch(`${forDE}/validate_sl_json?market=XX`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml" } })
			assert.equal(r.status, 400)
			assert.match(((await r.json()) as { parseErr: string[] }).parseErr[0], /^the market "XX" is not defined: the markets are "DE".*, or "none" for no market$/)
		})
		test("/validate_image", async () => {
			// the retrieval is refused (a private address), but the results name the market
			const market = async (query: string) =>
				((await (await fetch(`${forDE}/validate_image_json?url=${encodeURIComponent("http://127.0.0.1:1/logo.png")}${query}`)).json()) as { market?: { id: string } }).market?.id
			assert.equal(await market(""), "DE")
			assert.equal(await market("&market=none"), undefined)
		})
	})

	// the markets that a deployment offers: markets.allowed (dvb-i-tools #213)
	describe("the markets allowed", () => {
		const IT_ONLY = { ...options, allowed_markets: ["it"] }
		let forIT = "",
			forNoMarket = ""
		before(async () => {
			const run = async (opts: Record<string, unknown>) => {
				const server = createServer(createApp(loadConfig(opts), services))
				servers.push(server)
				await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
				return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
			}
			forIT = await run(IT_ONLY)
			forNoMarket = await run({ ...options, allowed_markets: "" })
		})
		const ids = (config: ValidatorConfig) => allowedMarkets(config).map((m) => m.id)
		test("not set: every market", () => {
			const config = loadConfig(options)
			assert.equal(config.allowedMarkets, undefined)
			assert.deepEqual(
				ids(config),
				definedMarkets().map((m) => m.id)
			)
			assert.equal(runningConfiguration(ALL_IN_ONE_SETTINGS, config.settings, [])["markets.allowed"], "(all)", "as shown on /stats")
		})
		test('"" and [] are no market, only A177', () => {
			for (const allowed_markets of ["", []]) {
				const config = loadConfig({ ...options, allowed_markets })
				checkMarkets(config)
				assert.deepEqual([config.allowedMarkets, ids(config)], [[], []], JSON.stringify(allowed_markets))
				assert.equal(runningConfiguration(ALL_IN_ONE_SETTINGS, config.settings, [])["markets.allowed"], "none")
				assert.deepEqual(chooseMarket("none", config), {})
				assert.match(chooseMarket("DE", config).parseErr![0], /^the market "DE" is not offered by this validator: there are no markets, or "none" for no market$/)
			}
		})
		test("a list of ids, in any case", () => {
			const config = loadConfig({ ...options, allowed_markets: [" it", "De "] })
			checkMarkets(config)
			assert.deepEqual(ids(config), ["DE", "IT"], "in the order of the markets file")
			assert.deepEqual(chooseMarket("de", config), { market: "DE" })
			assert.deepEqual(ids(loadConfig(IT_ONLY)), ["IT"])
		})
		test("values that are refused", () => {
			for (const allowed_markets of ["DE", 1, [1], [""], [" "], ["none"], ["DE", "None"], {}])
				assert.throws(
					() => loadConfig({ ...options, allowed_markets }),
					/markets\.allowed must be "", or a list of the ids of markets \(not "none"\)/,
					JSON.stringify(allowed_markets)
				)
			assert.throws(
				() => checkMarkets(loadConfig({ ...options, allowed_markets: ["DE", "XX"] })),
				(e: unknown) => e instanceof ConfigError && /^markets\.allowed: "XX" is not a market: the markets are "DE", "IT"/.test((e as Error).message)
			)
			assert.throws(
				() => checkMarkets(loadConfig({ ...options, allowed_markets: ["XX", "YY"] })),
				(e: unknown) => e instanceof ConfigError && /^markets\.allowed: "XX", "YY" are not markets: /.test((e as Error).message)
			)
		})
		test("the default market must be allowed", () => {
			const refused = (e: unknown) =>
				e instanceof ConfigError && /^markets\.default: the market "DE" is not offered by this validator: the markets are "IT", or "none" for no market$/.test((e as Error).message)
			assert.throws(() => checkMarkets(loadConfig({ ...IT_ONLY, default_market: "DE" })), refused)
			assert.throws(() => createServices(loadConfig({ ...IT_ONLY, default_market: "DE" })), refused)
			checkMarkets(loadConfig({ ...IT_ONLY, default_market: "it" }))
			checkMarkets(loadConfig({ ...options, allowed_markets: "", default_market: "none" }))
		})
		test("it is only in the files of all-in-one.ts", () => {
			assert.ok(!ALL_IN_ONE_OPTIONS.some((o) => o.name == "allowed_markets"), "no command line option")
			assert.ok(!CSR_SETTINGS.some((s) => s.path == "markets.allowed"))
		})
		test("/validate_* and /validate_image refuse a market that is not allowed", async () => {
			const r = await fetch(`${forIT}/validate_sl_json?market=de`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml" } })
			assert.equal(r.status, 400)
			assert.deepEqual(((await r.json()) as { parseErr: string[] }).parseErr, ['the market "de" is not offered by this validator: the markets are "IT", or "none" for no market'])
			for (const headers of [{ "X-market": "DE" }, { "X-variants": "DE" }] as Record<string, string>[])
				assert.equal(
					(await fetch(`${forIT}/validate_sl_json`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", ...headers } })).status,
					400,
					JSON.stringify(headers)
				)
			assert.equal((await fetch(`${forIT}/validate_image_json?url=${encodeURIComponent("http://127.0.0.1:1/logo.png")}&market=DE`)).status, 400)
			// (an A177r7 list, as IT permits no other revision)
			const IT = readFileSync(join(import.meta.dirname, "test-016", "IT", "0005r7 original network id.xml"), "utf-8")
			const forItaly = await fetch(`${forIT}/validate_sl_json?images=no&market=it`, { method: "POST", body: IT, headers: { "Content-Type": "application/xml" } })
			assert.deepEqual((await forItaly.json()).market, { id: "IT", name: "Italy" })
			assert.equal(await marketOf(forIT, "&market=none"), undefined)
			assert.equal((await fetch(`${forNoMarket}/validate_sl_json?market=IT`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml" } })).status, 400)
			assert.equal(await marketOf(forNoMarket), undefined)
		})
		test("/check offers only the markets allowed, and refuses another", async () => {
			const page = await (await fetch(`${forIT}/check`)).text()
			assert.ok(page.includes('name="market" value="IT" id="marketIT"') && !page.includes('id="marketDE"'), "IT only")
			assert.ok(page.includes('<a href="/markets#IT" target="_blank">Italy</a>') && !page.includes('href="/markets#DE"'), "and the links to them")
			assert.ok(!(await (await fetch(`${forNoMarket}/check`)).text()).includes('name="market"'), "no Market choice without a market")
			const body = new FormData()
			for (const [name, value] of Object.entries({ testtype: "sl", doclocation: "file", images: "no", market: "DE" })) body.set(name, value)
			body.set("XMLfile", new Blob([SL]), "sl.xml")
			assert.ok((await (await fetch(`${forIT}/check`, { method: "POST", body })).text()).includes("the market &quot;DE&quot; is not offered by this validator"))
		})
		test("/markets describes only the markets allowed", async () => {
			const listed = async (base: string) => ((await (await fetch(`${base}/markets?format=json`)).json()) as { id: string }[]).map((m) => m.id)
			assert.deepEqual(await listed(forIT), ["IT"])
			assert.deepEqual(await listed(forNoMarket), [])
			const page = await (await fetch(`${forIT}/markets`)).text()
			assert.ok(page.includes('id="IT"') && !page.includes('id="DE"'))
		})
		test("/stats shows them", async () => assert.ok((await (await fetch(`${forIT}/stats`)).text()).includes("<tr><td>markets.allowed</td><td>it</td></tr>")))
	})

	describe("the pages", () => {
		const NONE_CHOICE = 'name="market" value="none" id="marketNone"',
			DE_CHOICE = 'name="market" value="DE" id="marketDE"'
		const check = async (market?: string) => {
			const body = new FormData()
			for (const [name, value] of Object.entries({ testtype: "sl", doclocation: "file", images: "no", ...(market == undefined ? {} : { market }) })) body.set(name, value)
			body.set("XMLfile", new Blob([SL]), "sl.xml")
			return (await fetch(`${forDE}/check`, { method: "POST", body })).text()
		}
		test("the /check form selects the default market", async () => {
			const page = await (await fetch(`${forDE}/check`)).text()
			assert.ok(page.includes(`${DE_CHOICE} checked`) && page.includes(`${NONE_CHOICE}><span>None (A177 baseline)</span>`))
			const none = await (await fetch(`${forNone}/check`)).text()
			assert.ok(none.includes(`${NONE_CHOICE} checked`) && !none.includes(`${DE_CHOICE} checked`))
		})
		test("the form validates for the market chosen, and keeps the choice", async () => {
			const FOR_DE = 'for the market <a href="/markets#DE">'
			const none = await check("none")
			assert.ok(!none.includes(FOR_DE) && none.includes(`${NONE_CHOICE} checked`), "none, not the default")
			for (const market of [undefined, "DE"]) {
				const page = await check(market)
				assert.ok(page.includes(FOR_DE) && page.includes(`${DE_CHOICE} checked`), String(market))
			}
		})
		test("/markets marks the default market", async () => {
			const defaultsOf = async (base: string) =>
				((await (await fetch(`${base}/markets?format=json`)).json()) as { id: string; default: boolean }[]).filter((m) => m.default).map((m) => m.id)
			assert.deepEqual(await defaultsOf(forDE), ["DE"])
			assert.deepEqual(await defaultsOf(forNone), [])
			const MARK = "This is the default market of this validator"
			assert.ok((await (await fetch(`${forDE}/markets`)).text()).includes(MARK))
			assert.ok(!(await (await fetch(`${forNone}/markets`)).text()).includes(MARK))
		})
		test("/stats shows it", async () => {
			assert.ok((await (await fetch(`${forDE}/stats`)).text()).includes("<tr><td>markets.default</td><td>DE</td></tr>"))
			assert.ok((await (await fetch(`${forNone}/stats`)).text()).includes("<tr><td>markets.default</td><td>none</td></tr>"))
		})
	})

	test("a direct validation, as the document tests make, has no default market", async () => {
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(SL, errs, { images: "no" })
		assert.equal(errs.market, undefined)
	})
})

// the User-Agent of the requests of a validation (dvb-i-tools #208)
describe("User-Agent", () => {
	// the software version is the validator's: the version of the package dvb-i-validator, not of the server (dvb-i-tools #313)
	const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, "..", "packages", "validator", "package.json"), "utf-8")).version
	const HARDWARE = DEFAULT_USER_AGENT_SETTINGS.hardwareVersion
	const PLAIN = `DVB-I validator ${NODE_PRODUCT}`
	const uas = (revision: string, { vendor = "PaulHiggs", model = "DVB-I-Validator", hardware = HARDWARE, family = "DVB-I Tools" } = {}) =>
		`DVB-I/A177${revision} (; ${vendor}; ${model}; ${VERSION}; ${hardware}; ${family};) ${NODE_PRODUCT}`
	const market = (id: string, userAgent: Record<string, unknown>, more: Record<string, unknown> = {}) => ({
		id,
		name: id,
		revisions: [{ from: "r6", to: "latest", parameters: { userAgent } }],
		...more,
	})

	const options = { ...defaults, nocsr: true }
	const config = loadConfig(options)
	const services = createServices(config)
	const SL = readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr6.xml"), "utf-8")
	const agents: string[] = []
	const servers: Server[] = []
	let docs = "",
		app = "",
		appDE = ""
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		addMarkets(
			parseMarkets(
				JSON.stringify([
					market("UA-NAMES", { familyName: "Market TV" }),
					market("UA-R7", { vendorName: "V", modelName: "M", familyName: "F", hardwareVersion: "H", revision: "R7" }, { permitted: ["r6", "r7"] }),
					market("UA-NONE", { revision: "none" }),
					market("UA-PERMITS", {}, { permitted: ["r6", "r7"] }),
				]),
				"test-app"
			)
		)
		const start = async (server: Server) => {
			servers.push(server)
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
			return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		}
		docs = await start(
			createServer((req, res) => {
				agents.push(req.headers["user-agent"] ?? "")
				if (req.url == "/missing.xml") res.statusCode = 404
				if (req.url == "/logo.png") res.setHeader("Content-Type", "image/png").end(testPNG(320, 180))
				else res.setHeader("Content-Type", "application/xml").end(SL)
			})
		)
		app = await start(createServer(createApp(config, services)))
		appDE = await start(createServer(createApp(loadConfig({ ...options, default_market: "UA-R7" }), services)))
	})
	after(() => {
		servers.forEach((s) => {
			s.closeAllConnections()
			s.close()
		})
		configureFetchPolicy({ allowPrivateAddresses: false, userAgent: DEFAULT_USER_AGENT_SETTINGS })
	})
	type Result = { parseErr?: string[]; userAgent?: { revision: string; value: string } }
	// the User-Agent that a request for a service list is made with, which is also in the results
	const sent = async (query = "", base = app) => {
		agents.length = 0
		const r = await fetch(`${base}/validate_sl_json?images=no&url=${encodeURIComponent(`${docs}/sl.xml`)}${query}`)
		assert.equal(r.status, 200, query)
		const { userAgent } = (await r.json()) as Result
		assert.ok(agents.length > 0 && agents.every((a) => a == userAgent?.value), `${query}: ${agents.join(", ")}`)
		return userAgent!.value
	}
	const configured = async (userAgent: Partial<typeof DEFAULT_USER_AGENT_SETTINGS>, work: () => Promise<void>) => {
		configureFetchPolicy({ userAgent: { ...DEFAULT_USER_AGENT_SETTINGS, ...userAgent } })
		try {
			await work()
		} finally {
			configureFetchPolicy({ userAgent: DEFAULT_USER_AGENT_SETTINGS })
		}
	}

	describe("the settings", () => {
		test("the defaults", () => {
			assert.deepEqual(config.fetch.dvbiUserAgent, { revision: "", vendorName: "PaulHiggs", modelName: "DVB-I-Validator", familyName: "DVB-I Tools", hardwareVersion: HARDWARE })
			assert.match(HARDWARE, /^[\x20-\x7e]+$/)
			assert.ok(!/[;()]/.test(HARDWARE))
		})
		test("the revision", () => {
			for (const ua_revision of ["", "none", "NONE", "r0", "r6", "R6", "r8"]) assert.equal(loadConfig({ ...options, ua_revision }).fetch.dvbiUserAgent.revision, ua_revision)
			for (const ua_revision of ["r9", "6", "latest", " ", 6])
				assert.throws(
					() => loadConfig({ ...options, ua_revision }),
					(e: unknown) => e instanceof ConfigError && /^fetch\.dvbiUserAgent\.revision must be a revision of A177/.test((e as Error).message),
					String(ua_revision)
				)
		})
		test("the names", () => {
			for (const [option, path] of [
				["ua_vendor_name", "vendorName"],
				["ua_model_name", "modelName"],
				["ua_family_name", "familyName"],
				["ua_hardware_version", "hardwareVersion"],
			])
				for (const value of ["", " ", "a;b", "a(b", "a)b", "a\nb", "caf\u00e9", 1])
					assert.throws(
						() => loadConfig({ ...options, [option]: value }),
						(e: unknown) => e instanceof ConfigError && (e as Error).message.startsWith(`fetch.dvbiUserAgent.${path} must be printable ASCII`),
						`${path} ${value}`
					)
		})
		test("they are not shown on /stats, have no command line option, and are not settings of csr.ts", () => {
			const rows = runningConfiguration(ALL_IN_ONE_SETTINGS, loadConfig({ ...options, ua_vendor_name: "Secret", ua_revision: "r6" }).settings, [])
			assert.deepEqual([rows["fetch.dvbiUserAgent.vendorName"], rows["fetch.dvbiUserAgent.revision"], rows["fetch.dvbiUserAgent.modelName"]], ["(set)", "(set)", "(default)"])
			assert.ok(!ALL_IN_ONE_OPTIONS.some((o) => o.name.startsWith("ua_")) && !CSR_SETTINGS.some((s) => s.path.startsWith("fetch.dvbiUserAgent")))
		})
	})

	describe("the parameter of a market", () => {
		const problems = (userAgent: Record<string, unknown>, more: Record<string, unknown> = {}) => {
			try {
				parseMarkets(JSON.stringify([market("XX", userAgent, more)]), "test.json")
			} catch (err) {
				assert.ok(err instanceof MarketsError)
				return (err as Error).message
			}
			return ""
		}
		test("values that cannot be used", () => {
			assert.match(problems({ hardwareVersion: "" }), /"userAgent\.hardwareVersion" must be printable ASCII/)
			assert.match(problems({ familyName: "a;b" }), /"userAgent\.familyName" must be printable ASCII/)
			assert.match(problems({ revision: "r9" }), /"userAgent\.revision" must be a revision of A177/)
			assert.match(problems({ revision: "r8" }, { permitted: ["r6", "r7"] }), /"userAgent\.revision" must be a revision that the market permits, or "none": r6, r7, none/)
			for (const name of ["capabilities", "softwareVersion", "reserved"]) assert.match(problems({ [name]: "x" }), /is not a parameter/)
		})
		test("values that can", () => {
			assert.equal(problems({ revision: "R7", vendorName: "A vendor" }, { permitted: ["r6", "r7"] }), "")
			assert.equal(problems({ revision: "none" }, { permitted: ["r6"] }), "")
		})
		test("its description for /markets", () => {
			const [m] = parseMarkets(JSON.stringify([market("XX", { familyName: "TV", revision: "none" })]), "test.json")
			assert.deepEqual(
				describeMarket(m).revisions[0].parameters.map((p) => [p.name, p.value, p.a177]),
				[
					["userAgent.familyName", "TV", "as configured"],
					["userAgent.revision", "none", "as configured"],
				]
			)
		})
	})

	test("the default revision: the market's, the configuration's, or the latest", () => {
		for (const [configuredRevision, id, expected] of [
			["", undefined, "r8"],
			["R6", undefined, "r6"],
			["none", undefined, "none"],
			["", "UA-PERMITS", "r7"],
			["r8", "UA-PERMITS", "r7"],
			["r3", "UA-PERMITS", "r7"],
			["r6", "UA-PERMITS", "r6"], // else the highest permitted
			["none", "UA-PERMITS", "none"], // without falling back to one that the market permits
			["r6", "UA-R7", "r7"],
			["none", "UA-R7", "r7"],
			["r6", "UA-NONE", "none"],
		] as [string, string | undefined, string][])
			assert.equal(defaultUserAgentRevision(configuredRevision, id ? findMarket(id) : undefined), expected, `${configuredRevision} ${id}`)
	})

	describe("what is sent", () => {
		test("by default", async () => assert.equal(await sent(), uas("r8")))
		test("the revision the request asks for, in any case", async () => {
			for (const revision of ["r6", "R6"]) assert.equal(await sent(`&ua_revision=${revision}`), uas("r6"))
			assert.equal(await sent("&ua_revision=r0"), uas("r0"))
			assert.equal(await sent("&ua_revision="), uas("r8"), "an empty value is the default")
		})
		test("none is the plain User-Agent", async () => {
			for (const revision of ["none", "None"]) assert.equal(await sent(`&ua_revision=${revision}`), PLAIN)
		})
		test("the values of the market, each on its own", async () => {
			assert.equal(await sent("&market=UA-NAMES"), uas("r8", { family: "Market TV" }))
			assert.equal(await sent("&market=UA-NAMES&ua_revision=r5"), uas("r5"), "its settings are for r6 and later")
			const all = { vendor: "V", model: "M", family: "F", hardware: "H" }
			assert.equal(await sent("&market=UA-R7"), uas("r7", all))
			assert.equal(await sent("&market=UA-R7&ua_revision=r6"), uas("r6", all), "the request wins")
			assert.equal(await sent("&market=UA-NONE"), PLAIN)
		})
		test("the default market's, unless the request is for none (dvb-i-tools #209)", async () => {
			assert.equal(await sent("", appDE), uas("r7", { vendor: "V", model: "M", family: "F", hardware: "H" }))
			assert.equal(await sent("&market=none", appDE), uas("r8"))
		})
		test("the values of the configuration, which the market's replace", () =>
			configured({ revision: "r6", vendorName: "Deployment", familyName: "Local" }, async () => {
				assert.equal(await sent(), uas("r6", { vendor: "Deployment", family: "Local" }))
				assert.equal(await sent("&market=UA-NAMES"), uas("r6", { vendor: "Deployment", family: "Market TV" }))
				assert.equal(await sent("&ua_revision=r8"), uas("r8", { vendor: "Deployment", family: "Local" }))
			}))
		test("the configuration's values are applied by the server", () => {
			const before = { ...currentFetchPolicy() }
			try {
				applyFetchPolicy(loadConfig({ ...options, ua_revision: "r5", ua_model_name: "Other" }))
				assert.deepEqual([currentFetchPolicy().userAgent.revision, currentFetchPolicy().userAgent.modelName], ["r5", "Other"])
			} finally {
				configureFetchPolicy(before)
			}
		})
		test("reference data is requested with the plain User-Agent", () => assert.equal((fetch_options.headers as Record<string, string>)["User-Agent"], PLAIN))
		test("by the requests that a validation makes itself", async () => {
			agents.length = 0
			const errs = new ErrorList()
			await services.imagecheck!.doValidateImage(`${docs}/logo.png`, errs, { uaRevision: "r6", images: "scaled" })
			assert.ok(agents.length >= 2 && agents.every((a) => a == uas("r6")), agents.join(", "))
			// and the image variants of a service list that the German market requires, for a document that is POSTed
			agents.length = 0
			const withLogo = SL.replace(
				/<ServiceType /,
				`<RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/><tva:MediaLocator><tva:MediaUri contentType="image/png">${docs}/logo.png</tva:MediaUri></tva:MediaLocator></RelatedMaterial>$&`
			)
			const r = await fetch(`${app}/validate_sl_json?market=DE&images=no&ua_revision=r7&url=${encodeURIComponent(`${docs}/sl.xml`)}`, {
				method: "POST",
				body: withLogo,
				headers: { "Content-Type": "application/xml" },
			})
			assert.equal(((await r.json()) as Result).userAgent?.value, uas("r7"))
			assert.ok(agents.length > 0 && agents.every((a) => a == uas("r7")), agents.join(", "))
		})
	})

	describe("the results", () => {
		const post = async (headers: Record<string, string> = {}) =>
			(await (await fetch(`${app}/validate_sl_json?images=no`, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", ...headers } })).json()) as Result
		test("have no User-Agent when nothing was requested", async () => assert.equal((await post()).userAgent, undefined))
		test("have it when the server answers with an error", async () => {
			const result = (await (await fetch(`${app}/validate_sl_json?ua_revision=r6&url=${encodeURIComponent(`${docs}/missing.xml`)}`)).json()) as Result
			assert.ok(result.parseErr?.[0].startsWith("error (404"))
			assert.deepEqual(result.userAgent, { revision: "r6", value: uas("r6") })
		})
		test("the HTML page", async () => {
			const page = await (await fetch(`${app}/validate_sl?images=no&url=${encodeURIComponent(`${docs}/sl.xml`)}`)).text()
			assert.ok(page.includes(`requested as <code>${uas("r8")}</code>`))
		})
	})

	describe("a revision that is refused", () => {
		const refused = async (path: string, message: RegExp, init?: RequestInit) => {
			agents.length = 0
			const r = await fetch(app + path, init)
			assert.equal(r.status, 400, path)
			assert.match(((await r.json()) as Result).parseErr![0], message)
			assert.equal(agents.length, 0, "nothing is requested")
		}
		const url = () => encodeURIComponent(`${docs}/sl.xml`)
		const NOT_PERMITTED = /^the revision r4 is not permitted by the market DE: the permitted revisions are r6, r7, r8$/
		test("one that the market does not permit", async () => {
			await refused(`/validate_sl_json?market=DE&ua_revision=r4&url=${url()}`, NOT_PERMITTED)
			await refused(`/validate_image_json?market=DE&ua_revision=r4&url=${url()}`, NOT_PERMITTED)
			assert.equal(await sent("&market=DE&ua_revision=none"), PLAIN, "none is always permitted")
			assert.equal(await sent("&market=none&ua_revision=r4"), uas("r4"), "without a market, every revision is")
		})
		test("one that is not a revision", async () => {
			for (const revision of ["r9", "8", "latest"])
				await refused(`/validate_sl_json?ua_revision=${revision}&url=${url()}`, /is not a revision of A177: the revisions are r0, .*r8, or "none"$/)
		})
		test("with the header of a POST", () =>
			refused("/validate_sl_json", /"r9" is not a revision/, { method: "POST", body: SL, headers: { "Content-Type": "application/xml", "X-ua-revision": "r9" } }))
		test("by a direct validation", async () => {
			await assert.rejects(services.slcheck!.doValidateServiceList(SL, new ErrorList(), { market: "DE", uaRevision: "r4", images: "no" }), { message: NOT_PERMITTED })
		})
	})

	describe("the /check form", () => {
		const check = async (fields: Record<string, string>, base = app) => {
			agents.length = 0
			const body = new URLSearchParams({ testtype: "sl", doclocation: "url", XMLurl: `${docs}/sl.xml`, images: "no", market: "none", ...fields })
			return (await fetch(`${base}/check`, { method: "POST", body })).text()
		}
		const selected = (page: string) => /<select id="uaRevision".*?<option value="([^"]*)" selected>/.exec(page)?.[1]
		test("offers every revision, and none, with the default selected", async () => {
			const page = await (await fetch(`${app}/check`)).text()
			const select = /<select id="uaRevision".*?<\/select>/.exec(page)![0]
			assert.deepEqual(
				[...select.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1]),
				["r8", "r7", "r6", "r5", "r4", "r3", "r2", "r1", "r0", "none"]
			)
			assert.equal(selected(page), "r8")
			assert.equal(selected(await (await fetch(`${appDE}/check`)).text()), "r7", "the default market's")
			// for the page script, the revisions of each market and its default
			const markets = JSON.parse(/data-markets="([^"]*)"/.exec(select)![1].replaceAll("&quot;", '"'))
			assert.deepEqual(markets.DE, { revisions: ["r6", "r7", "r8", "none"], default: "r8" })
			assert.deepEqual([markets["UA-R7"].default, markets.none.default, markets.none.revisions.length], ["r7", "r8", 10])
		})
		test("the choice is used, and kept", async () => {
			const page = await check({ uaRevision: "r6" })
			assert.deepEqual([...new Set(agents)], [uas("r6")])
			assert.equal(selected(page), "r6")
			await check({ uaRevision: "none" })
			assert.deepEqual([...new Set(agents)], [PLAIN])
			await check({})
			assert.deepEqual([...new Set(agents)], [uas("r8")], "without the field, the default")
		})
		test("a revision that the market does not permit is an error of the form", async () => {
			const page = await check({ market: "DE", uaRevision: "r4" })
			assert.ok(page.includes("is not permitted by the market DE"))
			assert.equal(agents.length, 0, "nothing is requested")
			assert.equal(selected(page), "r8", "the market's default is selected")
		})
		// the server of such a document may refuse a User-Agent that is not one of the market's
		test("a content guide, playlist or XML AIT has the User-Agent of the default market, but is validated for none", async () => {
			const OF_MARKET = { vendor: "V", model: "M", family: "F", hardware: "H" }
			for (const fields of [{ testtype: "cg", requestType: services.cgcheck!.supportedRequests[0].value }, { testtype: "pl" }, { testtype: "ait" }] as Record<string, string>[]) {
				// whatever the market of the form, which is hidden for these
				for (const market of ["none", "UA-NAMES", "UA-R7"]) {
					const page = await check({ ...fields, market }, appDE)
					assert.deepEqual([...new Set(agents)], [uas("r7", OF_MARKET)], `${fields.testtype} ${market}`)
					assert.ok(page.includes(`requested as <code>${uas("r7", OF_MARKET)}</code>`) && !page.includes("for the market <a"), fields.testtype)
				}
				await check({ ...fields, uaRevision: "r6" }, appDE)
				assert.deepEqual([...new Set(agents)], [uas("r6", OF_MARKET)], "the revision chosen")
				await check({ ...fields, uaRevision: "none" }, appDE)
				assert.deepEqual([...new Set(agents)], [PLAIN])
				const refused = await check({ ...fields, uaRevision: "r8" }, appDE)
				assert.ok(refused.includes("is not permitted by the market UA") && agents.length == 0, "a revision that the default market does not permit")
			}
			// a service list has the market of the form, none included
			await check({ market: "none" }, appDE)
			assert.deepEqual([...new Set(agents)], [uas("r8")])
			// the page script knows the default market
			assert.ok((await (await fetch(`${appDE}/check`)).text()).includes('data-default-market="UA-R7"'))
			assert.ok((await (await fetch(`${app}/check`)).text()).includes('data-default-market="none"'))
		})
		test("without a default market, the market of the form does not apply to a content guide", async () => {
			const page = await check({ testtype: "cg", requestType: services.cgcheck!.supportedRequests[0].value, market: "UA-R7", uaRevision: "r4" })
			assert.ok(!page.includes("is not permitted by the market"))
			assert.deepEqual([...new Set(agents)], [uas("r4")])
		})
	})
})

// an image has a timeout of its own, longer than a document's (fetch.imageTimeoutMs), a timed-out image is a warning (IMG014)
// rather than the error IMG001, and an image that takes longer than a document may is information (IMG015) (dvb-i-tools #192)
describe("Slow images", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, noait: true, nocsr: true }))
	const PNG = testPNG(16, 9)
	// the delay of each image, in ms
	const DELAYS: Record<string, number> = { "/fast.png": 0, "/slow.png": 400, "/stalled.png": 1500 }
	let server: Server,
		base = ""
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer(async (req, res) => {
			const path = new URL(req.url ?? "", "http://localhost").pathname
			if (!(path in DELAYS)) {
				res.statusCode = 404
				return res.end()
			}
			await sleep(DELAYS[path])
			if (res.destroyed) return
			res.setHeader("Content-Type", "image/png")
			res.end(PNG)
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	const list = (path: string) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:slow-images" version="1" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:tva="urn:tva:metadata:2027" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Slow images</Name>
	<ProviderName>Regression Test</ProviderName>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:slow-images-svc1</UniqueIdentifier>
		<ServiceName>Test</ServiceName>
		<ProviderName>Regression Test</ProviderName>
		<RelatedMaterial>
			<tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/>
			<tva:MediaLocator><tva:MediaUri contentType="image/png">${base}${path}</tva:MediaUri></tva:MediaLocator>
		</RelatedMaterial>
	</Service>
</ServiceList>`
	// a document may take 200 ms, an image 800 ms
	const validate = async (path: string) => {
		const errs = new ErrorList()
		configureFetchPolicy({ checkImages: true, timeout: 200, imageTimeout: 800 })
		try {
			await services.slcheck!.doValidateServiceList(list(path), errs, { images: "yes", report_schema_version: false })
		} finally {
			configureFetchPolicy({ checkImages: false, timeout: 3000, imageTimeout: 10000 })
		}
		const typed = (e: { code: string; type?: string }) => `${e.code}${e.type == WARNING ? " (W)" : e.type == INFORMATION ? " (I)" : ""}`
		return { codes: [...errs.errors, ...errs.warnings, ...errs.informationals].map(typed).filter((c) => /^IMG0(01|02|14|15)/.test(c)), errs }
	}
	test("legitimate: an image that arrives at once", async () => assert.deepEqual((await validate("/fast.png")).codes, []))
	test("an image that takes longer than a document may, but arrives within the image timeout, is information (IMG015)", async () => {
		const { codes, errs } = await validate("/slow.png")
		assert.deepEqual(codes, ["IMG015 (I)"])
		assert.match(errs.informationals.find((e) => e.code == "IMG015")!.message, /^the image at .*\/slow\.png took \d+ ms to arrive, longer than the 200 ms a document may take$/)
	})
	test("an image that does not arrive within the image timeout is a warning (IMG014), not IMG001", async () => {
		const { codes, errs } = await validate("/stalled.png")
		assert.deepEqual(codes, ["IMG014 (W)"])
		assert.match(errs.warnings.find((e) => e.code == "IMG014")!.message, /^the image at .*\/stalled\.png did not arrive within 800 ms$/)
	})
	test("an image that is not there is still IMG002", async () => assert.deepEqual((await validate("/missing.png")).codes, ["IMG002"]))
	test("an image that cannot be retrieved for another reason is still IMG001", async () => {
		// a port that nothing listens on
		const closed = createServer()
		await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve))
		const port = (closed.address() as AddressInfo).port
		await new Promise<void>((resolve) => closed.close(() => resolve()))
		const errs = new ErrorList()
		configureFetchPolicy({ checkImages: true })
		try {
			await services.slcheck!.doValidateServiceList(list("/fast.png").replace(base, `http://127.0.0.1:${port}`), errs, { images: "yes", report_schema_version: false })
		} finally {
			configureFetchPolicy({ checkImages: false })
		}
		assert.deepEqual(
			errs.errors.map((e) => e.code).filter((c) => c.startsWith("IMG")),
			["IMG001"]
		)
	})
	test("a document keeps the document timeout", async () => {
		configureFetchPolicy({ timeout: 200, imageTimeout: 800 })
		try {
			const { error, timedOut } = await safeFetch(`${base}/slow.png`)
			assert.deepEqual([timedOut, error], [true, `timeout after 200ms retrieving ${base}/slow.png`])
			const image = await safeFetch(`${base}/slow.png`, undefined, 800)
			// longer than the document timeout: not ">= 400", as a timer can fire a little early by performance.now()
			assert.ok(image.response?.ok && image.elapsedMs! > 200, "with the image timeout it arrives")
		} finally {
			configureFetchPolicy({ timeout: 3000, imageTimeout: 10000 })
		}
	})
	test("the setting fetch.imageTimeoutMs", () => {
		assert.equal(loadConfig({ ...defaults }).fetch.imageTimeoutMs, 10000, "10 s by default")
		const config = loadConfig({ ...defaults, image_timeout_ms: 15000 })
		assert.equal(config.fetch.imageTimeoutMs, 15000)
		assert.throws(
			() => loadConfig({ ...defaults, image_timeout_ms: 0 }),
			(e: unknown) => e instanceof ConfigError && /fetch\.imageTimeoutMs must be a positive whole number/.test((e as Error).message)
		)
	})
})

// traversal.maxDocuments of the configuration files can be "unlimited", as a request's max_traversal can, but not
// traversal.maxDepth: a traversal goes at most about 6 levels deep (dvb-i-tools #194)
describe("An unlimited number of documents in the configuration", () => {
	const folder = mkdtempSync(join(tmpdir(), "dvbi-unlimited-"))
	after(() => {
		rmSync(folder, { recursive: true, force: true })
		configureFetchPolicy({ maxTraversalDocuments: 100 })
	})
	let n = 0
	const local = (traversal: unknown) => {
		const name = join(folder, `local-${++n}.json`)
		writeFileSync(name, JSON.stringify({ traversal }))
		return name
	}
	const NONE = join(folder, "none.json")
	const problems = (traversal: unknown) => {
		try {
			serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, local(traversal))
		} catch (e) {
			assert.ok(e instanceof ConfigError)
			return (e as Error).message
				.split("\n")
				.slice(1)
				.map((line) => line.trim())
		}
		return []
	}
	test("legitimate: maxDocuments unlimited, or a whole number", () => {
		assert.deepEqual(problems({ allowed: true, maxDocuments: "unlimited" }), [])
		assert.deepEqual(problems({ maxDocuments: 1 }), [])
	})
	test("invalid: other text, 0 or a negative number for maxDocuments", () => {
		for (const value of ["lots", "Unlimited", 0, -1, 2.5])
			assert.deepEqual(problems({ maxDocuments: value }), ['traversal.maxDocuments must be a positive whole number or "unlimited"'], String(value))
	})
	test("invalid: maxDepth is never unlimited", () => assert.deepEqual(problems({ maxDepth: "unlimited" }), ["traversal.maxDepth must be a positive whole number"]))
	test("the configuration and the fetch policy have no limit", () => {
		const config = loadConfig({ ...defaults, ...serverOptions(ALL_IN_ONE_SETTINGS, {}, NONE, local({ maxDocuments: "unlimited" })) })
		assert.equal(config.traversal.maxDocuments, Infinity)
		assert.equal(loadConfig({ ...defaults }).traversal.maxDocuments, 100, "100 by default")
		assert.equal(runningConfiguration(ALL_IN_ONE_SETTINGS, config.settings, [])["traversal.maxDocuments"], "unlimited", "/stats")
		applyFetchPolicy(config)
		try {
			assert.equal(currentFetchPolicy().maxTraversalDocuments, Infinity)
		} finally {
			configureFetchPolicy({ maxTraversalDocuments: 100 })
		}
	})
	test("the /check form shows unlimited, and submitting it unchanged validates", async () => {
		const config = loadConfig({ ...defaults, allow_traversal: true, nopl: true, nocg: true, noslr: true, noait: true, nocsr: true })
		const app = createServer(createApp(config, createServices(config)))
		await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
		configureFetchPolicy({ maxTraversalDocuments: Infinity })
		try {
			const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
			const form = await (await fetch(`${base}/check`)).text()
			const field = form.match(/<input type="text" id="maxTraversal"[^>]*>/)?.[0] ?? ""
			assert.ok(field.includes('value="unlimited"') && !form.includes("Infinity"), field)
			const body = new FormData()
			for (const [k, v] of Object.entries({ testtype: "sl", doclocation: "file", traverse: "on", maxTraversal: "unlimited", images: "no" })) body.append(k, v)
			body.append("XMLfile", new Blob([readFileSync(join(import.meta.dirname, "test-002", "SAT-IPr8.xml"))], { type: "application/xml" }), "sl.xml")
			const page = await (await fetch(`${base}/check`, { method: "POST", body })).text()
			assert.ok(!page.includes("the maximum number of documents to traverse must be"), "accepted")
			assert.ok(page.includes('class="results-head"'), "validated")
		} finally {
			configureFetchPolicy({ maxTraversalDocuments: 100 })
			app.close()
		}
	})
})

// the colour checks of images (dvb-i-tools #179): with Image checking "Yes with colour checks" (images=colour or
// scaled-colour), each image is decoded with sharp, and against the image variant its transparency and colours are checked
describe("Colour checks of images", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocsr: true }))
	addMarkets(
		parseMarkets(
			JSON.stringify([
				{
					id: "COLOURS",
					name: "light and dark logos",
					revisions: [{ from: "r0", to: "latest", parameters: { imageVariants: { required: ["16x9_colour_light", "16x9_colour_dark"] } } }],
				},
			]),
			"test-app"
		)
	)
	// an 8-bit RGBA PNG, each pixel given by a function
	const pixelPNG = (width: number, height: number, pixel: (x: number, y: number) => [number, number, number, number]) => {
		const crc = (bytes: Buffer) => {
			let c = ~0
			for (const b of bytes) {
				c ^= b
				for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1))
			}
			return ~c >>> 0
		}
		const chunk = (kind: string, data: Buffer) => {
			const body = Buffer.concat([Buffer.from(kind, "latin1"), data])
			const out = Buffer.alloc(12 + data.length)
			out.writeUInt32BE(data.length, 0)
			body.copy(out, 4)
			out.writeUInt32BE(crc(body), 8 + data.length)
			return out
		}
		const header = Buffer.alloc(13)
		header.writeUInt32BE(width, 0)
		header.writeUInt32BE(height, 4)
		header.set([8, 6, 0, 0, 0], 8)
		const rows = Buffer.concat(
			Array.from({ length: height }, (_, y) => Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: width }, (_, x) => pixel(x, y)).flat())]))
		)
		return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows)), chunk("IEND", Buffer.alloc(0))])
	}
	// 160x90 logos: a shape in the middle on a transparent background, or the same shape on an opaque background
	const inShape = (x: number, y: number) => x >= 40 && x < 120 && y >= 20 && y < 70
	const LOGOS: Record<string, Buffer> = {
		"/white.png": pixelPNG(160, 90, (x, y) => (inShape(x, y) ? [255, 255, 255, 255] : [0, 0, 0, 0])),
		"/light.png": pixelPNG(160, 90, (x, y) => (inShape(x, y) ? [240, 220, 120, 255] : [0, 0, 0, 0])),
		"/dark.png": pixelPNG(160, 90, (x, y) => (inShape(x, y) ? [20, 30, 90, 255] : [0, 0, 0, 0])),
		"/grey.png": pixelPNG(160, 90, (x, y) => (inShape(x, y) ? [118, 118, 118, 255] : [0, 0, 0, 0])),
		"/opaque.png": pixelPNG(160, 90, () => [255, 255, 255, 255]),
	}
	// a PNG whose header is right, but whose image data is cut short
	const truncated = (() => {
		const png = LOGOS["/light.png"]
		const idat = png.indexOf("IDAT")
		return Buffer.concat([png.subarray(0, idat + 4 + 20), Buffer.from("IEND")])
	})()
	let server: Server,
		base = ""
	let variantLogos: Record<string, string> = {} // the logo of the service list requested with each variant
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const url = new URL(req.url ?? "", "http://localhost")
			if (url.pathname == "/truncated.png") {
				res.setHeader("Content-Type", "image/png")
				return res.end(truncated)
			}
			if (LOGOS[url.pathname]) {
				res.setHeader("Content-Type", "image/png")
				return res.end(LOGOS[url.pathname])
			}
			const variant = url.searchParams.get("image_variant") ?? ""
			res.setHeader("Content-Type", "application/xml")
			const given = variantLogos[variant] ?? "/light.png"
			res.end(list(given.startsWith("data:") ? given : `${base}${given}`))
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	const list = (logo: string) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:colours" version="1" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:tva="urn:tva:metadata:2027" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>Colours</Name>
	<ProviderName>Regression Test</ProviderName>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:colours-svc1</UniqueIdentifier>
		<ServiceName>Test</ServiceName>
		<ProviderName>Regression Test</ProviderName>
		<RelatedMaterial>
			<tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/>
			<tva:MediaLocator><tva:MediaUri contentType="image/png">${logo}</tva:MediaUri></tva:MediaLocator>
		</RelatedMaterial>
	</Service>
</ServiceList>`
	const pixelCodes = /^(IMG016|IMV006|IMV007|IMV008|IMV009|IMV010)/
	const validate = async (logo: string, imageVariant: string | undefined, images: "yes" | "colour" | "scaled-colour" = "colour", market?: string) => {
		const errs = new ErrorList()
		configureFetchPolicy({ checkImages: true })
		try {
			await services.slcheck!.doValidateServiceList(list(logo), errs, {
				images,
				imageVariant,
				market,
				documentUrl: `${base}/sl.xml${imageVariant ? `?image_variant=${imageVariant}` : ""}`,
				report_schema_version: false,
			})
		} finally {
			configureFetchPolicy({ checkImages: false })
		}
		return {
			codes: [...errs.errors, ...errs.warnings]
				.map((e) => e.code)
				.filter((c) => pixelCodes.test(c))
				.sort(),
			errs,
		}
	}
	const logo = (path: string) => `${base}${path}`

	describe("the measures of the pixels", () => {
		test("a white shape on a transparent background", async () => {
			const m = await measurePixels(LOGOS["/white.png"])
			assert.ok(m.readable)
			assert.ok(Math.abs(m.transparentShare - (1 - (80 * 50) / (160 * 90))) < 0.02, `transparent ${m.transparentShare}`)
			assert.ok(m.whiteShare > 0.99 && m.luminance > 0.99 && m.contrastWithBlack > 20, JSON.stringify(m))
		})
		test("an opaque image has no transparent pixels", async () => assert.equal(((await measurePixels(LOGOS["/opaque.png"])) as { transparentShare: number }).transparentShare, 0))
		test("a dark shape contrasts with white, not with black", async () => {
			const m = (await measurePixels(LOGOS["/dark.png"])) as { contrastWithWhite: number; contrastWithBlack: number }
			assert.ok(m.contrastWithWhite >= 4.5 && m.contrastWithWhite > m.contrastWithBlack, JSON.stringify(m))
		})
		test("data that is not an image, and an image cut short", async () => {
			assert.equal((await measurePixels(Buffer.from("not an image"))).readable, false)
			assert.equal((await measurePixels(truncated)).readable, false)
		})
	})

	describe("against the image variant of the request", () => {
		test("legitimate: each variant's own kind of image", async () => {
			assert.deepEqual((await validate(logo("/white.png"), "16x9_white")).codes, [])
			assert.deepEqual((await validate(logo("/light.png"), "16x9_colour_light")).codes, [])
			assert.deepEqual((await validate(logo("/dark.png"), "16x9_colour_dark")).codes, [])
			assert.deepEqual((await validate(logo("/opaque.png"), "16x9_colour")).codes, [], "16x9_colour is not on transparent")
		})
		test("IMV006: an image on transparent that has no transparent pixels", async () =>
			assert.deepEqual((await validate(logo("/opaque.png"), "16x9_colour_light")).codes, ["IMV006"]))
		test("IMV007: a white image that is not white", async () => assert.deepEqual((await validate(logo("/light.png"), "16x9_white")).codes, ["IMV007"]))
		test("IMV008: a light image that is dark", async () => assert.deepEqual((await validate(logo("/dark.png"), "16x9_colour_light")).codes, ["IMV008"]))
		test("IMV009: a dark image that is light", async () => assert.deepEqual((await validate(logo("/light.png"), "16x9_colour_dark")).codes, ["IMV009"]))
		// every colour has a contrast of at least 4.58 with black or with white (where the two are equal, at a luminance of 0.179),
		// so a mid grey is always one or the other: grey 118 is just light (4.6 with black, 4.5 with white)
		test("boundary: a mid grey on the light side", async () => {
			assert.deepEqual((await validate(logo("/grey.png"), "16x9_colour_light")).codes, [])
			assert.deepEqual((await validate(logo("/grey.png"), "16x9_colour_dark")).codes, ["IMV009"])
		})
		test("the message", async () => {
			const e = (await validate(logo("/dark.png"), "16x9_colour_light")).errs.warnings.find((w) => w.code == "IMV008")!
			assert.match(
				e.message,
				/^the image at .*\/dark\.png is not light enough for a dark background: its contrast with black is [\d.]+, and with white [\d.]+, but the image variant "16x9_colour_light" is 16:9 colour light on transparent$/
			)
		})
		test("with images=scaled-colour too", async () => assert.deepEqual((await validate(logo("/dark.png"), "16x9_colour_light", "scaled-colour")).codes, ["IMV008"]))
		test("not without the colour checks (images=yes)", async () => assert.deepEqual((await validate(logo("/dark.png"), "16x9_colour_light", "yes")).codes, []))
		test("an inline image is checked too", async () => {
			const inline = `data:image/png;base64,${LOGOS["/dark.png"].toString("base64")}`
			assert.deepEqual((await validate(inline, "16x9_colour_light")).codes, ["IMV008"])
			assert.deepEqual((await validate(inline, "16x9_colour_dark")).codes, [])
		})
	})

	describe("every image is decoded", () => {
		test("IMG016: an image whose pixels cannot be decoded, without a variant", async () => {
			const { codes, errs } = await validate(logo("/truncated.png"), undefined)
			assert.deepEqual(codes, ["IMG016"])
			assert.match(errs.errors.find((e) => e.code == "IMG016")!.message, /^the pixels of the image at .*\/truncated\.png cannot be decoded: /)
		})
		test("legitimate: an image that can be decoded, without a variant", async () => assert.deepEqual((await validate(logo("/dark.png"), undefined)).codes, []))
		test("not without the colour checks", async () => assert.deepEqual((await validate(logo("/truncated.png"), undefined, "yes")).codes, []))
	})

	describe("IMV010: a service's light and dark logos of a market that requires both", () => {
		test("the same image in both variants", async () => {
			variantLogos = { "16x9_colour_light": "/light.png", "16x9_colour_dark": "/light.png" }
			const { codes, errs } = await validate(logo("/light.png"), "16x9_colour_light", "colour", "COLOURS")
			assert.ok(codes.includes("IMV010"), codes.join(","))
			assert.match(
				errs.warnings.find((w) => w.code == "IMV010")!.message,
				/^the service logos of service "tag:dvb\.org,2026:colours-svc1" in the image variants "16x9_colour_light" and "16x9_colour_dark" are the same image/
			)
		})
		test("legitimate: a light and a dark logo", async () => {
			variantLogos = { "16x9_colour_light": "/light.png", "16x9_colour_dark": "/dark.png" }
			assert.deepEqual((await validate(logo("/light.png"), "16x9_colour_light", "colour", "COLOURS")).codes, [])
		})
		// an inline (data:) logo of a variant is checked against the variant, and compared by its data
		const inline = (path: string) => `data:image/png;base64,${LOGOS[path].toString("base64")}`
		test("an inline logo of a variant is checked against it", async () => {
			variantLogos = { "16x9_colour_light": "/light.png", "16x9_colour_dark": inline("/light.png") }
			const { codes, errs } = await validate(logo("/light.png"), "16x9_colour_light", "colour", "COLOURS")
			assert.ok(codes.includes("IMV009"), codes.join(","))
			assert.match(errs.warnings.find((w) => w.code == "IMV009")!.message, /^the inline service logo of service "tag:dvb.org,2026:colours-svc1" is not dark enough/)
		})
		test("legitimate: a light logo and an inline dark one", async () => {
			variantLogos = { "16x9_colour_light": "/light.png", "16x9_colour_dark": inline("/dark.png") }
			assert.deepEqual((await validate(logo("/light.png"), "16x9_colour_light", "colour", "COLOURS")).codes, [])
		})
		test("the same image, retrieved in one variant and inline in the other", async () => {
			variantLogos = { "16x9_colour_light": "/dark.png", "16x9_colour_dark": inline("/dark.png") }
			assert.ok((await validate(logo("/dark.png"), "16x9_colour_light", "colour", "COLOURS")).codes.includes("IMV010"))
		})
		test("not without the colour checks", async () => {
			variantLogos = { "16x9_colour_light": "/light.png", "16x9_colour_dark": "/light.png" }
			assert.ok(!(await validate(logo("/light.png"), "16x9_colour_light", "yes", "COLOURS")).codes.includes("IMV010"))
		})
	})

	describe("the choices", () => {
		test("images=colour and images=scaled-colour", () => {
			assert.deepEqual(
				["colour", "scaled-colour", "COLOUR", "other"].map((v) => imageChecking(v)),
				["colour", "scaled-colour", "colour", "yes"]
			)
		})
		test("the form offers them", async () => {
			const config = loadConfig({ ...defaults, nopl: true, nocsr: true })
			const app = createServer(createApp(config, services))
			await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
			try {
				const form = await (await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/check`)).text()
				assert.ok(
					form.includes('value="colour"') &&
						form.includes("Yes with colour checks") &&
						form.includes('value="scaled-colour"') &&
						form.includes("Yes with scaling and colour checks")
				)
			} finally {
				app.close()
			}
		})
	})
})

// the spam blocker (dvb-i-tools #198): a host that asks for one of the paths scanners probe is banned at once, for
// spamBlocker.banDays days, and every connection of a banned host is closed without a response. The bans are kept in the
// log folder, shared by the workers and kept across a restart, and each blocked or refused request is logged for fail2ban
describe("Spam blocker (dvb-i-tools #198)", () => {
	const folder = mkdtempSync(join(tmpdir(), "dvbi-spam-"))
	after(() => rmSync(folder, { recursive: true, force: true }))
	let n = 0
	// a log folder of its own for a test
	const logFolder = () => {
		const dir = join(folder, `logs-${++n}`)
		mkdirSync(dir)
		return dir
	}
	const DAY = 24 * 60 * 60 * 1000
	const settings = { endpoints: ["/wp-*", "/.env*", "/api"], banDays: 7 }

	// a server with the spam blocker before two routes, as createApp() registers it
	const serve = async (blocker: SpamBlocker) => {
		const app = express()
		app.set("trust proxy", 1)
		app.use(blocker.middleware())
		app.get("/page", (req, res) => {
			res.status(200).send("page")
		})
		app.use((req, res) => {
			res.status(404).end()
		})
		const server = createServer(app)
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => server.close() }
	}
	// the status of a request from a client (through a proxy, X-Forwarded-For), or "closed" when the connection is closed
	// without a response
	const status = async (base: string, path: string, client?: string): Promise<number | "closed"> => {
		try {
			const response = await fetch(`${base}${path}`, { headers: client ? { "X-Forwarded-For": client } : {} })
			await response.arrayBuffer()
			return response.status
		} catch {
			return "closed"
		}
	}

	test("an endpoint is a path, or a prefix when it ends with *, compared without case", () => {
		assert.ok(endpointMatches("/wp-*", "/wp-login.php") && endpointMatches("/wp-*", "/WP-admin/") && endpointMatches("/wp-*", "/wp-"), "a prefix")
		assert.ok(!endpointMatches("/wp-*", "/wp") && !endpointMatches("/wp-*", "/x/wp-login.php"), "not a prefix")
		assert.ok(endpointMatches("/api", "/API") && !endpointMatches("/api", "/api/v1") && !endpointMatches("/api", "/apis"), "a path")
	})
	test("an endpoint that would block a path of the validator cannot be given", () => {
		for (const endpoint of DEFAULT_SPAM_ENDPOINTS) assert.equal(endpointProblem(endpoint), undefined, endpoint)
		assert.match(endpointProblem("/*")!, /would block "\/", a path of the validator/)
		assert.match(endpointProblem("/val*")!, /would block "\/validate_sl"/)
		assert.match(endpointProblem("/STATS")!, /would block "\/stats"/)
		assert.match(endpointProblem("/ui/*")!, /would block "\/ui\/validator.css"/)
		assert.match(endpointProblem("/apple*")!, /would block "\/apple-touch-icon.png"/, "a path a browser asks for")
		assert.match(endpointProblem("/.well-known/*")!, /would block/)
		assert.match(endpointProblem("api")!, /must start with "\/"/)
		assert.match(endpointProblem("/a*b")!, /may only have "\*" at its end/)
		assert.equal(endpointProblem("/check/old"), undefined, "a path below one of the validator's is not one of them")
	})
	test("robots.txt keeps crawlers from the endpoints, and is never a spam endpoint", async () => {
		const config = loadConfig({ ...defaults, spam_blocker: true, nopl: true, nocg: true, noslr: true, noait: true })
		const app = createServer(createApp(config, createServices(config)))
		await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
		try {
			const response = await fetch(`http://127.0.0.1:${(app.address() as AddressInfo).port}/robots.txt`)
			assert.equal(response.status, 200)
			assert.match(response.headers.get("Content-Type") ?? "", /^text\/plain/)
			const lines = (await response.text()).trimEnd().split("\n")
			assert.equal(lines[0], "User-agent: *")
			const disallowed = lines.slice(1).map((line) => /^Disallow: (\/.+)$/.exec(line)?.[1])
			const refused = (path: string) => disallowed.some((prefix) => path.startsWith(prefix!))
			for (const path of ["/check", "/validate_sl", "/validate_image_json", "/query", "/reload", "/stats", "/langs"]) assert.ok(refused(path), path)
			for (const path of ["/", "/markets", "/favicon.ico"]) assert.ok(!refused(path), path)
		} finally {
			app.closeAllConnections()
			app.close()
		}
		for (const endpoint of ["/robots.txt", "/robots*", "/sitemap.xml", "/healthz", "/.well-known/*"]) assert.match(endpointProblem(endpoint) ?? "", /legitimate clients/, endpoint)
		assert.equal(endpointProblem("/robots"), undefined)
	})
	test("the configuration file refuses a validator path, and the removed settings", () => {
		const read = (content: unknown) => {
			const name = join(folder, `config-${++n}.json`)
			writeFileSync(name, JSON.stringify(content))
			try {
				readConfigFile(name, ALL_IN_ONE_SETTINGS)
				return []
			} catch (e) {
				assert.ok(e instanceof ConfigError)
				return (e as Error).message
					.split("\n")
					.slice(1)
					.map((line) => line.trim())
			}
		}
		assert.deepEqual(read({ spamBlocker: { endpoints: ["/wp-*", "/check*"] } }), [
			'spamBlocker.endpoints has paths that cannot be given: "/check*" would block "/check", a path of the validator or one that legitimate clients ask for',
		])
		assert.deepEqual(read({ spamBlocker: { protocol: "http", redirections: ["192.0.2.1"] } }), [
			"spamBlocker.protocol is no longer a setting: the spam blocker no longer redirects: it bans the host (issue #198)",
			"spamBlocker.redirections is no longer a setting: the spam blocker no longer redirects: it bans the host (issue #198)",
		])
		assert.deepEqual(read({ spamBlocker: { banDays: 0 } }), ["spamBlocker.banDays must be a positive whole number"])
		assert.deepEqual(read({ spamBlocker: { enabled: true, endpoints: ["/hidden*"], banDays: 30 } }), [])
	})
	test("a host is banned on its first probe, and its next requests are closed without a response", async () => {
		const logs = logFolder()
		const blocker = new SpamBlocker(settings, logs)
		const server = await serve(blocker)
		try {
			assert.equal(await status(server.base, "/page", "192.0.2.7"), 200, "before the probe")
			assert.equal(await status(server.base, "/wp-login.php", "192.0.2.7"), "closed", "the probe")
			assert.equal(await status(server.base, "/page", "192.0.2.7"), "closed", "after the probe, any path")
			assert.equal(await status(server.base, "/page", "192.0.2.8"), 200, "another host")
			assert.equal(await status(server.base, "/nothing", "192.0.2.8"), 404, "another host, a path that is not an endpoint")
			assert.equal(await status(server.base, "/api/v1", "192.0.2.8"), 404, "below an endpoint that is not a prefix")
			// IPv6, and an IPv4 address in IPv6 form
			assert.equal(await status(server.base, "/.ENV", "2001:db8::5"), "closed")
			assert.equal(await status(server.base, "/page", "2001:db8::5"), "closed")
			assert.equal(await status(server.base, "/api", "::ffff:198.51.100.3"), "closed")
			assert.equal(await status(server.base, "/page", "198.51.100.3"), "closed", "the same host")
			// the server's own addresses are never banned
			assert.equal(await status(server.base, "/wp-login.php"), 404, "localhost")
			assert.equal(await status(server.base, "/page"), 200, "localhost is not banned")
			assert.equal(await status(server.base, "/wp-login.php", "::1"), 404, "localhost behind the proxy")

			const log = readFileSync(join(logs, LOG_FILE), "utf8")
				.trim()
				.split("\n")
				.map((line) => line.replace(/^\S+ /, ""))
			assert.deepEqual(log, [
				"spam-blocker BLOCKED host=192.0.2.7 path=/wp-login.php",
				"spam-blocker REFUSED host=192.0.2.7 path=/page",
				"spam-blocker BLOCKED host=2001:db8::5 path=/.ENV",
				"spam-blocker REFUSED host=2001:db8::5 path=/page",
				"spam-blocker BLOCKED host=198.51.100.3 path=/api",
				"spam-blocker REFUSED host=198.51.100.3 path=/page",
			])
			assert.match(readFileSync(join(logs, LOG_FILE), "utf8"), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z spam-blocker BLOCKED host=192\.0\.2\.7 /, "an ISO time first, for fail2ban")
			assert.deepEqual(blocker.stats(), {
				"blocked requests": 3,
				"refused requests": 3,
				"hosts banned now": 3,
				"most probed paths": "/.env (1), /api (1), /wp-login.php (1)",
				"ban (days)": 7,
			})
		} finally {
			server.close()
		}
	})
	test("a ban ends after spamBlocker.banDays", () => {
		let now = Date.parse("2026-12-04T10:00:00Z")
		const logs = logFolder()
		const blocker = new SpamBlocker({ ...settings, banDays: 2 }, logs, () => now)
		const probe = (host: string) =>
			blocker.middleware()({ ip: host, path: "/wp-admin", socket: { destroy: () => {} } } as unknown as express.Request, {} as express.Response, () => assert.fail("not blocked"))
		probe("192.0.2.30")
		now += 2 * DAY - 1
		assert.ok(blocker.isBanned("192.0.2.30"), "just before the end")
		probe("192.0.2.31")
		now += 1
		assert.ok(!blocker.isBanned("192.0.2.30") && blocker.isBanned("192.0.2.31"), "at the end")
		// the ended bans are dropped from the file when it is next written
		probe("192.0.2.32")
		assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(logs, BAN_FILE), "utf8"))).sort(), ["192.0.2.31", "192.0.2.32"])
		assert.equal(blocker.stats()["hosts banned now"], 2)
	})
	test("the bans are shared by the workers, and kept across a restart", async () => {
		const logs = logFolder()
		const [first, second] = [new SpamBlocker(settings, logs), new SpamBlocker(settings, logs)]
		const [a, b] = [await serve(first), await serve(second)]
		try {
			assert.equal(await status(a.base, "/wp-config.php", "203.0.113.9"), "closed", "the probe, to one worker")
			assert.equal(await status(b.base, "/page", "203.0.113.9"), "closed", "refused by the other worker")
			assert.equal(await status(b.base, "/.env", "203.0.113.10"), "closed", "a probe to the other worker")
			assert.equal(await status(a.base, "/page", "203.0.113.10"), "closed", "refused by the first")
			assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(logs, BAN_FILE), "utf8"))).sort(), ["203.0.113.10", "203.0.113.9"], "both bans in the file")
			assert.equal(first.stats()["hosts banned now"], 2, "the hosts banned by every worker")
			assert.equal(first.stats()["blocked requests"], 1, "the requests of this worker")
		} finally {
			a.close()
			b.close()
		}
		const restarted = new SpamBlocker(settings, logs)
		assert.ok(restarted.isBanned("203.0.113.9") && restarted.isBanned("203.0.113.10"), "after a restart")
		// a corrupted ban file is reported, and treated as having no bans
		writeFileSync(join(logs, BAN_FILE), "{ not JSON")
		assert.ok(!new SpamBlocker(settings, logs).isBanned("203.0.113.9"))
	})
	test("without a log folder, the bans are only kept by the process", async () => {
		const missing = join(folder, "no-such-folder")
		const [first, second] = [new SpamBlocker(settings, missing), new SpamBlocker(settings)]
		const server = await serve(first)
		try {
			assert.equal(await status(server.base, "/wp-login.php", "192.0.2.50"), "closed")
			assert.equal(await status(server.base, "/page", "192.0.2.50"), "closed")
		} finally {
			server.close()
		}
		assert.ok(!second.isBanned("192.0.2.50"), "not shared")
		assert.deepEqual(
			readdirSync(folder).filter((f) => f == "no-such-folder"),
			[],
			"no folder is made"
		)
	})
	test("createApp() registers the spam blocker before everything else, and /stats shows it", async () => {
		const logs = logFolder()
		const config = loadConfig({ ...defaults, spam_blocker: true, logs })
		const app = createServer(createApp(config, createServices(loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, noait: true }))))
		await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
		const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
		try {
			assert.equal(await status(base, "/healthz", "192.0.2.60"), 200, "a validator path")
			assert.equal(await status(base, "/wp-login.php", "192.0.2.60"), "closed", "a coded endpoint")
			assert.equal(await status(base, "/healthz", "192.0.2.60"), "closed", "a validator path, from the banned host")
			assert.equal(await status(base, "/favicon.ico", "192.0.2.60"), "closed", "before the favicon")
			assert.equal(await status(base, "/favicon.ico", "192.0.2.61"), 200, "another host")
			const page = await (await fetch(`${base}/stats`)).text()
			assert.ok(page.includes("Spam blocker") && page.includes("<tr><td>hosts banned now</td><td>1</td></tr>") && page.includes("/wp-login.php (1)"))
			assert.ok(!page.includes("192.0.2.60"), "no host is shown")
		} finally {
			app.close()
		}
	})
})

// an image validated on its own (/validate_image and /check), and the details of the images of a document (dvb-i-tools #203)
describe("Validation of an image", () => {
	// the images server: /logo.png is 320x180 and scales with w, up to its own width (400 above it)
	const requests: string[] = []
	const images = createServer((req, res) => {
		requests.push(req.url ?? "")
		const url = new URL(req.url ?? "", "http://localhost")
		const w = url.searchParams.get("w")
		const send = (content: Buffer | string, type = "image/png", status = 200) => {
			res.writeHead(status, { "Content-Type": type, "Cache-Control": "max-age=60" })
			res.end(content)
		}
		switch (url.pathname) {
			case "/logo.png": {
				const width = w && /^\d+$/.test(w) && Number(w) > 0 ? Number(w) : 320
				return width > 320 ? send("too wide", "text/plain", 400) : send(testPNG(width, Math.round((width * 180) / 320)))
			}
			case "/fixed.png": // ignores w
				return send(testPNG(320, 180))
			case "/squashed.png": // scales, but not the height
				return send(testPNG(w ? Number(w) : 320, 180))
			case "/only-scaled.png": // has no image without w
				return w ? send(testPNG(Number(w), 90)) : send("none", "text/plain", 404)
			case "/redirect.png":
				res.writeHead(302, { Location: "/logo.png" })
				return res.end()
			case "/wide.png":
				return send(testPNG(400, 225))
			case "/image.gif":
				return send(Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64"), "image/gif")
			case "/text.png":
				return send("not an image")
			case "/sl.xml":
				return send(list(), "application/xml")
			default:
				return send("not found", "text/plain", 404)
		}
	})
	const INLINE = `data:image/png;base64,${testPNG(16, 9).toString("base64")}`
	const material = (image: string) =>
		`<RelatedMaterial><tva:HowRelated href="urn:dvb:metadata:cs:HowRelatedCS:2021:1001.2"/><tva:MediaLocator><tva:MediaUri contentType="image/png">${image}</tva:MediaUri></tva:MediaLocator></RelatedMaterial>`
	const service = (
		n: number,
		image: string
	) => `<Service version="1"><UniqueIdentifier>tag:dvb.org,2026:image-${n}</UniqueIdentifier><ServiceName>Test ${n}</ServiceName><ProviderName>Regression Test</ProviderName>
${material(image)}</Service>`
	const list = () => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList id="tag:dvb.org,2026:images" version="1" xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:tva="urn:tva:metadata:2027" xml:lang="en">
<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion><Name>Images</Name><ProviderName>Regression Test</ProviderName>
${service(1, `${source}/logo.png`)}
${service(2, `${source}/logo.png`)}
${service(3, INLINE)}
${service(4, `${source}/missing.png`)}
</ServiceList>`

	let app: Server,
		base = "",
		source = ""
	before(async () => {
		const config = loadConfig({ ...defaults, nopl: true, nocsr: true, allow_private_fetch: true })
		applyFetchPolicy(config)
		app = createServer(createApp(config, createServices(config)))
		await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
		await new Promise<void>((resolve) => images.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`
		source = `http://127.0.0.1:${(images.address() as AddressInfo).port}`
	})
	after(() => {
		for (const server of [app, images]) {
			server.closeAllConnections()
			server.close()
		}
		configureFetchPolicy({ allowPrivateAddresses: false, checkImages: false })
	})
	type Result = {
		errors?: { code: string }[]
		warnings?: { code: string }[]
		informationals?: { code: string }[]
		images?: ImageDetails[]
		parseErr?: string[]
		market?: { id: string }
	}
	const query = (path: string, parameters: Record<string, string>) => `${base}${path}?${new URLSearchParams(parameters)}`
	const validate = async (image: string, parameters: Record<string, string> = {}) => {
		const response = await fetch(query("/validate_image_json", { url: image.startsWith("/") ? `${source}${image}` : image, results: "all", ...parameters }))
		const result = { ...((await response.json()) as { parseErr?: string[]; errs: Result }).errs }
		return { status: response.status, result, codes: [...(result.errors ?? []), ...(result.warnings ?? []), ...(result.informationals ?? [])].map((e) => e.code).sort() }
	}
	const gives = async (image: string, parameters: Record<string, string>, codes: string[]) => {
		const outcome = await validate(image, parameters)
		assert.equal(outcome.status, 200, JSON.stringify(outcome.result.parseErr))
		assert.deepEqual(outcome.codes, codes)
		return outcome.result
	}

	test("the width that a URL requests", () => {
		const of = (q: string) => requestedWidth(`https://example.com/i.png${q}`)
		assert.deepEqual(of(""), {})
		assert.deepEqual(of("?W=5&width=3"), {}, "other parameters")
		assert.deepEqual(of("?w=1"), { width: 1 })
		assert.deepEqual(of("?a=b&w=160"), { width: 160 })
		for (const value of ["", "0", "-1", "1.5", "160px", "abc", "016", "99999999999999999999"]) assert.deepEqual(of(`?w=${value}`), { invalid: value }, value)
		assert.deepEqual(of("?w=1&w=2"), { invalid: "1, 2" })
	})
	test("the shape of an image is within 1% of one of table 8", () => {
		const shape = (width: number, height: number) => imageCharacteristics({ format: "png", width, height }).shape
		assert.deepEqual([shape(320, 180), shape(100, 100), shape(400, 300), shape(200, 300)], ["16:9", "1:1", "4:3", "2:3"])
		assert.equal(shape(1009, 1000), "1:1")
		assert.equal(shape(1011, 1000), undefined)
		assert.equal(imageCharacteristics({ format: "unknown" }).aspectRatio, undefined)
		assert.equal(imageCharacteristics({ format: "png", width: 10, height: 0 }).aspectRatio, undefined)
	})

	describe("JSON", () => {
		test("a valid image: no findings, and its characteristics", async () => {
			const { images: details } = await gives("/logo.png", {}, [])
			assert.equal(details?.length, 1)
			const { url, response, image, scaled, pixels } = details![0]
			assert.equal(url, `${source}/logo.png`)
			assert.deepEqual([response?.status, response?.contentType, response?.cacheControl, response?.finalUrl], [200, "image/png", "max-age=60", url])
			assert.deepEqual(
				[image?.format, image?.width, image?.height, image?.aspectRatio, image?.shape, image?.transparency, image?.bitsPerComponent],
				["png", 320, 180, 1.778, "16:9", true, 8]
			)
			assert.equal(image?.size, testPNG(320, 180).length)
			assert.deepEqual([scaled, pixels], [undefined, undefined], "not asked for")
		})
		test("the summary results have the details too", async () => {
			const response = await fetch(query("/validate_image_json", { url: `${source}/logo.png` }))
			assert.equal(((await response.json()) as Result).images?.[0].image?.width, 320)
		})
		test("where a redirected image came from", async () => {
			const result = await gives("/redirect.png", {}, [])
			assert.equal(result.images?.[0].response?.finalUrl, `${source}/logo.png`)
		})
		test("an image that is missing, not an image, or not permitted", async () => {
			const missing = await gives("/missing.png", {}, ["IMG002"])
			assert.equal(missing.images?.[0].response?.status, 404)
			await gives("/text.png", {}, ["IMG004"])
			assert.equal((await gives("/image.gif", {}, ["IMG006"])).images?.[0].image?.format, "gif")
		})
		test("the content type it is signalled with", async () => {
			await gives("/logo.png", { contentType: "image/png" }, [])
			await gives("/logo.png", { contentType: "image/jpeg" }, ["IMG003", "IMG005"])
		})
		test("the image variant it is for", async () => {
			await gives("/logo.png", { image_variant: "16x9_white" }, [])
			await gives("/logo.png", { image_variant: "square_colour" }, ["IMV004"])
			// a half transparent grey image, with the colour checks
			const { images: details } = await gives("/logo.png", { image_variant: "16x9_white", images: "colour" }, ["IMV006", "IMV007"])
			assert.ok(details?.[0].pixels?.readable)
		})

		describe("the width of its URL (w)", () => {
			test("the image has the width requested", async () => {
				const result = await gives("/logo.png?w=160", {}, [])
				assert.deepEqual([result.images?.length, result.images?.[0].image?.width], [1, 160])
				await gives("/logo.png?w=320", {}, []) // the largest
				await gives("/logo.png?w=1", {}, [])
			})
			test("another width is returned", async () => void (await gives("/fixed.png?w=160", {}, ["IMG010"])))
			test("a width the server does not support", async () => void (await gives("/logo.png?w=321", {}, ["IMG011"])))
			test("a width that is not a positive whole number is reported, and the image is still requested", async () => {
				for (const w of ["w=0", "w=abc", "w=", "w=1&w=2"]) {
					const result = await gives(`/fixed.png?${w}`, {}, ["IMG017"])
					assert.equal(result.images?.[0].image?.width, 320)
					assert.equal(requests.at(-1), `/fixed.png?${w}`)
				}
			})
			test("the other parameters of the URL are sent as they are", async () => {
				await gives("/logo.png?b=%2F&w=160&a=x+y", {}, [])
				assert.equal(requests.at(-1), "/logo.png?b=%2F&w=160&a=x+y")
			})
		})

		describe("scaling", () => {
			test("without w, the image is also requested at half its width", async () => {
				const result = await gives("/logo.png", { images: "scaled" }, [])
				assert.deepEqual([result.images?.length, result.images?.[0].scaled?.requestedWidth, result.images?.[0].scaled?.image?.width], [1, 160, 160])
				await gives("/fixed.png", { images: "scaled" }, ["IMG010"])
			})
			test("with w, the image is also requested without it, and the aspect ratios compared", async () => {
				const result = await gives("/logo.png?a=1&w=160", { images: "scaled" }, [])
				assert.equal(requests.at(-1), "/logo.png?a=1")
				assert.deepEqual(
					result.images?.map((i) => i.image?.width),
					[160, 320]
				)
				await gives("/squashed.png?w=160", { images: "scaled" }, ["IMG012"])
				await gives("/squashed.png?w=160", {}, []) // not compared
				await gives("/fixed.png?w=160", { images: "scaled" }, ["IMG010"])
			})
			test("the image without w is not available", async () => void (await gives("/only-scaled.png?w=160", { images: "scaled" }, ["IMG011"])))
		})

		describe("for a market", () => {
			test("the size of the kind of image", async () => {
				const result = await gives("/logo.png", { market: "DE", kind: "serviceLogo" }, [])
				assert.equal(result.market?.id, "DE")
				await gives("/wide.png", { market: "DE", kind: "serviceLogo" }, ["IMG020"])
				for (const kind of ["contentGuideSourceLogo", "serviceListLogo"]) await gives("/wide.png", { market: "de", kind }, ["IMG022"]) // kinds without a size
				await gives("/wide.png", { variants: "DE", kind: "serviceLogo" }, ["IMG020"]) // the deprecated name
			})
			test("no size is checked without a market", async () => void (await gives("/wide.png", { kind: "serviceLogo" }, [])))
			test("without the kind, the result says that the size is not checked", async () => void (await gives("/wide.png", { market: "DE" }, ["IMG022"])))
			test("nor is the size of an image requested at another width", async () => void (await gives("/logo.png?w=160", { market: "DE", kind: "serviceLogo" }, ["IMG022"])))
		})

		describe("refused requests", () => {
			const refused = async (parameters: string, message: RegExp) => {
				const before = requests.length
				const response = await fetch(`${base}/validate_image_json${parameters}`)
				assert.equal(response.status, 400, parameters)
				assert.match(((await response.json()) as Result).parseErr?.join() ?? "", message)
				assert.equal(requests.length, before, "nothing is retrieved")
			}
			test("the url", async () => {
				await refused("", /not specified/)
				await refused("?url=", /not specified/)
				await refused("?url=ftp://example.com/a.png", /must be an http/)
				await refused(`?url=${encodeURIComponent(INLINE)}`, /must be an http/)
				await refused(`?url=${source}/logo.png&url=${source}/logo.png`, /more than once/)
			})
			test("a url that is not percent-encoded", async () => void (await refused(`?url=${source}/logo.png?a=1&w=160`, /percent-encode/)))
			test("the options", async () => {
				const url = `?url=${source}/logo.png`
				await refused(`${url}&kind=logo`, /not a kind of image/)
				await refused(`${url}&image_variant=round`, /table 8/)
				await refused(`${url}&contentType=text/html`, /not an image media type/)
				await refused(`${url}&images=no`, /images must be one of/)
				await refused(`${url}&market=XX`, /is not defined/)
			})
			test("only GET", async () => {
				for (const path of ["/validate_image", "/validate_image_json"]) {
					const response = await fetch(`${base}${path}?url=${source}/logo.png`, { method: "POST", body: "x" })
					assert.deepEqual([response.status, response.headers.get("Allow")], [405, "GET"])
				}
			})
		})
	})

	describe("HTML", () => {
		test("the characteristics and the findings", async () => {
			const response = await fetch(query("/validate_image", { url: `${source}/wide.png`, market: "DE", kind: "serviceLogo", images: "scaled-colour" }))
			const page = await response.text()
			assert.equal(response.status, 200)
			for (const shown of ["400 × 225", "1.778 (16:9)", "PNG", "IMG020", "Transparent pixels", "Requested at width 200", "max-age=60"]) assert.ok(page.includes(shown), shown)
		})
		test("a URL is escaped", async () => {
			const page = await (await fetch(query("/validate_image", { url: `${source}/"><script>x</script>` }))).text()
			assert.ok(!page.includes("<script>x"))
		})
		const check = async (fields: Record<string, string>, file?: string | Buffer<ArrayBuffer>) => {
			const form = new FormData()
			for (const [name, value] of Object.entries({ testtype: "image", doclocation: "url", ...fields })) form.append(name, value)
			if (file) form.append("XMLfile", new Blob([file]), "logo.png")
			return (await fetch(`${base}/check`, { method: "POST", body: form })).text()
		}
		test("the form has the image choice and its options", async () => {
			const page = await (await fetch(`${base}/check`)).text()
			for (const id of ["radImage", "kind-serviceLogo", "imageVariant", "contentType", "cbImageDetails"]) assert.ok(page.includes(`id="${id}"`), id)
		})
		test("an image on the form, which keeps its choices", async () => {
			const page = await check({ XMLurl: `${source}/wide.png`, market: "DE", imageKind: "serviceLogo", imageVariant: "square_colour", contentType: "image/png", images: "no" })
			for (const shown of [
				"400 × 225",
				"IMG020",
				"IMV004",
				'id="radImage" checked',
				'id="kind-serviceLogo" checked',
				'<option value="square_colour" selected>',
				'<option value="image/png" selected>',
			])
				assert.ok(page.includes(shown), shown)
		})
		test("values that are not valid are refused", async () => {
			assert.ok((await check({}, "x")).includes("URL not specified"))
			assert.ok((await check({ doclocation: "file" })).includes("File not provided"))
			assert.ok((await check({ doclocation: "file", imageKind: "logo" }, "x")).includes("not a kind of image"))
			assert.ok((await check({ doclocation: "file", requestedFrom: "logo.png" }, "x")).includes("must be an http"))
			assert.ok((await check({ XMLurl: `${source}/logo.png`, imageKind: "logo" })).includes("not a kind of image"))
			assert.ok((await check({ XMLurl: "file:///logo.png" })).includes("must be an http"))
		})
		describe("an uploaded image", () => {
			const png = (width: number, height: number) => Buffer.from(testPNG(width, height))
			const upload = async (content: string | Buffer<ArrayBuffer>, fields: Record<string, string> = {}) => {
				const before = requests.length
				const page = await check({ doclocation: "file", ...fields }, content)
				assert.equal(requests.length, before, "nothing is retrieved")
				return { page, codes: [...new Set(page.match(/IM[GV]0\d\d/g) ?? [])].sort() }
			}
			test("a valid image, with its characteristics", async () => {
				const { page, codes } = await upload(png(320, 180), { contentType: "image/png", market: "DE", imageKind: "serviceLogo", imageVariant: "16x9_white" })
				assert.deepEqual(codes, [])
				for (const shown of ["logo.png", "320 × 180", "1.778 (16:9)", `${png(320, 180).length} bytes`, 'id="radFile" checked']) assert.ok(page.includes(shown), shown)
			})
			test("its type, size, shape and colours", async () => {
				assert.deepEqual((await upload(png(321, 180), { contentType: "image/jpeg", market: "DE", imageKind: "serviceLogo" })).codes, ["IMG005", "IMG020"])
				assert.deepEqual((await upload(png(320, 180), { market: "DE" })).codes, ["IMG022"])
				// a large picture as a service list logo, which the market has no size for: the result says so
				const large = await upload(png(2000, 1500), { market: "DE", imageKind: "serviceListLogo" })
				assert.deepEqual(large.codes, ["IMG022"])
				assert.ok(large.page.includes("the market has no size for a service list logo: the market has sizes for a service logo and a promotional still image"))
				// and one above the file size of a service logo
				assert.deepEqual((await upload(Buffer.from(testPNG(320, 180, true)), { market: "DE", imageKind: "serviceLogo" })).codes, ["IMG021"])
				const { page, codes } = await upload(png(100, 100), { imageVariant: "16x9_white", images: "colour" })
				assert.deepEqual(codes, ["IMV004", "IMV006", "IMV007"])
				assert.ok(page.includes("Transparent pixels"))
			})
			test("a file that is not an image, or is empty", async () => {
				assert.deepEqual((await upload("not an image")).codes, ["IMG004"])
				assert.ok((await upload("")).page.includes("File not provided"))
			})
			test("the width of the URL it was requested from", async () => {
				const from = (q: string) => ({ requestedFrom: `${source}/logo.png${q}` })
				assert.deepEqual((await upload(png(160, 90), from("?w=160"))).codes, [])
				assert.deepEqual((await upload(png(161, 90), from("?w=160"))).codes, ["IMG010"])
				assert.deepEqual((await upload(png(160, 90), from("?w=0"))).codes, ["IMG017"])
				assert.deepEqual((await upload(png(160, 90), from(""))).codes, [])
			})
			test("the scaling cannot be checked", async () => assert.deepEqual((await upload(png(320, 180), { images: "scaled" })).codes, ["IMG023"]))
		})
		test("the images of a document, only when they are asked for", async () => {
			const fields = { testtype: "sl", XMLurl: `${source}/sl.xml` }
			assert.ok(!(await check(fields)).includes('id="images"'))
			const page = await check({ ...fields, imageDetails: "on" })
			assert.ok(page.includes('id="images"') && page.includes("320 × 180") && page.includes("inline image") && page.includes('id="cbImageDetails" name="imageDetails" checked'))
			// the line of an image is the one in the listing
			const line = /<a href="#(line-\d+)">/.exec(page.split('id="images"')[1])?.[1]
			assert.ok(page.split(`<span id="${line}"`)[1]?.split("</span>")[0].includes("/logo.png"), line)
			assert.ok(!(await (await fetch(query("/validate_sl", { url: fields.XMLurl }))).text()).includes('id="images"'))
			assert.ok((await (await fetch(query("/validate_sl", { url: fields.XMLurl, image_details: "true" }))).text()).includes('id="images"'))
		})
		test("the statistics", async () => assert.match(await (await fetch(`${base}/stats`)).text(), /Image/))
	})

	describe("the details of the images of a document, in JSON", () => {
		const sl = async (parameters: Record<string, string> = {}) => (await (await fetch(query("/validate_sl_json", { url: `${source}/sl.xml`, ...parameters }))).json()) as Result
		test("each image once, with where it is", async () => {
			const { images: details } = await sl()
			assert.equal(details?.length, 3)
			const of = (path: string) => details!.find((i) => i.url == `${source}${path}`)
			assert.deepEqual([of("/logo.png")?.image?.width, of("/logo.png")?.document], [320, undefined])
			assert.deepEqual([of("/missing.png")?.response?.status, of("/missing.png")?.image], [404, undefined])
			const inline = details!.find((i) => i.inline)
			assert.deepEqual([inline?.url, inline?.image?.width, inline?.response], [undefined, 16, undefined])
			assert.ok(of("/logo.png")!.line! < inline!.line! && inline!.line! < of("/missing.png")!.line!, "the lines")
			assert.ok(!JSON.stringify(details).includes("base64"), "no content")
		})
		test("with the scaling and colour checks", async () => {
			const { images: details } = await sl({ images: "scaled-colour" })
			const logo = details!.find((i) => i.url == `${source}/logo.png`)
			assert.ok(logo?.pixels?.readable && logo.scaled?.image?.width == 160)
			assert.ok(details!.find((i) => i.inline)?.pixels?.readable)
		})
		test("none when the images are not checked", async () => assert.equal((await sl({ images: "no" })).images, undefined))
	})

	test("a server with --noimage", async () => {
		const config = loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, nocsr: true, noimage: true })
		const server = createServer(createApp(config, createServices(config)))
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		const address = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
		try {
			assert.equal((await fetch(`${address}/validate_image?url=${source}/logo.png`)).status, 404)
			assert.ok(!(await (await fetch(`${address}/check`)).text()).includes('id="radImage"'))
		} finally {
			server.closeAllConnections()
			server.close()
		}
	})
})

// the message of the -10 fatal finding gives xml-formatter's reason, not "undefined" (dvb-i-tools #221)
describe("A document that cannot be formatted", () => {
	const formatFinding = (document: string): string | undefined => {
		const errs = new ErrorList()
		using loaded = SchemaLoad(document, errs, "SL001") ?? undefined
		assert.equal(loaded, undefined)
		const findings = errs.fatals.filter((finding) => finding.code == "SL001-10")
		assert.equal(findings.length, 1)
		return findings[0].message
	}

	// an error of the formatter without a cause, which gave "XML format failed: undefined"
	test("two root elements", () => {
		assert.equal(
			formatFinding(`<?xml version="1.0"?>
<ServiceList version="1"/>
<ServiceList version="2"/>`),
			"XML format failed: Found multiple root nodes"
		)
	})

	// an error with a cause, as for an attribute value that is not closed in a service list of #143: the cause is kept
	test("an attribute value that is not closed", () => {
		const message = formatFinding(
			`<?xml version="1.0"?>
<ServiceList version="1" xsi:schemaLocation="urn:dvb:metadata:servicediscovery:2020 dvbi_v2.0.xsd
<Name>a</Name>
<RegionList version="1"><Region regionID="r"><RegionName>r</RegionName></Region></RegionList></ServiceList>`
		)
		assert.equal(message, "XML format failed: Failed to parse XML: Not Well-Formed XML")
	})

	test("an empty document", () => {
		assert.equal(formatFinding(""), "XML format failed: Failed to parse XML: Root Element not found")
	})
})

describe("The reference of a finding (dvb-i-tools #242)", () => {
	const descriptions = (findings: { code: string; clause?: string; description?: string }[]) => {
		const errs = new ErrorList()
		for (const f of findings) errs.addError({ ...f, message: "a finding" })
		return errs.errorDescriptions
	}

	test("a clause without a description is kept", () => {
		assert.deepEqual(descriptions([{ code: "T001", clause: "A177r8 clause 5.2.2" }]), [{ code: "T001", clause: "A177r8 clause 5.2.2" }])
	})
	test("a finding with neither has no entry", () => {
		assert.deepEqual(descriptions([{ code: "T001" }]), [])
	})
	test("each clause of a code is listed once", () => {
		const d = descriptions([
			{ code: "T001", clause: "A177r8 clause 6.10.7, table 51" },
			{ code: "T001", clause: "A177r8 clause 6.10.18, table 65a" },
			{ code: "T001", clause: "A177r8 clause 6.10.7, table 51" },
		])
		assert.deepEqual(d, [{ code: "T001", clause: "A177r8 clause 6.10.7, table 51; A177r8 clause 6.10.18, table 65a" }])
	})
	test("a description given later is added to the clause", () => {
		const d = descriptions([
			{ code: "T001", clause: "CTA-5004-B table 1" },
			{ code: "T001", clause: "CTA-5004-B table 1", description: "the keys of CMCD version 2" },
		])
		assert.deepEqual(d, [{ code: "T001", clause: "CTA-5004-B table 1", description: "the keys of CMCD version 2" }])
	})
	test("the summary of a traversed document keeps no references", () => {
		const only = ErrorList.summaryOnly("https://example.invalid/a", "SL", "a")
		only.addError({ code: "T001", message: "a finding", clause: "A177r8 clause 5.2.2" })
		assert.deepEqual(only.errorDescriptions, [])
	})
	// the findings of the shared builders (common_errors.ts and others) cite the clause their caller gives
	test("a finding of a shared builder cites its caller's clause", async () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const errs = new ErrorList()
		const text = readFileSync(join(import.meta.dirname, "test-003", "02-Regions", "0025r8 Unspecified RegionID (svc).xml"), "utf-8")
		await services.slcheck!.doValidateServiceList(text, errs, { report_schema_version: false })
		const SL130 = (errs.errorDescriptions as { code: string; clause?: string }[]).find((d) => d.code == "SL130")
		assert.equal(SL130?.clause, "A177r8 clause 5.5.2, table 15")
	})
	// the clauses that signature policies, extensions, application URLs, synopsis lengths and HowRelated cite (#242)
	test("the clauses of the signature policy, extension, URL, synopsis and HowRelated findings", async () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const clauses = (errs: ErrorList) => new Map((errs.errorDescriptions as { code: string; clause?: string }[]).map((d) => [d.code, d.clause]))
		const sl = async (path: string) => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(readFileSync(join(import.meta.dirname, "test-003", path), "utf-8"), errs, { report_schema_version: false })
			return clauses(errs)
		}
		const cg = async (path: string, type: string) => {
			const errs = new ErrorList()
			await services.cgcheck!.doValidateContentGuide(readFileSync(join(import.meta.dirname, path), "utf-8"), type, errs, { report_schema_version: false })
			return clauses(errs)
		}
		const policy = "A177r8 clause 7.6.2.1, and SignaturePolicies in tables 9 and 14"
		assert.equal((await sl("01-digests & validation/0019r8 Service List logos with unknown validation.xml")).get("SL040-10-7-2"), policy)
		assert.equal((await sl("01-digests & validation/0021r8 Service List logos with validation of HTTP URL.xml")).get("SL040-10-7-3"), "A177r8 clause 7.6.2.3, table 77d")
		assert.equal((await sl("14-Extensability/0012r8 unknown service list extensability.xml")).get("SL211-100"), "A177r8 clause 5.2.9.2, and clause 5.5.23, table 37")
		assert.equal((await sl("13-Services/0024r8 invalid ServiceDescription@length.xml")).get("SL170-15"), "ETSI TS 102 822-3-1 clause 6.3.4")
		const apps = await sl("06-Applications/0063r8 Service app URLs.xml")
		assert.deepEqual([apps.get("SA004"), apps.get("SA014")], ["A177r8 clause 5.2.3.1, table 7", "IETF RFC 3986 section 2"])
		assert.equal((await cg("test-008/0020r8 NN incorrect image type.xml", "NowNext")).get("RMPSI001-10"), "A177r8 clause 6.10.13, table 59")
		assert.equal((await cg("test-012/0031r8 ME not image.xml", "MoreEpisodes")).get("RMME001-10"), "A177r8 clause 6.10.13, table 59")
	})
	// the clauses of the open signing, service reference, single control application and content finished findings (#242)
	test("the clauses of the open signing, serviceIDRef, control application and content finished findings", async () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const clauses = (errs: ErrorList) => new Map((errs.errorDescriptions as { code: string; clause?: string }[]).map((d) => [d.code, d.clause]))
		const sl = async (path: string) => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(readFileSync(join(import.meta.dirname, "test-003", path), "utf-8"), errs, { report_schema_version: false })
			return clauses(errs)
		}
		const cg = async (path: string, type: string) => {
			const errs = new ErrorList()
			await services.cgcheck!.doValidateContentGuide(readFileSync(join(import.meta.dirname, path), "utf-8"), type, errs, { report_schema_version: false })
			return clauses(errs)
		}
		assert.equal((await cg("test-004/0007r8 DPI-open signer.xml", "ProgInfo")).get("AV051-74"), "A177r8 clause 4.5.2.2 (DVB Bugzilla 3387)")
		assert.equal((await cg("test-011/0042r8 bsContents group serviceIDRef not a TAG URI.xml", "bsContents")).get("GIB051"), "A177r8 clause 5.2.2")
		assert.equal((await cg("test-012/0036r8 ME not svcID tag.xml", "MoreEpisodes")).get("BE999"), "A177r8 clause 5.2.2")
		assert.equal((await sl("06-Applications/0064r7 Service apps for the same content type.xml")).get("SI021"), "A177r2 clause 5.2.3")
		const finished = await sl("10-Images/0035r0 content finished image.xml")
		assert.deepEqual([finished.get("SL150-21"), finished.get("SI020-31")], ["A177r0 clause 7.3.1", "A177r0 clause 7.3.1"])
	})
	// a channel number outside the range of a market cites the market's profile, and outside A177's range A177 (#242)
	test("the reference of a channel number outside the range of a market", async () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const text = readFileSync(join(import.meta.dirname, "test-016", "IT", "0004r7 LCN outside the market range.xml"), "utf-8")
		const validate = async (text: string, market?: string) => {
			const errs = new ErrorList()
			await services.slcheck!.doValidateServiceList(text, errs, { market, report_schema_version: false })
			const SL264 = (errs.errorDescriptions as { code: string; clause?: string }[]).find((d) => d.code == "SL264")
			return { message: errs.errors.find((e) => e.code == "SL264")?.message, clause: SL264?.clause }
		}
		const it = await validate(text, "IT")
		assert.match(it.message!, /^Channel number must be in the range 1\.\.999 of the market IT, found /)
		assert.equal(it.clause, "HD Forum Italia UHD Book 2.2 (March 2026), clause 7.2.2.3.4: Logical Channel Descriptor, Table 17, page 67")
		assert.equal((await validate(text)).message, undefined, "1000 is in the range of A177")
		const large = await validate(readFileSync(join(import.meta.dirname, "test-003", "05-LCN tables", "0054r8 large LCN.xml"), "utf-8"))
		assert.match(large.message!, /^Channel number must be in the range 1\.\.9999, found /)
		assert.equal(large.clause, "A177r8 clause 5.5.10, table 23")
	})
	// an image served with a Content-Type other than its @contentType, and one whose pixels cannot be decoded (#242)
	test("the clauses of a retrieved image's content type and pixels", () => {
		const errs = new ErrorList()
		const original = {
			ok: true,
			contentType: "image/jpeg",
			image: { format: "png" as const, width: 320, height: 180 },
			pixels: { readable: false as const, problem: "truncated" },
		}
		reportImage(original, "https://example.invalid/logo.png", "image/png", undefined, errs)
		assert.deepEqual(
			(errs.errorDescriptions as { code: string; clause?: string }[]).filter((d) => ["IMG003", "IMG016"].includes(d.code)).map((d) => [d.code, d.clause]),
			[
				["IMG003", "A177r8 clause 5.2.8.3"],
				["IMG016", "A177r8 clause 5.2.8.3"],
			]
		)
	})
	// a language that is not an @xml:lang is named in the message (#242)
	test("the message of a language that is the value of an element", async () => {
		const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
		const errs = new ErrorList()
		const text = readFileSync(join(import.meta.dirname, "test-004", "0086r5 DPI invalid legacy caption and sign language.xml"), "utf-8")
		await services.cgcheck!.doValidateContentGuide(text, "ProgInfo", errs, { report_schema_version: false })
		assert.equal(errs.warnings.find((e) => e.code == "ID021-100b")?.message, 'the <CaptionLanguage> value "en-GB": language code should only include the primary language subtag')
		assert.deepEqual(
			(errs.errorDescriptions as { code: string; clause?: string }[]).filter((d) => d.code.startsWith("ID03")).map((d) => [d.code, d.clause]),
			[
				["ID032-1", "A177r1 clause 6.10.16, table 62"],
				["ID033", "A177r1 clause 6.10.16, table 62"],
			]
		)
	})
	// report() in checkImageProperties() gave the clause only with a description
	test("an image finding without a description keeps its clause", () => {
		const errs = new ErrorList()
		checkImageProperties({ format: "png", width: 0, height: 0 }, "image/png", "the image", undefined, errs)
		assert.deepEqual(
			errs.errors.map((e) => e.code),
			["IMG004"]
		)
		assert.deepEqual(errs.errorDescriptions, [{ code: "IMG004", clause: "A177r8 clause 5.2.8.3" }])
	})
})

// the DVB-I standard version in the URL of a service list (dvb-i-tools #232, A177r8 clause 4.6.1.2): compared with the
// namespace of the service list (REQ013) and its StandardVersion elements (REQ014)
describe("The standard version in the URL of a service list", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
	const read = (file: string) => readFileSync(join(import.meta.dirname, "test-003", "06-Applications", file), "utf-8")
	const R8 = read("0062r8 App in series with delivery.xml")
	const R7 = read("0062r7 App in series with delivery.xml")
	const R8_WITHOUT_VERSION = R8.replace(/\s*<StandardVersion>.*<\/StandardVersion>/, "")
	const R8_ALSO_7 = R8.replace(
		"<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>",
		"<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion><StandardVersion>urn:dvb:metadata:dvbi:standardversion:7</StandardVersion>"
	)
	const R8_ONLY_7 = R8.replace("standardversion:8", "standardversion:7")
	const reqCodes = async (text: string, documentUrl?: string) => {
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(text, errs, { images: "no", report_schema_version: false, documentUrl })
		return [...errs.errors, ...errs.warnings, ...errs.informationals]
			.map((e) => e.code)
			.filter((c) => /^REQ01[3-6]$/.test(c))
			.sort()
	}

	test("a URL with the version of the service list gives no finding", async () => {
		assert.deepEqual(await reqCodes(R8, "https://example.com/dvbi/v8/servicelist"), [])
		assert.deepEqual(await reqCodes(R7, "https://example.com/dvbi/v7/servicelist.xml"), [])
		assert.deepEqual(await reqCodes(R8_WITHOUT_VERSION, "https://example.com/v8/servicelist?image_variant=16x9_colour_dark"), [])
	})
	test("a URL with another version than the namespace is an error (REQ013)", async () => {
		assert.deepEqual(await reqCodes(R8, "https://example.com/dvbi/v7/servicelist"), ["REQ013", "REQ014"])
		assert.deepEqual(await reqCodes(R7, "https://example.com/dvbi/v8/servicelist"), ["REQ013", "REQ014"])
		assert.deepEqual(await reqCodes(R8_WITHOUT_VERSION, "https://example.com/dvbi/v6/servicelist"), ["REQ013"])
	})
	test("a URL with a version that is not among the StandardVersion elements is an error (REQ014)", async () => {
		assert.deepEqual(await reqCodes(R8_ONLY_7, "https://example.com/dvbi/v8/servicelist"), ["REQ014"])
		assert.deepEqual(await reqCodes(R8_ALSO_7, "https://example.com/dvbi/v8/servicelist"), [])
	})
	test("a URL without a version is reported for information (REQ015)", async () => {
		assert.deepEqual(await reqCodes(R8, "https://example.com/dvbi/servicelist.xml"), ["REQ015"])
		// the segment must be v and digits only
		assert.deepEqual(await reqCodes(R8, "https://example.com/dvbi/v8a/servicelist"), ["REQ015"])
	})
	test("a version that is not in table 1c is a warning (REQ016)", async () => {
		assert.deepEqual(await reqCodes(R8, "https://example.com/v5/servicelist"), ["REQ016"])
		assert.deepEqual(await reqCodes(R8, "https://example.com/v9/servicelist"), ["REQ016"])
	})
	test("without a URL, or with one that is not HTTP, the version is not checked", async () => {
		assert.deepEqual(await reqCodes(R8), [])
		assert.deepEqual(await reqCodes(R8, "file:///v7/servicelist"), [])
	})
})

// a service list traversed from a registry response is compared with its ServiceListOffering (dvb-i-tools #233, A177r8
// clause 5.3.5): ServiceList@id with ServiceListId (SLO001), ServiceList.Name with ServiceListName (SLO002), and the
// namespace with the ServiceListURI@standardVersion it was requested with (SLO003)
describe("A service list and its registry offering", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocsr: true }))
	const read = (file: string) => readFileSync(join(import.meta.dirname, "test-003", "06-Applications", file), "utf-8")
	const lists: Record<string, string> = {
		"/v8/sl.xml": read("0062r8 App in series with delivery.xml"),
		"/v7/sl.xml": read("0062r7 App in series with delivery.xml"),
	}
	const ID = "tag:dvb.org,2026:A177r8"
	const NAME = "An application in series with media and the media or application to present after it (A177r8 clause 5.2.3.2.4)"
	let base = ""
	let server: Server
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const list = lists[new URL(req.url ?? "", "http://localhost").pathname]
			if (!list) {
				res.statusCode = 404
				return res.end()
			}
			res.setHeader("Content-Type", "application/xml")
			res.end(list)
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	// a registry response with one offering, for the service list at path
	// (ServiceListId is mandatory: by default, the id of the service list)
	const registry = (path: string, offering: { id?: string; names?: string[]; standardVersion?: number }) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceListEntryPoints xml:lang="en" xmlns="urn:dvb:metadata:servicelistdiscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026">
	<ServiceListRegistryEntity><Name>Regression Test</Name></ServiceListRegistryEntity>
	<ProviderOffering>
		<Provider><Name>Regression Test</Name></Provider>
		<ServiceListOffering>
			${(offering.names ?? [NAME]).map((name) => `<dt:ServiceListName${/^(de|EN):/.test(name) ? ` xml:lang="${name.slice(0, 2)}"` : ""}>${name.replace(/^(de|EN):/, "")}</dt:ServiceListName>`).join("")}
			<dt:ServiceListURI contentType="application/xml"${offering.standardVersion ? ` standardVersion="urn:dvb:metadata:dvbi:standardversion:${offering.standardVersion}"` : ""}>
				<dt:URI>${base}${path}</dt:URI>
			</dt:ServiceListURI>
			<dt:Delivery><dt:DASHDelivery/></dt:Delivery>
			<dt:ServiceListId>${offering.id ?? ID}</dt:ServiceListId>
		</ServiceListOffering>
	</ProviderOffering>
</ServiceListEntryPoints>`
	// the SLO codes of the service list traversed from the registry response
	const sloCodes = async (path: string, offering: { id?: string; names?: string[]; standardVersion?: number }) => {
		const errs = new ErrorList()
		await services.slrcheck!.doValidateServiceListRegistry(registry(path, offering), errs, { traverse: true, maxTraversal: 1, images: "no", report_schema_version: false })
		assert.equal(errs.nestedErrors.length, 1, "the service list is traversed")
		assert.deepEqual(
			errs.codesReported("errors").filter(([code]) => /^SR0/.test(code)),
			[],
			"the registry response is valid"
		)
		return (["errors", "warnings", "informationals"] as const)
			.flatMap((list) => errs.nestedErrors[0].codesReported(list).map(([code, count]) => `${code}${count > 1 ? `:${count}` : ""}`))
			.filter((code) => code.startsWith("SLO"))
			.sort()
	}

	test("a service list that matches its offering gives no finding", async () => {
		assert.deepEqual(await sloCodes("/v8/sl.xml", { id: ID, standardVersion: 8 }), [])
		// without a @standardVersion, the version is not compared
		assert.deepEqual(await sloCodes("/v8/sl.xml", {}), [])
	})
	test("another ServiceListId is SLO001", async () => {
		assert.deepEqual(await sloCodes("/v8/sl.xml", { id: "tag:dvb.org,2026:another" }), ["SLO001"])
	})
	test("a ServiceListName that is not a Name of the service list is SLO002", async () => {
		assert.deepEqual(await sloCodes("/v8/sl.xml", { names: ["Another name"] }), ["SLO002"])
		// in a language that the service list has no Name in
		assert.deepEqual(await sloCodes("/v8/sl.xml", { names: [NAME, `de:${NAME}`] }), ["SLO002"])
		// languages are compared without regard to case (RFC 5646 clause 2.1.1, issue #375)
		assert.deepEqual(await sloCodes("/v8/sl.xml", { names: [`EN:${NAME}`] }), [])
	})
	test("a @standardVersion that is not the revision of the service list is SLO003", async () => {
		assert.deepEqual(await sloCodes("/v8/sl.xml", { id: ID, standardVersion: 7 }), ["SLO003"])
		assert.deepEqual(
			await sloCodes("/v7/sl.xml", {
				id: "tag:dvb.org,2026:A177r7",
				standardVersion: 7,
				names: ["An application in series with media and the media, or an application for the service, to present after it (A177r8 clause 5.2.3.2.4)"],
			}),
			[]
		)
	})
})

// the length of a web service URL (dvb-i-tools #237, A177r8 clause 6.2.2): 2048 characters at most. A longer URL in a document
// is URL001 and a longer URL that a document was requested with is URL002, both warnings, and the validator requests a URL of
// any length when it traverses
describe("The length of a web service URL", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, nocsr: true }))
	let base = ""
	let server: Server
	const requested: string[] = []
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			requested.push(req.url ?? "")
			res.statusCode = 404
			res.end()
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	// a URL of length characters (at least those of the prefix), in the path
	const ofLength = (prefix: string, length: number) => `${prefix}/${"a".repeat(length - prefix.length - 2)}/`
	const serviceList = (endpoint: string) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList xmlns="urn:dvb:metadata:servicediscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026" id="tag:dvb.org,2026:A177r8" version="1" xml:lang="en">
	<StandardVersion>urn:dvb:metadata:dvbi:standardversion:8</StandardVersion>
	<Name>The length of an endpoint</Name>
	<ProviderName>Regression Test</ProviderName>
	<ContentGuideSource CGSID="cgs">
		<ProviderName>Regression Test</ProviderName>
		<ScheduleInfoEndpoint contentType="application/xml"><dt:URI>${endpoint}</dt:URI></ScheduleInfoEndpoint>
	</ContentGuideSource>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:svc1</UniqueIdentifier>
		<ServiceName>Service</ServiceName>
		<ProviderName>Regression Test</ProviderName>
	</Service>
</ServiceList>`
	const registry = (uri: string) => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceListEntryPoints xml:lang="en" xmlns="urn:dvb:metadata:servicelistdiscovery:2026" xmlns:dt="urn:dvb:metadata:servicediscovery-types:2026">
	<ServiceListRegistryEntity><Name>Regression Test</Name></ServiceListRegistryEntity>
	<ProviderOffering>
		<Provider><Name>Regression Test</Name></Provider>
		<ServiceListOffering>
			<dt:ServiceListName>Service list</dt:ServiceListName>
			<dt:ServiceListURI contentType="application/xml"><dt:URI>${uri}</dt:URI></dt:ServiceListURI>
			<dt:Delivery><dt:DASHDelivery/></dt:Delivery>
			<dt:ServiceListId>tag:dvb.org,2026:list</dt:ServiceListId>
		</ServiceListOffering>
	</ProviderOffering>
</ServiceListEntryPoints>`
	const urlCodes = (errs: ErrorList) =>
		(["errors", "warnings", "informationals"] as const)
			.flatMap((list) => errs.codesReported(list).map(([code]) => `${code} (${list})`))
			.filter((code) => code.startsWith("URL"))
			.sort()
	const validateSL = async (text: string, options: { documentUrl?: string; traverse?: boolean } = {}) => {
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(text, errs, { images: "no", report_schema_version: false, maxTraversal: 1, ...options })
		return errs
	}

	test("an endpoint of 2048 characters gives no finding, and one of 2049 is URL001", async () => {
		assert.equal(ofLength("https://cg.example.com", 2048).length, 2048)
		assert.deepEqual(urlCodes(await validateSL(serviceList(ofLength("https://cg.example.com", 2048)))), [])
		assert.deepEqual(urlCodes(await validateSL(serviceList(ofLength("https://cg.example.com", 2049)))), ["URL001 (warnings)"])
	})
	test("the URI of a service list in a registry response of 2049 characters is URL001", async () => {
		const validate = async (uri: string) => {
			const errs = new ErrorList()
			await services.slrcheck!.doValidateServiceListRegistry(registry(uri), errs, { images: "no", report_schema_version: false })
			return urlCodes(errs)
		}
		assert.deepEqual(await validate(`${ofLength("https://sl.example.com", 2047)}x`), [])
		assert.deepEqual(await validate(`${ofLength("https://sl.example.com", 2048)}x`), ["URL001 (warnings)"])
	})
	test("the URL a document was requested with of 2049 characters is URL002", async () => {
		const SL = serviceList("https://cg.example.com/")
		assert.deepEqual(urlCodes(await validateSL(SL, { documentUrl: ofLength("https://sl.example.com/v8", 2048) })), [])
		assert.deepEqual(urlCodes(await validateSL(SL, { documentUrl: ofLength("https://sl.example.com/v8", 2049) })), ["URL002 (warnings)"])
	})
	test("a request the validator builds of more than 2048 characters is requested, and is URL002 in its results", async () => {
		// the endpoint is within the limit, but the Now/Next request built from it, with its query, is not
		const endpoint = ofLength(base, 2040)
		requested.length = 0
		const errs = await validateSL(serviceList(endpoint), { traverse: true })
		assert.deepEqual(urlCodes(errs), [], "the endpoint itself is within the limit")
		const nowNext = errs.nestedErrors.find((nested) => (nested.source ?? "").includes("now_next=true"))
		assert.ok(nowNext, "the Now/Next request is traversed")
		assert.ok((nowNext.source ?? "").length > 2048)
		assert.deepEqual(urlCodes(nowNext), ["URL002 (warnings)"])
		assert.ok(
			requested.some((url) => url.includes("now_next=true")),
			"it is requested"
		)
	})
})

// the parental ratings of the DVB-DASH manifest of a service instance, compared with Service.ParentalRating (dvb-i-tools
// #238, A177r8 clause 4.4). The DVB-DASH scheme urn:dvb:iptv:rating:2014 is a minimum age encoded as in ETSI EN 300 468 (the
// age less 3, ETSI TS 103 285 clause 9.1.2.3)
describe("The parental ratings of a DASH manifest", () => {
	const services = createServices(loadConfig({ ...defaults, nopl: true, noslr: true, nocsr: true }))
	const DVB = "urn:dvb:iptv:rating:2014"
	// an MPD with an Adaptation Set for each list of ratings ([scheme, value])
	const mpd = (...adaptationSets: [string, string][][]) => `<?xml version="1.0" encoding="UTF-8"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:dvb:dash:profile:dvb-dash:2014" type="static" minBufferTime="PT2S" mediaPresentationDuration="PT10S">
	<Period id="1">
${adaptationSets.map((ratings, n) => `		<AdaptationSet id="${n + 1}" contentType="${n == 0 ? "video" : "audio"}">\n${ratings.map(([scheme, value]) => `			<Rating schemeIdUri="${scheme}" value="${value}"/>\n`).join("")}		</AdaptationSet>\n`).join("")}	</Period>
</MPD>`
	const manifests: Record<string, string> = {
		"/age15.mpd": mpd([[DVB, "12"]], [[DVB, "12"]]),
		"/ages12and15.mpd": mpd([[DVB, "9"]], [[DVB, "12"]]),
		"/unrated.mpd": mpd([], []),
		"/one-rated.mpd": mpd([[DVB, "12"]], []),
		"/other-scheme.mpd": mpd(
			[
				[DVB, "12"],
				["urn:example:rating", "PG"],
			],
			[
				[DVB, "12"],
				["urn:example:rating", "PG"],
			]
		),
		"/not-an-age.mpd": mpd([[DVB, "0"]], [[DVB, "16"]]),
		"/not-xml.mpd": "not a manifest",
		"/not-mpd.mpd": `<?xml version="1.0"?><Playlist/>`,
	}
	let base = ""
	let server: Server
	const requested: string[] = []
	before(async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const path = new URL(req.url ?? "", "http://localhost").pathname
			requested.push(path)
			const manifest = manifests[path]
			if (!manifest) {
				res.statusCode = 404
				return res.end()
			}
			res.setHeader("Content-Type", "application/dash+xml")
			res.end(manifest)
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})
	// a service list whose service has a DASH service instance with the manifest, and the minimum ages ([age, countries?])
	const serviceList = (manifest: string, ages: [number, string?][] | undefined, namespace = "2026", types = "2026") => `<?xml version="1.0" encoding="UTF-8"?>
<ServiceList xmlns="urn:dvb:metadata:servicediscovery:${namespace}" xmlns:dt="urn:dvb:metadata:servicediscovery-types:${types}" id="tag:dvb.org,2026:ratings" version="1" xml:lang="en">
	<Name>Parental ratings</Name>
	<ProviderName>Regression Test</ProviderName>
	<Service version="1">
		<UniqueIdentifier>tag:dvb.org,2026:svc1</UniqueIdentifier>
		<ServiceInstance>
			<DASHDeliveryParameters>
				<UriBasedLocation contentType="application/dash+xml"><dt:URI>${base}${manifest}</dt:URI></UriBasedLocation>
			</DASHDeliveryParameters>
		</ServiceInstance>
		<ServiceName>Service</ServiceName>
		<ProviderName>Regression Test</ProviderName>${
			ages
				? `
		<ParentalRating>${ages.map(([age, countries]) => `<MinimumAge${countries ? ` countryCodes="${countries}"` : ""}>${age}</MinimumAge>`).join("")}</ParentalRating>`
				: ""
		}
	</Service>
</ServiceList>`
	const ratingCodes = async (text: string, traverse = true, valid = true) => {
		const errs = new ErrorList()
		await services.slcheck!.doValidateServiceList(text, errs, { traverse, maxTraversal: 1, images: "no", report_schema_version: false })
		if (valid)
			assert.deepEqual(
				errs.codesReported("errors").filter(([code]) => code.startsWith("SL005")),
				[],
				"the service list is valid"
			)
		return (["errors", "warnings", "informationals"] as const)
			.flatMap((list) => errs.codesReported(list).map(([code, count]) => `${code}${count > 1 ? `:${count}` : ""}`))
			.filter((code) => /^SI24[1-6]$/.test(code.split(":")[0]))
			.sort()
	}

	test("the encoding of the DVB-DASH rating scheme", () => {
		assert.equal(dvbRatingAge("1"), 4)
		assert.equal(dvbRatingAge("15"), 18)
		for (const value of ["0", "16", "255", "0x0C", "", "12+"]) assert.equal(dvbRatingAge(value), undefined, value)
	})
	test("the ratings of each Adaptation Set, with those of its content components", () => {
		const ratings = manifestRatings(
			`<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period><AdaptationSet><Rating schemeIdUri="${DVB}" value="12"/><ContentComponent><Rating schemeIdUri="${DVB}" id="9"/></ContentComponent></AdaptationSet><AdaptationSet/></Period></MPD>`
		)
		assert.deepEqual(ratings, {
			adaptationSets: [
				[
					{ scheme: DVB, value: "12" },
					{ scheme: DVB, value: "9" },
				],
				[],
			],
		})
	})
	test("a minimum age the same as or more restrictive than the manifest gives no finding", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/age15.mpd", [[15]])), [])
		assert.deepEqual(await ratingCodes(serviceList("/ages12and15.mpd", [[18], [15, "GBR"]])), [])
		assert.deepEqual(await ratingCodes(serviceList("/unrated.mpd", undefined)), [], "a manifest without ratings")
	})
	test("a minimum age less restrictive than the manifest is SI243", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/ages12and15.mpd", [[12]])), ["SI243"])
		assert.deepEqual(await ratingCodes(serviceList("/age15.mpd", [[18], [12, "GBR,IRL"]])), ["SI243"])
	})
	test("a manifest with ratings for a service without ParentalRating is SI241", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/age15.mpd", undefined)), ["SI241"])
	})
	test("Adaptation Sets with different rating schemes are SI244", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/one-rated.mpd", [[15]])), ["SI244"])
	})
	test("a rating scheme that ParentalRating cannot signal is SI242", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/other-scheme.mpd", [[15]])), ["SI242"])
	})
	test("a value of the DVB scheme that is not a minimum age is SI245", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/not-an-age.mpd", [[15]])), ["SI245:2"])
	})
	test("a manifest that cannot be retrieved or read is SI246", async () => {
		assert.deepEqual(await ratingCodes(serviceList("/missing.mpd", [[15]])), ["SI246"])
		assert.deepEqual(await ratingCodes(serviceList("/not-xml.mpd", [[15]])), ["SI246"])
		assert.deepEqual(await ratingCodes(serviceList("/not-mpd.mpd", [[15]])), ["SI246"])
	})
	test("without traversal, or before A177r5, the manifest is not retrieved", async () => {
		requested.length = 0
		assert.deepEqual(await ratingCodes(serviceList("/age15.mpd", undefined), false), [])
		assert.deepEqual(await ratingCodes(serviceList("/age15.mpd", undefined, "2022b", "2022b"), true, false), [], "A177r4")
		assert.deepEqual(requested, [])
	})
})

describe("Quiet loading of the reference data and the registry (dvb-i-tools #313)", () => {
	// what is written to the console, and given to the problem reporter, while the work runs (synchronously)
	const captured = (work: () => void): { console: string[]; problems: string[] } => {
		const output: string[] = [],
			problems: string[] = []
		const log = console.log,
			write = process.stdout.write
		console.log = (...args: unknown[]) => void output.push(args.join(" "))
		process.stdout.write = ((chunk: string | Uint8Array) => output.push(String(chunk)) > 0) as typeof process.stdout.write
		const previous = setProblemReporter((message) => problems.push(message))
		try {
			work()
		} finally {
			setProblemReporter(previous)
			console.log = log
			process.stdout.write = write
		}
		return { console: output, problems }
	}

	test("a registry loads its reference data synchronously and quietly by default", () => {
		let registry: SLEPR | undefined
		const { console: output, problems } = captured(() => (registry = new SLEPR(DEFAULT_PROCESSING)))
		assert.deepEqual(output, [])
		assert.deepEqual(problems, [])
		// the data is there when the constructor returns
		const stats = registry!.stats()
		assert.ok((stats.numCountries as number) > 200, `${stats.numCountries} countries`)
		assert.ok((stats.mumGenres as number) > 100, `${stats.mumGenres} genres`)
		// a query is checked against it
		assert.equal(registry!.processServiceListRequest({ TargetCountry: "XYZ" }, undefined).status, 400)
		assert.notEqual(registry!.processServiceListRequest({ TargetCountry: "DEU" }, undefined).status, 400)
	})

	test("a verbose registry reports the progress of its loading", () => {
		const { console: output } = captured(() => new SLEPR(DEFAULT_PROCESSING, { verbose: true }))
		assert.ok(
			output.some((line) => line.includes("loading countries")),
			output.join("\n")
		)
		assert.ok(
			output.some((line) => line.includes("loading Genres")),
			output.join("\n")
		)
	})

	test("a registry given its reference data loads none", () => {
		const countries = LoadCountries({ useURLs: false, async: false, verbose: false })
		const { console: output } = captured(() => {
			const registry = new SLEPR(DEFAULT_PROCESSING, {
				verbose: true,
				countries,
				languages: LoadLanguages({ useURLs: false, async: false, verbose: false }),
				genres: LoadGenres({ useURLs: false, async: false, verbose: false }),
			})
			assert.equal(registry.stats().numCountries, countries.count())
		})
		assert.deepEqual(output, [])
	})

	test("a loader that is not verbose writes nothing", () => {
		const { console: output, problems } = captured(() => {
			LoadGenres({ useURLs: false, async: false, verbose: false })
			LoadLanguages({ useURLs: false, async: false, verbose: false })
			LoadKnownCustomKeysRegistry({ useURLs: false, async: false, verbose: false })
		})
		assert.deepEqual(output, [])
		assert.deepEqual(problems, [])
	})

	test("a problem goes to the reporter that is set, and not to the console", () => {
		const missing = join(tmpdir(), `dvb-i-tools-missing-${randomBytes(8).toString("hex")}.xml`)
		const { console: output, problems } = captured(() => assert.equal(readmyfile(missing, {}), null))
		assert.deepEqual(output, [])
		assert.equal(problems.length, 1)
		assert.ok(problems[0].includes("ENOENT"), problems[0])
	})

	test("without a reporter, a problem is written to the console", () => {
		const log = console.log,
			output: string[] = []
		console.log = (...args: unknown[]) => void output.push(args.join(" "))
		const previous = setProblemReporter()
		try {
			reportProblem(new Error("the problem"))
		} finally {
			setProblemReporter(previous)
			console.log = log
		}
		assert.equal(output.length, 1)
		assert.ok(output[0].includes("the problem"), output[0])
	})

	test("setting a reporter gives the one it replaces", () => {
		const first = () => {},
			second = () => {}
		const original = setProblemReporter(first)
		try {
			assert.equal(setProblemReporter(second), first)
			assert.equal(setProblemReporter(original), second)
		} finally {
			setProblemReporter(original)
		}
	})
})

describe("The registry document of a SLEPR (dvb-i-tools #313)", () => {
	const simple = join(import.meta.dirname, "test-005", "0001r8 - Simple Signature.xml")
	const minimal = (name: string) =>
		`<ServiceListEntryPoints xmlns="urn:dvb:metadata:servicelistdiscovery:2024"><ServiceListRegistryEntity><Name>${name}</Name></ServiceListRegistryEntity></ServiceListEntryPoints>`
	const answer = (registry: SLEPR) => registry.processServiceListRequest({}, undefined).body

	test("each registry answers from its own document", async () => {
		const first = new SLEPR(DEFAULT_PROCESSING),
			second = new SLEPR(DEFAULT_PROCESSING)
		assert.ok(await first.loadServiceListRegistry(simple))
		assert.ok(await second.loadServiceListRegistry(Default_SLEPR.file))
		assert.ok(answer(first).includes("standardversion:7"))
		assert.ok(!answer(first).includes("satip-spacer"))
		assert.ok(answer(second).includes("satip-spacer"))
	})

	test("the document has been read when the promise resolves", async () => {
		const registry = new SLEPR(DEFAULT_PROCESSING)
		assert.equal(registry.loaded, false)
		const loading = registry.loadServiceListRegistry(simple)
		assert.ok(loading instanceof Promise)
		assert.equal(await loading, true)
		assert.equal(registry.loaded, true)
		assert.equal(registry.stats().SLRfile, simple)
		assert.equal(registry.stats().SLRreadError, "")
	})

	test("a document that cannot be read resolves false, is reported, and leaves an empty registry", async () => {
		const missing = join(tmpdir(), `dvb-i-tools-missing-${randomBytes(8).toString("hex")}.xml`)
		const registry = new SLEPR(DEFAULT_PROCESSING),
			problems: string[] = []
		const previous = setProblemReporter((message) => problems.push(message))
		let read: boolean
		try {
			read = await registry.loadServiceListRegistry(missing)
		} finally {
			setProblemReporter(previous)
		}
		assert.equal(read, false)
		assert.equal(problems.length, 1)
		assert.ok(problems[0].includes("ENOENT"), problems[0])
		assert.equal(registry.stats().SLRreadError, problems[0])
		const response = registry.processServiceListRequest({}, undefined)
		assert.equal(response.status, 200)
		assert.ok(response.body.includes("<Name>EMPTY</Name>"), response.body)
	})

	test("a document can be given instead of read", () => {
		const registry = new SLEPR(DEFAULT_PROCESSING)
		registry.useServiceListRegistry(minimal("Given"), "given.xml")
		assert.equal(registry.loaded, true)
		assert.equal(registry.stats().SLRfile, "given.xml")
		assert.ok(answer(registry).includes("<Name>Given</Name>"), answer(registry))
	})

	test("only the last load is kept", async () => {
		const registry = new SLEPR(DEFAULT_PROCESSING)
		const earlier = registry.loadServiceListRegistry(Default_SLEPR.file)
		const later = registry.loadServiceListRegistry(simple)
		assert.equal(await later, true)
		assert.equal(await earlier, false)
		assert.ok(answer(registry).includes("standardversion:7"))
		assert.ok(!answer(registry).includes("satip-spacer"))
		// a document given replaces a load in progress
		const replaced = registry.loadServiceListRegistry(Default_SLEPR.file)
		registry.useServiceListRegistry(minimal("Given"))
		assert.equal(await replaced, false)
		assert.ok(answer(registry).includes("<Name>Given</Name>"), answer(registry))
	})

	test("/reload answers once the changed document has been read", async () => {
		const folder = mkdtempSync(join(tmpdir(), "dvb-i-tools-reload-"))
		const file = join(folder, "registry.xml")
		writeFileSync(file, minimal("Before"))
		const config = loadConfig({ ...defaults, nopl: true, nocg: true, noslr: true, nosl: true, CSRfile: file })
		const services = createServices(config)
		const server = createServer(createApp(config, services))
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		try {
			const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
			assert.ok(await services.csr!.loadServiceListRegistry(file))
			assert.ok((await (await fetch(`${base}/query`)).text()).includes("<Name>Before</Name>"))
			writeFileSync(file, minimal("After"))
			assert.equal((await fetch(`${base}/reload`)).status, 200)
			// no wait: the reload has finished when it is answered
			assert.ok((await (await fetch(`${base}/query`)).text()).includes("<Name>After</Name>"))
		} finally {
			server.closeAllConnections()
			server.close()
			rmSync(folder, { recursive: true, force: true })
		}
	})
})

describe("createValidator(), the checkers for an application (dvb-i-tools #313)", () => {
	const document = readFileSync(join(import.meta.dirname, "test-003", "06-Applications", "0049r8 Service app with deviceType.xml"))
	const quietly = <T>(work: () => T): { result: T; output: string[] } => {
		const output: string[] = []
		const log = console.log,
			write = process.stdout.write
		console.log = (...args: unknown[]) => void output.push(args.join(" "))
		process.stdout.write = ((chunk: string | Uint8Array) => output.push(String(chunk)) > 0) as typeof process.stdout.write
		try {
			return { result: work(), output }
		} finally {
			console.log = log
			process.stdout.write = write
		}
	}

	test("it creates every checker, and loads quietly", () => {
		const { result: validator, output } = quietly(() => createValidator())
		assert.deepEqual(output, [])
		assert.ok(validator.serviceList instanceof ServiceListCheck)
		assert.ok(validator.contentGuide instanceof ContentGuideCheck)
		assert.ok(validator.playlist instanceof PlaylistCheck)
		assert.ok(validator.registry instanceof ServiceListRegistryCheck)
		assert.ok(validator.ait instanceof XmlAitCheck)
		assert.ok(validator.image instanceof ImageValidator)
		assert.ok(Object.isFrozen(validator))
	})

	test("its checkers validate a document", async () => {
		const validator = createValidator()
		const errs = new ErrorList()
		// a direct validation without a market has none
		await validator.serviceList.doValidateServiceList(document, errs, {})
		assert.equal(errs.numFatals() + errs.numErrors() + errs.numWarnings() + errs.numInformationals(), 0, JSON.stringify(errs.countsSummary()))
		// and one with a market has its rules
		const forGermany = new ErrorList()
		await validator.serviceList.doValidateServiceList(document, forGermany, { market: "DE" })
		assert.equal(forGermany.market?.id, "DE")
		const notXML = new ErrorList()
		await validator.serviceList.doValidateServiceList(Buffer.from("not XML"), notXML, {})
		assert.ok(notXML.numFatals() > 0)
	})

	test("it creates only the checkers named", () => {
		const validator = createValidator({ checkers: { playlist: true, image: true, ait: false } })
		assert.deepEqual(
			Object.entries(validator)
				.filter(([, checker]) => checker != undefined)
				.map(([name]) => name)
				.sort(),
			["image", "playlist"]
		)
		assert.deepEqual(
			Object.entries(createValidator({ checkers: { ait: true } }))
				.filter(([, checker]) => checker != undefined)
				.map(([name]) => name),
			["ait"]
		)
	})

	test("a verbose validator reports the progress of its loading", () => {
		const { output } = quietly(() => createValidator({ checkers: { registry: true }, verbose: true }))
		assert.ok(
			output.some((line) => line.includes("loading Genres")),
			output.join("\n")
		)
	})

	test("the reference data given is not loaded again", () => {
		const languages = LoadLanguages({ useURLs: false, async: false, verbose: false }),
			countries = LoadCountries({ useURLs: false, async: false, verbose: false }),
			genres = LoadGenres({ useURLs: false, async: false, verbose: false })
		const { output } = quietly(() => createValidator({ checkers: { registry: true }, verbose: true, languages, countries, genres }))
		assert.ok(!output.some((line) => /loading (languages|countries|Genres)/.test(line)), output.join("\n"))
		assert.ok(
			output.some((line) => line.includes("loading Ratings")),
			output.join("\n")
		)
	})
})

// the private addresses that a retrieval reaches through a host name or a redirect (dvb-i-tools #364). The names are given
// addresses by resolveHostsWith(), as a test cannot change DNS
describe("private addresses reached through names and redirects (dvb-i-tools #364)", () => {
	const RESOLVED: Record<string, { address: string; family: number }[]> = {
		"private.test": [{ address: "127.0.0.1", family: 4 }],
		"loopback6.test": [{ address: "::1", family: 6 }],
		"metadata.test": [{ address: "169.254.169.254", family: 4 }],
		"mixed.test": [
			{ address: "93.184.215.14", family: 4 },
			{ address: "10.1.2.3", family: 4 },
		],
		"public.test": [
			{ address: "93.184.215.14", family: 4 },
			{ address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 },
		],
	}
	let server: Server, port: number
	let requests = 0
	before(async () => {
		resolveHostsWith(async (hostname) => RESOLVED[hostname] ?? [])
		server = createServer((req, res) => {
			requests++
			const hops = Number(new URL(req.url ?? "/", "http://x").searchParams.get("hops") ?? 0)
			if (req.url?.startsWith("/to-ftp")) res.writeHead(302, { location: "ftp://example.com/document.xml" }).end()
			else if (req.url?.startsWith("/to-invalid")) res.writeHead(302, { location: "http://[" }).end()
			else if (hops > 0) res.writeHead(hops % 2 ? 301 : 307, { location: `/loop?hops=${hops - 1}` }).end()
			else res.end("<document/>")
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		port = (server.address() as AddressInfo).port
	})
	after(() => {
		resolveHostsWith()
		configureFetchPolicy({ allowPrivateAddresses: false })
		server.close()
	})

	test("a name that resolves to a private address is refused, and is not connected to", async () => {
		configureFetchPolicy({ allowPrivateAddresses: false })
		const before = requests
		const { response, error } = await safeFetch(`http://private.test:${port}/document.xml`)
		assert.equal(response, undefined)
		assert.equal(error, "retrieval from local or private addresses is not permitted (private.test is 127.0.0.1)")
		assert.equal(requests, before, "the server was not reached")
	})

	test("the same name is retrieved when private addresses are allowed", async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		try {
			const { response, error } = await safeFetch(`http://private.test:${port}/document.xml`)
			assert.equal(error, undefined)
			assert.equal(response?.status, 200)
			assert.equal(response?.text(), "<document/>")
		} finally {
			configureFetchPolicy({ allowPrivateAddresses: false })
		}
	})

	test("a name with a private address among its public ones, an IPv6 loopback or the cloud metadata address is refused", async () => {
		for (const [name, address] of [
			["mixed.test", "10.1.2.3"],
			["loopback6.test", "::1"],
			["metadata.test", "169.254.169.254"],
		]) {
			const { error } = await safeFetch(`http://${name}:${port}/document.xml`)
			assert.equal(error, `retrieval from local or private addresses is not permitted (${name} is ${address})`)
		}
	})

	test("the lookup of a connection gives the public addresses of a name, of the family asked for", async () => {
		const lookup = (hostname: string, options: object) =>
			new Promise<{ error: NodeJS.ErrnoException | null; address: unknown; family?: number }>((resolve) =>
				lookupPermittedAddress(hostname, options, (error, address, family) => resolve({ error, address, family }))
			)
		assert.deepEqual(await lookup("public.test", { all: true }), { error: null, address: RESOLVED["public.test"], family: undefined })
		assert.deepEqual(await lookup("public.test", {}), { error: null, address: "93.184.215.14", family: 4 })
		assert.deepEqual(await lookup("public.test", { family: 6 }), { error: null, address: "2606:2800:21f:cb07:6820:80da:af6b:8b2c", family: 6 })
		assert.equal((await lookup("private.test", { family: 6 })).error?.code, "EPRIVATEADDRESS", "a private address of another family is refused too")
		assert.equal((await lookup("unknown.test", {})).error?.code, "ENOTFOUND")
	})

	test("redirects are followed one at a time, and the URL of the response is the last", async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		try {
			const { response, error } = await safeFetch(`http://127.0.0.1:${port}/loop?hops=3`)
			assert.equal(error, undefined)
			assert.equal(response?.text(), "<document/>")
			assert.equal(response?.url, `http://127.0.0.1:${port}/loop?hops=0`)
			const tooMany = await safeFetch(`http://127.0.0.1:${port}/loop?hops=21`)
			assert.equal(tooMany.error, `more than 20 redirects retrieving http://127.0.0.1:${port}/loop?hops=21`)
		} finally {
			configureFetchPolicy({ allowPrivateAddresses: false })
		}
	})

	test("each redirect is checked as a URL is: one that is not http(s), or not a URL, is refused", async () => {
		configureFetchPolicy({ allowPrivateAddresses: true })
		try {
			const ftp = await safeFetch(`http://127.0.0.1:${port}/to-ftp`)
			assert.equal(ftp.error, `http://127.0.0.1:${port}/to-ftp redirects to ftp://example.com/document.xml: ftp://example.com/document.xml is not an HTTP(S) URL`)
			const invalid = await safeFetch(`http://127.0.0.1:${port}/to-invalid`)
			assert.equal(invalid.error, `http://127.0.0.1:${port}/to-invalid redirects to http://[, which is not a valid URL`)
		} finally {
			configureFetchPolicy({ allowPrivateAddresses: false })
		}
	})
})
