import { createHash } from 'node:crypto';

import type { ILicenseTag, ILicenseV3 } from '@rocket.chat/core-typings';
import type { MiddlewareHandler } from 'hono';

const getWorkspaceUrl = () => process.env.ROOT_URL ?? '';
const noPremiumFeature = (_name?: string) => false;
const noLicenseEvent = (..._args: unknown[]) => undefined;

// This implementation supplies the public server's no-license branch. It has
// no activation path and never grants a premium module to an API or provider.
export const License = {
	getWorkspaceUrl,
	getHashedWorkspaceUrl: () => createHash('sha256').update(getWorkspaceUrl()).digest('hex'),
	getLicense: (): ILicenseV3 | undefined => undefined,
	getModules: (): string[] => [],
	getTags: (): ILicenseTag[] => [],
	hasModule: noPremiumFeature,
	hasValidLicense: noPremiumFeature,
	hasOfflineLicense: noPremiumFeature,
	onLicense: noLicenseEvent,
	onValidFeature: noLicenseEvent,
	onValidateLicense: noLicenseEvent,
	onInvalidateLicense: noLicenseEvent,
	onLimitReached: noLicenseEvent,
	shouldPreventAction: async (_kind: string, _count?: number) => false,
};

export class DuplicatedLicenseError extends Error {}

export async function applyLicense(_license: unknown, _suppressNotifications?: boolean): Promise<never> {
	throw new Error('Premium licenses are unavailable in this open-source build.');
}

export const AirGappedRestriction = {
	computeRestriction: (_token: unknown) => undefined,
};

export function license(options: { license?: readonly string[] }): MiddlewareHandler {
	return async (context, next) => {
		if (!options.license?.length) return next();
		return context.json({ success: false, error: 'This feature is unavailable in this build.', errorType: 'error-action-not-allowed' }, 403);
	};
}
