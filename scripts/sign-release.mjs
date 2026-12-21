#!/usr/bin/env node
/*
 * Generate and Ed25519-sign update-manifest.json, SHA256SUMS.txt, and
 * RELEASE_NOTES_DOWNLOADS.md from built installer artifacts.
 *
 * Self-contained (Node built-ins only) so GitHub Actions release jobs can run
 * it on ubuntu-latest without npm install or TypeScript compilation.
 *
 * Usage:
 *   node scripts/sign-release.mjs \
 *     --version 1.2.8 \
 *     --release-tag v1.2.8 \
 *     --asset-tag v1.2.8-dist \
 *     --artifacts ./artifacts \
 *     --out ./signed \
 *     [--key path] [--key-id v1] [--mirror https://gh-proxy.org/]
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

const RELEASE_MANIFEST_DOMAIN = '4routerai-release-manifest-v1\n';
const GITHUB_REPO = '4Router/4RouterAiApp';
const DEFAULT_KEY_PATH = path.join(os.homedir(), '.config', '4routerai', 'signing-key.pem');

function canonicalJson(value) {
    if (value === null) return 'null';
    const type = typeof value;
    if (type === 'boolean' || type === 'string') return JSON.stringify(value);
    if (type === 'number') {
        if (!Number.isFinite(value)) throw new Error('Non-finite number in JSON');
        return JSON.stringify(value);
    }
    if (Array.isArray(value)) {
        return '[' + value.map(item => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
    }
    if (type === 'object') {
        const keys = Object.keys(value).sort();
        const parts = [];
        for (const key of keys) {
            if (value[key] === undefined) continue;
            parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`);
        }
        return '{' + parts.join(',') + '}';
    }
    throw new Error(`Unsupported value type: ${type}`);
}

function parseArgs(argv) {
    const opts = {
        version: '',
        releaseTag: '',
        assetTag: '',
        artifactsDir: '',
        outDir: '',
        keyPath: null,
        keyId: 'v1',
        mirrors: null,
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--version') opts.version = argv[++i];
        else if (arg === '--release-tag') opts.releaseTag = argv[++i];
        else if (arg === '--asset-tag') opts.assetTag = argv[++i];
        else if (arg === '--artifacts') opts.artifactsDir = path.resolve(argv[++i]);
        else if (arg === '--out') opts.outDir = path.resolve(argv[++i]);
        else if (arg === '--key') opts.keyPath = argv[++i];
        else if (arg === '--key-id') opts.keyId = argv[++i];
        else if (arg === '--mirror') {
            if (!opts.mirrors) opts.mirrors = [];
            opts.mirrors.push(argv[++i]);
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    if (!opts.version) throw new Error('Missing --version');
    if (!opts.releaseTag) opts.releaseTag = `v${opts.version}`;
    if (!opts.assetTag) opts.assetTag = opts.releaseTag;
    if (!opts.artifactsDir) throw new Error('Missing --artifacts');
    if (!opts.outDir) throw new Error('Missing --out');
    return opts;
}

function loadPrivateKey(keyPath) {
    if (keyPath) return fs.readFileSync(keyPath, 'utf8');
    if (process.env.UPDATER_SIGNING_PRIVATE_KEY) return process.env.UPDATER_SIGNING_PRIVATE_KEY;
    if (fs.existsSync(DEFAULT_KEY_PATH)) return fs.readFileSync(DEFAULT_KEY_PATH, 'utf8');
    throw new Error(
        `Signing private key not found. Pass --key <path>, set UPDATER_SIGNING_PRIVATE_KEY, or place it at ${DEFAULT_KEY_PATH}`
    );
}

function classifyInstaller(name) {
    const lower = name.toLowerCase();
    if (lower.endsWith('.exe')) {
        return { platform: 'win32', arch: lower.includes('arm64') ? 'arm64' : 'x64' };
    }
    if (lower.endsWith('.dmg')) {
        if (lower.includes('arm64')) return { platform: 'darwin', arch: 'arm64' };
        if (lower.includes('x64')) return { platform: 'darwin', arch: 'x64' };
    }
    return null;
}

function sha256File(filePath) {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        fs.createReadStream(filePath)
            .on('data', chunk => hash.update(chunk))
            .on('error', reject)
            .on('end', () => resolve(hash.digest('hex')));
    });
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    const privPem = loadPrivateKey(opts.keyPath);

    const entries = fs.readdirSync(opts.artifactsDir).sort();
    const assets = [];
    for (const name of entries) {
        const info = classifyInstaller(name);
        if (!info) continue;
        const fullPath = path.join(opts.artifactsDir, name);
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size <= 0) continue;
        const sha256 = await sha256File(fullPath);
        const url = `https://github.com/${GITHUB_REPO}/releases/download/${encodeURIComponent(opts.assetTag)}/${encodeURIComponent(name)}`;
        assets.push({
            name,
            url,
            size: stat.size,
            sha256,
            platform: info.platform,
            arch: info.arch,
        });
    }

    if (assets.length === 0) {
        throw new Error(`No .exe or .dmg installer artifacts found in ${opts.artifactsDir}`);
    }

    const payload = {
        schema: 1,
        version: opts.version,
        tag: opts.releaseTag,
        publishedAt: new Date().toISOString(),
        releaseNotes: `https://github.com/${GITHUB_REPO}/releases/tag/${encodeURIComponent(opts.releaseTag)}`,
        assets,
    };
    if (opts.mirrors !== null) {
        payload.mirrors = opts.mirrors;
    }

    const message = Buffer.from(RELEASE_MANIFEST_DOMAIN + canonicalJson(payload), 'utf8');
    const signature = crypto.sign(null, message, privPem).toString('base64');

    const pubKey = crypto.createPublicKey(privPem);
    if (!crypto.verify(null, message, pubKey, Buffer.from(signature, 'base64'))) {
        throw new Error('Self-verification failed');
    }

    const signed = {
        payload,
        keyId: opts.keyId,
        signature,
    };

    fs.mkdirSync(opts.outDir, { recursive: true });
    fs.writeFileSync(
        path.join(opts.outDir, 'update-manifest.json'),
        JSON.stringify(signed, null, 2) + '\n',
        'utf8',
    );

    const sums = assets.map(a => `${a.sha256}  ${a.name}`).join('\n') + '\n';
    fs.writeFileSync(path.join(opts.outDir, 'SHA256SUMS.txt'), sums, 'utf8');

    const rows = assets.map(a => {
        const label = a.platform === 'win32'
            ? `Windows (${a.arch})`
            : `macOS (${a.arch === 'arm64' ? 'Apple Silicon' : 'Intel'})`;
        return `| ${label} | [${a.name}](${a.url}) | \`${a.sha256}\` |`;
    }).join('\n');

    const notes = [
        `## 安装包下载（${opts.releaseTag}）`,
        '',
        '> **安全提示**：v1.0.1–v1.2.7 旧版内置更新器未校验安装包完整性，已通过将安装包托管在独立分发标签 \`' + opts.assetTag + '\` 来阻止旧版客户端触发不安全镜像下载。',
        '> 请从下方表格直接下载对应平台安装包，并在安装前核对 SHA-256；升级到本版本及之后，应用内更新均经过 Ed25519 签名与 SHA-256 强制校验。',
        '',
        '| 平台 | 安装包 | SHA-256 |',
        '|---|---|---|',
        rows,
        '',
    ].join('\n');
    fs.writeFileSync(path.join(opts.outDir, 'RELEASE_NOTES_DOWNLOADS.md'), notes, 'utf8');

    const pubFp = crypto.createHash('sha256').update(pubKey.export({ type: 'spki', format: 'der' })).digest('hex');
    console.log(`Signed ${assets.length} asset(s) for ${opts.releaseTag} (keyId=${opts.keyId}, pub=${pubFp.slice(0, 16)}...)`);
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
