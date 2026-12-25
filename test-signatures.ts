/**
 * test-signatures.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * The checks of a resource against the signature policy that its element refers to
 * (A177r8 clause 7.6 and 7.7), with the test keys and certificates of res/jws/ and res/tls/:
 *   - the X-JWS-Signature of a response (JWS_checks.ts): evaluateSignature() and reportSignature() are called with each
 *     header, so the codes test-app.ts does not reach through a service list are tested: JWS002, JWS004, JWS006, JWS008,
 *     JWS009 and JWS010, and the forms of JWS003 and JWS007
 *   - the certificate chain of an HTTPS connection (TLS_checks.ts), from local HTTPS servers: a CAFingerprint that cannot
 *     be checked or is missing (TLS001), a certificate that is not valid for the host (TLS003), and the severity that the
 *     policy's Enforcement gives each finding
 *   - which hosts a SubjectConstraint permits (certificate_utils.ts)
 * test-app.ts tests JWS001, JWS003, JWS005, JWS007 and TLS001-TLS004 through the launch locations of a service list.
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer as createHTTPSServer, type Server } from "node:https"
import type { AddressInfo } from "node:net"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createPrivateKey, sign, X509Certificate, type KeyObject } from "node:crypto"
import { XmlDocument } from "libxml2-wasm"

import { evaluateSignature, reportSignature } from "dvb-i-validator/internal/JWS_checks.ts"
import { checkConnection } from "dvb-i-validator/internal/TLS_checks.ts"
import { hostMatchesCN, type SignaturePolicy } from "dvb-i-validator/internal/certificate_utils.ts"
import { configureFetchPolicy, ValidationScope } from "dvb-i-validator/internal/safe_fetch.ts"
import ErrorList from "dvb-i-validator/internal/error_list.ts"

const res = (...path: string[]) => readFileSync(join(import.meta.dirname, "res", ...path))
const certificate = (...path: string[]) => new X509Certificate(res(...path))
const key = (...path: string[]) => createPrivateKey(res(...path))

// the Ed25519 signing certificate, self-signed, and two EC P-256 certificates for 127.0.0.1, one of them expired
const SIGNING = { certificate: certificate("jws", "test-signing.crt"), key: key("jws", "test-signing.key") }
const SERVER = { certificate: certificate("tls", "test-server.crt"), key: key("tls", "test-server.key") }
const EXPIRED = { certificate: certificate("tls", "test-expired.crt"), key: key("tls", "test-expired.key") }
const der = (c: X509Certificate) => c.raw.toString("base64")
const fingerprint = (c: X509Certificate) => c.fingerprint256.replace(/:/g, "")

const BODY = Buffer.from("<!DOCTYPE html><html><head><title>Test application</title></head><body></body></html>")
const REPORTING = 'dvbi-signature-validation="https://reports.example.com/dvbi"'

/**
 * a detached JWS with an unencoded payload (RFC 7515 appendix F, RFC 7797) over a body
 *
 * @param {object}    header  the protected header
 * @param {KeyObject} signer  the private key
 * @param {Buffer}    body    the body that is signed
 */
function jws(header: object, signer: KeyObject, body = BODY): string {
	const protectedHeader = Buffer.from(JSON.stringify(header)).toString("base64url")
	const input = Buffer.concat([Buffer.from(`${protectedHeader}.`), body])
	const alg = (header as { alg?: string }).alg
	const signature = alg == "Ed25519" ? sign(null, input, signer) : sign(alg == "ES512" ? "sha512" : "sha256", input, { key: signer, dsaEncoding: "ieee-p1363" })
	return `${protectedHeader}..${signature.toString("base64url")}`
}
const HEADER = { crit: ["b64"], b64: false }
const signedEd25519 = (x5c = [der(SIGNING.certificate)]) => jws({ alg: "Ed25519", ...HEADER, x5c }, SIGNING.key)

const policy = (fingerprints: string[], options: { enforcement?: string; commonNames?: string[]; algorithm?: string } = {}): SignaturePolicy => ({
	policyId: "urn:dvb:policies:signature:test",
	enforcement: options.enforcement ?? "required",
	fingerprints: fingerprints.map((value) => ({ algorithm: options.algorithm ?? "sha256", value })),
	commonNames: options.commonNames ?? [],
})

// the element that refers to the resource, which the findings are reported against
const doc = XmlDocument.fromString(`<Element xmlns="urn:test">https://www.example.com/app.html</Element>`)
after(() => doc.dispose())

// the findings of a list, as "code type", sorted, and their messages
const found = (errs: ErrorList): { codes: string[]; messages: string[] } => {
	const all = (["errors", "warnings", "informationals"] as const).flatMap((list) => errs[list].map((e) => ({ code: `${e.code} ${list}`, message: e.message })))
	return { codes: all.map((e) => e.code).sort(), messages: all.map((e) => e.message) }
}

describe("signature policies", () => {
	describe("the X-JWS-Signature of a response (A177r8 clause 7.6.2 and 7.7)", () => {
		const report = (header: string | null, options: { policy?: SignaturePolicy; finalURL?: string; reporting?: string | null; body?: Buffer } = {}) => {
			const errs = new ErrorList()
			const evaluation = evaluateSignature(header, options.body ?? BODY, options.reporting === undefined ? REPORTING : options.reporting)
			const url = options.finalURL ?? "https://www.example.com/app.html"
			reportSignature(evaluation, url, url, options.policy ?? policy([fingerprint(SIGNING.certificate)]), doc.root, errs)
			return found(errs)
		}

		const SERVER_POLICY = policy([fingerprint(SERVER.certificate)])
		const es = (alg: string, signer: { certificate: X509Certificate; key: KeyObject }, x5c = [der(signer.certificate)]) => jws({ alg, ...HEADER, x5c }, signer.key)

		describe("legitimate: nothing is reported", () => {
			test("an Ed25519 signature, with the trust anchor in x5c and a Reporting-Endpoints header", () => assert.deepEqual(report(signedEd25519()).codes, []))
			test("an ES256 signature with a P-256 key", () => assert.deepEqual(report(es("ES256", SERVER), { policy: SERVER_POLICY }).codes, []))
			test("a host that a wildcard SubjectConstraint permits", () =>
				assert.deepEqual(report(signedEd25519(), { policy: policy([fingerprint(SIGNING.certificate)], { commonNames: ["*.example.com"] }) }).codes, []))
			test("a CAFingerprint of SHA-1", () =>
				assert.deepEqual(report(signedEd25519(), { policy: policy([SIGNING.certificate.fingerprint.replace(/:/g, "")], { algorithm: "sha1" }) }).codes, []))
		})

		describe("JWS001: no signature (A177r8 clause 7.6.2.1)", () => {
			test("an X-JWS-Signature of only spaces", () => assert.deepEqual(report("  ").codes, ["JWS001 errors"]))
		})

		describe("JWS002: not a detached JWS in compact serialisation (A177r8 clause 7.7.1.2)", () => {
			const cases: [string, string, RegExp][] = [
				["two parts", "abc.def", /has 2 parts/],
				["a payload", "abc.def.ghi", /payload part is not empty/],
				["not base64url", "ab+c..def", /not valid base64url/],
				["a protected header that is not JSON", `${Buffer.from("not json").toString("base64url")}..AAAA`, /not a JSON object/],
				["a protected header that is an array", `${Buffer.from("[1]").toString("base64url")}..AAAA`, /not a JSON object/],
				["an x5c that is not a certificate", jws({ alg: "Ed25519", ...HEADER, x5c: ["AAAA"] }, SIGNING.key), /cannot be read/],
			]
			for (const [name, header, message] of cases)
				test(name, () => {
					const { codes, messages } = report(header)
					assert.deepEqual(codes, ["JWS002 errors"])
					assert.match(messages[0], message)
				})
		})

		describe("JWS003: the protected header (A177r8 clause 7.7.1.2)", () => {
			test("without crit", () => {
				const { codes, messages } = report(jws({ alg: "Ed25519", b64: false, x5c: [der(SIGNING.certificate)] }, SIGNING.key))
				assert.deepEqual(codes, ["JWS003 errors"])
				assert.match(messages[0], /"crit"/)
			})
			test("with b64 true", () => {
				const { codes, messages } = report(jws({ alg: "Ed25519", crit: ["b64"], b64: true, x5c: [der(SIGNING.certificate)] }, SIGNING.key))
				assert.deepEqual(codes, ["JWS003 errors"])
				assert.match(messages[0], /"b64"/)
			})
		})

		describe("JWS004: no certificate chain to check (A177r8 clause 7.6.2.3)", () => {
			test("a signature without x5c", () => assert.deepEqual(report(jws({ alg: "Ed25519", ...HEADER }, SIGNING.key)).codes, ["JWS004 informationals"]))
		})

		describe("JWS006: a key that does not suit the algorithm (A177r8 clause 7.7.2)", () => {
			test("ES512 with a P-256 key, whose signature verifies", () => assert.deepEqual(report(es("ES512", SERVER), { policy: SERVER_POLICY }).codes, ["JWS006 errors"]))
			test("ES256 with the Ed25519 certificate, which does not verify (JWS005)", () =>
				assert.deepEqual(report(es("ES256", SERVER, [der(SIGNING.certificate)])).codes, ["JWS005 errors", "JWS006 errors"]))
		})

		describe("JWS007: the trust anchor (A177r8 table 77d)", () => {
			test("a CAFingerprint of an algorithm that cannot be computed", () => {
				const { codes, messages } = report(signedEd25519(), { policy: policy([fingerprint(SIGNING.certificate)], { algorithm: "sha384" }) })
				assert.deepEqual(codes, ["JWS007 errors"])
				assert.match(messages[0], /1 use an algorithm that cannot be checked/)
			})
		})

		describe("JWS008: the signing certificate chain (A177r8 clause 7.6.2.3)", () => {
			test("an expired signing certificate", () => {
				const { codes, messages } = report(es("ES256", EXPIRED), { policy: policy([fingerprint(EXPIRED.certificate)]) })
				assert.deepEqual(codes, ["JWS008 errors"])
				assert.match(messages[0], /expired on 2021-01-01/)
			})
			test("a certificate that is not issued by the next one", () => {
				const { codes, messages } = report(signedEd25519([der(SIGNING.certificate), der(SERVER.certificate)]))
				assert.deepEqual(codes, ["JWS008 errors"])
				assert.match(messages[0], /not issued by the next certificate/)
			})
		})

		describe("JWS009 and JWS010: the host and the reporting endpoint (A177r8 table 77d, clause 7.6.2.5)", () => {
			test("a host that the SubjectConstraint does not permit", () =>
				assert.deepEqual(report(signedEd25519(), { policy: policy([fingerprint(SIGNING.certificate)], { commonNames: ["*.example.org"] }) }).codes, ["JWS009 errors"]))
			test("no Reporting-Endpoints header", () => assert.deepEqual(report(signedEd25519(), { reporting: null }).codes, ["JWS010 informationals"]))
		})

		describe("the severity follows the Enforcement of the policy (A177r8 table 77d)", () => {
			const tampered = (enforcement: string) => report(signedEd25519(), { body: Buffer.from("other"), policy: policy([fingerprint(SIGNING.certificate)], { enforcement }) }).codes
			test("required: an error", () => assert.deepEqual(tampered("required"), ["JWS005 errors"]))
			test("warn: a warning", () => assert.deepEqual(tampered("warn"), ["JWS005 warnings"]))
			test("vendor: information", () => assert.deepEqual(tampered("vendor"), ["JWS005 informationals"]))
		})
	})

	describe("the certificate chain of an HTTPS connection (A177r8 table 77d)", () => {
		let server: Server, expired: Server
		let port = 0,
			expiredPort = 0
		before(async () => {
			configureFetchPolicy({ allowPrivateAddresses: true, checkConnectionCertificates: true })
			const listen = async (cert: { certificate: X509Certificate; key: KeyObject }) => {
				const s = createHTTPSServer({ cert: cert.certificate.toString(), key: cert.key.export({ format: "pem", type: "pkcs8" }) }, (_req, res) => res.end())
				await new Promise<void>((resolve) => s.listen(0, resolve))
				return s
			}
			server = await listen(SERVER)
			expired = await listen(EXPIRED)
			port = (server.address() as AddressInfo).port
			expiredPort = (expired.address() as AddressInfo).port
		})
		after(() => {
			for (const s of [server, expired]) {
				s.closeAllConnections()
				s.close()
			}
			configureFetchPolicy({ allowPrivateAddresses: false, checkConnectionCertificates: false })
		})
		const connect = async (url: string, p: SignaturePolicy) => {
			const errs = new ErrorList()
			{
				using scope = ValidationScope.open({ connectionCertificates: true })
				checkConnection(doc.root, url, p, errs)
				await scope.finish()
			}
			return found(errs)
		}

		const FP = fingerprint(SERVER.certificate)
		const at = (p: number, host = "127.0.0.1") => `https://${host}:${p}/`

		test("legitimate: a chain with the trust anchor, from a host that the SubjectConstraint permits", async () =>
			assert.deepEqual((await connect(at(port), policy([FP], { commonNames: ["127.0.0.1"] }))).codes, []))
		test("an http: URL has no connection to check", async () => assert.deepEqual((await connect(`http://127.0.0.1:${port}/`, policy([FP]))).codes, []))
		test("TLS001: a CAFingerprint of an algorithm that cannot be computed", async () => {
			const { codes, messages } = await connect(at(port), policy([FP], { algorithm: "sha384" }))
			assert.deepEqual(codes, ["TLS001 errors"])
			assert.match(messages[0], /cannot be checked/)
		})
		test("TLS001: one of two CAFingerprints is not in the chain", async () => {
			const { codes, messages } = await connect(at(port), policy([FP, fingerprint(SIGNING.certificate)]))
			assert.deepEqual(codes, ["TLS001 errors"])
			assert.ok(messages[0].includes(fingerprint(SIGNING.certificate)), messages[0])
		})
		test("TLS003: a certificate for 127.0.0.1 from the host localhost", async () => {
			const { codes, messages } = await connect(at(port, "localhost"), policy([FP]))
			assert.deepEqual(codes, ["TLS003 errors"])
			assert.match(messages[0], /not valid for the host/)
		})
		test("warn: an expired certificate is a warning", async () =>
			assert.deepEqual((await connect(at(expiredPort), policy([fingerprint(EXPIRED.certificate)], { enforcement: "warn" }))).codes, ["TLS003 warnings"]))
		test("vendor: a chain without the trust anchor is information", async () =>
			assert.deepEqual((await connect(at(port), policy([fingerprint(SIGNING.certificate)], { enforcement: "vendor" }))).codes, ["TLS001 informationals"]))
	})

	describe("the hosts a SubjectConstraint permits (A177r8 table 77d)", () => {
		const cases: [string, string, boolean][] = [
			["www.example.com", "www.example.com", true],
			["WWW.Example.com", "www.example.com", true],
			["www.example.com.", "www.example.com", true],
			["www.example.com", "https://www.example.com/path", true],
			["www.example.com", "*.example.com", true],
			["example.com", "*.example.com", false],
			["a.b.example.com", "*.example.com", false],
			["www.example.org", "*.example.com", false],
		]
		for (const [host, cn, permitted] of cases) test(`${host} ${permitted ? "is" : "is not"} permitted by ${cn}`, () => assert.equal(hostMatchesCN(host, cn), permitted))
	})
})
