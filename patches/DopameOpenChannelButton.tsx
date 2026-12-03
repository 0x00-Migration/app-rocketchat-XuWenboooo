import type { IRoom } from '@rocket.chat/core-typings';
import { Button } from '@rocket.chat/fuselage';
import { useConnectionStatus, useToastMessageDispatch, useUser } from '@rocket.chat/ui-contexts';
import { useMemo, useState, useSyncExternalStore } from 'react';

import { LegacyRoomManager } from '../../../lib/LegacyRoomManager';

type Channel = { type: 'c' | 'p'; name: string };
type DesktopChannels = {
	openChannel(channel: Channel): Promise<unknown>;
	windowId: number;
	pageId: string;
};

const label = '在新窗口打开此频道';
const getDesktopChannels = () => (window as Window & { dopameChannels?: DesktopChannels }).dopameChannels;
const subscribe = (listener: () => void) => {
	window.addEventListener('dopame:channels-ready', listener);
	return () => window.removeEventListener('dopame:channels-ready', listener);
};

const DopameOpenChannelButton = ({ room }: { room: Pick<IRoom, '_id' | 'name' | 't'> }) => {
	const desktop = useSyncExternalStore(subscribe, getDesktopChannels, () => undefined);
	const stream = useMemo(() => LegacyRoomManager.listenRoomPropsByRid(room._id, 'streamActive'), [room._id]);
	const streamReady = useSyncExternalStore(stream.subscribe, stream.getSnapshotValue, () => undefined);
	const user = useUser();
	const { status } = useConnectionStatus();
	const showToast = useToastMessageDispatch();
	const [opening, setOpening] = useState(false);
	const { name, t: type } = room;

	if (!desktop || !user || !name || (type !== 'c' && type !== 'p')) return null;

	const openChannel = async () => {
		setOpening(true);
		try {
			await desktop.openChannel({ type, name });
		} catch {
			showToast({ type: 'error', message: '无法打开频道新窗口，请重试。' });
		} finally {
			setOpening(false);
		}
	};

	return (
		<Button
			small
			type='button'
			aria-label={label}
			disabled={opening}
			onClick={openChannel}
			data-dopame-window-id={desktop.windowId}
			data-dopame-page-id={desktop.pageId}
			data-dopame-channel-id={room._id}
			data-dopame-user-id={user._id}
			data-dopame-connection={status}
			data-dopame-stream-ready={streamReady === true}
		>
			{label}
		</Button>
	);
};

export default DopameOpenChannelButton;
