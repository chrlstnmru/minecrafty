<!-- Prompts for manual download & upload when CurseForge authors disable third-party downloads. -->
<script lang="ts">
	import ExternalLinkIcon from '@tabler/icons-svelte/icons/external-link';
	import UploadIcon from '@tabler/icons-svelte/icons/upload';
	import XIcon from '@tabler/icons-svelte/icons/x';

	import type { BlockedCurseForgeRequest } from '#lib/mods/curseforge-blocked.js';

	import { Badge } from '#lib/components/ui/badge/index.js';
	import { Button } from '#lib/components/ui/button/index.js';
	import * as Dialog from '#lib/components/ui/dialog/index.js';

	let {
		request = $bindable<BlockedCurseForgeRequest | null>(null),
		onUpload
	}: {
		request: BlockedCurseForgeRequest | null;
		onUpload: (req: BlockedCurseForgeRequest, files: File[]) => Promise<void>;
	} = $props();

	let staged = $state<File[]>([]);
	let dragging = $state(false);
	let fileInput = $state<HTMLInputElement | null>(null);

	const open = $derived(request !== null);
	const stagedNames = $derived(new Set(staged.map((f) => f.name)));

	function addFiles(list: FileList | File[]) {
		const incoming = Array.from(list);
		const incomingNames = new Set(incoming.map((f) => f.name));
		staged = [...staged.filter((f) => !incomingNames.has(f.name)), ...incoming];
	}

	function removeFile(name: string) {
		staged = staged.filter((f) => f.name !== name);
	}

	function close() {
		staged = [];
		dragging = false;
		request = null;
	}

	async function submit() {
		if (!request || !staged.length) return;
		await onUpload(request, staged);
		close();
	}
</script>

<Dialog.Root
	{open}
	onOpenChange={(next) => {
		if (!next) close();
	}}
>
	<Dialog.Content class="sm:max-w-lg">
		{#if request}
			<Dialog.Header>
				<Dialog.Title>Manual download required</Dialog.Title>
				<Dialog.Description>
					These CurseForge files have third-party downloads disabled by their authors. Download each
					file from CurseForge, then drop them below to finish.
				</Dialog.Description>
			</Dialog.Header>

			<ul class="divide-y rounded-md border text-sm">
				{#each request.files as file (file.fileId)}
					<li class="flex items-center justify-between gap-3 p-3">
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

			<div
				role="region"
				aria-label="Drop downloaded CurseForge jar files"
				class="flex flex-col items-center justify-center gap-2 rounded-md border-2 border-dashed p-5 text-center transition-colors {dragging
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
				<p class="text-sm text-muted-foreground">Drop the downloaded .jar files here, or</p>
				<input
					bind:this={fileInput}
					type="file"
					multiple
					accept=".jar"
					class="sr-only"
					onchange={(e) => {
						const files = e.currentTarget.files;
						if (files?.length) addFiles(files);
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

			<Dialog.Footer>
				<Button variant="outline" onclick={close}>Cancel</Button>
				<Button disabled={!staged.length} onClickPromise={submit}>
					Upload & {request.kind === 'update' ? 'update' : 'install'}
				</Button>
			</Dialog.Footer>
		{/if}
	</Dialog.Content>
</Dialog.Root>
