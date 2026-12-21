import * as crypto from 'crypto';

/**
 * Ed25519 signature verification and signing helpers for update metadata and
 * remote-config.json.
 *
 * Kept free of Electron imports so both the app and the CLI signing / verify
 * scripts share the exact same canonicalization and validation rules.
 */

export const DEFAULT_KEY_ID = 'v1';

/**
 * Public keys trusted to sign release manifests and remote-config.json.
 * Keyed by `keyId` so future key rotation can ship a new key alongside the old
 * one without breaking older clients.
 */
export const TRUSTED_SIGNING_KEYS: Readonly<Record<string, string>> = Object.freeze({
    v1: [
        '-----BEGIN PUBLIC KEY-----',
        'MCowBQYDK2VwAyEAxmB09Kuff6lWBKmCB8eDV4Vfqz8ss/8Ab9JSgLpYOeI=',
        '-----END PUBLIC KEY-----',
        '',
    ].join('\n'),
});

/** Domain-separation prefixes prevent cross-type signature replay. */
const RELEASE_MANIFEST_DOMAIN = '4routerai-release-manifest-v1\n';
const REMOTE_CONFIG_DOMAIN = '4routerai-remote-config-v1\n';

const OWN_RELEASE_URL_RE = /^https:\/\/github\.com\/4Router\/4RouterAiApp\/releases\/download\/[^/?#]+\/[^/?#]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const TAG_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_FILENAME_RE = /^[^\\\/:*?"<>|\u0000-\u001f]+$/;
const MAX_RELEASE_NOTES_LEN = 256 * 1024;
const MAX_SIGNED_MIRRORS = 16;

export interface ManifestAsset {
    /** Single path component, e.g. "4RouterAi.Setup.1.2.8.exe". */
    name: string;
    /** Canonical https://github.com/4Router/4RouterAiApp/releases/download/... URL. */
    url: string;
    /** Exact size in bytes (> 0). */
    size: number;
    /** Required lower-case 64-hex SHA-256 digest. */
    sha256: string;
    platform: 'win32' | 'darwin';
    arch: 'x64' | 'arm64';
}

export interface ReleaseManifestPayload {
    schema: 1;
    /** Version without leading "v", e.g. "1.2.8". */
    version: string;
    /** Release tag name, e.g. "v1.2.8". */
    tag: string;
    /** ISO-8601 timestamp when the manifest was signed. */
    publishedAt: string;
    releaseNotes: string;
    assets: ManifestAsset[];
    /**
     * Optional vetted HTTPS mirror prefixes (e.g. "https://gh-proxy.org/").
     * When present, replaces the client's hardcoded default mirror list so
     * dead or untrusted mirrors can be rotated without shipping a new binary.
     */
    mirrors?: string[];
}

export interface SignedReleaseManifest {
    payload: ReleaseManifestPayload;
    keyId: string;
    /** Base64-encoded 64-byte Ed25519 signature. */
    signature: string;
}

export interface RemoteConfigSignature {
    keyId: string;
    /** Base64-encoded 64-byte Ed25519 signature. */
    signature: string;
}

export type SignedRemoteConfig = Record<string, unknown> & {
    revision: number;
    _sig: RemoteConfigSignature;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Deterministic JSON serialization with lexicographically sorted object keys.
 * Formatting differences never break signatures, while any semantic edit does.
 */
export function canonicalJson(value: unknown): string {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'boolean' || type === 'string') return JSON.stringify(value);
    if (type === 'number') {
        if (!Number.isFinite(value)) {
            throw new Error('Non-finite number cannot be serialized canonically');
        }
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return '[' + value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
    }
    if (isPlainObject(value)) {
        const keys = Object.keys(value).sort();
        const parts: string[] = [];
        for (const key of keys) {
            const v = value[key];
            if (v === undefined) continue;
            parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
        }
        return '{' + parts.join(',') + '}';
    }
    throw new Error(`Unsupported value type in canonicalJson: ${type}`);
}

/** True for a release asset URL under this exact GitHub repository. */
export function isOwnGithubReleaseUrl(url: unknown): url is string {
    return typeof url === 'string' && OWN_RELEASE_URL_RE.test(url);
}

/** True for a plain single-component file name safe to place inside a directory. */
export function isSafeFileName(name: unknown): name is string {
    return typeof name === 'string'
        && name.length > 0
        && name.length <= 255
        && SAFE_FILENAME_RE.test(name)
        && name !== '.'
        && name !== '..';
}

/** True for a clean HTTPS origin prefix with a public (non-IP, non-local) host. */
export function isSafeMirrorBaseUrl(url: unknown): url is string {
    if (typeof url !== 'string' || !url.endsWith('/')) return false;
    let parsed: URL;
    try {
        parsed = new URL(url);
    } catch {
        return false;
    }
    if (parsed.protocol !== 'https:') return false;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return false;
    if (parsed.pathname !== '/') return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host || !host.includes('.')) return false;
    // Reject IPv4/IPv6 literals and local-only domains.
    if (/^[\d.]+$/.test(host) || host.includes(':')) return false;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local')
        || host.endsWith('.internal') || host.endsWith('.home.arpa')) {
        return false;
    }
    return true;
}

function decodeSignature(signatureB64: unknown): Buffer | null {
    if (typeof signatureB64 !== 'string' || !signatureB64) return null;
    if (!/^[A-Za-z0-9+/]+=*$/.test(signatureB64)) return null;
    const buf = Buffer.from(signatureB64, 'base64');
    // Ed25519 signatures are always exactly 64 bytes.
    return buf.length === 64 ? buf : null;
}

function lookupPublicKey(keyId: unknown, trustedKeys: Readonly<Record<string, string>>): string | null {
    if (typeof keyId !== 'string' || !keyId) return null;
    if (!Object.prototype.hasOwnProperty.call(trustedKeys, keyId)) return null;
    const pem = trustedKeys[keyId];
    return typeof pem === 'string' && pem.includes('BEGIN PUBLIC KEY') ? pem : null;
}

function verifyDomainPayload(
    domain: string,
    payload: unknown,
    keyId: unknown,
    signatureB64: unknown,
    trustedKeys: Readonly<Record<string, string>>,
): boolean {
    const pubPem = lookupPublicKey(keyId, trustedKeys);
    const sig = decodeSignature(signatureB64);
    if (!pubPem || !sig) return false;
    try {
        const message = Buffer.from(domain + canonicalJson(payload), 'utf8');
        return crypto.verify(null, message, pubPem, sig);
    } catch {
        return false;
    }
}

function signDomainPayload(domain: string, payload: unknown, privateKeyPem: string): string {
    const message = Buffer.from(domain + canonicalJson(payload), 'utf8');
    return crypto.sign(null, message, privateKeyPem).toString('base64');
}

function validateManifestPayload(raw: unknown): ReleaseManifestPayload | null {
    if (!isPlainObject(raw)) return null;
    if (raw.schema !== 1) return null;
    if (typeof raw.version !== 'string' || !SEMVER_RE.test(raw.version)) return null;
    if (typeof raw.tag !== 'string' || !TAG_RE.test(raw.tag)) return null;
    if (typeof raw.publishedAt !== 'string' || Number.isNaN(Date.parse(raw.publishedAt))) return null;
    if (typeof raw.releaseNotes !== 'string' || raw.releaseNotes.length > MAX_RELEASE_NOTES_LEN) return null;
    if (!Array.isArray(raw.assets) || raw.assets.length === 0) return null;

    const assets: ManifestAsset[] = [];
    for (const item of raw.assets) {
        if (!isPlainObject(item)) return null;
        if (!isSafeFileName(item.name)) return null;
        if (!isOwnGithubReleaseUrl(item.url)) return null;
        if (typeof item.size !== 'number' || !Number.isSafeInteger(item.size) || item.size <= 0) return null;
        if (typeof item.sha256 !== 'string' || !SHA256_HEX_RE.test(item.sha256)) return null;
        if (item.platform !== 'win32' && item.platform !== 'darwin') return null;
        if (item.arch !== 'x64' && item.arch !== 'arm64') return null;
        assets.push({
            name: item.name,
            url: item.url,
            size: item.size,
            sha256: item.sha256,
            platform: item.platform,
            arch: item.arch,
        });
    }

    let mirrors: string[] | undefined;
    if (raw.mirrors !== undefined) {
        if (!Array.isArray(raw.mirrors) || raw.mirrors.length > MAX_SIGNED_MIRRORS) return null;
        mirrors = [];
        for (const m of raw.mirrors) {
            if (!isSafeMirrorBaseUrl(m)) return null;
            mirrors.push(m);
        }
    }

    const result: ReleaseManifestPayload = {
        schema: 1,
        version: raw.version,
        tag: raw.tag,
        publishedAt: raw.publishedAt,
        releaseNotes: raw.releaseNotes,
        assets,
    };
    if (mirrors !== undefined) result.mirrors = mirrors;
    return result;
}

/** Sign a release manifest payload with an Ed25519 private key PEM. */
export function signReleaseManifest(
    payload: ReleaseManifestPayload,
    privateKeyPem: string,
    keyId: string = DEFAULT_KEY_ID,
): SignedReleaseManifest {
    const validated = validateManifestPayload(payload);
    if (!validated) {
        throw new Error('Release manifest payload failed schema validation');
    }
    return {
        payload: validated,
        keyId,
        signature: signDomainPayload(RELEASE_MANIFEST_DOMAIN, validated, privateKeyPem),
    };
}

/**
 * Verify a signed release manifest against `trustedKeys`. Returns the validated
 * payload only when schema AND Ed25519 signature both pass; otherwise null.
 */
export function verifyReleaseManifest(
    raw: unknown,
    trustedKeys: Readonly<Record<string, string>> = TRUSTED_SIGNING_KEYS,
): ReleaseManifestPayload | null {
    if (!isPlainObject(raw)) return null;
    if (!verifyDomainPayload(RELEASE_MANIFEST_DOMAIN, raw.payload, raw.keyId, raw.signature, trustedKeys)) {
        return null;
    }
    return validateManifestPayload(raw.payload);
}

/** Sign a remote-config object (must contain a positive integer `revision`). */
export function signRemoteConfig(
    config: Record<string, unknown>,
    privateKeyPem: string,
    keyId: string = DEFAULT_KEY_ID,
): SignedRemoteConfig {
    if (!isPlainObject(config)) {
        throw new Error('Remote config must be a plain object');
    }
    const payload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(config)) {
        if (k === '_sig') continue;
        payload[k] = v;
    }
    if (typeof payload.revision !== 'number' || !Number.isSafeInteger(payload.revision) || payload.revision < 1) {
        throw new Error('Remote config must carry a positive integer revision');
    }
    const signature = signDomainPayload(REMOTE_CONFIG_DOMAIN, payload, privateKeyPem);
    return {
        ...payload,
        revision: payload.revision,
        _sig: { keyId, signature },
    };
}

/**
 * Verify a signed remote-config.json object against `trustedKeys` and enforce
 * a monotonic `revision >= minRevision` floor to block rollback replays.
 * Returns the verified config (without `_sig`) or null.
 */
export function verifyRemoteConfig(
    raw: unknown,
    trustedKeys: Readonly<Record<string, string>> = TRUSTED_SIGNING_KEYS,
    minRevision: number = 1,
): (Record<string, unknown> & { revision: number }) | null {
    if (!isPlainObject(raw)) return null;
    if (!isPlainObject(raw._sig)) return null;

    const payload: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(raw)) {
        if (k === '_sig') continue;
        payload[k] = v;
    }

    const rev = payload.revision;
    if (typeof rev !== 'number' || !Number.isSafeInteger(rev) || rev < Math.max(1, minRevision)) {
        return null;
    }

    if (!verifyDomainPayload(REMOTE_CONFIG_DOMAIN, payload, raw._sig.keyId, raw._sig.signature, trustedKeys)) {
        return null;
    }

    return payload as Record<string, unknown> & { revision: number };
}
