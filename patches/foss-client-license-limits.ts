import type { LicenseBehavior, LicenseLimitKind } from '@rocket.chat/core-typings';

type LicenseLimitsByBehavior = Record<LicenseBehavior, LicenseLimitKind[]>;

// The community application has no paid license or subscription limits to display.
export const useLicenseLimitsByBehavior = (): LicenseLimitsByBehavior | null => null;
