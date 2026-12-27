/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';
import { HttpRequestService } from '@/core/HttpRequestService.js';
import type { Config } from '@/config.js';
import type { AddressInfo } from 'node:net';
import type { RequestListener, Server } from 'node:http';

function makeConfig(overrides: Partial<Config> = {}): Config {
	return {
		url: 'https://misskey.test',
		userAgent: 'Misskey test',
		allowedPrivateNetworks: undefined,
		proxyBypassHosts: [],
		outgoingAddress: undefined,
		deliverJobConcurrency: undefined,
		...overrides,
	} as Config;
}

describe('HttpRequestService destination guard', () => {
	const servers: Server[] = [];
	const services: HttpRequestService[] = [];

	async function listen(handler: RequestListener, host = '127.0.0.1'): Promise<{ server: Server; url: string; port: number }> {
		const server = createServer(handler);
		server.listen(0, host);
		await once(server, 'listening');
		servers.push(server);
		const port = (server.address() as AddressInfo).port;
		return { server, url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${port}`, port };
	}

	function makeService(config: Config): HttpRequestService {
		const service = new HttpRequestService(config);
		services.push(service);
		return service;
	}

	afterEach(async () => {
		for (const service of services.splice(0)) {
			service.httpAgent.destroy();
			service.httpsAgent.destroy();
		}
		for (const server of servers.splice(0)) {
			const stopped = once(server, 'close');
			server.close();
			server.closeAllConnections();
			await stopped;
		}
	});

	test('NODE_ENV に依存せず loopback 宛を拒否する', async () => {
		let hits = 0;
		const { url } = await listen((_req, res) => {
			hits++;
			res.end('ok');
		});
		const service = makeService(makeConfig());

		await expect(service.send(url, { timeout: 1000 })).rejects.toThrow(/Blocked address/);
		await expect(service.send(`http://localhost:${new URL(url).port}`, { timeout: 1000 })).rejects.toThrow(/Blocked address/);
		await expect(service.send('http://169.254.169.254/latest/meta-data', { timeout: 1000 })).rejects.toThrow(/Blocked address/);
		expect(hits).toBe(0);
	});

	test('allowedPrivateNetworks に含まれる宛先は許可する', async () => {
		const { url } = await listen((_req, res) => {
			res.end('ok');
		});
		const service = makeService(makeConfig({ allowedPrivateNetworks: ['127.0.0.1/32'] }));

		const res = await service.send(url, { timeout: 1000 });
		expect(await res.text()).toBe('ok');
	});

	test('proxy 経由でもプライベート宛を拒否しプロキシへ送らない', async () => {
		let proxyHits = 0;
		const proxy = await listen((_req, res) => {
			proxyHits++;
			res.end('proxied');
		});
		let targetHits = 0;
		const target = await listen((_req, res) => {
			targetHits++;
			res.end('ok');
		});
		const service = makeService(makeConfig({ proxy: proxy.url }));

		await expect(service.send(target.url, { timeout: 1000 })).rejects.toThrow(/Blocked address/);
		await expect(service.send(`http://localhost:${target.port}`, { timeout: 1000 })).rejects.toThrow(/Blocked address/);
		expect(proxyHits).toBe(0);
		expect(targetHits).toBe(0);
	});

	test('リダイレクト先がプライベート宛なら拒否する', async () => {
		let redirectHits = 0;
		let targetHits = 0;
		const { url, port } = await listen((req, res) => {
			if (req.url === '/redirect') {
				redirectHits++;
				res.statusCode = 302;
				res.setHeader('Location', `http://127.0.0.2:${port}/target`);
				res.end();
				return;
			}
			targetHits++;
			res.end('ok');
		}, '0.0.0.0');
		const service = makeService(makeConfig({ allowedPrivateNetworks: ['127.0.0.1/32'] }));

		await expect(service.send(`${url}/redirect`, { timeout: 1000 })).rejects.toThrow(/Blocked address/);
		expect(redirectHits).toBe(1);
		expect(targetHits).toBe(0);
	});
});
