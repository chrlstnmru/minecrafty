/** Metadata for CurseForge files whose authors disabled third-party API downloads. */

export type BlockedCurseForgeFile = {
	projectId: string;
	fileId: string;
	title: string;
	fileName: string;
	manualUrl: string;
	fingerprint: number;
	sha1: string | null;
};

export type BlockedCurseForgeRequest = {
	kind: 'install' | 'update';
	projectId: string;
	versionId?: string;
	modId?: number;
	title: string;
	files: BlockedCurseForgeFile[];
};
