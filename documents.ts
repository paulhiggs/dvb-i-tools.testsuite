/**
 * documents.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * The test documents of the testsuite: which validator each directory is for, and what each document says about
 * itself, its expected findings and its description (dvb-i-tools #277). Used by test-documents.ts, which runs the
 * documents, and by tests-index.ts, which lists them in TESTS.md. It loads no validator.
 */
import { readFileSync, readdirSync, existsSync } from "node:fs"
import { join, extname } from "node:path"

export const TESTSUITE = import.meta.dirname

/** the validator that a directory's documents are given to */
export type ValidatorKind = "SL" | "SLR" | "PL" | "CG" | "AIT"

export const VALIDATOR_NAMES: Record<ValidatorKind, string> = {
	SL: "service list",
	SLR: "service list registry response",
	PL: "playlist",
	CG: "content guide",
	AIT: "XML AIT",
}

/** a test of test-documents.ts, and the directories whose documents it validates */
export type TestGroup = {
	/** the names of the describe() blocks it is in, outermost first */
	path: string[]
	/** the name of the test */
	name: string
	/** the tags of the test, for --experimental-test-tag-filter: the numbers of its test-NNN directories */
	tags?: string[]
	/** the directories of the testsuite, each ending with / */
	directories: string[]
	validator: ValidatorKind
	/** the request type of a content guide document, or the role of an XML AIT */
	arg?: string
	/** the market the documents are validated for */
	market?: string
	/** the images are checked, as the server does */
	checkImages?: boolean
	/** the documents retrieve the resources they refer to, when this URL can be retrieved */
	network?: string
}

const TOP = "DVB-I Tools"

/** every test of test-documents.ts, in the order they are declared */
export const TEST_GROUPS: TestGroup[] = [
	{ path: [TOP], name: "Service Lists", tags: ["2", "3", "6", "16"], directories: ["test-002/", "test-003/", "test-006/SL/", "test-016/global/"], validator: "SL" },
	{
		path: [TOP, "DVB-I Tools with network"],
		name: "Service Lists with Network",
		tags: ["3"],
		directories: ["test-003-net/"],
		validator: "SL",
		network: "https://raw.githubusercontent.com/paulhiggs/dvb-i-tools.testsuite/refs/heads/main/res/DVB-logo-blue_1.png",
	},
	{ path: [TOP], name: "Service Lists (German market)", tags: ["16"], directories: ["test-016/DE/"], validator: "SL", market: "DE" },
	{ path: [TOP], name: "Service Lists (Italian market)", tags: ["16"], directories: ["test-016/IT/"], validator: "SL", market: "IT", checkImages: true },
	{ path: [TOP], name: "Service Lists (New Zealand market)", tags: ["16"], directories: ["test-016/NZ/"], validator: "SL", market: "NZ" },
	{ path: [TOP], name: "Service Lists (test market)", tags: ["16"], directories: ["test-016/TEST/"], validator: "SL", market: "TEST" },
	{ path: [TOP], name: "Service Lists (test market for images)", tags: ["16"], directories: ["test-016/TEST-IMG/"], validator: "SL", market: "TEST-IMG", checkImages: true },
	{ path: [TOP], name: "Service List Registry Responses", tags: ["6", "17"], directories: ["test-005/", "test-006/SLR/", "test-017/global/"], validator: "SLR" },
	{ path: [TOP], name: "Service List Registry (German market)", tags: ["17"], directories: ["test-017/DE/"], validator: "SLR", market: "DE" },
	{ path: [TOP], name: "Playists", tags: ["7"], directories: ["test-007/"], validator: "PL" },
	{ path: [TOP, "XML AIT"], name: "Linked applications", tags: ["18"], directories: ["test-018/linked/"], validator: "AIT", arg: "linked" },
	{ path: [TOP, "XML AIT"], name: "Content deep links", tags: ["18"], directories: ["test-018/deeplink/"], validator: "AIT", arg: "deeplink" },
	{ path: [TOP, "XML AIT"], name: "Templates", tags: ["18"], directories: ["test-018/template/"], validator: "AIT", arg: "template" },
	{ path: [TOP, "Content Guide Metadata"], name: "Schedule Time", tags: ["14"], directories: ["test-014/"], validator: "CG", arg: "Time" },
	{ path: [TOP, "Content Guide Metadata"], name: "Schedule Now/Next", tags: ["8"], directories: ["test-008/"], validator: "CG", arg: "NowNext" },
	{ path: [TOP, "Content Guide Metadata"], name: "Schedule Now/Next Window", tags: ["13"], directories: ["test-013/"], validator: "CG", arg: "Window" },
	{ path: [TOP, "Content Guide Metadata"], name: "Program Info", tags: ["4"], directories: ["test-004/"], validator: "CG", arg: "ProgInfo" },
	{ path: [TOP, "Content Guide Metadata", "Boxsets"], name: "Categories", tags: ["9"], directories: ["test-009/"], validator: "CG", arg: "bsCategories" },
	{ path: [TOP, "Content Guide Metadata", "Boxsets"], name: "Lists", tags: ["10"], directories: ["test-010/"], validator: "CG", arg: "bsLists" },
	{ path: [TOP, "Content Guide Metadata", "Boxsets"], name: "Contents", tags: ["11"], directories: ["test-011/", "test-015/bsContents/"], validator: "CG", arg: "bsContents" },
	{ path: [TOP, "Content Guide Metadata"], name: "More Episodes", tags: ["12"], directories: ["test-012/"], validator: "CG", arg: "MoreEpisodes" },
]

/**
 * the test documents of a directory and its subdirectories, sorted so that every platform lists them in the same order
 *
 * @param {string} dir  a directory of the testsuite, such as "test-003/"
 * @returns {string[]}  the path of each .xml document, relative to the directory, with / between its folders
 */
export function documentsOf(dir: string): string[] {
	const actualDir = join(TESTSUITE, dir)
	if (!existsSync(actualDir)) return []
	return (readdirSync(actualDir, { recursive: true }) as string[])
		.filter((file) => extname(file) == ".xml")
		.map((file) => file.replaceAll("\\", "/"))
		.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
}

export type ErrorCardinality = {
	code: string
	count?: number
}

/** the findings expected of a document, by type */
export type Expectations = {
	fatals?: ErrorCardinality[]
	errors?: ErrorCardinality[]
	warnings?: ErrorCardinality[]
	debugs?: ErrorCardinality[]
	informationals?: ErrorCardinality[]
	suppressed?: ErrorCardinality[]
	/** the description of a document whose expectations are in a .expect.json file */
	description?: string
}

export const FINDING_TYPES = ["fatals", "errors", "warnings", "debugs", "informationals", "suppressed"] as const

/**
 * the .expect.json file beside a document
 *
 * @param {string} file  the path of the document
 * @returns {string|null} its path, or null for a file that is not .xml
 */
function expectFileOf(file: string): string | null {
	return file.lastIndexOf(".xml") != -1 ? file.substring(0, file.lastIndexOf(".xml")) + ".expect.json" : null
}

/**
 * the contents of a document's .expect.json file
 *
 * @param {string} file  the path of the document
 * @returns {Expectations|null} the expectations, or null when the document has no such file
 */
function readExpectFile(file: string): Expectations | null {
	const expectFile = expectFileOf(file)
	if (!expectFile || !existsSync(expectFile)) return null
	return JSON.parse(readFileSync(expectFile, { encoding: "utf8", flag: "r" })) as Expectations
}

/**
 * add the codes of one type in an expectation comment to the list of that type
 *
 * @param {string} type                    the type of finding, such as "errors"
 * @param {string} source                  the comment
 * @param {ErrorCardinality[]} result      the list, to which each code is added or whose count is increased
 */
function collectCodes(type: string, source: string, result: ErrorCardinality[]) {
	if (source.indexOf(type) == -1) return
	const srch = new RegExp(`(?<type>(${type})):(?<codes>.*)`)
	const codes = source.match(srch)
	if (codes?.groups && codes.groups.type == type) {
		const codes_array = codes.groups.codes.match(/\[.*?\]/)
		const expect_data = codes_array ? JSON.parse(codes_array[0]) : null
		expect_data?.forEach((code_count: ErrorCardinality) => {
			const found = result.find((c) => c.code == code_count.code)
			if (found) found.count! += code_count.count || 1
			else result.push({ code: code_count.code, count: code_count.count || 1 })
		})
	}
}

/**
 * the comments of a document, as text: a document in UTF-16 has its byte order mark (dvb-i-tools #294), and any other is read in
 * UTF-8, which gives its ASCII comments in any encoding the testsuite uses
 *
 * @param {string} file  the path of the document
 * @returns {string} its text
 */
function documentText(file: string): string {
	const bytes = readFileSync(file)
	const utf16 = bytes[0] == 0xff && bytes[1] == 0xfe ? "utf-16le" : bytes[0] == 0xfe && bytes[1] == 0xff ? "utf-16be" : undefined
	return new TextDecoder(utf16 ?? "utf-8").decode(bytes)
}

/**
 * the findings expected of a document: from its .expect.json file, or else from its comments such as
 * <!-- dvb-i-tools.expect warnings:[{"code":"BD014-50-4-100b"}], errors:[] -->
 *
 * @param {string} file  the path of the document
 * @returns {Expectations|null} the expectations, or null when the document gives none
 */
export function readExpectations(file: string): Expectations | null {
	const fromFile = readExpectFile(file)
	if (fromFile) return fromFile

	const testData = documentText(file).replace(/(\r\n|\n|\r)/gm, "")
	const found = testData.match(/<!-- dvb-i-tools\.expect(.*?)-->/g)
	if (!found) return null
	const expected: Expectations = { fatals: [], errors: [], warnings: [], debugs: [], informationals: [], suppressed: [] }
	found.forEach((item) => FINDING_TYPES.forEach((type) => collectCodes(type, item, expected[type]!)))
	return expected
}

/**
 * what is wrong with the expectation comments of a document: "no errors" is only for a document without any findings, so it is
 * not given with expected ones, and every other comment expects at least one finding
 *
 * @param {string} file  the path of the document
 * @returns {string|undefined} the problem, or undefined when there is none
 */
export function checkExpectationComments(file: string): string | undefined {
	const comments = documentText(file).match(/<!--\s*dvb-i-tools\.expect[\s\S]*?-->/g) ?? []
	const noErrors = comments.filter((comment) => /"no\s+errors"/.test(comment))
	if (noErrors.length < comments.length && comments.some((comment) => !noErrors.includes(comment) && !comment.includes('"code"')))
		return 'has an expectation comment that is neither "no errors" nor a list of codes'
	const expected = readExpectations(file)
	if (noErrors.length > 0 && FINDING_TYPES.some((type) => (expected?.[type]?.length ?? 0) > 0)) return 'says "no errors", but also expects findings'
	return undefined
}

const DESCRIPTION = /<!--\s*dvb-i-tools\.description:\s*([\s\S]*?)\s*-->/

/**
 * the description of a document (dvb-i-tools #277): its <!-- dvb-i-tools.description: … --> comment, or else the
 * description property of its .expect.json file
 *
 * @param {string} file  the path of the document
 * @returns {string|undefined} the description, on one line, or undefined when it has none
 */
export function readDescription(file: string): string | undefined {
	const found = documentText(file).match(DESCRIPTION)
	const description = found ? found[1] : readExpectFile(file)?.description
	return description ? description.replace(/\s+/g, " ").trim() : undefined
}
