// Downloads selected files or folders from a zip-download endpoint via POST.

/** Extracts the UTF-8 filename from a Content-Disposition header, falling back to `fallback`. */
export function parseDownloadName(disposition: string | null, fallback: string): string {
	const encoded = /filename\*=UTF-8''([^;]+)/.exec(disposition ?? '')?.[1];
	if (!encoded) return fallback;
	try {
		return decodeURIComponent(encoded);
	} catch {
		return fallback;
	}
}

/** POSTs `paths` as FormData to `url` and triggers a browser download of the returned zip. */
export async function downloadZip(
	url: string,
	paths: readonly string[],
	fallbackName: string
): Promise<void> {
	const body = new FormData();
	for (const path of paths) body.append('path', path);
	const res = await fetch(url, { method: 'POST', body });
	if (!res.ok) {
		let message: string | undefined;
		try {
			message = ((await res.json()) as { message?: string }).message;
		} catch {
			// non-JSON error response falls back to default message
		}
		throw new Error(message || 'Could not make the zip');
	}
	const link = document.createElement('a');
	link.href = URL.createObjectURL(await res.blob());
	link.download = parseDownloadName(res.headers.get('Content-Disposition'), fallbackName);
	link.click();
	setTimeout(() => URL.revokeObjectURL(link.href), 10_000);
}
