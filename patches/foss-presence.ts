import { ServiceClassInternal, type IPresence } from '@rocket.chat/core-services';
import { UserStatus, type IUser } from '@rocket.chat/core-typings';
import { Users } from '@rocket.chat/models';
import { Accounts } from 'meteor/accounts-base';
import { Meteor } from 'meteor/meteor';

type Connection = { uid: string; nodeId: string; status: UserStatus };
type ActiveState = Parameters<IPresence['setActiveState']>[1];

// A monolith needs only the DDP sessions owned by this process.
export class CommunityPresence extends ServiceClassInternal implements IPresence {
	protected name = 'presence';

	private readonly sessions = new Map<string, Connection>();
	private peak = 0;
	private publishStatus = true;

	override async started() {
		Accounts.onLogin(({ user, connection }) => {
			void this.newConnection(user._id, connection?.id, 'local').catch(console.error);
		});
		Meteor.onConnection((connection) => {
			connection.onClose(() => {
				const session = this.sessions.get(connection.id);
				void this.removeConnection(session?.uid, connection.id, 'local').catch(console.error);
			});
		});
	}

	private async sync(uid: string) {
		if (!this.publishStatus) return false;
		const user = await Users.findOneById(uid, { projection: { statusDefault: 1 } });
		if (!user) return false;
		const sessions = [...this.sessions.values()].filter((connection) => connection.uid === uid);
		const statusConnection = sessions.some((connection) => connection.status === UserStatus.ONLINE)
			? UserStatus.ONLINE
			: sessions.length ? UserStatus.AWAY : UserStatus.OFFLINE;
		let status = statusConnection;
		if (statusConnection !== UserStatus.OFFLINE && user.statusDefault && user.statusDefault !== UserStatus.ONLINE) {
			status = user.statusDefault;
		}
		return (await Users.updateStatusById(uid, { status, statusConnection })).matchedCount === 1;
	}

	async newConnection(uid: string | undefined, session: string | undefined, nodeId: string) {
		if (!uid || !session) return undefined;
		const previous = this.sessions.get(session);
		this.sessions.set(session, { uid, nodeId, status: UserStatus.ONLINE });
		this.peak = Math.max(this.peak, this.sessions.size);
		if (previous && previous.uid !== uid) await this.sync(previous.uid);
		await this.sync(uid);
		return { uid, connectionId: session };
	}

	async removeConnection(uid: string | undefined, session: string | undefined, nodeId: string) {
		const current = session && this.sessions.get(session);
		if (!uid || !session || !current || current.uid !== uid || current.nodeId !== nodeId) return undefined;
		this.sessions.delete(session);
		await this.sync(uid);
		return { uid, session };
	}

	async removeLostConnections(nodeId: string) {
		const connected = [...this.sessions].filter(([, session]) => session.nodeId === nodeId);
		await Promise.all(connected.map(([id, { uid }]) => this.removeConnection(uid, id, nodeId)));
		return connected.map(([id]) => id);
	}

	async updateConnection(uid: string, connectionId: string) {
		if (this.sessions.get(connectionId)?.uid !== uid) return undefined;
		return { uid, connectionId };
	}

	async setConnectionStatus(uid: string, status: UserStatus, session: string) {
		const current = this.sessions.get(session);
		if (current?.uid !== uid) return false;
		current.status = status;
		return this.sync(uid);
	}

	async setStatus(uid: string, status: UserStatus, statusText?: string, statusExpiresAt?: Date) {
		const result = await Users.updateOne({ _id: uid }, { $set: {
			statusDefault: status,
			...(statusText !== undefined && { statusText: statusText.trim().slice(0, 120) }),
			...(statusExpiresAt && { statusExpiresAt }),
		} });
		await this.sync(uid);
		return result.matchedCount === 1;
	}

	async setActiveState(uid: string, newState: ActiveState) {
		const result = await Users.updateOne({ _id: uid }, { $set: newState });
		await this.sync(uid);
		return result.matchedCount === 1;
	}

	async endActiveState(uid: string, statusId?: string) {
		const filter = statusId ? { _id: uid, statusId } : { _id: uid };
		return (await Users.updateOne(filter, { $unset: { statusId: 1, statusSource: 1, statusExpiresAt: 1 } })).matchedCount === 1;
	}

	async clearActiveState(uid: string) {
		return this.endActiveState(uid);
	}

	toggleBroadcast(enabled: boolean) {
		this.publishStatus = enabled;
	}

	getConnectionCount() {
		return { current: this.sessions.size, max: this.peak };
	}

	getPeakConnections(reset = false) {
		const count = this.peak;
		if (reset) this.resetPeakConnections();
		return count;
	}

	resetPeakConnections() {
		this.peak = this.sessions.size;
	}
}
