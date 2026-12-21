/*
 * Guards ToolManager's npm update path for slow and filtered networks.
 *
 * The platform tarballs are big (claude-code-win32-x64 ~136 MB,
 * codex-win32-x64 ~173 MB): a 2-minute exec timeout killed every install
 * below ~1.2 MB/s, the settings-page proxy never reached npm, and the
 * official registry — reachable but crawling from mainland China — was
 * always tried first. Without a proxy, npmmirror now goes first.
 *
 * npm is never spawned: ToolManager.runFile is stubbed, so this checks the
 * exact argv / options handed to npm and the registry order it walks.
 *
 *   node scripts/verify-tool-update.cjs
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), '4router-toolupdate-'));
if (process.platform === 'win32') {
    process.env.APPDATA = APPDATA;
} else {
    process.env.HOME = APPDATA;
    delete process.env.XDG_CONFIG_HOME;
}

const { ToolManager } = require('../dist/main/tool-manager');
const plan = require('../dist/main/npm-install-plan');
const { OFFICIAL_REGISTRY: OFFICIAL, CHINA_MIRROR_REGISTRY: MIRROR } = plan;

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

const PROXY = 'http://127.0.0.1:7890';
const PKG = '@anthropic-ai/claude-code';
const PLATFORM_PKG = `claude-code-${os.platform()}-${os.arch()}`;
const PLATFORM_FULL = `@anthropic-ai/${PLATFORM_PKG}`;

function argAfter(args, flag) {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
}

/** Minimal bundled-tools tree: only existsSync matters for path resolution. */
function makeBundledTools(name) {
    const root = path.join(APPDATA, name);
    const files = [
        ['node-runtime', os.platform() === 'win32' ? 'node.exe' : 'node'],
        ['node-runtime', 'node_modules', 'npm', 'bin', 'npm-cli.js'],
    ];
    for (const parts of files) {
        const file = path.join(root, ...parts);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '');
    }
    return root;
}

function makeStore(values = {}) {
    return {
        getApiKey: () => '',
        getBaseUrl: () => '',
        getModel: () => '',
        get: (key) => values[key],
    };
}

/** Write an installed claude-code (and, unless `platform` is false, its native package). */
function writeInstalled(root, version, platform = version) {
    const scope = path.join(root, 'claude-code', 'node_modules', '@anthropic-ai');
    fs.mkdirSync(path.join(scope, 'claude-code'), { recursive: true });
    fs.writeFileSync(path.join(scope, 'claude-code', 'cli.js'), '');
    fs.writeFileSync(path.join(scope, 'claude-code', 'package.json'), JSON.stringify({ name: PKG, version }));
    const platformDir = path.join(scope, PLATFORM_PKG);
    fs.rmSync(platformDir, { recursive: true, force: true });
    if (platform) {
        fs.mkdirSync(platformDir, { recursive: true });
        fs.writeFileSync(path.join(platformDir, 'package.json'), JSON.stringify({ name: PLATFORM_FULL, version: platform }));
    }
}

/**
 * ToolManager with a fake npm.
 *   views:    { [registry]: { version, delayMs, optional } } — version null = unreachable;
 *             optional: false makes `npm view … optionalDependencies` fail
 *   installs: queue of (registry, args) => error | null | 'drop-platform' for each
 *             install call. 'drop-platform' is the platform tarball failing to
 *             download, with npm's real semantics: as an optional dependency it
 *             is skipped (exit 0, old binary gone); named explicitly it fails
 *             the install and npm rolls back.
 *   installed: version already installed before the update
 */
function makeManager({ proxy, views, installs = [], installed, userToolsPath }) {
    const root = makeBundledTools(`tools-${Math.random().toString(36).slice(2)}`);
    if (installed) writeInstalled(root, installed);
    const manager = new ToolManager(root, makeStore({ proxy }), userToolsPath);
    const installRoot = userToolsPath || root;
    const calls = [];
    manager.runFile = (file, args, options, callback) => {
        const npmArgs = args.slice(1);
        const registry = argAfter(npmArgs, '--registry');
        const call = { command: npmArgs[0], args: npmArgs, options, registry };
        calls.push(call);
        if (call.command === 'view' && npmArgs.includes('optionalDependencies')) {
            const view = views[registry] || {};
            const version = npmArgs[1].slice(PKG.length + 1);
            setImmediate(() => view.version && view.optional !== false
                ? callback(null, JSON.stringify({ [PLATFORM_FULL]: version, '@anthropic-ai/claude-code-other': version }), '')
                : callback(Object.assign(new Error('Command failed: npm view'), { code: 1 }), '', 'E404'));
            return;
        }
        if (call.command === 'view') {
            const view = views[registry] || { version: null, delayMs: 0 };
            setTimeout(() => view.version
                ? callback(null, `${view.version}\n`, '')
                : callback(Object.assign(new Error('Command failed: npm view'), { code: 1 }), '', 'ETIMEDOUT'),
            view.delayMs);
            return;
        }
        const behaviour = installs.shift() || (() => null);
        let error = behaviour(registry, npmArgs);
        const version = npmArgs[1].slice(PKG.length + 1);
        const explicitPlatform = npmArgs.some(a => a.startsWith(`${PLATFORM_FULL}@`));
        if (error === 'drop-platform') {
            if (explicitPlatform) {
                // Hard dependency failed to download: npm errors out and rolls back.
                error = Object.assign(new Error('Command failed: npm install'), { code: 1, message: 'npm error ECONNRESET' });
            } else {
                // Optional dependency: skipped, exit 0, new main package, no binary.
                writeInstalled(installRoot, version, false);
                error = null;
            }
        } else if (!error) {
            // What a real install leaves behind: the package and its platform binary.
            writeInstalled(installRoot, version);
        }
        setImmediate(() => callback(error, '', error ? 'npm error' : ''));
    };
    const installCalls = () => calls.filter(c => c.command === 'install');
    return { manager, calls, installCalls, root };
}

const probe = (registry, version, elapsedMs) => ({ registry, version, elapsedMs });
const timeoutError = () => Object.assign(new Error('Command failed: node npm-cli.js install'),
    { killed: true, signal: 'SIGTERM', code: null });

async function main() {
    console.log('\n[1] Install timeout covers a ~150 MB tarball on a slow link');
    check('timeout >= 30 minutes', plan.NPM_INSTALL_TIMEOUT_MS >= 30 * 60 * 1000,
        String(plan.NPM_INSTALL_TIMEOUT_MS));
    // 173 MB (codex-win32-x64) inside the cap needs at most ~100 KB/s.
    const neededKBps = 173 * 1024 / (plan.NPM_INSTALL_TIMEOUT_MS / 1000);
    check('173 MB finishes at <= 100 KB/s', neededKBps <= 100, `${neededKBps.toFixed(0)} KB/s`);
    check('timeout kill recognised', plan.isTimeoutKill(timeoutError()));
    check('maxBuffer kill is not a timeout', !plan.isTimeoutKill(Object.assign(new Error('x'),
        { killed: true, code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' })));
    check('ordinary failure is not a timeout', !plan.isTimeoutKill(Object.assign(new Error('x'), { code: 1 })));
    check('timeout message is in Chinese and names the cap',
        /下载超时（30 分钟内未完成）/.test(plan.describeInstallTimeout()), plan.describeInstallTimeout());

    console.log('\n[2] npm argv');
    const bare = plan.buildNpmInstallArgs([`${PKG}@2.1.200`], OFFICIAL);
    check('installs the pinned spec', bare[0] === 'install' && bare[1] === `${PKG}@2.1.200`, bare.join(' '));
    check('--registry set', argAfter(bare, '--registry') === OFFICIAL);
    check('no proxy flags without a proxy', !bare.includes('--proxy') && !bare.includes('--https-proxy'));
    check('--fetch-retries raised above the default 2', Number(argAfter(bare, '--fetch-retries')) > 2);
    check('stalled requests given up on well before npm\'s 5-minute default',
        Number(argAfter(bare, '--fetch-timeout')) <= 2 * 60 * 1000, argAfter(bare, '--fetch-timeout'));
    check('audit/fund round-trips skipped', bare.includes('--no-audit') && bare.includes('--no-fund'));
    const proxiedEnv = plan.buildNpmProxyEnv(` ${PROXY} `);
    check('proxy passed via npm_config_proxy (trimmed)', proxiedEnv.npm_config_proxy === PROXY, JSON.stringify(proxiedEnv));
    check('proxy passed via npm_config_https_proxy', proxiedEnv.npm_config_https_proxy === PROXY);
    check('proxy passed via HTTP(S)_PROXY', proxiedEnv.HTTP_PROXY === PROXY && proxiedEnv.HTTPS_PROXY === PROXY);
    check('proxy never placed on argv', !bare.includes('--proxy') && !bare.includes('--https-proxy'));
    check('blank proxy produces empty env', Object.keys(plan.buildNpmProxyEnv('  ')).length === 0);

    console.log('\n[3] Registry order (planInstall)');
    const order = (official, mirror, viaProxy) => {
        const p = plan.planInstall(official, mirror, viaProxy);
        return `${p.spec} ${p.registries.map(plan.registryLabel).join(' > ')}`;
    };
    let o = order(probe(OFFICIAL, '2.1.200', 100), probe(MIRROR, '2.1.200', 400), false);
    check('no proxy: mirror first even when official answered faster', o === '2.1.200 npmmirror > official registry', o);
    o = order(probe(OFFICIAL, '2.1.200', 900), probe(MIRROR, '2.1.199', 50), false);
    check('no proxy: lagging mirror → its version, from the mirror', o === '2.1.199 npmmirror > official registry', o);
    o = order(probe(OFFICIAL, '2.1.200', 100), probe(MIRROR, null, 15000), false);
    check('no proxy: mirror unreachable → official', o === '2.1.200 official registry > npmmirror', o);
    o = order(probe(OFFICIAL, '2.1.200', 900), probe(MIRROR, '2.1.200', 120), true);
    check('proxy: same version, mirror faster → mirror first', o === '2.1.200 npmmirror > official registry', o);
    o = order(probe(OFFICIAL, '2.1.200', 100), probe(MIRROR, '2.1.200', 400), true);
    check('proxy: same version, official faster → official first', o === '2.1.200 official registry > npmmirror', o);
    o = order(probe(OFFICIAL, '2.1.200', 900), probe(MIRROR, '2.1.199', 50), true);
    check('proxy: lagging mirror → official version, official first', o === '2.1.200 official registry > npmmirror', o);
    o = order(probe(OFFICIAL, null, 15000), probe(MIRROR, '2.1.199', 300), true);
    check('proxy: official unreachable → mirror', o === '2.1.199 npmmirror > official registry', o);
    o = order(probe(OFFICIAL, null, 15000), probe(MIRROR, null, 15000), false);
    check('both unreachable → latest, mirror first', o === 'latest npmmirror > official registry', o);
    check('a timeout is retried on the mirror', plan.retryAfterTimeout(MIRROR));
    check('…but not on the official registry', !plan.retryAfterTimeout(OFFICIAL));

    console.log('\n[3b] What EPERM / EACCES / EBUSY mean (classifyFsFailure)');
    // Verbatim from the field: a machine-wide install under Program Files.
    const programFiles = [
        'npm error code EPERM',
        'npm error syscall mkdir',
        "npm error path C:\\Program Files\\4RouterAi\\resources\\bundled-tools\\claude-code\\node_modules\\@anthropic-ai\\.claude-code-eMfe0VVG",
        'npm error errno -4048',
    ].join('\n');
    check('mkdir EPERM → no permission', plan.classifyFsFailure(programFiles) === 'no-permission');
    check('rename EPERM → locked', plan.classifyFsFailure('npm error code EPERM\nnpm error syscall rename') === 'locked');
    check('unlink EPERM → locked', plan.classifyFsFailure('npm ERR! code EPERM\nnpm ERR! syscall unlink') === 'locked');
    check('EBUSY → locked', plan.classifyFsFailure('npm error code EBUSY') === 'locked');
    check('EACCES → no permission', plan.classifyFsFailure('npm error code EACCES') === 'no-permission');
    check('EPERM without a syscall → either', plan.classifyFsFailure('EPERM: operation not permitted') === 'locked-or-no-permission');
    check('network errors are none of these', plan.classifyFsFailure('npm error code ECONNRESET') === null);

    console.log('\n[4] updateTool: proxy, timeout and order reach npm');
    {
        const { manager, calls, installCalls } = makeManager({
            proxy: PROXY,
            views: {
                [OFFICIAL]: { version: '2.1.200', delayMs: 80 },
                [MIRROR]: { version: '2.1.200', delayMs: 5 },
            },
        });
        const result = await manager.updateTool('claude-code');
        const views = calls.filter(c => c.command === 'view' && !c.args.includes('optionalDependencies'));
        const installs = installCalls();
        check('update succeeds', result.success, result.error);
        check('reports the installed version', result.version === '2.1.200', result.version);
        check('both registries probed', views.length === 2
            && views.some(v => v.registry === OFFICIAL) && views.some(v => v.registry === MIRROR));
        check('probes receive proxy via env (not argv)', views.every(v =>
            v.options.env.npm_config_proxy === PROXY
            && v.options.env.npm_config_https_proxy === PROXY
            && !v.args.includes('--proxy') && !v.args.includes('--https-proxy')));
        check('single install', installs.length === 1, String(installs.length));
        check('platform package named explicitly at the same version',
            installs[0]?.args[2] === `${PLATFORM_FULL}@2.1.200`, installs[0]?.args.slice(0, 3).join(' '));
        check('faster mirror used first', installs[0]?.registry === MIRROR, installs[0]?.registry);
        check('pinned to the probed version', installs[0]?.args[1] === `${PKG}@2.1.200`, installs[0]?.args[1]);
        check('install receives proxy via env (not argv)',
            installs[0]?.options.env.npm_config_proxy === PROXY
            && installs[0]?.options.env.npm_config_https_proxy === PROXY
            && !installs[0]?.args.includes('--proxy'));
        check('install timeout is the named constant',
            installs[0]?.options.timeout === plan.NPM_INSTALL_TIMEOUT_MS, String(installs[0]?.options.timeout));
    }
    {
        const { manager, calls } = makeManager({
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 0 } },
        });
        await manager.updateTool('claude-code');
        check('no proxy env or flags when no proxy is configured',
            calls.every(c => !c.args.includes('--proxy') && !c.options.env.npm_config_proxy));
    }

    console.log('\n[5] updateTool: fallback rules');
    {
        // Mirror leads but hasn't synced the version yet → official.
        const { manager, installCalls } = makeManager({
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 60 }, [MIRROR]: { version: '2.1.200', delayMs: 0 } },
            installs: [() => Object.assign(new Error('Command failed'), { code: 1, message: 'ETARGET No matching version' })],
        });
        const result = await manager.updateTool('claude-code');
        const installs = installCalls();
        check('ETARGET on mirror falls back to official', result.success
            && installs.length === 2 && installs[1].registry === OFFICIAL, JSON.stringify(installs.map(i => i.registry)));
        check('fallback keeps the pinned version', installs[1]?.args[1] === `${PKG}@2.1.200`);
    }
    {
        // Through a proxy the official registry answered first, then crawled.
        const { manager, installCalls } = makeManager({
            proxy: PROXY,
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 30 } },
            installs: [timeoutError],
        });
        const result = await manager.updateTool('claude-code');
        const installs = installCalls();
        check('official timeout is retried on the mirror', result.success && installs.length === 2
            && installs[0].registry === OFFICIAL && installs[1].registry === MIRROR,
            JSON.stringify(installs.map(i => i.registry)));
    }
    {
        const { manager, installCalls } = makeManager({
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 30 } },
            installs: [timeoutError],
        });
        const result = await manager.updateTool('claude-code');
        check('mirror timeout is not retried on the official registry', installCalls().length === 1,
            String(installCalls().length));
        check('timeout error is readable', !result.success && /下载超时/.test(result.error || ''), result.error);
        check('timeout error mentions the proxy setting', /代理/.test(result.error || ''));
        check('no raw "Command failed" in the timeout error', !/Command failed/.test(result.error || ''));
    }
    {
        const { manager, installCalls } = makeManager({
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 30 } },
            installs: [() => Object.assign(new Error('Command failed'), { code: 1, message: 'EPERM: operation not permitted' })],
        });
        const result = await manager.updateTool('claude-code');
        check('permission error is not retried', !result.success && installCalls().length === 1,
            String(installCalls().length));
        check('…and an unclear EPERM names both causes', /文件被占用或没有写入权限/.test(result.error || ''), result.error);
    }
    {
        // The field report: npm's own mkdir under Program Files.
        const { manager, installCalls } = makeManager({
            installed: '2.1.100',
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 30 } },
            installs: [() => Object.assign(new Error('Command failed'), { code: 1,
                message: 'npm error code EPERM\nnpm error syscall mkdir\nnpm error errno -4048' })],
        });
        const result = await manager.updateTool('claude-code');
        check('mkdir EPERM is reported as a permission problem', /安装目录没有写入权限/.test(result.error || '')
            && /重新安装/.test(result.error || ''), result.error);
        check('…not as locked files', !/文件被占用/.test(result.error || ''), result.error);
        check('…and the old version is still usable', /已保留原来的版本 2\.1\.100/.test(result.error || ''));
        check('…without a second attempt', installCalls().length === 1);
    }
    if (os.platform() !== 'win32' && process.getuid?.() !== 0) {
        // An unwritable install dir is caught before any network round trip.
        const { manager, calls } = makeManager({
            installed: '2.1.100',
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 0 } },
        });
        const scope = path.join(manager.bundledToolsPath, 'claude-code', 'node_modules', '@anthropic-ai');
        fs.chmodSync(scope, 0o555);
        const result = await manager.updateTool('claude-code');
        fs.chmodSync(scope, 0o755);
        check('read-only tool dir: no npm call at all', calls.length === 0, String(calls.length));
        check('read-only tool dir: told why', !result.success && /安装目录没有写入权限/.test(result.error || ''), result.error);
    }
    {
        // Even if npm echoes the proxy URL from env inside its stderr, redact it —
        // and credentials never enter argv in the first place.
        const credProxy = 'http://user:secret@127.0.0.1:7890';
        const failure = (registry, args) => Object.assign(
            new Error(`Command failed: node npm-cli.js ${args.join(' ')}\nnpm error proxy ${credProxy} ECONNRESET`), { code: 1 });
        const { manager, installCalls } = makeManager({
            proxy: credProxy,
            views: { [OFFICIAL]: { version: null, delayMs: 0 }, [MIRROR]: { version: null, delayMs: 0 } },
            installs: [failure, failure],
        });
        const result = await manager.updateTool('claude-code');
        const installs = installCalls();
        check('both registries tried when nothing pinned', installs.length === 2
            && installs[0].registry === MIRROR && installs[1].registry === OFFICIAL,
            JSON.stringify(installs.map(i => i.registry)));
        check('unpinned install uses @latest', installs[0]?.args[1] === `${PKG}@latest`);
        check('proxy credentials never appear in argv',
            installs.every(i => !i.args.join(' ').includes('secret')));
        check('combined error names both registries', /npmmirror/.test(result.error || '')
            && /official registry/.test(result.error || ''), result.error);
        check('proxy credentials redacted from the error', !/secret/.test(result.error || '')
            && /<proxy>/.test(result.error || ''), result.error);
    }

    console.log('\n[6] Weak link drops the ~150 MB platform tarball');
    {
        const unit = plan.platformPackageName('@openai/codex', 'win32', 'x64');
        check('codex platform package name', unit === '@openai/codex-win32-x64', unit);
        check('no platform package for unknown platforms', plan.platformPackageName(PKG, 'freebsd', 'x64') === null);
        const alias = plan.platformInstallSpec({ '@openai/codex-win32-x64': 'npm:@openai/codex@0.164.0-win32-x64' }, unit);
        check('codex alias spec kept intact', alias === '@openai/codex-win32-x64@npm:@openai/codex@0.164.0-win32-x64', alias);
        check('missing entry → null', plan.platformInstallSpec({}, unit) === null && plan.platformInstallSpec(null, unit) === null);
        check('alias version matches its main version', plan.platformVersionMatches('0.164.0-win32-x64', '0.164.0'));
        check('older platform build does not match', !plan.platformVersionMatches('2.1.309', '2.1.310'));
    }
    {
        // The bug from the field: exit 0, new main package, no native binary.
        const { manager, installCalls } = makeManager({
            installed: '2.1.100',
            views: {
                [OFFICIAL]: { version: '2.1.200', delayMs: 50, optional: false },
                [MIRROR]: { version: '2.1.200', delayMs: 0, optional: false },
            },
            installs: [() => 'drop-platform', () => 'drop-platform'],
        });
        const result = await manager.updateTool('claude-code');
        check('without an explicit platform spec the drop is caught, not reported as success',
            !result.success, JSON.stringify(result).slice(0, 200));
        check('…and retried once against the official registry', installCalls().length === 2,
            String(installCalls().length));
        const status = manager.listTools().find(t => t.id === 'claude-code');
        check('tool flagged as broken so the UI offers a repair', status.broken === true);
        check('error tells the user to retry the repair', /点击版本号重试修复/.test(result.error || ''), result.error);
    }
    {
        const { manager, installCalls } = makeManager({
            installed: '2.1.100',
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 50 }, [MIRROR]: { version: '2.1.200', delayMs: 0 } },
            installs: [() => 'drop-platform', () => 'drop-platform'],
        });
        const result = await manager.updateTool('claude-code');
        const status = manager.listTools().find(t => t.id === 'claude-code');
        check('explicit platform spec → install fails instead of half-succeeding', !result.success);
        check('both registries tried', installCalls().length === 2, String(installCalls().length));
        check('npm rolled back: previous version still installed and runnable',
            status.version === '2.1.100' && status.broken === false, JSON.stringify(status));
        check('user told the old version is still usable', /已保留原来的版本 2\.1\.100/.test(result.error || ''), result.error);
    }
    {
        // Repairing a tool left broken by an earlier update.
        const { manager, installCalls } = makeManager({
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 10 } },
        });
        writeInstalled(manager.bundledToolsPath, '2.1.200', false);
        check('half-installed tool detected as broken', manager.listTools().find(t => t.id === 'claude-code').broken === true);
        const result = await manager.updateTool('claude-code');
        check('clicking update repairs it', result.success
            && manager.listTools().find(t => t.id === 'claude-code').broken === false, JSON.stringify(result));
    }
    {
        const { manager, installCalls } = makeManager({
            installed: '2.1.100',
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 30 } },
            installs: [() => Object.assign(new Error('Command failed'), { code: 1, message: 'npm error EBUSY: resource busy or locked' })],
        });
        const result = await manager.updateTool('claude-code');
        check('locked binary (EBUSY) is not retried on the other registry', installCalls().length === 1);
        check('…and the user is told to close the running tabs', /请关闭所有 Claude Code 标签页/.test(result.error || ''), result.error);
    }
    {
        // A platform directory left without its package.json is not "installed".
        const { manager } = makeManager({ installed: '2.1.100', views: {} });
        const platformDir = path.join(manager.bundledToolsPath, 'claude-code', 'node_modules', '@anthropic-ai', PLATFORM_PKG);
        fs.rmSync(path.join(platformDir, 'package.json'));
        check('bare platform directory counts as broken', manager.listTools().find(t => t.id === 'claude-code').broken === true);
    }

    console.log('\n[7] checkUpdate agrees with updateTool on the version');
    {
        const { manager, calls } = makeManager({
            proxy: PROXY,
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 50 }, [MIRROR]: { version: '2.1.199', delayMs: 0 } },
        });
        manager.getToolStatus('claude-code').version = '2.1.100';
        const info = await manager.checkUpdate('claude-code');
        check('official latest wins over a lagging mirror', info.latestVersion === '2.1.200', info.latestVersion);
        check('update offered', info.hasUpdate === true);
        check('check probes receive proxy via env (not argv)',
            calls.every(c => c.options.env.npm_config_proxy === PROXY && !c.args.includes('--proxy')));
    }
    {
        const { manager } = makeManager({
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 50 }, [MIRROR]: { version: '2.1.199', delayMs: 0 } },
        });
        manager.getToolStatus('claude-code').version = '2.1.100';
        const info = await manager.checkUpdate('claude-code');
        check('no proxy: the mirror\'s version is offered (that is where it comes from)', info.latestVersion === '2.1.199',
            info.latestVersion);
    }

    console.log('\n[8] macOS userToolsPath (writable updates outside read-only bundledToolsPath)');
    {
        const userTools = path.join(APPDATA, `user-tools-first-${Math.random().toString(36).slice(2)}`);
        const { manager, root, installCalls } = makeManager({
            installed: '2.1.100',
            userToolsPath: userTools,
            views: { [OFFICIAL]: { version: '2.1.200', delayMs: 0 }, [MIRROR]: { version: '2.1.200', delayMs: 0 } },
        });
        const lockBundled = os.platform() !== 'win32' && process.getuid?.() !== 0;
        if (lockBundled) fs.chmodSync(root, 0o555);
        const result = await manager.updateTool('claude-code');
        if (lockBundled) fs.chmodSync(root, 0o755);
        check('first update succeeds into new userToolsPath even when bundledToolsPath is read-only',
            result.success && result.version === '2.1.200', JSON.stringify(result));
        check('npm ran inside userToolsPath, not bundledToolsPath',
            installCalls()[0]?.options.cwd === path.join(userTools, 'claude-code'), installCalls()[0]?.options.cwd);
    }
    {
        const userTools = path.join(APPDATA, `user-tools-drop-${Math.random().toString(36).slice(2)}`);
        const { manager, installCalls } = makeManager({
            installed: '2.1.100',
            userToolsPath: userTools,
            views: {
                [OFFICIAL]: { version: '2.1.200', delayMs: 10, optional: false },
                [MIRROR]: { version: '2.1.200', delayMs: 0, optional: false },
            },
            installs: [() => 'drop-platform', () => 'drop-platform'],
        });
        const result = await manager.updateTool('claude-code');
        const status = manager.listTools().find(t => t.id === 'claude-code');
        check('dropped platform package in userToolsPath fails (not masked by healthy bundled copy)',
            !result.success && installCalls().length === 2, JSON.stringify(result));
        check('bundled copy stays usable after failed userToolsPath update',
            status.version === '2.1.100' && status.broken === false, JSON.stringify(status));
    }
}

main().catch((e) => {
    failed++;
    console.error(e);
}).finally(() => {
    console.log(`\n${failed === 0 ? 'PASS' : 'FAIL'} — ${passed} passed, ${failed} failed`);
    fs.rmSync(APPDATA, { recursive: true, force: true });
    process.exit(failed === 0 ? 0 : 1);
});
