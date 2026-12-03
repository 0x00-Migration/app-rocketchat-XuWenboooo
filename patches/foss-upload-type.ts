import { fromBuffer } from 'file-type';

export async function determineFileType(buffer: Uint8Array) {
	const type = await fromBuffer(buffer).catch(() => undefined);
	return type?.mime ?? 'application/octet-stream';
}
