/*
 * Checks the self-updater's integrity gate: the installer is downloaded
 * through third-party mirrors, so it must match the digest GitHub published
 * for the asset before it is ever launched.
 *
 *   node scripts/verify-update-integrity.cjs
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    assetFileName,
    isGithubReleaseUrl,
    parseSha256Digest,
    pickInstallerAsset,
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

    console.log('\n[1] Digest parsing');
    check('sha256:<hex> 解析为小写 hex', parseSha256Digest(`sha256:${'A'.repeat(64)}`) === HEX);
    check('缺失 digest → null', parseSha256Digest(undefined) === null);
    check('其他算法 → null', parseSha256Digest(`sha512:${HEX}`) === null);
    check('长度不对 → null', parseSha256Digest('sha256:abc') === null);

    console.log('\n[2] Asset selection');
    const assets = [
        { name: 'latest.yml', browser_download_url: 'https://github.com/x/y/releases/download/v1/latest.yml' },
        {
            name: '4RouterAi.Setup.1.2.4.exe',
            browser_download_url: 'https://github.com/x/y/releases/download/v1/4RouterAi.Setup.1.2.4.exe',
            size: 123,
            digest: `sha256:${HEX}`,
        },
    ];
    const WIN = { platform: 'win32', arch: 'x64' };
    const picked = pickInstallerAsset(assets, WIN);
    check('选中 .exe 资产', picked && picked.name === '4RouterAi.Setup.1.2.4.exe');
    check('带上 size 与 digest', picked && picked.size === 123 && picked.sha256 === HEX);
    check('旧 release 无 digest → sha256 为 null',
        pickInstallerAsset([{ ...assets[1], digest: undefined }], WIN).sha256 === null);
    check('assets 不是数组 → null', pickInstallerAsset(undefined, WIN) === null);

    // A release carries one installer per platform; each machine gets its own.
    const dmg = (arch) => ({
        name: `4RouterAi-1.2.7-mac-${arch}.dmg`,
        browser_download_url: `https://github.com/x/y/releases/download/v1/4RouterAi-1.2.7-mac-${arch}.dmg`,
        size: 456,
        digest: `sha256:${'b'.repeat(64)}`,
    });
    const mixed = [...assets, dmg('arm64'), dmg('x64')];
    const pick = (platform, arch) => pickInstallerAsset(mixed, { platform, arch })?.name;
    check('Windows 取 .exe，不取 .dmg', pick('win32', 'x64') === '4RouterAi.Setup.1.2.4.exe', pick('win32', 'x64'));
    check('Apple 芯片取 arm64 的 .dmg', pick('darwin', 'arm64') === '4RouterAi-1.2.7-mac-arm64.dmg', pick('darwin', 'arm64'));
    check('Intel Mac 取 x64 的 .dmg', pick('darwin', 'x64') === '4RouterAi-1.2.7-mac-x64.dmg', pick('darwin', 'x64'));
    check('.dmg 带上自己的 digest',
        pickInstallerAsset(mixed, { platform: 'darwin', arch: 'arm64' }).sha256 === 'b'.repeat(64));
    check('Mac 上没有本机架构的 .dmg 时不拿别的安装包充数',
        pickInstallerAsset([...assets, dmg('x64')], { platform: 'darwin', arch: 'arm64' }) === null);
    check('其他平台没有安装包', pick('linux', 'x64') === undefined);

    // Whatever the release description says, only GitHub's own download
    // addresses are fetched (directly, or through a mirror in front of them).
    const elsewhere = (url) => pickInstallerAsset([{ ...assets[1], browser_download_url: url }], WIN);
    check('不在 github.com 上的安装包不选', elsewhere('https://evil.example/x/y/releases/download/v1/s.exe') === null);
    check('仿冒域名不选', elsewhere('https://github.com.evil.example/x/y/releases/download/v1/s.exe') === null);
    check('明文 http 的安装包不选', elsewhere('http://github.com/x/y/releases/download/v1/s.exe') === null);
    check('github.com 上非 release 下载的地址不选', elsewhere('https://github.com/x/y/raw/main/s.exe') === null);
    check('isGithubReleaseUrl 认可正常的 release 地址', isGithubReleaseUrl(assets[1].browser_download_url));

    console.log('\n[2b] File name for the download');
    // The installer is saved in the temp directory under a name taken from
    // its URL, so the name must stay a single path component.
    const at = (leaf) => `https://github.com/x/y/releases/download/v1/${leaf}`;
    check('普通文件名原样使用', assetFileName(at('4RouterAi.Setup.1.2.4.exe')) === '4RouterAi.Setup.1.2.4.exe');
    check('百分号编码被解码', assetFileName(at('4RouterAi%20Setup.exe')) === '4RouterAi Setup.exe');
    check('解码后带路径分隔符 → 不用',
        assetFileName(at('..%2F..%2Fevil.exe')) === '' && assetFileName(at('a%5Cb.exe')) === '');
    check('. 和 .. → 不用', assetFileName(at('%2E%2E')) === '' && assetFileName(at('.')) === '');
    check('坏的编码或地址 → 不用', assetFileName(at('%E0%A4%A')) === '' && assetFileName('not a url') === '');

    console.log('\n[3] Download verification');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), '4router-update-'));
    const file = path.join(dir, 'setup.exe');
    const payload = Buffer.from('genuine installer bytes');
    fs.writeFileSync(file, payload);
    const goodHash = crypto.createHash('sha256').update(payload).digest('hex');
    const asset = { url: 'u', name: 'setup.exe', size: payload.length, sha256: goodHash };

    check('内容与 digest 一致 → 通过', (await rejects(verifyDownloadedAsset(file, asset))) === null);

    const tampered = await rejects(verifyDownloadedAsset(file, { ...asset, sha256: HEX }));
    check('镜像返回被篡改的同尺寸文件 → 拒绝', tampered && /SHA-256/.test(tampered.message), tampered && tampered.message);

    const truncated = await rejects(verifyDownloadedAsset(file, { ...asset, size: payload.length + 1 }));
    check('大小不符 → 拒绝', truncated && /大小不符/.test(truncated.message), truncated && truncated.message);

    check('无 digest 时只校验大小',
        (await rejects(verifyDownloadedAsset(file, { ...asset, sha256: null }))) === null);

    fs.rmSync(dir, { recursive: true, force: true });

    console.log(`\n${passed} passed, ${failed} failed\n`);
    process.exit(failed ? 1 : 0);
})();
