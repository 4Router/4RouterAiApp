#!/usr/bin/env node
/*
 * Sign remote-config.json with the Ed25519 signing private key.
 *
 * Usage:
 *   node scripts/sign-remote-config.mjs [--bump] [--revision N] [--key path] [--key-id v1] [--file path]
 *
 * Key resolution order:
 *   1. --key <path>
 *   2. UPDATER_SIGNING_PRIVATE_KEY environment variable (PEM text)
 *   3. ~/.config/4routerai/signing-key.pem
 */
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const REMOTE_CONFIG_DOMAIN = '4routerai-remote-config-v1\n';
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_FILE = path.resolve(__dirname, '..', 'remote-config.json');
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
    const opts = { bump: false, revision: null, keyPath: null, keyId: 'v1', file: DEFAULT_FILE };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--bump') opts.bump = true;
        else if (arg === '--revision') opts.revision = Number(argv[++i]);
        else if (arg === '--key') opts.keyPath = argv[++i];
        else if (arg === '--key-id') opts.keyId = argv[++i];
        else if (arg === '--file') opts.file = path.resolve(argv[++i]);
        else throw new Error(`Unknown argument: ${arg}`);
    }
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

const opts = parseArgs(process.argv.slice(2));
const privPem = loadPrivateKey(opts.keyPath);
const raw = JSON.parse(fs.readFileSync(opts.file, 'utf8'));

const payload = {};
for (const [k, v] of Object.entries(raw)) {
    if (k === '_sig') continue;
    payload[k] = v;
}

const existingRev = Number.isSafeInteger(payload.revision) && payload.revision >= 1 ? payload.revision : 0;
if (opts.revision !== null) {
    if (!Number.isSafeInteger(opts.revision) || opts.revision < 1) {
        throw new Error(`Invalid --revision: ${opts.revision}`);
    }
    payload.revision = opts.revision;
} else if (opts.bump) {
    payload.revision = existingRev + 1;
} else {
    payload.revision = existingRev >= 1 ? existingRev : 1;
}

// Keep `revision` first in the file for readability while preserving other keys.
const orderedPayload = { revision: payload.revision };
for (const [k, v] of Object.entries(payload)) {
    if (k === 'revision') continue;
    orderedPayload[k] = v;
}

const message = Buffer.from(REMOTE_CONFIG_DOMAIN + canonicalJson(orderedPayload), 'utf8');
const signature = crypto.sign(null, message, privPem).toString('base64');

// Self-verify immediately against the derived public key.
const pubKey = crypto.createPublicKey(privPem);
if (!crypto.verify(null, message, pubKey, Buffer.from(signature, 'base64'))) {
    throw new Error('Self-verification failed');
}

const signed = {
    ...orderedPayload,
    _sig: {
        keyId: opts.keyId,
        signature,
    },
};

fs.writeFileSync(opts.file, JSON.stringify(signed, null, 4) + '\n', 'utf8');
const pubFp = crypto.createHash('sha256').update(pubKey.export({ type: 'spki', format: 'der' })).digest('hex');
console.log(`Signed ${opts.file} (revision=${signed.revision}, keyId=${opts.keyId}, pub=${pubFp.slice(0, 16)}...)`);
