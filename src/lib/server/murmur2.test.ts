import { describe, expect, it } from 'vitest';

import { curseforgeFingerprint } from './murmur2';

const encode = (text: string) => new TextEncoder().encode(text);

describe('curseforgeFingerprint', () => {
	it('hashes empty and whitespace-only inputs identically', () => {
		const empty = curseforgeFingerprint(new Uint8Array());
		expect(empty).toBe(curseforgeFingerprint(encode(' \t\r\n ')));
		expect(empty).toBe(1540447798);
	});

	it('ignores tab, LF, CR, and space bytes anywhere in the stream', () => {
		const clean = curseforgeFingerprint(encode('minecrafty-test-jar'));
		const spaced = curseforgeFingerprint(encode(' mine\tcrafty\r\n-test -jar '));
		expect(spaced).toBe(clean);
	});

	it('matches known MurmurHash2 (seed 1) vectors across tail lengths 0..3', () => {
		expect(curseforgeFingerprint(encode('a'))).toBe(626045324);
		expect(curseforgeFingerprint(encode('ab'))).toBe(1692487918);
		expect(curseforgeFingerprint(encode('abc'))).toBe(1621425345);
		expect(curseforgeFingerprint(encode('abcd'))).toBe(3376380438);
		expect(curseforgeFingerprint(encode('abcde'))).toBe(3469237630);
	});
});
