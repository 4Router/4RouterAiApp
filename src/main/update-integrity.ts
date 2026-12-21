import * as crypto from 'crypto';
import * as fs from 'fs';

/**
 * Integrity checks for the app self-updater.
 *
 * The installer is fetched through third-party GitHub proxies for speed, so
 * whatever comes back has to be checked against what GitHub itself says the
 * asset is. The release API (api.github.com, fetched directly) reports a
 * `digest` of the form "sha256:<hex>" for every asset uploaded since mid-2025;
 * that value is the trust anchor, never anything a mirror returns.
 *
 * Kept free of electron imports so it can be tested under plain node.
 */

export interface ReleaseAsset {
    /** Canonical github.com download URL. */
    url: string;
    name: string;
    /** Size in bytes as reported by the release API, 0 if unknown. */
    size: number;
    /** Lower-case hex SHA-256, or null when the release predates digests. */
    sha256: string | null;
}

/** "sha256:ABC…" → "abc…"; anything else (missing, other algorithm, malformed) → null. */
export function parseSha256Digest(digest: unknown): string | null {
    if (typeof digest !== 'string') return null;
    const match = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
    return match ? match[1].toLowerCase() : null;
}

/**
 * True for a github.com release download. Mirrors are addressed as
 * <mirror>/<this URL> and a release without a digest is fetched from it
 * directly, so no other address in a release description is ever downloaded.
 */
export function isGithubReleaseUrl(url: string): boolean {
    return /^https:\/\/github\.com\/[^/?#]+\/[^/?#]+\/releases\/download\/[^?#]+$/.test(url);
}

/**
 * File name to save an asset under, taken from its URL, or '' when that
 * would not be a plain name. The file is created in the temp directory and
 * a decoded name can hold separators again (%2F, %5C), so only a single
 * path component is accepted.
 */
export function assetFileName(url: string): string {
    let name: string;
    try {
        name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch {
        return '';
    }
    return /^[^\\\/:*?"<>|\u0000-\u001f]+$/.test(name) && name !== '.' && name !== '..' ? name : '';
}

/** The machine an installer is picked for. */
export interface InstallTarget {
    /** `process.platform` of the running app. */
    platform: string;
    /** CPU to install for: `process.arch`, or arm64 for an Intel build under Rosetta. */
    arch: string;
}

/**
 * Pick the installer `target` should run from a GitHub release `assets` array.
 *
 * Windows: the NSIS `.exe` (a `.zip` only as a fallback, never a Mac build).
 * macOS: the `.dmg` for this CPU, named `…-mac-<arch>.dmg` by electron-builder.
 * Any other platform has no installer.
 */
export function pickInstallerAsset(assets: unknown, target: InstallTarget): ReleaseAsset | null {
    if (!Array.isArray(assets)) return null;
    const usable = assets.filter((a: any) =>
        a && typeof a.name === 'string' && typeof a.browser_download_url === 'string'
        && isGithubReleaseUrl(a.browser_download_url));
    const byName = (test: (name: string) => boolean) => usable.find((a: any) => test(a.name.toLowerCase()));

    let asset: any;
    if (target.platform === 'darwin') {
        asset = byName(n => n.endsWith(`-mac-${target.arch}.dmg`))
            || byName(n => n.endsWith('.dmg') && n.includes(target.arch));
    } else if (target.platform === 'win32') {
        asset = byName(n => n.endsWith('.exe'))
            || byName(n => n.endsWith('.zip') && !n.includes('mac'));
    }
    if (!asset) return null;
    return {
        url: asset.browser_download_url,
        name: asset.name,
        size: typeof asset.size === 'number' ? asset.size : 0,
        sha256: parseSha256Digest(asset.digest),
    };
}

/** Stream a file through SHA-256 and return the lower-case hex digest. */
export function sha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(filePath)
            .on('data', chunk => hash.update(chunk))
            .on('error', reject)
            .on('end', () => resolve(hash.digest('hex')));
    });
}

/**
 * Throw unless the downloaded file matches the asset's published size and
 * digest. An asset without a digest only passes the size check — callers must
 * not fetch such assets through an untrusted mirror in the first place.
 */
export async function verifyDownloadedAsset(filePath: string, asset: ReleaseAsset): Promise<void> {
    const actualSize = fs.statSync(filePath).size;
    if (asset.size > 0 && actualSize !== asset.size) {
        throw new Error(`安装包大小不符（应为 ${asset.size} 字节，实际 ${actualSize} 字节）`);
    }
    if (asset.sha256) {
        const actual = await sha256File(filePath);
        if (actual !== asset.sha256) {
            throw new Error(`安装包 SHA-256 校验失败（应为 ${asset.sha256}，实际 ${actual}）`);
        }
    }
}
