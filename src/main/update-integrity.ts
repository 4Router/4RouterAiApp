import * as crypto from 'crypto';
import * as fs from 'fs';
import {
    isOwnGithubReleaseUrl,
    isSafeFileName,
    type ReleaseManifestPayload,
} from './update-signing';

/**
 * Integrity checks for the app self-updater.
 *
 * Every installer download must match the exact byte size and SHA-256 digest
 * carried by an Ed25519-signed release manifest. An asset without a valid
 * SHA-256 digest is never accepted or executed.
 *
 * Kept free of Electron imports so it can be tested under plain node.
 */

export interface ReleaseAsset {
    /** Canonical https://github.com/4Router/4RouterAiApp/releases/download/... URL. */
    url: string;
    name: string;
    /** Exact size in bytes (> 0). */
    size: number;
    /** Required lower-case 64-hex SHA-256 digest. */
    sha256: string;
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** "sha256:ABC…" → "abc…"; anything else (missing, other algorithm, malformed) → null. */
export function parseSha256Digest(digest: unknown): string | null {
    if (typeof digest !== 'string') return null;
    const match = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
    return match ? match[1].toLowerCase() : null;
}

export { isOwnGithubReleaseUrl };

/**
 * File name to save an asset under, taken from its URL, or '' when that
 * would not be a plain name. The file is created in a dedicated updates dir
 * and a decoded name can hold separators again (%2F, %5C), so only a single
 * path component is accepted.
 */
export function assetFileName(url: string): string {
    let name: string;
    try {
        name = decodeURIComponent(new URL(url).pathname.split('/').pop() || '');
    } catch {
        return '';
    }
    return isSafeFileName(name) ? name : '';
}

/** The machine an installer is picked for. */
export interface InstallTarget {
    /** `process.platform` of the running app. */
    platform: string;
    /** CPU to install for: `process.arch`, or arm64 for an Intel build under Rosetta. */
    arch: string;
}

/**
 * Pick the installer `target` should run from an already-verified release
 * manifest.
 *
 * macOS requires an exact arch match (arm64 vs x64). Windows prefers an exact
 * arch match and falls back to x64 (which runs under Windows-on-ARM emulation).
 * Any other platform has no installer.
 */
export function pickManifestAsset(
    manifest: ReleaseManifestPayload,
    target: InstallTarget,
): ReleaseAsset | null {
    const assets = manifest.assets;
    if (!Array.isArray(assets)) return null;

    let picked = assets.find(a => a.platform === target.platform && a.arch === target.arch);
    if (!picked && target.platform === 'win32') {
        picked = assets.find(a => a.platform === 'win32' && a.arch === 'x64');
    }
    if (!picked) return null;
    if (!isOwnGithubReleaseUrl(picked.url) || !isSafeFileName(picked.name)) return null;
    if (!Number.isSafeInteger(picked.size) || picked.size <= 0) return null;
    if (!SHA256_HEX_RE.test(picked.sha256)) return null;

    return {
        url: picked.url,
        name: picked.name,
        size: picked.size,
        sha256: picked.sha256,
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
 * Throw unless the downloaded file matches BOTH the exact published size AND
 * the SHA-256 digest. A missing or malformed digest is unconditionally rejected.
 */
export async function verifyDownloadedAsset(filePath: string, asset: ReleaseAsset): Promise<void> {
    if (!Number.isSafeInteger(asset.size) || asset.size <= 0) {
        throw new Error('缺少有效的安装包大小，拒绝运行未校验的安装包');
    }
    if (typeof asset.sha256 !== 'string' || !SHA256_HEX_RE.test(asset.sha256)) {
        throw new Error('缺少有效的 SHA-256 摘要，拒绝运行未校验的安装包');
    }
    const actualSize = fs.statSync(filePath).size;
    if (actualSize !== asset.size) {
        throw new Error(`安装包大小不符（应为 ${asset.size} 字节，实际 ${actualSize} 字节）`);
    }
    const actual = await sha256File(filePath);
    if (actual !== asset.sha256) {
        throw new Error(`安装包 SHA-256 校验失败（应为 ${asset.sha256}，实际 ${actual}）`);
    }
}
