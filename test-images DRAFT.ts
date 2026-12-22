/**
 * test-images DRAFT.ts
 *
 *  DVB-I-tools
 *  Copyright (c) 2026, Paul Higgs
 *  BSD-2-Clause license, see LICENSE.txt file
 *
 * DRAFT (dvb-i-tools #109, item 7): the properties of an image that A177 restricts (A177r8 clause 5.2.8.2.1 and 5.2.8.3),
 * read from the image a server answers with. Each image is made by sharp, or by changing the header of one, and validated
 * by ImageValidator.doValidateImage() from a local server:
 *   - legitimate: a PNG, JPEG and WebP image in sRGB with 8 bits per component, a palette PNG of 4 bits per index (whose
 *     palette entries have 8 bits), and a pixel aspect ratio of 1:1 signalled by a PNG's pHYs chunk and a JPEG's JFIF header
 *   - IMG007: a pixel aspect ratio that is not 1:1, signalled by a PNG's pHYs chunk and by a JPEG's JFIF header
 *   - IMG008: a PNG of 16 bits per component
 *   - IMG009: a JPEG in the CMYK colour space
 *   - IMG005: an image whose format is not the one of its MediaUri@contentType, and IMG003: an image served with a
 *     Content-Type that is not its MediaUri@contentType
 *   - IMG006: a BMP and an SVG image, which A177 does not permit
 */
import { test, describe, before, after } from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { crc32 } from "node:zlib"
import sharp from "sharp"

import ImageValidator from "../lib/image_validator.mts"
import { configureFetchPolicy } from "../lib/safe_fetch.mts"
import ErrorList from "../lib/error_list.mts"

// the size of every image, which is not what is tested
const WIDTH = 320,
	HEIGHT = 180

const rgb = () => sharp({ create: { width: WIDTH, height: HEIGHT, channels: 3, background: { r: 20, g: 120, b: 200 } } })

/**
 * give a PNG image a pHYs chunk, of the pixels per unit on each axis, in place of the one that sharp writes
 */
function withPHYs(png: Buffer, x: number, y: number): Buffer {
	const data = Buffer.alloc(9)
	data.writeUInt32BE(x, 0)
	data.writeUInt32BE(y, 4)
	data[8] = 1 // the unit is the metre
	const body = Buffer.concat([Buffer.from("pHYs", "latin1"), data])
	const chunk = Buffer.alloc(12 + data.length)
	chunk.writeUInt32BE(data.length, 0)
	body.copy(chunk, 4)
	chunk.writeUInt32BE(crc32(body), 8 + data.length)
	// the chunks of the image, without its pHYs, and the new pHYs after IHDR (the first chunk)
	const chunks: Buffer[] = []
	for (let offset = 8; offset < png.length; offset += 12 + png.readUInt32BE(offset))
		if (png.toString("latin1", offset + 4, offset + 8) != "pHYs") chunks.push(png.subarray(offset, offset + 12 + png.readUInt32BE(offset)))
	return Buffer.concat([png.subarray(0, 8), chunks[0], chunk, ...chunks.slice(1)])
}

/**
 * insert a JFIF header (APP0) after the start of a JPEG image (which sharp does not write), with the density of each
 * axis, which gives the pixel aspect ratio
 */
function withJFIFDensity(jpeg: Buffer, x: number, y: number): Buffer {
	const app0 = Buffer.alloc(18)
	app0.writeUInt16BE(0xffe0, 0)
	app0.writeUInt16BE(16, 2) // the length of the segment, without its marker
	app0.write("JFIF\0", 4, "latin1")
	app0[9] = 1 // version 1.02
	app0[10] = 2
	app0[11] = 0 // no unit: the densities only give the aspect ratio
	app0.writeUInt16BE(x, 12)
	app0.writeUInt16BE(y, 14)
	// no thumbnail (bytes 16 and 17 are 0)
	return Buffer.concat([jpeg.subarray(0, 2), app0, jpeg.subarray(2)])
}

const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}"><rect width="100%" height="100%" fill="#1478c8"/></svg>`

describe("DRAFT: the properties of an image (dvb-i-tools #109)", () => {
	const images: Record<string, { content: Buffer; type: string }> = {}
	let server: Server,
		base = ""
	before(async () => {
		const png = await rgb().png().toBuffer()
		const jpeg = await rgb().jpeg().toBuffer()
		images["/rgb.png"] = { content: png, type: "image/png" }
		images["/rgb.jpg"] = { content: jpeg, type: "image/jpeg" }
		images["/rgb.webp"] = { content: await rgb().webp().toBuffer(), type: "image/webp" }
		// 16 colours give 4 bits for each index
		images["/palette.png"] = { content: await rgb().png({ palette: true, colours: 16 }).toBuffer(), type: "image/png" }
		images["/square-pixels.png"] = { content: withPHYs(png, 2835, 2835), type: "image/png" }
		images["/square-pixels.jpg"] = { content: withJFIFDensity(jpeg, 72, 72), type: "image/jpeg" }
		images["/wide-pixels.png"] = { content: withPHYs(png, 2835, 1417), type: "image/png" }
		images["/wide-pixels.jpg"] = { content: withJFIFDensity(jpeg, 2, 1), type: "image/jpeg" }
		images["/16-bit.png"] = { content: await rgb().toColourspace("rgb16").png().toBuffer(), type: "image/png" }
		images["/cmyk.jpg"] = { content: await rgb().toColourspace("cmyk").jpeg().toBuffer(), type: "image/jpeg" }
		images["/image.bmp"] = { content: Buffer.concat([Buffer.from("BM", "latin1"), Buffer.alloc(52)]), type: "image/bmp" }
		images["/image.svg"] = { content: Buffer.from(SVG), type: "image/svg+xml" }
		// served with the Content-Type of another format
		images["/png-served-as.jpg"] = { content: png, type: "image/jpeg" }
		images["/jpeg-served-as.png"] = { content: jpeg, type: "image/png" }

		configureFetchPolicy({ allowPrivateAddresses: true })
		server = createServer((req, res) => {
			const image = images[req.url ?? ""]
			if (image) res.writeHead(200, { "Content-Type": image.type, "Cache-Control": "max-age=60" }).end(image.content)
			else res.writeHead(404).end()
		})
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
		base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
	})
	after(() => {
		server.closeAllConnections()
		server.close()
		configureFetchPolicy({ allowPrivateAddresses: false })
	})

	const validator = new ImageValidator()
	// the codes of the findings of an image, other than the information
	const codesOf = async (path: string, contentType?: string) => {
		const errs = new ErrorList()
		await validator.doValidateImage(`${base}${path}`, errs, { images: "yes", ...(contentType ? { contentType } : {}) })
		return (["errors", "warnings"] as const).flatMap((list) => errs.codesReported(list).map(([code, count]) => (count == 1 ? code : `${code}:${count}`))).sort()
	}

	// each image is validated as a MediaUri whose @contentType is the one it is served with, unless given
	const expect = (path: string, codes: string[], contentType?: string) =>
		test(`${path}${contentType ? ` as ${contentType}` : ""}: ${codes.length ? codes.join(", ") : "nothing"}`, async () =>
			assert.deepEqual(await codesOf(path, contentType ?? images[path].type), codes))

	describe("legitimate: nothing is reported", () => {
		expect("/rgb.png", [])
		expect("/rgb.jpg", [])
		expect("/rgb.webp", [])
		// the palette entries of an indexed colour PNG have 8 bits per component, whatever the bits of each index
		expect("/palette.png", [])
		// a pixel aspect ratio of 1:1, signalled by the image
		expect("/square-pixels.png", [])
		expect("/square-pixels.jpg", [])
	})

	describe("IMG007: a pixel aspect ratio that is not 1:1 (A177r8 clause 5.2.8.2.1)", () => {
		expect("/wide-pixels.png", ["IMG007"])
		expect("/wide-pixels.jpg", ["IMG007"])
	})

	describe("IMG008 and IMG009: the colour of an image (A177r8 clause 5.2.8.3)", () => {
		expect("/16-bit.png", ["IMG008"])
		expect("/cmyk.jpg", ["IMG009"])
	})

	describe("IMG003 and IMG005: the format signalled by MediaUri@contentType (A177r8 clause 5.2.8.3)", () => {
		// the image and its response are both not of the format signalled
		expect("/rgb.png", ["IMG003", "IMG005"], "image/jpeg")
		// the image is of another format, but its response says it is of the one signalled
		expect("/png-served-as.jpg", ["IMG005"])
		// the image is of the format signalled, but its response says it is of another
		expect("/jpeg-served-as.png", ["IMG003"], "image/jpeg")
	})

	describe("IMG006: a format that A177 does not permit (A177r8 clause 5.2.8.3)", () => {
		expect("/image.bmp", ["IMG006"])
		expect("/image.svg", ["IMG006"])
	})
})
