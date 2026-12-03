import type { IApiExample } from '@rocket.chat/apps-engine/definition/api/IApiExample';

const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export const Utilities = {
	getI18nKeyForApp<TKey extends string, TAppId extends string>(key: TKey, appId: TAppId) {
		return `app-${appId}.${key}` as const;
	},
	curl({ method, url, params, query, headers, content, auth }: IApiExample & { method: string; url: string; auth?: string }) {
		const address = new URL(url);
		for (const [key, value] of Object.entries(params ?? {})) {
			address.pathname = address.pathname.replace(`:${key}`, () => encodeURIComponent(value));
		}
		for (const [key, value] of Object.entries(query ?? {})) address.searchParams.set(key, value);
		const argumentsList = ['--request', method, address.href];
		for (const [key, value] of Object.entries(headers ?? {})) argumentsList.push('--header', `${key}: ${value}`);
		if (auth) argumentsList.push('--header', `Authorization: ${auth}`);
		const body = JSON.stringify(content);
		if (body !== undefined) argumentsList.push('--data-raw', body);
		return ['curl', ...argumentsList.map(shellQuote)].join(' ');
	},
};
