import {
	closeSync,
	createReadStream,
	createWriteStream,
	fstatSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { Transform } from 'node:stream';
import { finished, pipeline } from 'node:stream/promises';
import { crc32, createDeflateRaw, createInflateRaw, inflateRawSync } from 'node:zlib';

import { safeEntryName } from '#lib/safe-entry-name.js';

// Pure-JS zip archive support (no external zip/unzip binary): in-memory reading, streaming
// disk extraction, symlink-safe directory walking, and streaming writing. Zip64 and encrypted
// entries are refused.

export type ZipEntry = {
	name: string;
	/** uncompressed size as declared by the archive */
	size: number;
	compressedSize: number;
	crc: number;
	method: number;
	flags: number;
	offset: number;
	isDir: boolean;
};

export type ZipSource =
	| { kind: 'dir'; name: string; modified: Date }
	| { kind: 'file'; name: string; path: string; modified: Date };

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const DESCRIPTOR = 0x08074b50;
const MAX_U16 = 0xffff;
const MAX_ENTRIES = MAX_U16 - 1; // 0xffff is the Zip64 sentinel in EOCD
const LIMIT_32 = 0xffffffff;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function parseEocd(tail: Uint8Array) {
	const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
	let eocd = -1;
	for (let i = tail.length - 22; i >= 0; i--) {
		if (view.getUint32(i, true) === EOCD) {
			eocd = i;
			break;
		}
	}
	if (eocd < 0) throw new Error('Not a valid zip file');

	const count = view.getUint16(eocd + 10, true);
	const dirSize = view.getUint32(eocd + 12, true);
	const dirOffset = view.getUint32(eocd + 16, true);
	if (count === MAX_U16 || dirSize === LIMIT_32 || dirOffset === LIMIT_32)
		throw new Error('Zip64 files are not supported');
	if (count > MAX_ENTRIES) throw new Error('The zip has too many entries');
	return { count, dirSize, dirOffset };
}

function parseCentralDirectory(directory: Uint8Array, count: number): ZipEntry[] {
	const view = new DataView(directory.buffer, directory.byteOffset, directory.byteLength);
	const entries: ZipEntry[] = [];
	let at = 0;
	for (let i = 0; i < count; i++) {
		if (at + 46 > directory.length || view.getUint32(at, true) !== CENTRAL)
			throw new Error('The zip file is damaged');
		const nameLength = view.getUint16(at + 28, true);
		const extraLength = view.getUint16(at + 30, true);
		const commentLength = view.getUint16(at + 32, true);
		if (at + 46 + nameLength + extraLength + commentLength > directory.length)
			throw new Error('The zip file is damaged');
		const compressedSize = view.getUint32(at + 20, true);
		const size = view.getUint32(at + 24, true);
		const offset = view.getUint32(at + 42, true);
		if (compressedSize === LIMIT_32 || size === LIMIT_32 || offset === LIMIT_32)
			throw new Error('Zip64 files are not supported');
		const name = decoder.decode(directory.subarray(at + 46, at + 46 + nameLength));
		entries.push({
			name,
			flags: view.getUint16(at + 8, true),
			method: view.getUint16(at + 10, true),
			crc: view.getUint32(at + 16, true),
			compressedSize,
			size,
			offset,
			isDir: name.endsWith('/')
		});
		at += 46 + nameLength + extraLength + commentLength;
	}
	return entries;
}

function validateEntry(entry: ZipEntry) {
	if (entry.flags & 1) throw new Error(`${entry.name} is encrypted`);
	if (!entry.isDir && entry.method !== 0 && entry.method !== 8)
		throw new Error(`${entry.name} uses an unsupported compression method`);
}

function localDataOffset(header: Uint8Array, entryOffset: number) {
	if (header.length < 30) throw new Error('The zip file is damaged');
	const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
	if (view.getUint32(0, true) !== LOCAL) throw new Error('The zip file is damaged');
	return entryOffset + 30 + view.getUint16(26, true) + view.getUint16(28, true);
}

/** Reads an in-memory zip archive by its central directory, inflating entries on demand. */
export class Zip {
	readonly entries: ZipEntry[];

	constructor(private data: Uint8Array) {
		const tailStart = Math.max(0, data.length - 22 - MAX_U16);
		const { count, dirSize, dirOffset } = parseEocd(data.subarray(tailStart));
		if (dirOffset + dirSize > data.length) throw new Error('The zip file is truncated');
		this.entries = parseCentralDirectory(data.subarray(dirOffset, dirOffset + dirSize), count);
	}

	find(name: string) {
		return this.entries.find((e) => e.name === name);
	}

	/** Reads one entry. The inflated size and CRC must match what the archive declares. */
	read(entry: ZipEntry): Uint8Array {
		validateEntry(entry);
		const start = localDataOffset(
			this.data.subarray(entry.offset, entry.offset + 30),
			entry.offset
		);
		const raw = this.data.subarray(start, start + entry.compressedSize);
		if (raw.length !== entry.compressedSize) throw new Error('The zip file is truncated');

		// empty files are common (placeholder configs); the inflater rejects a limit of 0
		if (entry.size === 0) {
			if (entry.crc !== 0) throw new Error(`${entry.name} is corrupt`);
			return new Uint8Array(0);
		}
		// maxOutputLength stops a zip bomb from inflating past what it declared
		const out = entry.method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: entry.size });
		if (out.length !== entry.size || crc32(out) !== entry.crc)
			throw new Error(`${entry.name} is corrupt`);
		return out;
	}
}

function readAt(fd: number, position: number, length: number) {
	const buffer = Buffer.alloc(length);
	let done = 0;
	while (done < length) {
		const n = readSync(fd, buffer, done, length - done, position + done);
		if (n === 0) throw new Error('The zip file is truncated');
		done += n;
	}
	return buffer;
}

function verifier(entry: ZipEntry) {
	let crc = 0;
	let size = 0;
	return new Transform({
		transform(chunk: Buffer, _encoding, callback) {
			size += chunk.length;
			if (size > entry.size) return callback(new Error(`${entry.name} is larger than declared`));
			crc = crc32(chunk, crc);
			callback(null, chunk);
		},
		flush(callback) {
			if (size !== entry.size || crc !== entry.crc)
				return callback(new Error(`${entry.name} is corrupt`));
			callback();
		}
	});
}

export type ExtractZipOptions = {
	map?: (entryName: string, allNames: string[]) => string | null;
	overwrite?: boolean;
	onProgress?: (done: number, total: number) => void;
};

/**
 * Extracts every entry of `zipPath` straight from disk into `destination`. Every name is checked
 * before anything is written, nothing outside `destination` is ever written, and each file's size
 * and CRC are verified. Optional `map` transforms or skips (`null`) each entry path; `onProgress`
 * reports extracted files.
 */
export function extractZip(zipPath: string, destination: string): Promise<number>;
export function extractZip(
	zipPath: string,
	destination: string,
	opts: ExtractZipOptions
): Promise<{ files: number; hashes: Record<string, string> }>;
export async function extractZip(
	zipPath: string,
	destination: string,
	opts?: ExtractZipOptions
): Promise<number | { files: number; hashes: Record<string, string> }> {
	const root = resolve(destination);
	mkdirSync(root, { recursive: true });
	const fd = openSync(zipPath, 'r');
	try {
		const fileSize = fstatSync(fd).size;
		const tailLength = Math.min(fileSize, 22 + MAX_U16);
		const { count, dirSize, dirOffset } = parseEocd(readAt(fd, fileSize - tailLength, tailLength));
		const entries = parseCentralDirectory(readAt(fd, dirOffset, dirSize), count);
		const allNames = opts?.map ? entries.filter((e) => !e.isDir).map((e) => e.name) : [];

		const planned: { entry: ZipEntry; rel: string; target: string }[] = [];
		for (const entry of entries) {
			const mapped = opts?.map ? opts.map(entry.name, allNames) : entry.name;
			if (mapped === null) continue;
			const name = safeEntryName(mapped);
			if (!name) throw new Error(`Unsafe path in the archive: ${entry.name}`);
			const target = resolve(root, name);
			if (!target.startsWith(root + sep))
				throw new Error(`Unsafe path in the archive: ${entry.name}`);
			validateEntry(entry);
			planned.push({ entry, rel: name, target });
		}

		const totalFiles = planned.filter((p) => !p.entry.isDir).length;
		let files = 0;
		const hashes: Record<string, string> = {};
		const writeFlags = opts?.overwrite ? 'w' : 'wx';

		for (const { entry, rel, target } of planned) {
			if (entry.isDir) {
				mkdirSync(target, { recursive: true });
				continue;
			}
			mkdirSync(dirname(target), { recursive: true });
			const start = localDataOffset(readAt(fd, entry.offset, 30), entry.offset);

			const out = createWriteStream(target, { flags: writeFlags });
			const hasher = new Bun.CryptoHasher('sha1');
			if (entry.compressedSize === 0 && entry.size === 0) {
				if (entry.crc !== 0) throw new Error(`${entry.name} is corrupt`);
				out.end();
				await finished(out);
			} else {
				const source = createReadStream(zipPath, {
					start,
					end: start + entry.compressedSize - 1
				});
				const sha = new Transform({
					transform(chunk: Buffer, _encoding, callback) {
						hasher.update(chunk);
						callback(null, chunk);
					}
				});
				const stages =
					entry.method === 8
						? [source, createInflateRaw(), verifier(entry), sha, out]
						: [source, verifier(entry), sha, out];
				await pipeline(stages as [typeof source, ...Transform[], typeof out]);
			}
			hashes[rel] = hasher.digest('hex');
			files++;
			opts?.onProgress?.(files, totalFiles);
		}
		return opts ? { files, hashes } : files;
	} finally {
		closeSync(fd);
	}
}

/**
 * Every folder and file under `root` as zip sources named relative to it. Symlinks are skipped:
 * following one could pull in files from outside the folder. `skip` gets each entry's
 * relative path and leaves out the entry, and everything beneath a folder, when it says so.
 */
export function listZipEntries(root: string, skip?: (rel: string) => boolean) {
	const entries: ZipSource[] = [];
	const walk = (dir: string) => {
		for (const name of readdirSync(dir)) {
			const path = join(dir, name);
			const entry = lstatSync(path);
			const zipName = relative(root, path).split(sep).join('/');
			if (entry.isSymbolicLink() || skip?.(zipName)) continue;
			if (entry.isDirectory()) {
				entries.push({ kind: 'dir', name: zipName, modified: entry.mtime });
				walk(path);
			} else if (entry.isFile()) {
				entries.push({ kind: 'file', name: zipName, path, modified: entry.mtime });
			}
		}
	};
	walk(root);
	return entries;
}

function dosDateTime(date: Date) {
	const time = (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1);
	const day =
		((Math.max(date.getFullYear(), 1980) - 1980) << 9) |
		((date.getMonth() + 1) << 5) |
		date.getDate();
	return { time, day };
}

function record(headerSize: number, write: (view: DataView) => void, name = new Uint8Array(0)) {
	const bytes = new Uint8Array(headerSize + name.length);
	write(new DataView(bytes.buffer));
	bytes.set(name, headerSize);
	return bytes;
}

async function* deflateFile(path: string, result: { crc: number; size: number; packed: number }) {
	const deflate = createDeflateRaw();
	const source = createReadStream(path);
	source.on('data', (chunk) => {
		result.crc = crc32(chunk as Buffer, result.crc);
		result.size += (chunk as Buffer).length;
	});
	source.on('error', (e) => deflate.destroy(e));
	source.pipe(deflate);
	for await (const chunk of deflate) {
		result.packed += (chunk as Buffer).length;
		yield chunk as Buffer;
	}
}

/**
 * Streams a zip archive chunk by chunk without buffering files in memory. Entries use a data
 * descriptor so files are compressed as they are read. Limited to 65,534 entries and 4 GiB.
 */
export async function* zipChunks(entries: ZipSource[]): AsyncGenerator<Uint8Array> {
	if (entries.length > MAX_ENTRIES) throw new Error('Too many files for a zip archive');

	const central: Uint8Array[] = [];
	let offset = 0;
	const emit = (bytes: Uint8Array) => {
		offset += bytes.length;
		return bytes;
	};

	for (const entry of entries) {
		const name = encoder.encode(
			entry.kind === 'dir' ? entry.name.replace(/\/?$/, '/') : entry.name
		);
		const { time, day } = dosDateTime(entry.modified);
		const isFile = entry.kind === 'file';
		const flags = isFile ? 0x0808 : 0x0800; // bit 3: data descriptor, bit 11: UTF-8 names
		const method = isFile ? 8 : 0;
		const headerOffset = offset;

		yield emit(
			record(
				30,
				(v) => {
					v.setUint32(0, LOCAL, true);
					v.setUint16(4, 20, true);
					v.setUint16(6, flags, true);
					v.setUint16(8, method, true);
					v.setUint16(10, time, true);
					v.setUint16(12, day, true);
					v.setUint16(26, name.length, true);
				},
				name
			)
		);

		const result = { crc: 0, size: 0, packed: 0 };
		if (isFile) {
			for await (const chunk of deflateFile(entry.path, result)) yield emit(chunk);
			if (result.size > LIMIT_32 || result.packed > LIMIT_32 || offset > LIMIT_32)
				throw new Error('The archive is too large for a zip (4 GiB limit)');
			yield emit(
				record(16, (v) => {
					v.setUint32(0, DESCRIPTOR, true);
					v.setUint32(4, result.crc, true);
					v.setUint32(8, result.packed, true);
					v.setUint32(12, result.size, true);
				})
			);
		}

		central.push(
			record(
				46,
				(v) => {
					v.setUint32(0, CENTRAL, true);
					v.setUint16(4, 20, true);
					v.setUint16(6, 20, true);
					v.setUint16(8, flags, true);
					v.setUint16(10, method, true);
					v.setUint16(12, time, true);
					v.setUint16(14, day, true);
					v.setUint32(16, result.crc, true);
					v.setUint32(20, result.packed, true);
					v.setUint32(24, result.size, true);
					v.setUint16(28, name.length, true);
					v.setUint32(38, isFile ? 0 : 0x10, true); // external attributes: directory bit
					v.setUint32(42, headerOffset, true);
				},
				name
			)
		);
	}

	const directoryOffset = offset;
	for (const entry of central) yield emit(entry);
	const directorySize = offset - directoryOffset;
	yield record(22, (v) => {
		v.setUint32(0, EOCD, true);
		v.setUint16(8, entries.length, true);
		v.setUint16(10, entries.length, true);
		v.setUint32(12, directorySize, true);
		v.setUint32(16, directoryOffset, true);
	});
}

/** The archive as a web stream, ready to be a `Response` body. */
export function zipStream(entries: ZipSource[]): ReadableStream<Uint8Array> {
	const chunks = zipChunks(entries);
	return new ReadableStream({
		async pull(controller) {
			try {
				const next = await chunks.next();
				if (next.done) controller.close();
				else controller.enqueue(next.value);
			} catch (e) {
				controller.error(e);
			}
		},
		cancel() {
			void chunks.return(undefined);
		}
	});
}
