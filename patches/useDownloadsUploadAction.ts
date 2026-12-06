import type { GenericMenuItemProps } from '@rocket.chat/ui-client';
import { useSetting, useToastMessageDispatch } from '@rocket.chat/ui-contexts';
import { useRef } from 'react';

import { useChat } from '../../../../contexts/ChatContext';

type DopameDownloads = { pickFile(maximumBytes: number): Promise<File | null> };

export const useDownloadsUploadAction = (disabled: boolean): GenericMenuItemProps => {
	const enabled = useSetting('FileUpload_Enabled', true);
	const maximumBytes = useSetting('FileUpload_MaxFileSize', 0);
	const chat = useChat();
	const showToast = useToastMessageDispatch();
	const isBusy = useRef(false);
	const available = useRef(false);
	available.current = enabled && !disabled;
	const currentChat = useRef(chat);
	currentChat.current = chat;
	const chinese = (document.documentElement.lang || navigator.language).startsWith('zh');

	const upload = async () => {
		const downloads = (window as Window & { dopameDownloads?: DopameDownloads }).dopameDownloads;
		if (!downloads || !available.current || !chat || isBusy.current) return;
		isBusy.current = true;
		try {
			const file = await downloads.pickFile(Number(maximumBytes));
			if (!file || currentChat.current !== chat || !available.current) return;
			const { getMimeType } = await import('../../../../../../../app/utils/lib/mimeTypes');
			if (currentChat.current !== chat || !available.current) return;
			Object.defineProperty(file, 'type', { value: getMimeType(file.type, file.name) });
			chat.flows.uploadFiles({ files: [file] });
		} catch {
			showToast({ type: 'error', message: chinese ? '无法从下载文件夹选择文件。' : 'Could not select a file from Downloads.' });
		} finally {
			isBusy.current = false;
		}
	};

	return {
		id: 'file-upload-downloads',
		content: chinese ? '从下载文件夹上传' : 'Upload from Downloads',
		icon: 'clip',
		onClick: upload,
		disabled: !enabled || disabled,
	};
};
