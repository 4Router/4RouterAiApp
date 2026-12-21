import { app, shell, BrowserWindow } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ConfigStore } from './config-store';
import { isNewerVersion } from './version-compare';
import { diffRemoteConfig, pendingChanges, resolveChanges, type ConfigChange, type RecommendableSettings } from './remote-config';
import { assetFileName, pickManifestAsset, verifyDownloadedAsset, InstallTarget, ReleaseAsset } from './update-integrity';
import {
    MANIFEST_DIRECT_URLS,
    REMOTE_CONFIG_DIRECT_URL,
    allowedRedirectHostFor,
    buildDownloadCandidates,
    manifestCdnUrls,
    manifestMirrorUrls,
    remoteConfigCdnUrls,
} from './update-mirrors';
import { downloadResumable, getText, NetOptions, probeSource, rankProbes } from './update-net';
import {
    TRUSTED_SIGNING_KEYS,
    verifyReleaseManifest,
    verifyRemoteConfig,
    type ReleaseManifestPayload,
} from './update-signing';

export interface UpdateCheckResult {
    hasUpdate: boolean;
    currentVersion: string;
    latestVersion: string;
    releaseNotes: string;
    downloadUrl: string;
}

export interface DownloadResult {
    success: boolean;
    filePath?: string;
    error?: string;
}

/**
 * Race several candidate fetchers, returning the best verified result:
 * once the first valid answer arrives, wait briefly (`settleMs`) for any
 * slightly slower peer so a stale CDN edge cannot shadow a fresher release.
 */
async function raceBest<T>(
    attempts: Array<Promise<T | null>>,
    isBetter: (candidate: T, current: T) => boolean,
    settleMs: number = 800,
): Promise<T | null> {
    if (attempts.length === 0) return null;
    return new Promise((resolve) => {
        let best: T | null = null;
        let pending = attempts.length;
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;

        const finish = () => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(best);
        };

        for (const attempt of attempts) {
            attempt
                .then((val) => {
                    if (val !== null && (best === null || isBetter(val, best))) {
                        best = val;
                    }
                    if (best !== null && !timer) {
                        timer = setTimeout(finish, settleMs);
                    }
                })
                .catch(() => { /* individual source failed */ })
                .finally(() => {
                    pending--;
                    if (pending === 0) finish();
                });
        }
    });
}

/**
 * Dedicated per-user directory for verified installer downloads.
 * Rejects symlinks so another local process cannot redirect writes elsewhere.
 */
function ensurePrivateDownloadDir(): string {
    const dir = path.join(os.tmpdir(), '4RouterAi-updates');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new Error('更新下载目录异常，拒绝写入');
    }
    return dir;
}

export class AppUpdater {
    private configStore: ConfigStore;
    private mainWindow: BrowserWindow | null = null;
    /** Signed installer of the newer release last seen by checkForUpdate. */
    private latestAsset: ReleaseAsset | null = null;
    /** Optional mirror list carried by the last verified release manifest. */
    private latestMirrors: string[] | undefined = undefined;

    constructor(configStore: ConfigStore) {
        this.configStore = configStore;
    }

    setMainWindow(win: BrowserWindow | null) {
        this.mainWindow = win;
    }

    /** Proxy, User-Agent, and redirect host allowlist shared by every updater request. */
    private netOptions(headers: Record<string, string> = {}): NetOptions {
        const proxy = (this.configStore.get('proxy') as string | undefined)?.trim();
        return {
            proxy: proxy || undefined,
            headers: { 'User-Agent': `4RouterAi/${app.getVersion()}`, ...headers },
            allowedHosts: (hostname, initialUrl) => allowedRedirectHostFor(initialUrl)(hostname),
        };
    }

    /**
     * What this machine installs. An Intel build running under Rosetta on
     * Apple silicon is steered to the native arm64 image.
     */
    private installTarget(): InstallTarget {
        return {
            platform: process.platform,
            arch: app.runningUnderARM64Translation ? 'arm64' : process.arch,
        };
    }

    /**
     * Check for updates using an Ed25519-signed `update-manifest.json`.
     *
     * Direct GitHub is tried first; if unreachable (e.g. mainland China without
     * a proxy), institutional jsDelivr CDN nodes and curated mirrors are tried
     * as fallback. Because the manifest carries an Ed25519 signature verified
     * against our hardcoded public key, no mirror can forge a version or hash.
     */
    async checkForUpdate(): Promise<UpdateCheckResult> {
        const currentVersion = app.getVersion();
        const unknown = { hasUpdate: false, currentVersion, latestVersion: 'unknown', releaseNotes: '', downloadUrl: '' };

        try {
            const manifest = await this.fetchSignedManifest();
            if (!manifest) return unknown;

            const latestVersion = manifest.version;
            const releaseNotes = manifest.releaseNotes || '';

            // Strictly newer only (anti-downgrade).
            const hasUpdate = isNewerVersion(latestVersion, currentVersion);
            if (hasUpdate) {
                this.latestAsset = pickManifestAsset(manifest, this.installTarget());
                this.latestMirrors = manifest.mirrors;
            } else {
                this.latestAsset = null;
                this.latestMirrors = undefined;
            }

            const downloadUrl = this.latestAsset?.url || '';
            console.log(`[AppUpdater] current=${currentVersion}, latest=${latestVersion}, hasUpdate=${hasUpdate}`);

            return { hasUpdate, currentVersion, latestVersion, releaseNotes, downloadUrl };
        } catch (err) {
            console.error('[AppUpdater] Failed to check for update:', err);
            return unknown;
        }
    }

    private async fetchVerifiedManifestFrom(url: string, idleTimeoutMs: number): Promise<ReleaseManifestPayload | null> {
        try {
            const resp = await getText(url, { ...this.netOptions(), idleTimeoutMs, maxBytes: 512 * 1024 });
            if (resp.statusCode !== 200 || !resp.body) return null;
            const parsed = JSON.parse(resp.body);
            const verified = verifyReleaseManifest(parsed, TRUSTED_SIGNING_KEYS);
            if (!verified) {
                console.warn(`[AppUpdater] Rejected invalid or unsigned manifest from ${url}`);
                return null;
            }
            return verified;
        } catch {
            return null;
        }
    }

    private async fetchSignedManifest(): Promise<ReleaseManifestPayload | null> {
        const newerManifest = (a: ReleaseManifestPayload, b: ReleaseManifestPayload) =>
            isNewerVersion(a.version, b.version);

        // Step 1: Direct GitHub first (keeps direct/proxied users off third-party CDNs).
        const direct = await raceBest(
            MANIFEST_DIRECT_URLS.map(url => this.fetchVerifiedManifestFrom(url, 6000)),
            newerManifest,
            500,
        );
        if (direct) return direct;

        // Step 2: Institutional jsDelivr CDN nodes + curated mirrors (all Ed25519-verified).
        const fallbackUrls = [...manifestCdnUrls(), ...manifestMirrorUrls()];
        return raceBest(
            fallbackUrls.map(url => this.fetchVerifiedManifestFrom(url, 10000)),
            newerManifest,
            800,
        );
    }

    /**
     * Probe usable download sources with a 16 KiB ranged GET.
     * When the user configured a proxy, try direct GitHub first so download
     * traffic doesn't touch third-party mirrors unless direct fails.
     */
    private async rankSources(asset: ReleaseAsset): Promise<string[]> {
        const candidates = buildDownloadCandidates(asset.url, this.latestMirrors);
        const magic = asset.name.endsWith('.exe') ? Buffer.from('MZ') : undefined;
        const opts = { ...this.netOptions(), idleTimeoutMs: 8000 };

        this.sendProgress(-1, '正在测速选择最快的下载节点...');

        if (opts.proxy) {
            const directProbe = await probeSource(asset.url, { size: asset.size, magic }, opts);
            if (directProbe) {
                console.log(`[AppUpdater] Direct GitHub via proxy passed probe (${directProbe.timeMs}ms)`);
                return candidates;
            }
        }

        console.log(`[AppUpdater] Probing ${candidates.length} download source(s)...`);
        const ranked = rankProbes(await Promise.all(
            candidates.map(url => probeSource(url, { size: asset.size, magic }, opts))
        ));

        if (ranked.length === 0) {
            console.log('[AppUpdater] No source passed the probe; trying candidates in order');
            return candidates;
        }
        console.log(`[AppUpdater] ${ranked.length} usable source(s), fastest: ${ranked[0]}`);
        return [...ranked, ...candidates.filter(url => !ranked.includes(url))];
    }

    /**
     * Download the update installer, verify it against the exact byte size and
     * SHA-256 digest from the Ed25519-signed release manifest, and only then
     * open it.
     */
    async downloadUpdate(downloadUrl: string): Promise<DownloadResult> {
        const asset = this.latestAsset;
        if (!asset || asset.url !== downloadUrl) {
            return { success: false, error: '更新信息已过期，请重新检查更新' };
        }

        try {
            const downloadDir = ensurePrivateDownloadDir();
            const fileName = assetFileName(asset.url)
                || (process.platform === 'darwin' ? '4RouterAi.dmg' : '4RouterAi-Setup.exe');
            const filePath = path.join(downloadDir, fileName);
            const partPath = `${filePath}.part`;

            // Reuse an earlier download only if it still passes full SHA-256 verification.
            if (fs.existsSync(filePath)) {
                try {
                    await verifyDownloadedAsset(filePath, asset);
                    return this.launchInstaller(filePath);
                } catch {
                    fs.rmSync(filePath, { force: true });
                }
            }

            const sources = await this.rankSources(asset);

            this.sendProgress(0, `正在下载 ${fileName}...`);
            if (await this.downloadAndVerify(sources, partPath, asset)) {
                fs.renameSync(partPath, filePath);
                return this.launchInstaller(filePath);
            }

            console.warn('[AppUpdater] Assembled download failed verification; retrying each source alone');
            for (const source of sources) {
                this.sendProgress(0, '校验未通过，正在更换下载源...');
                if (await this.downloadAndVerify([source], partPath, asset)) {
                    fs.renameSync(partPath, filePath);
                    return this.launchInstaller(filePath);
                }
            }
            throw new Error('所有下载源的安装包都未通过 SHA-256 校验');
        } catch (err: any) {
            console.error('[AppUpdater] Download failed:', err);
            return { success: false, error: err.message || String(err) };
        }
    }

    private async downloadAndVerify(sources: string[], partPath: string, asset: ReleaseAsset): Promise<boolean> {
        let lastPercent = -1;
        await downloadResumable(sources, partPath, {
            ...this.netOptions(),
            expectedSize: asset.size,
            onProgress: (received, total) => {
                if (total <= 0) return;
                const percent = Math.floor((received / total) * 100);
                if (percent !== lastPercent) {
                    lastPercent = percent;
                    this.sendProgress(percent);
                }
            },
            onRetry: (offset, err) => {
                console.warn(`[AppUpdater] Transfer interrupted at ${offset} bytes:`, err);
                this.sendProgress(lastPercent, `网络中断，正在续传（已下载 ${Math.max(lastPercent, 0)}%）...`);
            },
        });

        this.sendProgress(100, '正在校验安装包...');
        try {
            await verifyDownloadedAsset(partPath, asset);
            return true;
        } catch (err) {
            console.error('[AppUpdater] Verification failed:', err);
            fs.rmSync(partPath, { force: true });
            return false;
        }
    }

    /** Opens the verified file: runs the installer on Windows, mounts the disk image on macOS. */
    private launchInstaller(filePath: string): DownloadResult {
        this.sendProgress(100, '下载完成！');
        shell.openPath(filePath);
        return { success: true, filePath };
    }

    private sendProgress(percent: number, message?: string) {
        if (this.mainWindow) {
            this.mainWindow.webContents.send('app-update:progress', percent, message);
        }
    }

    private async fetchVerifiedRemoteConfigFrom(
        url: string,
        minRevision: number,
        idleTimeoutMs: number,
    ): Promise<{ raw: Record<string, any>; revision: number } | null> {
        try {
            const resp = await getText(url, { ...this.netOptions(), idleTimeoutMs, maxBytes: 256 * 1024 });
            if (resp.statusCode !== 200 || !resp.body) return null;
            const parsed = JSON.parse(resp.body);
            const verified = verifyRemoteConfig(parsed, TRUSTED_SIGNING_KEYS, minRevision);
            if (!verified) {
                console.warn(`[AppUpdater] Rejected invalid, unsigned, or stale remote-config from ${url}`);
                return null;
            }
            return { raw: parsed, revision: verified.revision };
        } catch {
            return null;
        }
    }

    /**
     * Fetch the Ed25519-signed remote-config.json from GitHub (or institutional
     * jsDelivr CDN nodes if GitHub is unreachable) and compare with local
     * settings. Unsigned, tampered, or rolled-back configs are rejected.
     */
    async checkRemoteConfig(): Promise<{ hasChanges: boolean; changes: ConfigChange[]; remoteConfig: Record<string, any> }> {
        const noResult = { hasChanges: false, changes: [] as ConfigChange[], remoteConfig: {} };

        try {
            const minRevision = Math.max(1, this.configStore.getRemoteConfigRevision());

            // Step 1: Direct GitHub raw first (never contacts third-party CDNs when reachable).
            let fetched = await this.fetchVerifiedRemoteConfigFrom(REMOTE_CONFIG_DIRECT_URL, minRevision, 4000);

            // Step 2: Fallback to institutional jsDelivr CDN nodes only (zero personal mirrors).
            if (!fetched) {
                fetched = await raceBest(
                    remoteConfigCdnUrls().map(url => this.fetchVerifiedRemoteConfigFrom(url, minRevision, 10000)),
                    (a, b) => a.revision > b.revision,
                    800,
                );
            }

            if (!fetched) {
                console.warn('[AppUpdater] No valid signed remote config available');
                return noResult;
            }

            if (fetched.revision > this.configStore.getRemoteConfigRevision()) {
                this.configStore.setRemoteConfigRevision(fetched.revision);
            }

            const remoteConfig = fetched.raw;
            console.log(`[AppUpdater] Signed remote config fetched (revision ${fetched.revision})`);
            const all = diffRemoteConfig(remoteConfig, this.recommendableSettings());
            const changes = pendingChanges(all, this.configStore.get('remoteConfigDeclined') || {});
            if (changes.length < all.length) {
                console.log(`[AppUpdater] Remote config: ${all.length - changes.length} declined recommendation(s) not shown again`);
            }
            console.log(`[AppUpdater] Remote config check: ${changes.length} change(s) found`);
            return { hasChanges: changes.length > 0, changes, remoteConfig };
        } catch (err) {
            console.error('[AppUpdater] Failed to check remote config:', err);
            return noResult;
        }
    }

    private recommendableSettings(): RecommendableSettings {
        return {
            models: (this.configStore.get('models') as Record<string, string>) || {},
            codexReasoningEffort: (this.configStore.get('codexReasoningEffort') as string) || '',
            codexVerbosity: (this.configStore.get('codexVerbosity') as string) || '',
            ccEffortLevel: (this.configStore.get('ccEffortLevel') as string) || '',
        };
    }

    /**
     * Take the recommendations the user ticked (all of them when `accepted`
     * is omitted) and remember the rest as declined. Re-verifies the Ed25519
     * signature so an IPC/WebBridge caller cannot apply an unsigned config.
     */
    applyRemoteConfig(remoteConfig: Record<string, any>, accepted?: string[]): void {
        const minRevision = Math.max(1, this.configStore.getRemoteConfigRevision());
        const verified = verifyRemoteConfig(remoteConfig, TRUSTED_SIGNING_KEYS, minRevision);
        if (!verified) {
            console.warn('[AppUpdater] Refusing to apply unsigned, tampered, or stale remote config');
            return;
        }
        if (verified.revision > this.configStore.getRemoteConfigRevision()) {
            this.configStore.setRemoteConfigRevision(verified.revision);
        }

        const local = this.recommendableSettings();
        const changes = diffRemoteConfig(verified, local);
        const taken = accepted ?? changes.map(change => change.configKey);
        const { settings, declined } = resolveChanges(
            local, changes, taken, this.configStore.get('remoteConfigDeclined') || {});
        this.configStore.set('models', settings.models);
        this.configStore.set('codexReasoningEffort', settings.codexReasoningEffort);
        this.configStore.set('codexVerbosity', settings.codexVerbosity);
        this.configStore.set('ccEffortLevel', settings.ccEffortLevel);
        this.configStore.set('remoteConfigDeclined', declined);
        console.log('[AppUpdater] Remote config resolved:', changes.map(change =>
            `${change.configKey} ${taken.includes(change.configKey) ? 'taken' : 'declined'}`).join(', ') || 'nothing to do');
    }
}
