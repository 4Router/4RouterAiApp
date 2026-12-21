import { isSafeMirrorBaseUrl } from './update-signing';

/**
 * Safe endpoints, curated download mirrors, and per-source redirect host
 * allowlists for the self-updater.
 *
 * Design principles:
 * - Zero trust in mirrors: every installer and remote-config payload is
 *   verified cryptographically (Ed25519 + SHA-256) before use.
 * - Repository JSON files (update-manifest.json, remote-config.json) use
 *   official GitHub first and institutional jsDelivr CDN nodes as fallback —
 *   never personal hobby domains.
 * - Large installer binaries (~500 MB) use direct GitHub plus a small,
 *   vetted set of streaming mirrors (rotatable via signed manifest).
 * - Redirects may never leave the expected host family for that source.
 */

export const GITHUB_OWNER = '4Router';
export const GITHUB_REPO = '4RouterAiApp';
export const MANIFEST_BRANCH = 'release-manifest';

export const REMOTE_CONFIG_DIRECT_URL =
    `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/main/remote-config.json`;

export const MANIFEST_DIRECT_URLS: readonly string[] = Object.freeze([
    `https://raw.githubusercontent.com/${GITHUB_OWNER}/${GITHUB_REPO}/${MANIFEST_BRANCH}/update-manifest.json`,
    `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest/download/update-manifest.json`,
]);

/** Official institutional jsDelivr CDN endpoints for public GitHub repo files. */
export const JSDELIVR_HOSTS: readonly string[] = Object.freeze([
    'cdn.jsdelivr.net',
    'fastly.jsdelivr.net',
    'gcore.jsdelivr.net',
]);

const JSDELIVR_ALLOWED_HOSTS: ReadonlySet<string> = new Set([
    ...JSDELIVR_HOSTS,
    'testingcf.jsdelivr.net',
]);

/** Official GitHub hostnames involved in release asset downloads. */
export const GITHUB_ASSET_CDN_HOSTS: ReadonlySet<string> = new Set([
    'github.com',
    'release-assets.githubusercontent.com',
    'objects.githubusercontent.com',
    'github-releases.githubusercontent.com',
]);

/**
 * Curated fallback mirrors for large GitHub Release binaries (and last-resort
 * signed manifest fetches). All 36 legacy personal/expired domains are gone;
 * every byte fetched here is verified against the Ed25519-signed SHA-256.
 */
export const DEFAULT_DOWNLOAD_MIRRORS: ReadonlyArray<readonly [string, string]> = Object.freeze([
    ['GH-Proxy', 'https://gh-proxy.org/'],
    ['GH-Proxy-Gateway', 'https://gh-proxy.com/'],
]);

export function remoteConfigCdnUrls(): string[] {
    return JSDELIVR_HOSTS.map(
        host => `https://${host}/gh/${GITHUB_OWNER}/${GITHUB_REPO}@main/remote-config.json`
    );
}

export function manifestCdnUrls(): string[] {
    return JSDELIVR_HOSTS.map(
        host => `https://${host}/gh/${GITHUB_OWNER}/${GITHUB_REPO}@${MANIFEST_BRANCH}/update-manifest.json`
    );
}

export function manifestMirrorUrls(): string[] {
    const assetUrl = `https://github.com/${GITHUB_OWNER}/${GITHUB_REPO}/releases/latest/download/update-manifest.json`;
    return DEFAULT_DOWNLOAD_MIRRORS.map(([_name, base]) => base + assetUrl);
}

/**
 * Build the deduplicated list of download candidate URLs for a signed asset.
 *
 * When the signed manifest includes an explicit `mirrors` array, it replaces
 * `DEFAULT_DOWNLOAD_MIRRORS` so operators can rotate or disable mirrors
 * without shipping a new app binary. Direct GitHub is always included.
 */
export function buildDownloadCandidates(assetUrl: string, signedMirrors?: string[]): string[] {
    const mirrorBases = signedMirrors !== undefined
        ? signedMirrors.filter(isSafeMirrorBaseUrl)
        : DEFAULT_DOWNLOAD_MIRRORS.map(([_name, base]) => base);

    const seen = new Set<string>();
    const out: string[] = [];
    const add = (url: string) => {
        if (!seen.has(url)) {
            seen.add(url);
            out.push(url);
        }
    };
    add(assetUrl);
    for (const base of mirrorBases) {
        add(base + assetUrl);
    }
    return out;
}

/**
 * Redirect-target hostname allowlist for a request that began at `initialUrl`.
 *
 * - Official GitHub raw/API hosts stay strictly on themselves.
 * - Direct github.com release downloads may only redirect to GitHub's own
 *   release asset CDN hosts.
 * - jsDelivr requests stay strictly on official jsDelivr hosts.
 * - A download mirror may redirect only within its own host/subdomain or to
 *   GitHub's official release asset CDN hosts.
 */
export function allowedRedirectHostFor(initialUrl: string): (hostname: string) => boolean {
    let initialHost: string;
    try {
        initialHost = new URL(initialUrl).hostname.toLowerCase().replace(/\.$/, '');
    } catch {
        return () => false;
    }

    return (rawHost: string) => {
        const host = rawHost.toLowerCase().replace(/\.$/, '');
        if (!host) return false;

        if (initialHost === 'api.github.com') return host === 'api.github.com';
        if (initialHost === 'raw.githubusercontent.com') return host === 'raw.githubusercontent.com';
        if (JSDELIVR_ALLOWED_HOSTS.has(initialHost)) return JSDELIVR_ALLOWED_HOSTS.has(host);
        if (GITHUB_ASSET_CDN_HOSTS.has(initialHost)) return GITHUB_ASSET_CDN_HOSTS.has(host);

        // Curated download mirror: allow the mirror itself, its subdomains,
        // or a direct handoff to GitHub's official release asset CDN.
        return host === initialHost
            || host.endsWith(`.${initialHost}`)
            || GITHUB_ASSET_CDN_HOSTS.has(host);
    };
}
