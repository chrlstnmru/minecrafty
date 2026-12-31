/**
 * CurseForge MurmurHash2 (32-bit, seed 1) over non-whitespace bytes.
 * Used to match local jars against CurseForge's `/v1/fingerprints/432` endpoint.
 */

const M = 0x5bd1e995;
const R = 24;
const SEED = 1;

const isWhitespace = (b: number) => b === 0x09 || b === 0x0a || b === 0x0d || b === 0x20;

/** Computes the unsigned 32-bit CurseForge fingerprint of a file's bytes. */
export function curseforgeFingerprint(bytes: Uint8Array): number {
	let len = 0;
	for (let i = 0; i < bytes.length; i++) {
		if (!isWhitespace(bytes[i])) len++;
	}

	let h = (SEED ^ len) >>> 0;
	let k = 0;
	let shift = 0;

	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		if (isWhitespace(b)) continue;

		k |= b << shift;
		shift += 8;

		if (shift === 32) {
			k = Math.imul(k, M);
			k ^= k >>> R;
			k = Math.imul(k, M);
			h = Math.imul(h, M);
			h ^= k;
			k = 0;
			shift = 0;
		}
	}

	if (shift > 0) {
		h ^= k;
		h = Math.imul(h, M);
	}

	h ^= h >>> 13;
	h = Math.imul(h, M);
	h ^= h >>> 15;

	return h >>> 0;
}
