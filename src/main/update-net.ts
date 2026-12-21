import * as dns from 'dns';
import * as fs from 'fs';
import * as http from 'http';
import * as https from 'https';
import * as net from 'net';
import * as tls from 'tls';

/**
 * Networking for the self-updater, written for the connections its users
 * actually have: links that stall or drop mid-transfer, mirrors that answer
 * 200 with an HTML page instead of the file, and local HTTP proxies (Clash
 * and friends).
 *
 * Security defaults:
 * - HTTPS only (plain HTTP rejected unless opted into for local tests).
 * - Loopback, private, link-local and cloud-metadata addresses are rejected
 *   both as URL hosts and after DNS resolution (blocks DNS rebinding).
 * - Redirect targets are checked against a caller-supplied host allowlist.
 *
 * Kept free of Electron imports so it can be tested under plain node.
 */

export interface NetOptions {
    /** HTTP proxy, e.g. http://127.0.0.1:7890. HTTPS targets are tunnelled with CONNECT. */
    proxy?: string;
    /** Give up when nothing arrives for this long — while connecting, waiting for headers, or mid-body. */
    idleTimeoutMs?: number;
    headers?: Record<string, string>;
    /**
     * Redirect-target host policy: returns true iff a redirect hop to
     * `hostname` is permitted for a transfer that started at `initialUrl`.
     */
    allowedHosts?: (hostname: string, initialUrl: string) => boolean;
    /** Test-only escape hatch for local HTTP servers; never set in production. */
    allowInsecureHttpForTest?: boolean;
    /** Test-only escape hatch for 127.0.0.1 test servers; never set in production. */
    allowLoopbackForTest?: boolean;
}

const DEFAULT_IDLE_TIMEOUT_MS = 30000;
const MAX_REDIRECTS = 5;

function parseIpv4(ip: string): [number, number, number, number] | null {
    const parts = ip.split('.');
    if (parts.length !== 4) return null;
    const nums: number[] = [];
    for (const part of parts) {
        if (!/^\d{1,3}$/.test(part)) return null;
        const n = Number(part);
        if (n < 0 || n > 255) return null;
        nums.push(n);
    }
    return nums as [number, number, number, number];
}

function isPrivateIpv4(octets: [number, number, number, number]): boolean {
    const [a, b, c] = octets;
    if (a === 0) return true; // 0.0.0.0/8 unspecified
    if (a === 10) return true; // 10.0.0.0/8 RFC 1918
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 RFC 1918
    if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24, TEST-NET-1
    if (a === 192 && b === 168) return true; // 192.168.0.0/16 RFC 1918
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
    if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
    if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
    if (a >= 224) return true; // multicast & reserved
    return false;
}

function expandIpv6(raw: string): number[] | null {
    const ip = raw.toLowerCase().replace(/%.*$/, '');
    // Handle trailing embedded IPv4, e.g. ::ffff:127.0.0.1
    let work = ip;
    const lastColon = ip.lastIndexOf(':');
    if (lastColon >= 0 && ip.slice(lastColon + 1).includes('.')) {
        const v4 = parseIpv4(ip.slice(lastColon + 1));
        if (!v4) return null;
        const hi = ((v4[0] << 8) | v4[1]).toString(16);
        const lo = ((v4[2] << 8) | v4[3]).toString(16);
        work = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
    }

    const halves = work.split('::');
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
    const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
    if (missing < 0 || (halves.length === 1 && left.length !== 8)) return null;

    const groups = [...left, ...Array(missing).fill('0'), ...right];
    if (groups.length !== 8) return null;
    const out: number[] = [];
    for (const g of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
        out.push(parseInt(g, 16));
    }
    return out;
}

/** True for loopback, private, link-local, unspecified, or multicast IPs. */
export function isPrivateIp(ip: string): boolean {
    const clean = ip.replace(/^\[|\]$/g, '');
    const kind = net.isIP(clean);
    if (kind === 4) {
        const octets = parseIpv4(clean);
        return octets ? isPrivateIpv4(octets) : true;
    }
    if (kind === 6) {
        const g = expandIpv6(clean);
        if (!g) return true;
        // :: (unspecified) and ::1 (loopback)
        if (g.slice(0, 7).every(x => x === 0) && (g[7] === 0 || g[7] === 1)) return true;
        // ::ffff:0:0/96 IPv4-mapped IPv6
        if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) {
            return isPrivateIpv4([(g[6] >> 8) & 0xff, g[6] & 0xff, (g[7] >> 8) & 0xff, g[7] & 0xff]);
        }
        // fc00::/7 unique local, fe80::/9 link-local + deprecated site-local, ff00::/8 multicast
        if ((g[0] & 0xfe00) === 0xfc00) return true;
        if ((g[0] & 0xff80) === 0xfe80) return true;
        if ((g[0] & 0xff00) === 0xff00) return true;
        return false;
    }
    return false;
}

/** True for loopback/local hostnames or non-public IP literals. */
export function isPrivateOrLocalHost(hostname: string): boolean {
    const clean = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
    if (!clean) return true;
    if (net.isIP(clean)) return isPrivateIp(clean);
    if (clean === 'localhost' || clean.endsWith('.localhost') || clean.endsWith('.local')
        || clean.endsWith('.internal') || clean.endsWith('.home.arpa')) {
        return true;
    }
    return false;
}

function parseProxy(proxy?: string): URL | null {
    if (!proxy) return null;
    try {
        const url = new URL(proxy);
        return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
    } catch {
        return null;
    }
}

function proxyAuthHeader(proxy: URL): Record<string, string> {
    if (!proxy.username) return {};
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
    return { 'Proxy-Authorization': `Basic ${Buffer.from(credentials).toString('base64')}` };
}

/** DNS lookup wrapper that rejects private/loopback answers (anti-rebinding). */
function safeDnsLookup(
    hostname: string,
    options: dns.LookupAllOptions | dns.LookupOneOptions,
    callback: (...args: any[]) => void,
): void {
    dns.lookup(hostname, options as any, (err: NodeJS.ErrnoException | null, address: any, family?: number) => {
        if (err) {
            callback(err);
            return;
        }
        if (Array.isArray(address)) {
            if (address.some(entry => isPrivateIp(entry.address))) {
                callback(new Error(`拒绝解析到本地或内网地址（${hostname}）`));
                return;
            }
            callback(null, address);
            return;
        }
        if (typeof address === 'string' && isPrivateIp(address)) {
            callback(new Error(`拒绝解析到本地或内网地址（${hostname}）`));
            return;
        }
        callback(null, address, family);
    });
}

function validateUrl(url: URL, opts: NetOptions, initialUrl: string, from?: URL): void {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        throw new Error(`重定向到了不支持的协议（${url.protocol}）`);
    }
    if (from && from.protocol === 'https:' && url.protocol !== 'https:') {
        throw new Error('拒绝从 HTTPS 重定向到 HTTP');
    }
    if (url.protocol !== 'https:' && !opts.allowInsecureHttpForTest) {
        throw new Error('拒绝非 HTTPS 请求');
    }
    if (!opts.allowLoopbackForTest && isPrivateOrLocalHost(url.hostname)) {
        throw new Error(`拒绝访问本地或内网地址（${url.hostname}）`);
    }
    if (from && opts.allowedHosts && !opts.allowedHosts(url.hostname.toLowerCase(), initialUrl)) {
        throw new Error(`拒绝重定向到未授权的主机（${url.hostname}）`);
    }
}

/** Open a raw TCP tunnel to host:port through an HTTP proxy. */
function connectTunnel(proxy: URL, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
        const lib = proxy.protocol === 'https:' ? https : http;
        const req = lib.request({
            host: proxy.hostname,
            port: proxy.port || (proxy.protocol === 'https:' ? 443 : 80),
            method: 'CONNECT',
            path: `${host}:${port}`,
            headers: { Host: `${host}:${port}`, ...proxyAuthHeader(proxy) },
            timeout: timeoutMs,
        });
        req.once('connect', (res, socket) => {
            if (res.statusCode === 200) {
                resolve(socket);
            } else {
                socket.destroy();
                reject(new Error(`代理拒绝连接（HTTP ${res.statusCode}）`));
            }
        });
        req.once('timeout', () => req.destroy(new Error('连接代理超时')));
        req.on('error', reject);
        req.end();
    });
}

/** Issue one request (no redirect handling) and resolve with the response head. */
async function requestOnce(url: URL, method: string, opts: NetOptions): Promise<http.IncomingMessage> {
    const idle = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const isHttps = url.protocol === 'https:';
    const port = Number(url.port) || (isHttps ? 443 : 80);
    const proxy = parseProxy(opts.proxy);
    const headers: Record<string, string> = { ...opts.headers };
    const hostname = url.hostname.replace(/^\[|\]$/g, '');

    let options: https.RequestOptions;
    let lib: typeof http | typeof https = isHttps ? https : http;
    let tunnel: net.Socket | null = null;
    if (proxy && isHttps) {
        const socket = tunnel = await connectTunnel(proxy, hostname, port, idle);
        options = {
            host: hostname,
            port,
            path: url.pathname + url.search,
            // SNI must be a hostname; an IP literal is rejected outright.
            createConnection: () => tls.connect({ socket, servername: net.isIP(hostname) ? undefined : hostname }),
        };
    } else if (proxy) {
        // Plain-HTTP target: the proxy takes the absolute URL as the path.
        lib = proxy.protocol === 'https:' ? https : http;
        options = {
            host: proxy.hostname,
            port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
            path: url.href,
        };
        Object.assign(headers, { Host: url.host }, proxyAuthHeader(proxy));
    } else {
        options = {
            host: hostname,
            port,
            path: url.pathname + url.search,
            ...(opts.allowLoopbackForTest ? {} : { lookup: safeDnsLookup as any }),
        };
    }

    return new Promise((resolve, reject) => {
        const req = lib.request({ ...options, method, headers, timeout: idle }, resolve);
        req.once('timeout', () => req.destroy(new Error('网络无响应，连接已超时')));
        req.on('error', (err) => {
            tunnel?.destroy();
            reject(err);
        });
        req.end();
    });
}

/** Request a URL, following validated redirects. The response body is left unread. */
export async function openUrl(
    url: string,
    opts: NetOptions & { method?: string } = {},
): Promise<{ res: http.IncomingMessage; url: string }> {
    let current = new URL(url);
    const initialUrl = current.href;
    validateUrl(current, opts, initialUrl);

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const res = await requestOnce(current, opts.method || 'GET', opts);
        const code = res.statusCode || 0;
        if (code >= 300 && code < 400 && res.headers.location) {
            res.resume();
            const next = new URL(res.headers.location, current);
            validateUrl(next, opts, initialUrl, current);
            current = next;
            continue;
        }
        return { res, url: current.href };
    }
    throw new Error('重定向次数过多');
}

/** GET a small text resource (signed manifest, remote-config.json). */
export async function getText(
    url: string,
    opts: NetOptions & { maxBytes?: number } = {},
): Promise<{ statusCode: number; body: string }> {
    const maxBytes = opts.maxBytes ?? 4 * 1024 * 1024;
    const { res } = await openUrl(url, opts);
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxBytes) {
                res.destroy(new Error('响应过大'));
                return;
            }
            chunks.push(chunk);
        });
        res.once('end', () => resolve({ statusCode: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8') }));
        res.on('error', reject);
    });
}

function isHtml(res: http.IncomingMessage): boolean {
    return /text\/html/i.test(String(res.headers['content-type'] || ''));
}

/** "bytes 100-199/1000" → { start: 100, total: 1000 }; total is null for "*". */
export function parseContentRange(value: unknown): { start: number; total: number | null } | null {
    const match = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(String(value || '').trim());
    if (!match) return null;
    return { start: Number(match[1]), total: match[3] === '*' ? null : Number(match[3]) };
}

export interface ProbeResult {
    url: string;
    timeMs: number;
    /** Honours Range, so an interrupted download can continue from it. */
    resumable: boolean;
}

const PROBE_BYTES = 16 * 1024;

/**
 * Check that a source really serves the expected file, by fetching its first
 * 16 KiB — a HEAD request can't tell a proxy's HTML error page from the
 * installer, since both come back 200.
 */
export async function probeSource(
    url: string,
    expect: { size: number; magic?: Buffer },
    opts: NetOptions = {},
): Promise<ProbeResult | null> {
    const start = Date.now();
    try {
        const { res } = await openUrl(url, {
            ...opts,
            headers: { ...opts.headers, Range: `bytes=0-${PROBE_BYTES - 1}` },
        });
        const code = res.statusCode || 0;
        let resumable: boolean;
        if (code === 206) {
            const range = parseContentRange(res.headers['content-range']);
            if (!range || range.start !== 0 || (expect.size > 0 && range.total !== expect.size)) {
                res.destroy();
                return null;
            }
            resumable = true;
        } else if (code === 200) {
            const length = Number(res.headers['content-length'] || 0);
            if (expect.size > 0 && length !== expect.size) {
                res.destroy();
                return null;
            }
            resumable = false;
        } else {
            res.resume();
            return null;
        }
        if (isHtml(res)) {
            res.destroy();
            return null;
        }

        const head = await new Promise<Buffer>((resolve, reject) => {
            const chunks: Buffer[] = [];
            let size = 0;
            res.on('data', (chunk: Buffer) => {
                chunks.push(chunk);
                size += chunk.length;
                if (size >= PROBE_BYTES) {
                    res.destroy();
                    resolve(Buffer.concat(chunks));
                }
            });
            res.once('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
        });
        if (expect.magic && !head.subarray(0, expect.magic.length).equals(expect.magic)) {
            return null;
        }
        return { url, timeMs: Date.now() - start, resumable };
    } catch {
        return null;
    }
}

/** Resumable sources first, each group fastest first. */
export function rankProbes(results: Array<ProbeResult | null>): string[] {
    return results
        .filter((r): r is ProbeResult => r !== null)
        .sort((a, b) => Number(b.resumable) - Number(a.resumable) || a.timeMs - b.timeMs)
        .map(r => r.url);
}

export interface DownloadOptions extends NetOptions {
    /** Exact size of the file; 0 when unknown. */
    expectedSize: number;
    onProgress?: (received: number, total: number) => void;
    /** Consecutive attempts per source that may each resume where the last stopped. */
    maxAttemptsPerSource?: number;
    /** Called after a failed attempt, before resuming from `offset`. */
    onRetry?: (offset: number, error: unknown) => void;
}

function fileSize(filePath: string): number {
    try {
        return fs.statSync(filePath).size;
    } catch {
        return 0;
    }
}

async function fetchInto(source: string, destPath: string, offset: number, opts: DownloadOptions): Promise<number> {
    const headers = { ...opts.headers };
    if (offset > 0) headers['Range'] = `bytes=${offset}-`;
    const { res } = await openUrl(source, { ...opts, headers });
    const code = res.statusCode || 0;
    const total = opts.expectedSize;

    let flags: 'a' | 'w';
    let base: number;
    if (code === 206 && offset > 0) {
        const range = parseContentRange(res.headers['content-range']);
        if (!range || range.start !== offset || (total > 0 && range.total !== null && range.total !== total)) {
            res.destroy();
            throw new Error('续传位置或文件大小与预期不符');
        }
        flags = 'a';
        base = offset;
    } else if (code === 200) {
        const length = Number(res.headers['content-length'] || 0);
        if (isHtml(res) || (total > 0 && length > 0 && length !== total)) {
            res.destroy();
            throw new Error('下载源返回的不是安装包');
        }
        flags = 'w';
        base = 0;
    } else {
        res.resume();
        throw new Error(`HTTP ${code}`);
    }

    return new Promise<number>((resolve, reject) => {
        const file = fs.createWriteStream(destPath, { flags });
        let received = 0;
        let failure: Error | null = null;
        const fail = (err: Error, keepWritten = true) => {
            if (failure) return;
            failure = err;
            res.unpipe(file);
            res.destroy();
            if (keepWritten) file.end();
            else file.destroy();
        };

        res.on('data', (chunk: Buffer) => {
            received += chunk.length;
            if (total > 0 && base + received > total) {
                fail(new Error('下载内容超出预期大小'), false);
                return;
            }
            opts.onProgress?.(base + received, total);
        });
        res.on('error', err => fail(err));
        res.on('aborted', () => fail(new Error('连接中断')));
        file.on('error', err => fail(err, false));
        res.pipe(file);

        file.once('close', () => {
            if (!failure && total > 0 && base + received < total) {
                failure = new Error('连接中断');
            }
            if (failure) {
                if (/超出预期大小/.test(failure.message)) fs.rmSync(destPath, { force: true });
                reject(Object.assign(failure, { received }));
            } else {
                resolve(received);
            }
        });
    });
}

const MIN_PROGRESS_BYTES = 64 * 1024;

export async function downloadResumable(sources: string[], destPath: string, opts: DownloadOptions): Promise<void> {
    const maxAttempts = opts.maxAttemptsPerSource ?? 20;
    const total = opts.expectedSize;
    let lastError: unknown = new Error('没有可用的下载源');

    for (const source of sources) {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
            let offset = fileSize(destPath);
            if (total > 0 && offset > total) {
                fs.rmSync(destPath, { force: true });
                offset = 0;
            }
            if (total > 0 && offset === total) return;

            try {
                await fetchInto(source, destPath, offset, opts);
                if (total === 0 || fileSize(destPath) === total) return;
            } catch (err: any) {
                lastError = err;
                opts.onRetry?.(fileSize(destPath), err);
                if (!(err?.received >= MIN_PROGRESS_BYTES)) break;
            }
        }
    }
    throw lastError;
}
