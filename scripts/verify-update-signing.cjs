/*
 * Guards Ed25519 signature verification, anti-rollback, mirror allowlists,
 * and end-to-end CLI signing scripts for release manifests and remote-config.
 *
 *   node scripts/verify-update-signing.cjs
 */
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
    TRUSTED_SIGNING_KEYS,
    canonicalJson,
    isOwnGithubReleaseUrl,
    isSafeMirrorBaseUrl,
    signReleaseManifest,
    signRemoteConfig,
    verifyReleaseManifest,
    verifyRemoteConfig,
} = require('../dist/main/update-signing');
const {
    DEFAULT_DOWNLOAD_MIRRORS,
    REMOTE_CONFIG_DIRECT_URL,
    allowedRedirectHostFor,
    buildDownloadCandidates,
    manifestCdnUrls,
    remoteConfigCdnUrls,
} = require('../dist/main/update-mirrors');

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

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), '4router-signing-'));
const { publicKey: TEST_PUB, privateKey: TEST_PRIV } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const { privateKey: OTHER_PRIV } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
const TEST_KEYS = Object.freeze({ v1: TEST_PUB });

const BASE_MANIFEST = {
    schema: 1,
    version: '1.2.8',
    tag: 'v1.2.8',
    publishedAt: '2026-12-21T14:00:00.000Z',
    releaseNotes: 'https://github.com/4Router/4RouterAiApp/releases/tag/v1.2.8',
    assets: [
        {
            name: '4RouterAi.Setup.1.2.8.exe',
            url: 'https://github.com/4Router/4RouterAiApp/releases/download/v1.2.8-dist/4RouterAi.Setup.1.2.8.exe',
            size: 510520330,
            sha256: 'a'.repeat(64),
            platform: 'win32',
            arch: 'x64',
        },
        {
            name: '4RouterAi-1.2.8-mac-arm64.dmg',
            url: 'https://github.com/4Router/4RouterAiApp/releases/download/v1.2.8-dist/4RouterAi-1.2.8-mac-arm64.dmg',
            size: 449924897,
            sha256: 'b'.repeat(64),
            platform: 'darwin',
            arch: 'arm64',
        },
    ],
};

console.log('\n[1] Canonical JSON');
check('key order does not change canonical form',
    canonicalJson({ b: 2, a: { d: 4, c: 3 } }) === canonicalJson({ a: { c: 3, d: 4 }, b: 2 }));

console.log('\n[2] Release manifest Ed25519 verification');
const signedManifest = signReleaseManifest(BASE_MANIFEST, TEST_PRIV, 'v1');
check('valid signed manifest passes', verifyReleaseManifest(signedManifest, TEST_KEYS)?.version === '1.2.8');
check('key re-ordering in JSON still passes',
    verifyReleaseManifest(JSON.parse(JSON.stringify({ signature: signedManifest.signature, keyId: 'v1', payload: signedManifest.payload })), TEST_KEYS)?.version === '1.2.8');

// Tamper every critical field
check('tampered sha256 rejected', verifyReleaseManifest({
    ...signedManifest,
    payload: { ...signedManifest.payload, assets: [{ ...signedManifest.payload.assets[0], sha256: 'c'.repeat(64) }] },
}, TEST_KEYS) === null);
check('tampered version rejected', verifyReleaseManifest({
    ...signedManifest,
    payload: { ...signedManifest.payload, version: '9.9.9' },
}, TEST_KEYS) === null);
check('tampered asset URL rejected', verifyReleaseManifest({
    ...signedManifest,
    payload: {
        ...signedManifest.payload,
        assets: [{
            ...signedManifest.payload.assets[0],
            url: 'https://github.com/4Router/4RouterAiApp/releases/download/v1.2.8-dist/evil.exe',
        }],
    },
}, TEST_KEYS) === null);
check('wrong signing key rejected',
    verifyReleaseManifest(signReleaseManifest(BASE_MANIFEST, OTHER_PRIV, 'v1'), TEST_KEYS) === null);
check('unknown keyId rejected', verifyReleaseManifest({ ...signedManifest, keyId: 'v999' }, TEST_KEYS) === null);
check('prototype keyId rejected',
    verifyReleaseManifest({ ...signedManifest, keyId: '__proto__' }, TEST_KEYS) === null
    && verifyReleaseManifest({ ...signedManifest, keyId: 'constructor' }, TEST_KEYS) === null
    && verifyReleaseManifest({ ...signedManifest, keyId: 'toString' }, TEST_KEYS) === null);
check('missing/short signature rejected',
    verifyReleaseManifest({ ...signedManifest, signature: '' }, TEST_KEYS) === null
    && verifyReleaseManifest({ ...signedManifest, signature: Buffer.from('short').toString('base64') }, TEST_KEYS) === null);

// Schema validation even when signed by the legitimate key (fail-closed)
const rawSign = (domain, payload) => crypto.sign(
    null, Buffer.from(domain + canonicalJson(payload), 'utf8'), TEST_PRIV
).toString('base64');

const foreignRepoPayload = {
    ...BASE_MANIFEST,
    assets: [{ ...BASE_MANIFEST.assets[0], url: 'https://github.com/attacker/evil/releases/download/v1/x.exe' }],
};
check('asset outside 4Router/4RouterAiApp rejected even if signed', verifyReleaseManifest({
    payload: foreignRepoPayload,
    keyId: 'v1',
    signature: rawSign('4routerai-release-manifest-v1\n', foreignRepoPayload),
}, TEST_KEYS) === null);

const noDigestPayload = {
    ...BASE_MANIFEST,
    assets: [{ ...BASE_MANIFEST.assets[0], sha256: '' }],
};
check('missing sha256 rejected even if signed', verifyReleaseManifest({
    payload: noDigestPayload,
    keyId: 'v1',
    signature: rawSign('4routerai-release-manifest-v1\n', noDigestPayload),
}, TEST_KEYS) === null);

const badMirrorPayload = { ...BASE_MANIFEST, mirrors: ['http://gh-proxy.org/'] };
check('non-HTTPS mirror in manifest rejected', verifyReleaseManifest({
    payload: badMirrorPayload,
    keyId: 'v1',
    signature: rawSign('4routerai-release-manifest-v1\n', badMirrorPayload),
}, TEST_KEYS) === null);

const loopbackMirrorPayload = { ...BASE_MANIFEST, mirrors: ['https://127.0.0.1/'] };
check('loopback mirror in manifest rejected', verifyReleaseManifest({
    payload: loopbackMirrorPayload,
    keyId: 'v1',
    signature: rawSign('4routerai-release-manifest-v1\n', loopbackMirrorPayload),
}, TEST_KEYS) === null);

console.log('\n[3] Remote config Ed25519 verification & anti-rollback');
const signedCfg = signRemoteConfig({
    revision: 5,
    models: { anthropic: 'opus[1m]', openai: 'gpt-6.3-astra' },
    codexReasoningEffort: 'xhigh',
    codexVerbosity: 'high',
    ccEffortLevel: 'MAX',
}, TEST_PRIV, 'v1');
check('valid signed remote-config passes', verifyRemoteConfig(signedCfg, TEST_KEYS, 1)?.revision === 5);
check('tampered model rejected', verifyRemoteConfig({
    ...signedCfg,
    models: { ...signedCfg.models, openai: 'evil-model' },
}, TEST_KEYS, 1) === null);
check('unsigned remote-config rejected',
    verifyRemoteConfig({ revision: 5, models: { openai: 'gpt-6.3-astra' } }, TEST_KEYS, 1) === null);
check('rollback below minRevision rejected', verifyRemoteConfig(signedCfg, TEST_KEYS, 6) === null);
check('equal to minRevision accepted', verifyRemoteConfig(signedCfg, TEST_KEYS, 5)?.revision === 5);
check('zero or negative revision rejected',
    verifyRemoteConfig({
        revision: 0,
        _sig: { keyId: 'v1', signature: rawSign('4routerai-remote-config-v1\n', { revision: 0 }) },
    }, TEST_KEYS, 0) === null);

// Cross-domain replay: sign a manifest payload with the remote-config domain
check('cross-domain replay rejected', verifyReleaseManifest({
    payload: BASE_MANIFEST,
    keyId: 'v1',
    signature: rawSign('4routerai-remote-config-v1\n', BASE_MANIFEST),
}, TEST_KEYS) === null);

console.log('\n[4] Shipped remote-config.json verified against embedded production public key');
const shippedPath = path.join(__dirname, '..', 'remote-config.json');
const shipped = JSON.parse(fs.readFileSync(shippedPath, 'utf8'));
const verifiedShipped = verifyRemoteConfig(shipped, TRUSTED_SIGNING_KEYS, 1);
check('shipped remote-config.json carries a valid Ed25519 signature',
    verifiedShipped !== null && verifiedShipped.revision >= 1,
    JSON.stringify(shipped._sig));

console.log('\n[5] CLI signing scripts end-to-end');
const privFile = path.join(TMP, 'test-key.pem');
fs.writeFileSync(privFile, TEST_PRIV, { mode: 0o600 });

const artDir = path.join(TMP, 'artifacts');
const outDir = path.join(TMP, 'signed');
fs.mkdirSync(artDir);
const winBytes = Buffer.concat([Buffer.from('MZ'), crypto.randomBytes(4096)]);
const armBytes = crypto.randomBytes(2048);
const x64Bytes = crypto.randomBytes(3072);
fs.writeFileSync(path.join(artDir, '4RouterAi.Setup.1.2.8.exe'), winBytes);
fs.writeFileSync(path.join(artDir, '4RouterAi-1.2.8-mac-arm64.dmg'), armBytes);
fs.writeFileSync(path.join(artDir, '4RouterAi-1.2.8-mac-x64.dmg'), x64Bytes);

execFileSync(process.execPath, [
    path.join(__dirname, 'sign-release.mjs'),
    '--version', '1.2.8',
    '--release-tag', 'v1.2.8',
    '--asset-tag', 'v1.2.8-dist',
    '--artifacts', artDir,
    '--out', outDir,
    '--key', privFile,
], { stdio: 'pipe' });

const cliManifest = JSON.parse(fs.readFileSync(path.join(outDir, 'update-manifest.json'), 'utf8'));
const verifiedCli = verifyReleaseManifest(cliManifest, TEST_KEYS);
check('sign-release.mjs produces a manifest verified by TypeScript runtime',
    verifiedCli !== null && verifiedCli.version === '1.2.8' && verifiedCli.assets.length === 3);
const winAsset = verifiedCli?.assets.find(a => a.platform === 'win32');
check('Windows asset hash & size match bytes on disk',
    winAsset
    && winAsset.size === winBytes.length
    && winAsset.sha256 === crypto.createHash('sha256').update(winBytes).digest('hex')
    && winAsset.url.includes('/v1.2.8-dist/'));
const sumsText = fs.readFileSync(path.join(outDir, 'SHA256SUMS.txt'), 'utf8');
check('SHA256SUMS.txt lists all 3 installers',
    sumsText.trim().split('\n').length === 3 && sumsText.includes('4RouterAi.Setup.1.2.8.exe'));
const notesText = fs.readFileSync(path.join(outDir, 'RELEASE_NOTES_DOWNLOADS.md'), 'utf8');
check('RELEASE_NOTES_DOWNLOADS.md links to v1.2.8-dist assets and hashes',
    notesText.includes('v1.2.8-dist/4RouterAi.Setup.1.2.8.exe') && notesText.includes(winAsset.sha256));

const rcCopy = path.join(TMP, 'remote-config.json');
fs.writeFileSync(rcCopy, JSON.stringify({ models: { openai: 'gpt-7' } }, null, 2));
execFileSync(process.execPath, [
    path.join(__dirname, 'sign-remote-config.mjs'),
    '--file', rcCopy,
    '--key', privFile,
    '--bump',
], { stdio: 'pipe' });
const cliRc = JSON.parse(fs.readFileSync(rcCopy, 'utf8'));
check('sign-remote-config.mjs produces a config verified by TypeScript runtime',
    verifyRemoteConfig(cliRc, TEST_KEYS, 1)?.revision === 1);
execFileSync(process.execPath, [
    path.join(__dirname, 'sign-remote-config.mjs'),
    '--file', rcCopy,
    '--key', privFile,
    '--bump',
], { stdio: 'pipe' });
check('--bump increments revision monotonically',
    verifyRemoteConfig(JSON.parse(fs.readFileSync(rcCopy, 'utf8')), TEST_KEYS, 2)?.revision === 2);

console.log('\n[6] Safe mirrors & redirect host allowlists');
check('remote-config fallback uses only institutional jsDelivr CDN hosts',
    remoteConfigCdnUrls().every(u => /^https:\/\/(cdn|fastly|gcore)\.jsdelivr\.net\/gh\/4Router\/4RouterAiApp@main\/remote-config\.json$/.test(u)));
check('manifest fallback uses jsDelivr CDN hosts',
    manifestCdnUrls().every(u => /^https:\/\/(cdn|fastly|gcore)\.jsdelivr\.net\/gh\/4Router\/4RouterAiApp@release-manifest\/update-manifest\.json$/.test(u)));
check('legacy 36 personal mirrors are gone', DEFAULT_DOWNLOAD_MIRRORS.length <= 4
    && DEFAULT_DOWNLOAD_MIRRORS.every(([, base]) => isSafeMirrorBaseUrl(base)));
check('signed mirrors override default list (including kill-switch [])',
    buildDownloadCandidates(BASE_MANIFEST.assets[0].url, []).length === 1
    && buildDownloadCandidates(BASE_MANIFEST.assets[0].url, ['https://cdn.example.org/']).length === 2);
check('isOwnGithubReleaseUrl pinned to 4Router/4RouterAiApp',
    isOwnGithubReleaseUrl(BASE_MANIFEST.assets[0].url)
    && !isOwnGithubReleaseUrl('https://github.com/other/repo/releases/download/v1/x.exe'));

const rawPolicy = allowedRedirectHostFor(REMOTE_CONFIG_DIRECT_URL);
check('raw.githubusercontent.com stays on raw.githubusercontent.com',
    rawPolicy('raw.githubusercontent.com') && !rawPolicy('evil.example'));

const jsdPolicy = allowedRedirectHostFor(remoteConfigCdnUrls()[0]);
check('jsDelivr stays on official jsDelivr hosts',
    jsdPolicy('fastly.jsdelivr.net') && !jsdPolicy('evil.example'));

const ghPolicy = allowedRedirectHostFor(BASE_MANIFEST.assets[0].url);
check('direct github.com allows GitHub release asset CDNs only',
    ghPolicy('release-assets.githubusercontent.com')
    && ghPolicy('objects.githubusercontent.com')
    && !ghPolicy('evil.example'));

const mirrorPolicy = allowedRedirectHostFor('https://gh-proxy.org/' + BASE_MANIFEST.assets[0].url);
check('mirror allows same domain, subdomain, or GitHub asset CDN — not arbitrary hosts',
    mirrorPolicy('gh-proxy.org')
    && mirrorPolicy('edge.gh-proxy.org')
    && mirrorPolicy('release-assets.githubusercontent.com')
    && !mirrorPolicy('evil.example')
    && !mirrorPolicy('not-gh-proxy.org'));

fs.rmSync(TMP, { recursive: true, force: true });
console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed\n`);
process.exit(failed ? 1 : 0);
