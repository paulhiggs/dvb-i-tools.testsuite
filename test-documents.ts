/**
 * test-documents.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 */
import { test, describe } from "node:test"

import { readFileSync, readdirSync, existsSync } from "fs"
import { join, extname } from "path"

import fetchS from "sync-fetch"

import { xmlRegisterFsInputProviders } from "libxml2-wasm/lib/nodejs.mjs"
xmlRegisterFsInputProviders()

import { HasProperty } from "../lib/utils.mts"

const __dirname = import.meta.dirname

import ErrorList from "../lib/error_list.mts"

import ServiceListCheck from "../lib/sl_check.mts"
const sl_check = new ServiceListCheck({ useURLs: false, async: false, verbose: false })

import PlaylistCheck from "../lib/playlist_check.mts"
const pl_check = new PlaylistCheck({ useURLs: false, async: false, verbose: false })

import ContentGuideCheck from "../lib/cg_check.mts"
const cg_check = new ContentGuideCheck({ useURLs: false, async: false, verbose: false })

import ServiceListRegistryCheck from "../lib/slr_check.mts"
const slr_check = new ServiceListRegistryCheck({ useURLs: false, async: false, verbose: false })

import XmlAitCheck from "../lib/ait_check.mts"
const ait_check = new XmlAitCheck({ useURLs: false, async: false, verbose: false })

// the markets of the testsuite (dvb-i-tools #119), as well as those of markets.json. Their documents are in
// test-016/<market id>/
import { addMarkets, parseMarkets } from "../lib/markets.mts"
import { configureFetchPolicy } from "../lib/safe_fetch.mts"
const testMarkets = join(__dirname, "res", "markets-test.json")
addMarkets(parseMarkets(readFileSync(testMarkets, { encoding: "utf8" }), testMarkets))

const PASS = "pass",
	FAIL = "fail",
	UNTESTED = "untested"
const ENONET = 0x60

type error_cardinality = {
	code: string
	count?: number
}
function matches(expect_list: error_cardinality[] | undefined, actual_list: error_cardinality[] | undefined, category: string): string[] {
	const rc: string[] = []
	if (!expect_list && !actual_list) return rc
	expect_list?.forEach((item) => {
		if (!HasProperty(item, "count")) item.count = 1
		const actual_count = actual_list?.filter((e) => e.code == item.code).length
		if (actual_count != item.count) rc.push(`expected ${item.count} occurrences of ${category} code ${item.code}, but found ${actual_count}`)
	})
	actual_list?.forEach((item) => {
		if (!expect_list?.find((e) => e.code == item.code)) rc.push(`unexpected ${category} code ${item.code} found in actual list`)
	})
	return rc
}

function collectCodes(type: string, source: string, result: error_cardinality[] | undefined) {
	if (source.indexOf(type) == -1) return
	if (!result) result = []
	const srch = new RegExp(`(?<type>(${type})):(?<codes>.*)`)
	const codes = source.match(srch)
	if (codes?.groups && codes.groups.type == type) {
		const codes_array = codes.groups.codes.match(/\[.*?\]/)
		const expect_data = codes_array ? JSON.parse(codes_array[0]) : null
		expect_data?.forEach((code_count: { code: string; count?: number }) => {
			const found = result.find((c) => c.code == code_count.code)
			if (found) found.count! += code_count.count || 1
			else result.push({ code: code_count.code, count: code_count.count || 1 })
		})
	}
}

function checkResults(errs: ErrorList, testFilename: string): string {
	let test_status = UNTESTED

	let expectedResults: {
		fatals?: error_cardinality[]
		errors?: error_cardinality[]
		warnings?: error_cardinality[]
		debugs?: error_cardinality[]
		informationals?: error_cardinality[]
		suppressed?: error_cardinality[]
	} | null = null
	const expectFilename = testFilename.lastIndexOf(".xml") != -1 ? testFilename.substring(0, testFilename.lastIndexOf(".xml")) + ".expect.json" : null
	if (expectFilename) {
		let expectData = null
		try {
			expectData = readFileSync(expectFilename, { encoding: "utf8", flag: "r" })
		} catch {
			// there is no .expect.json file: the expectations are in the document
		}
		if (expectData) expectedResults = JSON.parse(expectData)
	}
	if (!expectedResults) {
		// look in the test file for XML comments with the expected results,
		// i.e. <!-- dvb-i-tools.expect warnings:[{"code":"BD014-50-4-100b"}], errors:[] -->
		const testData = readFileSync(testFilename, { encoding: "utf8", flag: "r" }).replace(/(\r\n|\n|\r)/gm, "")
		const found = testData.match(/<!-- dvb-i-tools\.expect(.*?)-->/g)
		if (found) {
			expectedResults = { fatals: [], errors: [], warnings: [], debugs: [], informationals: [], suppressed: [] }
			found?.forEach((item) => {
				collectCodes("fatals", item, expectedResults!.fatals)
				collectCodes("errors", item, expectedResults!.errors)
				collectCodes("warnings", item, expectedResults!.warnings)
				collectCodes("debugs", item, expectedResults!.debugs)
				collectCodes("informationals", item, expectedResults!.informationals)
				collectCodes("suppressed", item, expectedResults!.suppressed)
			})
		}
	}
	if (expectedResults) {
		const issues = matches(expectedResults.fatals, errs.fatals, "fatal")
			.concat(matches(expectedResults.errors, errs.errors, "error"))
			.concat(matches(expectedResults.warnings, errs.warnings, "warning"))
			.concat(matches(expectedResults.debugs, errs.debugs, "debug"))
			.concat(matches(expectedResults.informationals, errs.informationals, "informational"))
			.concat(matches(expectedResults.suppressed, errs.suppressed, "suppressed"))
		test_status = issues.length == 0 ? PASS : FAIL
		if (test_status == FAIL) {
			delete errs.markupXML
			console.log(`test ${testFilename} failed`)
			console.dir(errs, { depth: null })
		}
	}

	return test_status
}

type test_result = {
	result: string
	errs: ErrorList
}

//all test invocation functions need the same prototype - CG tests have extra argument
//eslint-disable-next-line @typescript-eslint/no-unused-vars
async function validateSL(testFilename: string, type: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	await sl_check.doValidateServiceList(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), errs, { report_schema_version: false })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

//all test invocation functions need the same prototype - CG tests have extra argument
//eslint-disable-next-line @typescript-eslint/no-unused-vars
async function validateSL_Germany(testFilename: string, type: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	await sl_check.doValidateServiceList(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), errs, { report_schema_version: false, market: "DE" })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

// validates service lists for a market
// (with checkImages, the images are checked too, as the server does: the documents of the market have only inline images)
const validateSL_Market =
	(market: string, checkImages: boolean = false) =>
	//eslint-disable-next-line @typescript-eslint/no-unused-vars
	async (testFilename: string, type: string | null = null): Promise<test_result> => {
		const errs = new ErrorList()
		if (checkImages) configureFetchPolicy({ checkImages: true })
		try {
			await sl_check.doValidateServiceList(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), errs, { report_schema_version: false, market })
		} finally {
			if (checkImages) configureFetchPolicy({ checkImages: false })
		}
		return {
			result: checkResults(errs, testFilename),
			errs: errs,
		}
	}

//all test invocation functions need the same prototype - CG tests have extra argument
//eslint-disable-next-line @typescript-eslint/no-unused-vars
async function validateSLR(testFilename: string, type: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	await slr_check.doValidateServiceListRegistry(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), errs, { report_schema_version: false })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

//all test invocation functions need the same prototype - CG tests have extra argument
//eslint-disable-next-line @typescript-eslint/no-unused-vars
async function validateSLR_Germany(testFilename: string, type: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	await slr_check.doValidateServiceListRegistry(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), errs, { report_schema_version: false, market: "DE" })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

//all test invocation functions need the same prototype - CG tests have extra argument
//eslint-disable-next-line @typescript-eslint/no-unused-vars
async function validatePL(testFilename: string, type: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	await pl_check.doValidatePlaylist(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), errs, { report_schema_version: false })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

async function validateCG(testFilename: string, type: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	if (type) await cg_check.doValidateContentGuide(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), type, errs, { report_schema_version: false })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

// the role of the XML AIT (linked, deeplink or template) is the extra argument
async function validateAIT(testFilename: string, role: string | null = null): Promise<test_result> {
	const errs = new ErrorList()
	await ait_check.doValidateXmlAit(readFileSync(testFilename, { encoding: "utf8", flag: "r" }), role ?? undefined, errs, { report_schema_version: false })
	return {
		result: checkResults(errs, testFilename),
		errs: errs,
	}
}

type test_function = (testFilename: string, type: string | null) => Promise<test_result>

// the documents' references to images, XML AITs and other resources are not retrieved: their URLs are made up, and are not
// what the documents test (dvb-i-tools #123). Only the network tests (test-003-net) retrieve them
function testIt(
	parentTest: test.TestContext,
	directories: string[],
	testFn: test_function,
	arg: string | null = null,
	skipReason: number | null | boolean = false,
	network = false
) {
	if (!testFn) return

	if (directories.length == 0) {
		parentTest.todo()
		return
	}

	directories.forEach((dir) => {
		parentTest.test(dir, (t) => {
			const actualDir = join(__dirname, dir)

			if (!existsSync(actualDir)) {
				t.skip(`directory ${actualDir} does not exist`)
				return
			}
			const files = readdirSync(actualDir, { recursive: true }) as string[]
			files.forEach((file) => {
				if (extname(file) == ".xml")
					test(`${file}`, async (t) => {
						if (skipReason == ENONET) t.skip(`skipped: network not available!`)
						else {
							configureFetchPolicy({ retrieveReferencedResources: network })
							let testResult: test_result
							try {
								testResult = await testFn(join(actualDir, file), arg)
							} finally {
								configureFetchPolicy({ retrieveReferencedResources: true })
							}
							if (testResult.result == UNTESTED) t.todo(`todo: no expectation! ${testResult.errs.compactSummary()}`)
							else t.assert.equal(testResult.result, PASS, `src: ${join(dir, file)} ~~ ${testResult.errs.compactSummary()}`)
						}
					})
			})
		})
	})
}

function testItWtihNetwork(checkpoint: string, parentTest: test.TestContext, directories: string[], testFn: test_function, arg: string | null = null) {
	if (!testFn) return

	if (directories.length == 0) {
		parentTest.todo()
		return
	}

	let resp = null
	try {
		resp = fetchS(checkpoint, { timeout: 1000 })
	} catch {
		// the checkpoint is not reachable: ENONET skips the tests that need the network
	}
	testIt(parentTest, directories, testFn, arg, resp?.ok ? null : ENONET, true)
}

// {tags: ['']} - see   https://nodejs.org/api/test.html#test-tags and https://nodejs.org/api/cli.html#--experimental-test-tag-filterexpr

describe("DVB-I Tools", () => {
	test("Service Lists", { tags: ["2", "3", "6", "16"] }, (t) => {
		testIt(t, ["test-002/", "test-003/", "test-006/SL/", "test-016/global/"], validateSL)
	})

	test("DVB-I Tools with network", (t) => {
		t.test("Service Lists with Network", { tags: ["3"] }, (tn) => {
			testItWtihNetwork("https://raw.githubusercontent.com/paulhiggs/dvb-i-tools.testsuite/refs/heads/main/res/DVB-logo-blue_1.png", tn, ["test-003-net/"], validateSL)
		})
	})

	test("Service Lists (German market)", { tags: ["16"] }, (t) => {
		testIt(t, ["test-016/DE/"], validateSL_Germany)
	})

	test("Service Lists (Italian market)", { tags: ["16"] }, (t) => {
		testIt(t, ["test-016/IT/"], validateSL_Market("IT", true))
	})

	test("Service Lists (New Zealand market)", { tags: ["16"] }, (t) => {
		testIt(t, ["test-016/NZ/"], validateSL_Market("NZ"))
	})

	test("Service Lists (test market)", { tags: ["16"] }, (t) => {
		testIt(t, ["test-016/TEST/"], validateSL_Market("TEST"))
	})

	test("Service Lists (test market for images)", { tags: ["16"] }, (t) => {
		testIt(t, ["test-016/TEST-IMG/"], validateSL_Market("TEST-IMG", true))
	})

	test("Service List Registry Responses", { tags: ["6", "17"] }, (t) => {
		testIt(t, ["test-005/", "test-006/SLR/", "test-017/global/"], validateSLR)
	})

	test("Service List Registry (German market)", { tags: ["17"] }, (t) => {
		testIt(t, ["test-017/DE/"], validateSLR_Germany)
	})

	test("Playists", { tags: ["7"] }, (t) => {
		testIt(t, ["test-007/"], validatePL)
	})

	describe("XML AIT", () => {
		test("Linked applications", { tags: ["18"] }, (t) => {
			testIt(t, ["test-018/linked/"], validateAIT, "linked")
		})
		test("Content deep links", { tags: ["18"] }, (t) => {
			testIt(t, ["test-018/deeplink/"], validateAIT, "deeplink")
		})
		test("Templates", { tags: ["18"] }, (t) => {
			testIt(t, ["test-018/template/"], validateAIT, "template")
		})
	})

	describe("Content Guide Metadata", () => {
		test("Schedule Time", { tags: ["14"] }, (t) => {
			testIt(t, ["test-014/"], validateCG, "Time")
		})

		test("Schedule Now/Next", { tags: ["8"] }, (t) => {
			testIt(t, ["test-008/"], validateCG, "NowNext")
		})

		test("Schedule Now/Next Window", { tags: ["13"] }, (t) => {
			testIt(t, ["test-013/"], validateCG, "Window")
		})

		test("Program Info", { tags: ["4"] }, (t) => {
			testIt(t, ["test-004/"], validateCG, "ProgInfo")
		})

		describe("Boxsets", () => {
			test("Categories", { tags: ["9"] }, (t) => {
				testIt(t, ["test-009/"], validateCG, "bsCategories")
			})

			test("Lists", { tags: ["10"] }, (t) => {
				testIt(t, ["test-010/"], validateCG, "bsLists")
			})

			test("Contents", { tags: ["11"] }, (t) => {
				testIt(t, ["test-011/", "test-015/bsContents/"], validateCG, "bsContents")
			})
		})

		test("More Episodes", { tags: ["12"] }, (t) => {
			testIt(t, ["test-012/"], validateCG, "MoreEpisodes")
		})
	})
})
