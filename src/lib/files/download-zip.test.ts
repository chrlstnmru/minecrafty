import { afterEach, describe, expect, it, vi } from 'vitest';

import { downloadZip, parseDownloadName } from './download-zip.js';

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe('parseDownloadName', () => {
	it('decodes UTF-8 filenames from Content-Disposition', () => {
		expect(
			parseDownloadName(`attachment; filename*=UTF-8''server%20configs.zip`, 'fallback.zip')
		).toBe('server configs.zip');
	});

	it('falls back when header is missing or malformed', () => {
		expect(parseDownloadName(null, 'files.zip')).toBe('files.zip');
		expect(parseDownloadName('attachment', 'files.zip')).toBe('files.zip');
		expect(parseDownloadName(`attachment; filename*=UTF-8''%E0%A4%A`, 'files.zip')).toBe(
			'files.zip'
		);
	});
});

describe('downloadZip', () => {
	it('posts selected paths and triggers an anchor download', async () => {
		const blob = new Blob(['zip-bytes']);
		const fetchMock = vi.fn(
			async () =>
				new Response(blob, {
					status: 200,
					headers: { 'Content-Disposition': `attachment; filename*=UTF-8''pack%20files.zip` }
				})
		);
		const click = vi.fn();
		const link = { href: '', download: '', click };
		const createObjectURL = vi.fn(() => 'blob:mock');
		const revokeObjectURL = vi.fn();

		vi.stubGlobal('fetch', fetchMock);
		vi.stubGlobal('document', { createElement: vi.fn(() => link) });
		vi.spyOn(URL, 'createObjectURL').mockImplementation(createObjectURL);
		vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revokeObjectURL);

		await downloadZip('/instances/1/files/download', ['a.toml', 'config/b.json'], 'files.zip');

		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe('/instances/1/files/download');
		expect(init.method).toBe('POST');
		expect((init.body as FormData).getAll('path')).toEqual(['a.toml', 'config/b.json']);
		expect(link.href).toBe('blob:mock');
		expect(link.download).toBe('pack files.zip');
		expect(click).toHaveBeenCalledTimes(1);
	});

	it('throws the server error message when the download fails', async () => {
		vi.stubGlobal(
			'fetch',
			vi.fn(
				async () =>
					new Response(JSON.stringify({ message: 'Too many files' }), {
						status: 400,
						headers: { 'Content-Type': 'application/json' }
					})
			)
		);

		await expect(downloadZip('/download', ['a.toml'], 'files.zip')).rejects.toThrow(
			'Too many files'
		);
	});
});
