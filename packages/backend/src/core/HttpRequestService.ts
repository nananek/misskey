/*
 * SPDX-FileCopyrightText: syuilo and misskey-project
 * SPDX-License-Identifier: AGPL-3.0-only
 */

import * as dns from 'node:dns';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as stream from 'node:stream';
import ipaddr from 'ipaddr.js';
import CacheableLookup from 'cacheable-lookup';
import fetch from 'node-fetch';
import { HttpProxyAgent, HttpsProxyAgent } from 'hpagent';
import { Inject, Injectable } from '@nestjs/common';
import { DI } from '@/di-symbols.js';
import type { Config } from '@/config.js';
import { proxyForHpagent } from '@/misc/hpagent-proxy.js';
import { StatusError } from '@/misc/status-error.js';
import { bindThis } from '@/decorators.js';
import { validateContentTypeSetAsActivityPub } from '@/core/activitypub/misc/validator.js';
import { assertActivityMatchesUrl, FetchAllowSoftFailMask } from '@/core/activitypub/misc/check-against-url.js';
import type { IObject } from '@/core/activitypub/type.js';
import type { BodyInit, Response } from 'node-fetch';
import type { URL } from 'node:url';

export type HttpRequestSendOptions = {
	throwErrorWhenResponseNotOk: boolean;
	validators?: ((res: Response) => void)[];
};

export function discardResponseBody(res: Response): void {
	// node-fetch already listens for body errors. Destroying the body tears down its pipeline.
	if (res.body instanceof stream.Readable) res.body.destroy();
}

function normalizeHostname(hostname: string): string {
	let host = hostname.trim();
	if (host.startsWith('[') && host.endsWith(']')) {
		host = host.slice(1, -1);
	} else {
		const colon = host.indexOf(':');
		if (colon !== -1 && host.indexOf(':', colon + 1) === -1 && /^\d+$/.test(host.slice(colon + 1))) {
			host = host.slice(0, colon);
		}
	}
	return host;
}

function getRequestHostname(options: http.AgentOptions | http.ClientRequestArgs): string | null {
	const hostname = (options as { hostname?: unknown; host?: unknown }).hostname ?? options.host;
	if (typeof hostname !== 'string' || hostname.length === 0) return null;
	return normalizeHostname(hostname);
}

class DestinationGuard {
	constructor(private config: Config) {
	}

	public isBlockedIp(ip: string): boolean {
		if (!ipaddr.isValid(ip)) return true;
		const parsedIp = ipaddr.process(ip);

		for (const net of this.config.allowedPrivateNetworks ?? []) {
			const cidr = ipaddr.parseCIDR(net);
			if (cidr[0].kind() === parsedIp.kind() && parsedIp.match(cidr)) {
				return false;
			}
		}

		return parsedIp.range() !== 'unicast';
	}

	public async assertAllowedHost(rawHost: string): Promise<void> {
		const host = normalizeHostname(rawHost);
		if (host.length === 0) {
			throw new Error('Blocked address: empty host');
		}

		if (net.isIP(host) !== 0) {
			if (this.isBlockedIp(host)) {
				throw new Error(`Blocked address: ${host}`);
			}
			return;
		}

		const addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
		if (addresses.length === 0) {
			throw new Error(`Blocked address: ${host}`);
		}
		for (const { address } of addresses) {
			if (this.isBlockedIp(address)) {
				throw new Error(`Blocked address: ${address}`);
			}
		}
	}

	public async assertAllowedRequest(options: http.AgentOptions | http.ClientRequestArgs): Promise<void> {
		const hostname = getRequestHostname(options);
		if (hostname == null) {
			throw new Error('Blocked address: unknown host');
		}
		await this.assertAllowedHost(hostname);
	}
}

function createGuardedLookup(baseLookup: net.LookupFunction, guard: DestinationGuard): net.LookupFunction {
	const guarded = (hostname: string, options: any, callback?: any) => {
		let opts = options;
		let cb = callback;
		if (typeof options === 'function') {
			cb = options;
			opts = {};
		}

		baseLookup(hostname, opts, (err: NodeJS.ErrnoException | null, address: any, family?: number) => {
			if (err) {
				cb(err);
				return;
			}

			if (Array.isArray(address)) {
				const blocked = address.find((entry: any) => typeof entry?.address === 'string' && guard.isBlockedIp(entry.address));
				if (blocked != null) {
					cb(new Error(`Blocked address: ${blocked.address}`));
					return;
				}
				cb(null, address);
				return;
			}

			if (typeof address === 'string' && guard.isBlockedIp(address)) {
				cb(new Error(`Blocked address: ${address}`));
				return;
			}

			cb(null, address, family);
		});
	};
	return guarded as net.LookupFunction;
}

const baseAddRequest = (http.Agent.prototype as unknown as {
	addRequest(this: http.Agent, req: http.ClientRequest, options: http.AgentOptions): void;
}).addRequest;

function rejectRequest(req: http.ClientRequest, err: Error): void {
	if (req.destroyed) return;
	req.destroy();
	req.emit('error', err);
}

class HttpRequestServiceAgent extends http.Agent {
	constructor(
		private destinationGuard: DestinationGuard,
		options?: http.AgentOptions,
	) {
		super(options);
	}

	@bindThis
	public addRequest(req: http.ClientRequest, options: http.AgentOptions): void {
		this.destinationGuard.assertAllowedRequest(options).then(() => {
			if (!req.destroyed) baseAddRequest.call(this, req, options);
		}, (err: Error) => {
			rejectRequest(req, err);
		});
	}

	@bindThis
	public createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: stream.Duplex) => void): stream.Duplex {
		const socket = super.createConnection(options, callback);

		if (socket == null) {
			throw new Error('Failed to create socket');
		}

		socket.on('connect', () => {
			if (socket instanceof net.Socket) {
				const address = socket.remoteAddress;
				if (address && this.destinationGuard.isBlockedIp(address)) {
					socket.destroy(new Error(`Blocked address: ${address}`));
				}
			}
		});

		return socket;
	}
}

class HttpsRequestServiceAgent extends https.Agent {
	constructor(
		private destinationGuard: DestinationGuard,
		options?: https.AgentOptions,
	) {
		super(options);
	}

	@bindThis
	public addRequest(req: http.ClientRequest, options: http.AgentOptions): void {
		this.destinationGuard.assertAllowedRequest(options).then(() => {
			if (!req.destroyed) baseAddRequest.call(this, req, options);
		}, (err: Error) => {
			rejectRequest(req, err);
		});
	}

	@bindThis
	public createConnection(options: http.ClientRequestArgs, callback?: (err: Error | null, stream: stream.Duplex) => void): stream.Duplex {
		const socket = super.createConnection(options, callback);

		if (socket == null) {
			throw new Error('Failed to create socket');
		}

		socket.on('connect', () => {
			if (socket instanceof net.Socket) {
				const address = socket.remoteAddress;
				if (address && this.destinationGuard.isBlockedIp(address)) {
					socket.destroy(new Error(`Blocked address: ${address}`));
				}
			}
		});

		return socket;
	}
}

class GuardedHttpProxyAgent extends HttpProxyAgent {
	constructor(
		private destinationGuard: DestinationGuard,
		options: ConstructorParameters<typeof HttpProxyAgent>[0],
	) {
		super(options);
	}

	@bindThis
	public addRequest(req: http.ClientRequest, options: http.AgentOptions): void {
		this.destinationGuard.assertAllowedRequest(options).then(() => {
			if (!req.destroyed) baseAddRequest.call(this, req, options);
		}, (err: Error) => {
			rejectRequest(req, err);
		});
	}
}

class GuardedHttpsProxyAgent extends HttpsProxyAgent {
	constructor(
		private destinationGuard: DestinationGuard,
		options: ConstructorParameters<typeof HttpsProxyAgent>[0],
	) {
		super(options);
	}

	@bindThis
	public addRequest(req: http.ClientRequest, options: http.AgentOptions): void {
		this.destinationGuard.assertAllowedRequest(options).then(() => {
			if (!req.destroyed) baseAddRequest.call(this, req, options);
		}, (err: Error) => {
			rejectRequest(req, err);
		});
	}
}

@Injectable()
export class HttpRequestService {
	/**
	 * Get http non-proxy agent (without local address filtering)
	 */
	private readonly httpNative: http.Agent;

	/**
	 * Get https non-proxy agent (without local address filtering)
	 */
	private readonly httpsNative: https.Agent;

	/**
	 * Get http non-proxy agent
	 */
	private readonly http: http.Agent;

	/**
	 * Get https non-proxy agent
	 */
	private readonly https: https.Agent;

	/**
	 * Get http proxy or non-proxy agent
	 */
	public readonly httpAgent: http.Agent;

	/**
	 * Get https proxy or non-proxy agent
	 */
	public readonly httpsAgent: https.Agent;

	constructor(
		@Inject(DI.config)
		private config: Config,
	) {
		const cache = new CacheableLookup({
			maxTtl: 3600,	// 1hours
			errorTtl: 30,	// 30secs
			lookup: false,	// nativeのdns.lookupにfallbackしない
		});

		const destinationGuard = new DestinationGuard(config);
		const baseLookup = cache.lookup.bind(cache) as unknown as net.LookupFunction;

		const agentOption = {
			keepAlive: true,
			keepAliveMsecs: 30 * 1000,
			lookup: createGuardedLookup(baseLookup, destinationGuard),
			localAddress: config.outgoingAddress,
		};

		this.httpNative = new http.Agent(agentOption);

		this.httpsNative = new https.Agent(agentOption);

		this.http = new HttpRequestServiceAgent(destinationGuard, agentOption);

		this.https = new HttpsRequestServiceAgent(destinationGuard, agentOption);

		const maxSockets = Math.max(256, config.deliverJobConcurrency ?? 128);
		// hpagent's types omit the URL-like object it accepts at runtime.
		const proxy = config.proxy ? proxyForHpagent(config.proxy) as string : undefined;

		this.httpAgent = proxy
			? new GuardedHttpProxyAgent(destinationGuard, {
				keepAlive: true,
				keepAliveMsecs: 30 * 1000,
				maxSockets,
				maxFreeSockets: 256,
				scheduling: 'lifo',
				proxy,
				localAddress: config.outgoingAddress,
			})
			: this.http;

		this.httpsAgent = proxy
			? new GuardedHttpsProxyAgent(destinationGuard, {
				keepAlive: true,
				keepAliveMsecs: 30 * 1000,
				maxSockets,
				maxFreeSockets: 256,
				scheduling: 'lifo',
				proxy,
				localAddress: config.outgoingAddress,
			})
			: this.https;
	}

	/**
	 * Get agent by URL
	 * @param url URL
	 * @param bypassProxy Always bypass proxy
	 * @param isLocalAddressAllowed
	 */
	@bindThis
	public getAgentByUrl(url: URL, bypassProxy = false, isLocalAddressAllowed = false): http.Agent | https.Agent {
		if (bypassProxy || (this.config.proxyBypassHosts ?? []).includes(url.hostname)) {
			if (isLocalAddressAllowed) {
				return url.protocol === 'http:' ? this.httpNative : this.httpsNative;
			}
			return url.protocol === 'http:' ? this.http : this.https;
		} else {
			if (isLocalAddressAllowed && (!this.config.proxy)) {
				return url.protocol === 'http:' ? this.httpNative : this.httpsNative;
			}
			return url.protocol === 'http:' ? this.httpAgent : this.httpsAgent;
		}
	}

	/**
	 * Get agent for http by URL
	 * @param url URL
	 * @param isLocalAddressAllowed
	 */
	@bindThis
	public getAgentForHttp(url: URL, isLocalAddressAllowed = false): http.Agent {
		if ((this.config.proxyBypassHosts ?? []).includes(url.hostname)) {
			return isLocalAddressAllowed
				? this.httpNative
				: this.http;
		} else {
			return this.httpAgent;
		}
	}

	/**
	 * Get agent for https by URL
	 * @param url URL
	 * @param isLocalAddressAllowed
	 */
	@bindThis
	public getAgentForHttps(url: URL, isLocalAddressAllowed = false): https.Agent {
		if ((this.config.proxyBypassHosts ?? []).includes(url.hostname)) {
			return isLocalAddressAllowed
				? this.httpsNative
				: this.https;
		} else {
			return this.httpsAgent;
		}
	}

	@bindThis
	public async getActivityJson(url: string, isLocalAddressAllowed = false, allowSoftfail: FetchAllowSoftFailMask = FetchAllowSoftFailMask.Strict): Promise<IObject> {
		const res = await this.send(url, {
			method: 'GET',
			headers: {
				Accept: 'application/activity+json, application/ld+json; profile="https://www.w3.org/ns/activitystreams"',
			},
			timeout: 5000,
			size: 1024 * 256,
			isLocalAddressAllowed: isLocalAddressAllowed,
		}, {
			throwErrorWhenResponseNotOk: true,
			validators: [validateContentTypeSetAsActivityPub],
		});

		const finalUrl = res.url; // redirects may have been involved
		const activity = await res.json() as IObject;

		assertActivityMatchesUrl(url, activity, finalUrl, allowSoftfail);

		return activity;
	}

	@bindThis
	public async getJson<T = unknown>(url: string, accept = 'application/json, */*', headers?: Record<string, string>, isLocalAddressAllowed = false): Promise<T> {
		const res = await this.send(url, {
			method: 'GET',
			headers: Object.assign({
				Accept: accept,
			}, headers ?? {}),
			timeout: 5000,
			size: 1024 * 256,
			isLocalAddressAllowed: isLocalAddressAllowed,
		});

		return await res.json() as T;
	}

	@bindThis
	public async getHtml(url: string, accept = 'text/html, */*', headers?: Record<string, string>, isLocalAddressAllowed = false): Promise<string> {
		const res = await this.send(url, {
			method: 'GET',
			headers: Object.assign({
				Accept: accept,
			}, headers ?? {}),
			timeout: 5000,
			isLocalAddressAllowed: isLocalAddressAllowed,
		});

		return await res.text();
	}

	@bindThis
	public async send(
		url: string,
		args: {
			method?: string,
			body?: BodyInit,
			headers?: Record<string, string>,
			timeout?: number,
			size?: number,
			isLocalAddressAllowed?: boolean,
		} = {},
		extra: HttpRequestSendOptions = {
			throwErrorWhenResponseNotOk: true,
			validators: [],
		},
	): Promise<Response> {
		const timeout = args.timeout ?? 5000;

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeout);
		let res: Response | undefined;
		try {
			const isLocalAddressAllowed = args.isLocalAddressAllowed ?? false;

			res = await fetch(url, {
				method: args.method ?? 'GET',
				headers: {
					'User-Agent': this.config.userAgent,
					...(args.headers ?? {}),
				},
				body: args.body,
				size: args.size ?? 10 * 1024 * 1024,
				agent: (url) => this.getAgentByUrl(url, false, isLocalAddressAllowed),
				signal: controller.signal,
			});

			if (!res.ok && extra.throwErrorWhenResponseNotOk) {
				throw new StatusError(`${res.status} ${res.statusText}`, res.status, res.statusText);
			}

			if (res.ok) {
				for (const validator of (extra.validators ?? [])) {
					validator(res);
				}
			}

			// Keep the deadline active while the caller reads the body.
			const body = res.body;
			if (body instanceof stream.Readable && !body.closed) {
				body.once('close', () => clearTimeout(timer));
			} else {
				clearTimeout(timer);
			}

			return res;
		} catch (error) {
			clearTimeout(timer);
			if (res) discardResponseBody(res);
			throw error;
		}
	}
}
