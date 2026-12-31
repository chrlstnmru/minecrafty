<!-- Shown on an instance paused in `needs_files` after a CurseForge modpack install/update. -->
<script lang="ts">
	import ExternalLinkIcon from '@tabler/icons-svelte/icons/external-link';
	import UploadIcon from '@tabler/icons-svelte/icons/upload';
	import XIcon from '@tabler/icons-svelte/icons/x';
	import { toast } from 'svelte-sonner';

	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Card from '#lib/components/ui/card/index.js';
	import { getInstance } from '#lib/instances.remote.js';
	import {
		pendingModpackFiles,
		skipPendingModpackFiles
	} from '#lib/modpacks/modpack-update.remote.js';
	import { installedMods } from '#lib/mods/mods.remote.js';

	let { id }: { id: number } = $props();

	const pending = $derived(pendingModpackFiles(id));
	const files = $derived(pending.current?.files ?? []);

	let staged = $state<File[]>([]);
	let dragging = $state(false);
	let fileInput = $state<HTMLInputElement | null>(null);
	const stagedNames = $derived(new Set(staged.map((f) => f.name)));

	function addFiles(list: FileList | File[]) {
		const incoming = Array.from(list);
		const incomingNames = new Set(incoming.map((f) => f.name));
		staged = [...staged.filter((f) => !incomingNames.has(f.name)), ...incoming];
	}

	function removeFile(name: string) {
		staged = staged.filter((f) => f.name !== name);
	}

	async function upload() {
		if (!staged.length) return;
		const body = new FormData();
		for (const file of staged) body.append('files', file);

		const res = await fetch(`/instances/${id}/modpack/manual`, { method: 'POST', body });
		if (!res.ok) {
			const err = (await res.json().catch(() => null)) as { message?: string } | null;
			toast.error(err?.message ?? 'Could not save uploaded files');
			return;
		}
		const result = (await res.json()) as {
			supplied: string[];
			remaining: number;
			ready: boolean;
		};
		staged = [];
		await Promise.all([
			pendingModpackFiles(id).refresh(),
			getInstance(id).refresh(),
			installedMods(id).refresh()
		]);
		if (result.ready) {
			toast.success('All manual files uploaded — server is ready to start');
		} else {
			toast.success(`Saved ${result.supplied.length} file(s), ${result.remaining} remaining`);
		}
	}

	async function skip() {
		try {
			await skipPendingModpackFiles(id);
			await getInstance(id).refresh();
			toast.success('Server marked ready without remaining manual files');
		} catch (e) {
			toast.error((e as { body?: { message?: string } }).body?.message ?? 'Could not finish setup');
		}
	}
</script>

<Card.Root class="border-warning/50">
	<Card.Header>
		<Card.Title>Manual CurseForge files needed ({files.length})</Card.Title>
		<Card.Description>
			The modpack finished installing everything else, but these files have third-party downloads
			disabled by their authors. Download them from CurseForge and drop them below before starting
			the server.
		</Card.Description>
	</Card.Header>
	<Card.Content class="grid gap-3">
		{#if files.length}
			<ul class="max-h-56 divide-y overflow-y-auto rounded-md border text-sm">
				{#each files as file (file.fileId)}
					<li class="flex items-center justify-between gap-3 p-2.5">
						<div class="min-w-0 flex-1">
							<div class="flex items-center gap-2">
								<span class="truncate font-medium">{file.title}</span>
								{#if stagedNames.has(file.fileName)}
									<Badge variant="mint">Ready</Badge>
								{/if}
							</div>
							<p class="truncate font-mono text-xs text-muted-foreground">{file.fileName}</p>
						</div>
						<Button
							variant="outline"
							size="sm"
							href={file.manualUrl}
							target="_blank"
							rel="noreferrer"
						>
							Download
							<ExternalLinkIcon />
						</Button>
					</li>
				{/each}
			</ul>
		{/if}

		<div
			role="region"
			aria-label="Drop downloaded CurseForge modpack files"
			class="flex flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed p-4 text-center transition-colors {dragging
				? 'border-primary bg-primary/5'
				: 'border-muted-foreground/25'}"
			ondragover={(e) => {
				e.preventDefault();
				dragging = true;
			}}
			ondragleave={() => (dragging = false)}
			ondrop={(e) => {
				e.preventDefault();
				dragging = false;
				if (e.dataTransfer?.files.length) addFiles(e.dataTransfer.files);
			}}
		>
			<UploadIcon class="size-5 text-muted-foreground" />
			<p class="text-sm text-muted-foreground">Drop the downloaded files here, or</p>
			<input
				bind:this={fileInput}
				type="file"
				multiple
				accept=".jar,.zip"
				class="sr-only"
				onchange={(e) => {
					const list = e.currentTarget.files;
					if (list?.length) addFiles(list);
					e.currentTarget.value = '';
				}}
			/>
			<Button variant="outline" size="sm" onclick={() => fileInput?.click()}>Choose files</Button>
		</div>

		{#if staged.length}
			<ul class="grid gap-1 text-xs">
				{#each staged as file (file.name)}
					<li class="flex items-center justify-between gap-2 rounded bg-muted/50 px-2.5 py-1.5">
						<span class="truncate font-mono">{file.name}</span>
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label="Remove {file.name}"
							onclick={() => removeFile(file.name)}
						>
							<XIcon class="size-3.5" />
						</Button>
					</li>
				{/each}
			</ul>
		{/if}

		<div class="flex flex-wrap items-center gap-2">
			<Button disabled={!staged.length} onClickPromise={upload}>Upload files</Button>
			<Button variant="ghost" size="sm" onClickPromise={skip}>Skip remaining & finish</Button>
		</div>
	</Card.Content>
</Card.Root>
