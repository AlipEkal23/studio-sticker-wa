import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'node:crypto';

const MAGIC = Buffer.from('WSV1', 'ascii');

export function packAndEncryptSession(sessionDir, secret) {
    if (!secret) throw new Error('packAndEncryptSession memerlukan kunci rahsia (secret).');
    if (!fs.existsSync(sessionDir)) return null;

    const entries = fs.readdirSync(sessionDir, { withFileTypes: true });
    const files = {};
    let count = 0;

    for (const entry of entries) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const safeName = path.basename(entry.name);
        files[safeName] = fs.readFileSync(path.join(sessionDir, safeName), 'utf8');
        count++;
    }

    if (count === 0) return null;

    const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(files), 'utf8'));
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const key = scryptSync(String(secret), salt, 32);

    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const encrypted = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const authTag = cipher.getAuthTag();

    return Buffer.concat([MAGIC, salt, iv, authTag, encrypted]);
}

export function unpackAndDecryptSession(blob, targetDir, secret) {
    if (!Buffer.isBuffer(blob) || blob.length < 49 || !blob.subarray(0, 4).equals(MAGIC)) {
        throw new Error('Format fail simpanan sesi (vault) tidak sah.');
    }
    const salt = blob.subarray(4, 20);
    const iv = blob.subarray(20, 32);
    const authTag = blob.subarray(32, 48);
    const ciphertext = blob.subarray(48);

    const key = scryptSync(String(secret), salt, 32);
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(authTag);

    const compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const files = JSON.parse(zlib.gunzipSync(compressed).toString('utf8'));

    fs.mkdirSync(targetDir, { recursive: true });
    let count = 0;
    for (const [name, content] of Object.entries(files)) {
        const safeName = path.basename(name);
        if (!safeName.endsWith('.json')) continue;
        fs.writeFileSync(path.join(targetDir, safeName), String(content), 'utf8');
        count++;
    }
    return count;
}

function hasAuthenticatedCreds(sessionDir) {
    try {
        const credsPath = path.join(sessionDir, 'creds.json');
        if (!fs.existsSync(credsPath)) return false;
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        return Boolean(creds?.registered || String(creds?.me?.id || '').includes(':'));
    } catch {
        return false;
    }
}

export function createGithubSessionVault(opts = {}) {
    const token = String(opts.githubToken ?? process.env.GITHUB_TOKEN ?? '').trim();
    const secret = String(opts.secret ?? process.env.SESSION_SECRET ?? process.env.APP_PIN ?? token).trim();
    const repoName = String(opts.vaultRepoName ?? process.env.VAULT_REPO_NAME ?? 'studio-sticker-session-vault').trim();
    const fetchFn = opts.fetchFn || fetch;

    if (!token) {
        return {
            enabled: false,
            restoreIfMissing: async () => false,
            backup: async () => false,
            clear: async () => false
        };
    }

    let resolvedOwner = null;
    let repoEnsured = false;
    let cachedSha = null;
    let queue = Promise.resolve();

    async function ghApi(url, method = 'GET', bodyObj = undefined) {
        const res = await fetchFn(url, {
            method,
            headers: {
                Authorization: `Bearer ${token}`,
                Accept: 'application/vnd.github+json',
                'User-Agent': 'StudioStickerSessionVault/1.0',
                ...(bodyObj ? { 'Content-Type': 'application/json' } : {})
            },
            body: bodyObj ? JSON.stringify(bodyObj) : undefined
        });
        const text = await res.text();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        return { status: res.status, ok: res.ok, json, text };
    }

    async function ensurePrivateRepo() {
        if (resolvedOwner && repoEnsured) return `${resolvedOwner}/${repoName}`;
        if (!resolvedOwner) {
            const who = await ghApi('https://api.github.com/user');
            if (!who.ok || !who.json?.login) {
                throw new Error(`Vault GitHub auth gagal (${who.status})`);
            }
            resolvedOwner = who.json.login;
        }
        if (!repoEnsured) {
            const create = await ghApi('https://api.github.com/user/repos', 'POST', {
                name: repoName,
                description: 'Encrypted private WhatsApp session vault (AES-256-GCM)',
                private: true,
                auto_init: false
            });
            if (!create.ok && create.status !== 422) {
                throw new Error(`Gagal mencipta repo vault peribadi (${create.status})`);
            }
            repoEnsured = true;
        }
        return `${resolvedOwner}/${repoName}`;
    }

    async function fetchRemoteVault() {
        const fullRepo = await ensurePrivateRepo();
        const res = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`);
        if (res.status === 404) {
            cachedSha = null;
            return null;
        }
        if (!res.ok || !res.json?.content) {
            throw new Error(`Gagal memuat turun vault.enc (${res.status})`);
        }
        cachedSha = res.json.sha || null;
        const cleanB64 = String(res.json.content).replace(/\s+/g, '');
        return Buffer.from(cleanB64, 'base64');
    }

    async function restoreIfMissing(sessionDir) {
        if (hasAuthenticatedCreds(sessionDir)) return false;
        try {
            const encryptedBlob = await fetchRemoteVault();
            if (!encryptedBlob) return false;
            const count = unpackAndDecryptSession(encryptedBlob, sessionDir, secret);
            return count > 0;
        } catch (err) {
            console.error('[Vault] Gagal memulihkan sesi awan:', err?.message || err);
            return false;
        }
    }

    function backup(sessionDir) {
        const run = async () => {
            if (!hasAuthenticatedCreds(sessionDir)) return false;
            try {
                const fullRepo = await ensurePrivateRepo();
                const encryptedBlob = packAndEncryptSession(sessionDir, secret);
                if (!encryptedBlob) return false;

                if (!cachedSha) {
                    const existing = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`);
                    if (existing.ok && existing.json?.sha) {
                        cachedSha = existing.json.sha;
                    }
                }

                const putPayload = {
                    message: 'chore: sync encrypted session vault',
                    content: encryptedBlob.toString('base64'),
                    ...(cachedSha ? { sha: cachedSha } : {})
                };

                let putRes = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`, 'PUT', putPayload);
                if (!putRes.ok && (putRes.status === 409 || putRes.status === 422)) {
                    const latest = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`);
                    cachedSha = latest.json?.sha || null;
                    putRes = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`, 'PUT', {
                        ...putPayload,
                        ...(cachedSha ? { sha: cachedSha } : {})
                    });
                }

                if (putRes.ok) {
                    cachedSha = putRes.json?.content?.sha || cachedSha;
                    return true;
                }
                return false;
            } catch (err) {
                console.error('[Vault] Gagal menyimpan sesi awan:', err?.message || err);
                return false;
            }
        };
        const p = queue.then(run, run);
        queue = p.catch(() => {});
        return p;
    }

    function clear() {
        const run = async () => {
            try {
                const fullRepo = await ensurePrivateRepo();
                const existing = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`);
                if (existing.status === 404 || !existing.json?.sha) {
                    cachedSha = null;
                    return true;
                }
                const delRes = await ghApi(`https://api.github.com/repos/${fullRepo}/contents/vault.enc`, 'DELETE', {
                    message: 'chore: clear session vault on logout',
                    sha: existing.json.sha
                });
                cachedSha = null;
                return delRes.ok;
            } catch {
                return false;
            }
        };
        const p = queue.then(run, run);
        queue = p.catch(() => {});
        return p;
    }

    return {
        enabled: true,
        restoreIfMissing,
        backup,
        clear
    };
}
