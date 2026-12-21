/*
 * Checks the self-updater's integrity gate: every installer comes from an
 * Ed25519-signed manifest with a mandatory SHA-256 digest and exact byte size,
 * and is verified before it is ever launched.
 *
 *   node scripts/verify-update-integrity.cjs
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    assetFileName,
    isOwnGithubReleaseUrl,
    parseSha256Digest,
    pickManifestAsset,
    verifyDownloadedAsset,
} = require('../dist/main/update-integrity');

let passed = 0;
let failed = 0;

function check(name, condition, detail) {
    if (condition) {
        passed++;
        console.log(`  ok   ${name}`);
    } else {
        failed++;
        console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ''}`);
    }
}

async function rejects(promise) {
    try {
        await promise;
        return null;
    } catch (err) {
        return err;
    }
}

(async () => {
    const HEX = 'a'.repeat(64);
    const BASE = 'https://github.com/4Router/4RouterAiApp/releases/download/v1.2.8-dist/';

    console.log('\n[1] Digest parsing');
    check('sha256:<hex> 解析为小写 hex', parseSha256Digest(`sha256:${'A'.repeat(64)}`) === HEX);
    check('缺失 digest → null', parseSha256Digest(undefined) === null);
    check('其他算法 → null', parseSha256Digest(`sha512:${HEX}`) === null);
    check('长度不对 → null', parseSha256Digest('sha256:abc') === null);

    console.log('\n[2] Signed manifest asset selection');
    const manifest = {
        schema: 1,
        version: '1.2.8',
        tag: 'v1.2.8',
        publishedAt: '2026-12-21T14:00:00Z',
        releaseNotes: '',
        assets: [
            {
                name: '4RouterAi.Setup.1.2.8.exe',
                url: `${BASE}4RouterAi.Setup.1.2.8.exe`,
                size: 123,
                sha256: HEX,
                platform: 'win32',
                arch: 'x64',
            },
            {
                name: '4RouterAi-1.2.8-mac-arm64.dmg',
                url: `${BASE}4RouterAi-1.2.8-mac-arm64.dmg`,
                size: 456,
                sha256: 'b'.repeat(64),
                platform: 'darwin',
                arch: 'arm64',
            },
            {
                name: '4RouterAi-1.2.8-mac-x64.dmg',
                url: `${BASE}4RouterAi-1.2.8-mac-x64.dmg`,
                size: 789,
                sha256: 'c'.repeat(64),
                platform: 'darwin',
                arch: 'x64',
            },
        ],
    };

    const winPicked = pickManifestAsset(manifest, { platform: 'win32', arch: 'x64' });
    check('Windows x64 选中 .exe 资产', winPicked && winPicked.name === '4RouterAi.Setup.1.2.8.exe');
    check('Windows 资产带上 size 与 sha256', winPicked && winPicked.size === 123 && winPicked.sha256 === HEX);
    check('Windows arm64 兼容回退到 x64 .exe',
        pickManifestAsset(manifest, { platform: 'win32', arch: 'arm64' })?.name === '4RouterAi.Setup.1.2.8.exe');
    check('Apple 芯片取 arm64 的 .dmg',
        pickManifestAsset(manifest, { platform: 'darwin', arch: 'arm64' })?.name === '4RouterAi-1.2.8-mac-arm64.dmg');
    check('Intel Mac 取 x64 的 .dmg',
        pickManifestAsset(manifest, { platform: 'darwin', arch: 'x64' })?.name === '4RouterAi-1.2.8-mac-x64.dmg');
    check('Mac 缺失本机架构时不拿别的架构充数',
        pickManifestAsset({ ...manifest, assets: [manifest.assets[0], manifest.assets[2]] },
            { platform: 'darwin', arch: 'arm64' }) === null);
    check('其他平台没有安装包', pickManifestAsset(manifest, { platform: 'linux', arch: 'x64' }) === null);

    // Asset URL pinned specifically to 4Router/4RouterAiApp
    const withUrl = (url) => pickManifestAsset(
        { ...manifest, assets: [{ ...manifest.assets[0], url }] },
        { platform: 'win32', arch: 'x64' },
    );
    check('不在 github.com 上的安装包不选', withUrl('https://evil.example/4Router/4RouterAiApp/releases/download/v1/s.exe') === null);
    check('其他 GitHub 仓库的安装包不选', withUrl('https://github.com/other/repo/releases/download/v1/s.exe') === null);
    check('明文 http 的安装包不选', withUrl('http://github.com/4Router/4RouterAiApp/releases/download/v1/s.exe') === null);
    check('非 release 下载路径不选', withUrl('https://github.com/4Router/4RouterAiApp/raw/main/s.exe') === null);
    check('isOwnGithubReleaseUrl 认可本仓库 release 地址', isOwnGithubReleaseUrl(manifest.assets[0].url));

    console.log('\n[2b] File name for the download');
    const at = (leaf) => `${BASE}${leaf}`;
    check('普通文件名原样使用', assetFileName(at('4RouterAi.Setup.1.2.8.exe')) === '4RouterAi.Setup.1.2.8.exe');
    check('百分号编码被解码', assetFileName(at('4RouterAi%20Setup.exe')) === '4RouterAi Setup.exe');
    check('解码后带路径分隔符 → 不用',
        assetFileName(at('..%2F..%2Fevil.exe')) === '' && assetFileName(at('a%5Cb.exe')) === '');
    check('. 和 .. → 不用', assetFileName(at('%2E%2E')) === '' && assetFileName(at('.')) === '');
    check('坏的编码或地址 → 不用', assetFileName(at('%E0%A4%A')) === '' && assetFileName('not a url') === '');

    console.log('\n[3] Download verification (mandatory SHA-256)');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), '4router-update-'));
    const file = path.join(dir, 'setup.exe');
    const payload = Buffer.from('genuine installer bytes');
    fs.writeFileSync(file, payload);
    const goodHash = crypto.createHash('sha256').update(payload).digest('hex');
    const asset = { url: `${BASE}setup.exe`, name: 'setup.exe', size: payload.length, sha256: goodHash };

    check('内容与 digest 一致 → 通过', (await rejects(verifyDownloadedAsset(file, asset))) === null);

    const tampered = await rejects(verifyDownloadedAsset(file, { ...asset, sha256: HEX }));
    check('镜像返回被篡改的同尺寸文件 → 拒绝', tampered && /SHA-256/.test(tampered.message), tampered && tampered.message);

    const truncated = await rejects(verifyDownloadedAsset(file, { ...asset, size: payload.length + 1 }));
    check('大小不符 → 拒绝', truncated && /大小不符/.test(truncated.message), truncated && truncated.message);

    const missingDigest = await rejects(verifyDownloadedAsset(file, { ...asset, sha256: '' }));
    check('缺失 SHA-256 摘要 → 强制拒绝（不再降级放行）',
        missingDigest && /SHA-256/.test(missingDigest.message), missingDigest && missingDigest.message);

    const badSize = await rejects(verifyDownloadedAsset(file, { ...asset, size: 0 }));
    check('缺失有效大小 → 强制拒绝', badSize && /大小/.test(badSize.message), badSize && badSize.message);

    fs.rmSync(dir, { recursive: true, force: true });

    console.log(`\n${passed} passed, ${failed} failed\n`);
    process.exit(failed ? 1 : 0);
})();
