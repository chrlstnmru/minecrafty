// Saves drafts and surfaces success, failure, and stale-conflict reload recovery toasts.

import { toast } from 'svelte-sonner';

import type { FileDrafts, SaveResult } from './file-drafts.svelte.js';

/** Saves `drafts` (optionally limited to `only`) and shows the outcome toast with stale Reload recovery. */
export async function saveDrafts(
	drafts: FileDrafts,
	options?: { only?: string[]; plural?: string }
): Promise<SaveResult> {
	const result = await drafts.saveAll(options?.only);
	if (!result) return null;
	if ('saved' in result) {
		const noun = options?.plural ?? 'files';
		toast.success(result.saved === 1 ? 'Saved' : `Saved ${result.saved} ${noun}`);
		return result;
	}
	const { message: text, path, stale } = result.failed;
	if (path && stale)
		toast.error(text, {
			action: {
				label: 'Reload',
				onClick: () => drafts.askDiscard([path], () => void drafts.refetch(path))
			}
		});
	else toast.error(text);
	return result;
}
