import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Readable } from 'node:stream';
import { createHash, timingSafeEqual } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import {
    MediaError,
    convertVideoToSticker,
    convertImageToSticker,
    convertMediaToMp3,
    convertToHdJpeg,
    prepareHdStatusVideo
} from './core/media-converter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_UPLOAD_BYTES = 80 * 1024 * 1024; // 80 MB

const MIME_TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.mjs': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.webmanifest': 'application/manifest+json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon'
};

const INLINE_FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#121619"/><rect x="12" y="12" width="40" height="40" rx="8" fill="none" stroke="#10b981" stroke-width="4"/><polygon points="26,22 26,42 42,32" fill="#10b981"/></svg>`;

function sendJson(res, statusCode, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store'
    });
    res.end(body);
}

function sendError(res, statusCode, code, message, details = '', meta = {}) {
    sendJson(res, statusCode, {
        ok: false,
        code,
        message,
        details: String(details || ''),
        timestamp: new Date().toISOString(),
        meta
    });
}

function verifyPin(expectedPin, providedPin) {
    if (!expectedPin) return true;
    const a = createHash('sha256').update(String(expectedPin)).digest();
    const b = createHash('sha256').update(String(providedPin || '')).digest();
    return timingSafeEqual(a, b);
}

async function readJsonBody(req, maxBytes = 64 * 1024) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) {
            throw new MediaError('ERR-BODY-LARGE', 'Saiz permintaan JSON melebihi had.');
        }
        chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch (err) {
        throw new MediaError('ERR-JSON-PARSE', 'Format data JSON tidak sah.', err.message);
    }
}

function parseOptionalNum(val) {
    if (val === null || val === undefined || val === '') return undefined;
    const n = Number(val);
    return Number.isFinite(n) ? n : undefined;
}

function safeExtFromName(fileName = '', mimeType = '') {
    const ext = path.extname(String(fileName)).toLowerCase();
    if (/^\.[a-z0-9]{2,5}$/.test(ext)) return ext;
    if (mimeType.includes('webp')) return '.webp';
    if (mimeType.includes('png')) return '.png';
    if (mimeType.includes('jpeg') || mimeType.includes('jpg')) return '.jpg';
    if (mimeType.includes('audio/ogg')) return '.ogg';
    if (mimeType.includes('audio/mpeg')) return '.mp3';
    return '.mp4';
}

function statusForErrorCode(code = '') {
    if (code === 'ERR-AUTH-PIN') return 401;
    if (code === 'ERR-WA-DISCONNECTED' || code === 'ERR-WA-ALREADY-OPEN') return 409;
    if (code === 'ERR-UPLOAD-TOO-LARGE' || code === 'ERR-BODY-LARGE') return 413;
    if (code.startsWith('ERR-WA-SEND') || code.startsWith('ERR-WA-UPLOAD')) return 502;
    return 400;
}

export function createStudioServer({ engine, appPin = process.env.APP_PIN || '', publicDir } = {}) {
    if (!engine) throw new Error('createStudioServer memerlukan objek engine WhatsApp.');
    const cleanPin = String(appPin || '').trim();
    const resolvedPublicDir = publicDir ? path.resolve(publicDir) : path.join(__dirname, 'public');

    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url || '/', 'http://localhost');
        const pathname = url.pathname;

        try {
            // Health & Status (GET)
            if (req.method === 'GET' && pathname === '/api/health') {
                return sendJson(res, 200, { ok: true, uptimeSec: Math.round(process.uptime()) });
            }

            if (req.method === 'GET' && pathname === '/api/status') {
                const headerPin = req.headers['x-app-pin'] || '';
                const authenticated = verifyPin(cleanPin, headerPin);
                const rawWa = engine.getStatus();
                const safeWa = authenticated
                    ? rawWa
                    : {
                        state: rawWa.state,
                        vaultEnabled: Boolean(rawWa.vaultEnabled),
                        botJid: null,
                        botName: null,
                        qrSvg: null,
                        pairingCode: null,
                        recentErrors: []
                    };
                return sendJson(res, 200, {
                    ok: true,
                    pinRequired: Boolean(cleanPin),
                    authenticated,
                    wa: safeWa
                });
            }

            // Mutating API routes require APP_PIN when configured
            if (pathname.startsWith('/api/')) {
                if (req.method !== 'POST') {
                    return sendError(res, 405, 'ERR-HTTP-METHOD', 'Kaedah HTTP tidak disokong untuk laluan ini.', `${req.method} ${pathname}`);
                }

                const headerPin = req.headers['x-app-pin'] || '';
                if (!verifyPin(cleanPin, headerPin)) {
                    return sendError(
                        res,
                        401,
                        'ERR-AUTH-PIN',
                        'PIN keselamatan diperlukan atau salah. Sila masukkan PIN yang betul pada kotak PIN di atas.',
                        'x-app-pin mismatch',
                        { endpoint: pathname }
                    );
                }

                if (pathname === '/api/wa/pair') {
                    const body = await readJsonBody(req);
                    const result = await engine.requestPairingCode(body.phone);
                    return sendJson(res, 200, { ok: true, code: result.code });
                }

                if (pathname === '/api/wa/reconnect') {
                    await engine.reconnect();
                    return sendJson(res, 200, { ok: true });
                }

                if (pathname === '/api/wa/logout') {
                    await engine.logoutAndReset();
                    return sendJson(res, 200, { ok: true });
                }

                if (pathname === '/api/process') {
                    const contentLength = Number(req.headers['content-length'] || 0);
                    if (contentLength > MAX_UPLOAD_BYTES) {
                        return sendError(
                            res,
                            413,
                            'ERR-UPLOAD-TOO-LARGE',
                            'Saiz fail melebihi had maksimum 65 MB. Sila pilih video yang lebih pendek atau kecil.',
                            `content-length=${contentLength}`,
                            { contentLength }
                        );
                    }

                    let form;
                    try {
                        const webReq = new Request(`http://localhost${req.url}`, {
                            method: 'POST',
                            headers: req.headers,
                            body: Readable.toWeb(req),
                            duplex: 'half'
                        });
                        form = await webReq.formData();
                    } catch (parseErr) {
                        return sendError(
                            res,
                            400,
                            'ERR-UPLOAD-PARSE',
                            'Gagal membaca fail yang dimuat naik. Sila pilih semula fail video atau gambar.',
                            parseErr?.stack || parseErr?.message
                        );
                    }

                    const file = form.get('file');
                    const mode = String(form.get('mode') || 'sound_sticker').trim();
                    const sendToWaFlag = String(form.get('sendToWa') || '').toLowerCase() === 'true';
                    const fitMode = String(form.get('fitMode') || 'crop') === 'fit' ? 'fit' : 'crop';
                    const cropX = parseOptionalNum(form.get('cropX'));
                    const cropY = parseOptionalNum(form.get('cropY'));
                    const cropSize = parseOptionalNum(form.get('cropSize'));
                    const cropW = parseOptionalNum(form.get('cropW'));
                    const cropH = parseOptionalNum(form.get('cropH'));
                    const targetRatio = String(form.get('targetRatio') || '').trim();
                    const startSec = parseOptionalNum(form.get('startSec'));
                    const endSec = parseOptionalNum(form.get('endSec'));
                    const customStickerAuthor = String(form.get('stickerAuthor') || '').trim().slice(0, 60);

                    if (!file || typeof file.arrayBuffer !== 'function') {
                        return sendError(
                            res,
                            400,
                            'ERR-UPLOAD-EMPTY',
                            'Tiada fail gambar atau video dipilih. Sila pilih fail dahulu.',
                            'formData field "file" missing',
                            { mode }
                        );
                    }

                    const validModes = new Set(['sound_sticker', 'image_sticker', 'status_hd', 'mp3', 'hd_image']);
                    if (!validModes.has(mode)) {
                        return sendError(res, 400, 'ERR-MODE-INVALID', `Mod pemprosesan "${mode}" tidak dikenali.`, `mode=${mode}`);
                    }

                    const fileName = String(file.name || 'media');
                    const mimeType = String(file.type || 'application/octet-stream');
                    const fileSize = Number(file.size || 0);
                    const fileMeta = { fileName, mimeType, fileSize, mode, fitMode, cropX, cropY, cropSize, startSec, endSec };

                    if (fileSize === 0) {
                        return sendError(res, 400, 'ERR-UPLOAD-ZERO', 'Fail yang dipilih kosong (0 byte).', 'file.size === 0', fileMeta);
                    }
                    if (fileSize > MAX_UPLOAD_BYTES) {
                        return sendError(res, 413, 'ERR-UPLOAD-TOO-LARGE', 'Saiz fail melebihi had 65 MB.', `file.size=${fileSize}`, fileMeta);
                    }

                    // Jika sedang menyambung semula ('connecting'), tunggu sehingga 7 saat sebelum gagal
                    const needsWhatsApp = mode === 'sound_sticker' || mode === 'image_sticker' || mode === 'status_hd' || (mode === 'mp3' && sendToWaFlag);
                    let waStatus = engine.getStatus();
                    if (needsWhatsApp && waStatus.state === 'connecting' && typeof engine.waitForOpen === 'function') {
                        await engine.waitForOpen(7000);
                        waStatus = engine.getStatus();
                    }
                    if (needsWhatsApp && waStatus.state !== 'open') {
                        return sendError(
                            res,
                            409,
                            'ERR-WA-DISCONNECTED',
                            'WhatsApp belum tersambung lagi! Sila imbas Kod QR atau masukkan Kod Pairing 8-Digit pada panel sambungan yang terbuka di atas.',
                            `waState=${waStatus.state}`,
                            fileMeta
                        );
                    }

                    const crop = fitMode === 'fit'
                        ? { fitMode: 'fit' }
                        : (cropSize && cropSize > 0 ? { x: cropX ?? 0, y: cropY ?? 0, size: cropSize, fitMode: 'crop' } : { fitMode: 'crop' });

                    const rawBuffer = Buffer.from(await file.arrayBuffer());
                    const ext = safeExtFromName(fileName, mimeType);
                    const tmpFile = path.join(os.tmpdir(), `studio_up_${Date.now()}_${Math.random().toString(36).slice(2, 7)}${ext}`);

                    try {
                        fs.writeFileSync(tmpFile, rawBuffer);
                        const authorName = customStickerAuthor || 'Alif Ekal';

                        if (mode === 'sound_sticker') {
                            const converted = await convertVideoToSticker(tmpFile, {
                                crop,
                                startSec,
                                endSec,
                                author: authorName
                            });
                            const sent = await engine.sendSoundStickerToOwner(
                                converted.webpBuffer,
                                converted.oggBuffer,
                                converted.durationSec
                            );
                            const b64 = converted.webpBuffer.toString('base64');
                            return sendJson(res, 200, {
                                ok: true,
                                mode,
                                sentToWa: true,
                                targetJid: sent.jid,
                                previewDataUrl: `data:image/webp;base64,${b64}`,
                                downloadDataUrl: `data:image/webp;base64,${b64}`,
                                downloadFileName: `SoundSticker_${Date.now()}.webp`,
                                stats: {
                                    sizeBytes: converted.webpBuffer.length,
                                    durationSec: converted.durationSec,
                                    frames: converted.frames,
                                    hasAudio: converted.hasAudio,
                                    author: authorName
                                }
                            });
                        }

                        if (mode === 'image_sticker') {
                            const converted = await convertImageToSticker(tmpFile, {
                                crop,
                                author: authorName
                            });
                            const sent = await engine.sendImageStickerToOwner(converted.webpBuffer);
                            const b64 = converted.webpBuffer.toString('base64');
                            return sendJson(res, 200, {
                                ok: true,
                                mode,
                                sentToWa: true,
                                targetJid: sent.jid,
                                previewDataUrl: `data:image/webp;base64,${b64}`,
                                downloadDataUrl: `data:image/webp;base64,${b64}`,
                                downloadFileName: `Sticker_${Date.now()}.webp`,
                                stats: {
                                    sizeBytes: converted.webpBuffer.length,
                                    author: authorName
                                }
                            });
                        }

                        if (mode === 'status_hd') {
                            const cropRect = (cropW && cropH && cropW > 0 && cropH > 0)
                                ? { x: cropX ?? 0, y: cropY ?? 0, w: cropW, h: cropH }
                                : undefined;
                            const prepared = await prepareHdStatusVideo(tmpFile, { startSec, endSec, cropRect, targetRatio });
                            const sent = await engine.sendHdVideoToOwner(prepared.mp4Buffer, {
                                thumbBuffer: prepared.thumbBuffer,
                                width: prepared.width,
                                height: prepared.height,
                                durationSec: prepared.durationSec
                            });
                            return sendJson(res, 200, {
                                ok: true,
                                mode,
                                sentToWa: true,
                                targetJid: sent.jid,
                                stats: {
                                    sizeBytes: prepared.mp4Buffer.length,
                                    width: prepared.width,
                                    height: prepared.height,
                                    durationSec: prepared.durationSec,
                                    streamCopied: prepared.streamCopied
                                }
                            });
                        }

                        if (mode === 'mp3') {
                            const converted = await convertMediaToMp3(tmpFile, { startSec, endSec });
                            let sent = null;
                            if (sendToWaFlag) {
                                sent = await engine.sendMp3ToOwner(converted.mp3Buffer, converted.durationSec, false);
                            }
                            const b64 = converted.mp3Buffer.toString('base64');
                            return sendJson(res, 200, {
                                ok: true,
                                mode,
                                sentToWa: Boolean(sent),
                                targetJid: sent?.jid || null,
                                downloadDataUrl: `data:audio/mpeg;base64,${b64}`,
                                downloadFileName: `Audio_${Date.now()}_${converted.durationSec}s.mp3`,
                                stats: {
                                    sizeBytes: converted.mp3Buffer.length,
                                    durationSec: converted.durationSec
                                }
                            });
                        }

                        if (mode === 'hd_image') {
                            const converted = await convertToHdJpeg(rawBuffer, { crop });
                            const b64 = converted.jpegBuffer.toString('base64');
                            return sendJson(res, 200, {
                                ok: true,
                                mode,
                                sentToWa: false,
                                previewDataUrl: `data:image/jpeg;base64,${b64}`,
                                downloadDataUrl: `data:image/jpeg;base64,${b64}`,
                                downloadFileName: `Gambar_HD_${Date.now()}.jpg`,
                                stats: {
                                    sizeBytes: converted.jpegBuffer.length,
                                    width: 1024,
                                    height: 1024
                                }
                            });
                        }
                    } catch (procErr) {
                        if (procErr instanceof MediaError) {
                            return sendError(
                                res,
                                statusForErrorCode(procErr.code),
                                procErr.code,
                                procErr.message,
                                procErr.details || procErr.stack,
                                { ...fileMeta, ...(procErr.meta || {}) }
                            );
                        }
                        return sendError(
                            res,
                            500,
                            'ERR-PROCESS-UNEXPECTED',
                            'Ralat tidak dijangka semasa memproses fail media anda.',
                            procErr?.stack || procErr?.message || String(procErr),
                            fileMeta
                        );
                    } finally {
                        if (fs.existsSync(tmpFile)) {
                            try { fs.unlinkSync(tmpFile); } catch {}
                        }
                    }
                }

                return sendError(res, 404, 'ERR-API-NOT-FOUND', 'Laluan API tidak ditemui.', pathname);
            }

            // Favicon inline supaya tiada ralat 404 di konsol pelayar
            if (pathname === '/favicon.ico' || pathname === '/favicon.svg') {
                res.writeHead(200, {
                    'Content-Type': 'image/svg+xml',
                    'Cache-Control': 'public, max-age=86400'
                });
                return res.end(INLINE_FAVICON_SVG);
            }

            // Static file serving from public/
            const relativeTarget = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
            const targetPath = path.resolve(resolvedPublicDir, relativeTarget);
            if (targetPath !== resolvedPublicDir && !targetPath.startsWith(resolvedPublicDir + path.sep)) {
                res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
                return res.end('Akses ditolak');
            }

            if (fs.existsSync(targetPath) && fs.statSync(targetPath).isFile()) {
                const ext = path.extname(targetPath).toLowerCase();
                const contentType = MIME_TYPES[ext] || 'application/octet-stream';
                res.writeHead(200, {
                    'Content-Type': contentType,
                    'Cache-Control': 'no-cache'
                });
                return fs.createReadStream(targetPath).pipe(res);
            }

            res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
            return res.end('Halaman tidak ditemui');
        } catch (err) {
            if (err instanceof MediaError) {
                return sendError(res, statusForErrorCode(err.code), err.code, err.message, err.details || err.stack, err.meta);
            }
            return sendError(res, 500, 'ERR-SRV-500', 'Ralat dalaman pelayan Web Studio.', err?.stack || err?.message || String(err));
        }
    });

    return server;
}

function openBrowserWindows(url) {
    if (process.platform === 'win32' && process.env.OPEN_BROWSER === '1') {
        execFile('cmd.exe', ['/c', 'start', '', url], () => {});
    }
}

export async function startMainServer() {
    const port = Number(process.env.PORT) || 7860;
    const host = process.env.HOST || '0.0.0.0';
    const localUrl = `http://localhost:${port}`;

    process.on('uncaughtException', (err) => {
        console.error('[ERR-SYS-99] uncaughtException:', err?.message || err);
    });
    process.on('unhandledRejection', (reason) => {
        console.error('[ERR-SYS-98] unhandledRejection:', reason?.message || reason);
    });

    let realEngine = null;
    const ensureReady = () => {
        if (!realEngine) {
            throw new MediaError('ERR-WA-BOOTING', 'Enjin WhatsApp sedang dimulakan (1-3 saat). Sila cuba sebentar lagi.');
        }
        return realEngine;
    };
    const engine = {
        getStatus: () => (realEngine
            ? realEngine.getStatus()
            : { state: 'connecting', botJid: null, botName: null, vaultEnabled: Boolean(process.env.GITHUB_TOKEN), chatCommandsEnabled: false, qrSvg: null, pairingCode: null, recentErrors: [] }),
        waitForOpen: async (ms) => {
            const deadline = Date.now() + (ms || 7000);
            while (!realEngine && Date.now() < deadline) {
                await new Promise((r) => setTimeout(r, 150));
            }
            return realEngine ? realEngine.waitForOpen(Math.max(500, deadline - Date.now())) : false;
        },
        requestPairingCode: (phone) => ensureReady().requestPairingCode(phone),
        reconnect: () => ensureReady().reconnect(),
        logoutAndReset: () => ensureReady().logoutAndReset(),
        sendSoundStickerToOwner: (...args) => ensureReady().sendSoundStickerToOwner(...args),
        sendImageStickerToOwner: (...args) => ensureReady().sendImageStickerToOwner(...args),
        sendMp3ToOwner: (...args) => ensureReady().sendMp3ToOwner(...args),
        sendHdVideoToOwner: (...args) => ensureReady().sendHdVideoToOwner(...args),
        shutdown: () => (realEngine ? realEngine.shutdown() : Promise.resolve())
    };
    const server = createStudioServer({ engine, appPin: process.env.APP_PIN || '' });

    let shuttingDown = false;
    const handleGracefulShutdown = async (sig) => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log(`\nℹ️ Menerima isyarat ${sig}: menyimpan sesi ke Vault Awan sebelum berhenti...`);
        try {
            await engine.shutdown?.();
        } catch {}
        server.close(() => process.exit(0));
        setTimeout(() => process.exit(0), 4000).unref?.();
    };
    process.on('SIGTERM', () => handleGracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => handleGracefulShutdown('SIGINT'));

    server.on('error', (err) => {
        if (err.code === 'EADDRINUSE') {
            console.log(`\nℹ️ Web Studio sudah pun berjalan di ${localUrl}! Membuka pelayar tanpa memulakan sesi kedua...`);
            openBrowserWindows(localUrl);
            process.exit(0);
        }
        console.error('❌ Gagal menghidupkan pelayan HTTP:', err);
        process.exit(1);
    });

    server.listen(port, host, () => {
        console.log('\n======================================================');
        console.log('🌐 WEB STUDIO STICKER & BOT WHATSAPP DAH HIDUP!');
        console.log(`👉 Buka laman web ini: ${localUrl}`);
        if (process.env.APP_PIN) {
            console.log('🔒 Perlindungan PIN (APP_PIN) sedang AKTIF.');
        }
        console.log('======================================================\n');
        openBrowserWindows(localUrl);
        import('./core/wa-engine.js')
            .then(({ createWaEngine }) => {
                realEngine = createWaEngine();
                return realEngine.start();
            })
            .catch((err) => {
                console.error('❌ Ralat memulakan enjin WhatsApp:', err?.message || err);
            });
    });

    return { server, engine };
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === __filename) {
    startMainServer();
}
