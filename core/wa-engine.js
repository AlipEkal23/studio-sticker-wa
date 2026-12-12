import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    jidNormalizedUser,
    fetchLatestWaWebVersion,
    Browsers,
    makeCacheableSignalKeyStore,
    downloadMediaMessage,
    prepareWAMessageMedia,
    generateWAMessageFromContent,
    getMediaKeys,
    proto
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode-terminal';
import pino from 'pino';
import { createCipheriv, createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {
    MediaError,
    HAD_MAKSIMUM_SAAT,
    convertVideoToSticker,
    convertImageToSticker,
    convertMediaToMp3,
    convertToHdJpeg
} from './media-converter.js';
import { qrToSvg } from './qr-svg.js';
import { createGithubSessionVault } from './session-vault.js';

const logger = pino({ level: 'silent' });

// ============================================================================
// 🔊 PROTOKOL SOUND STICKER WHATSAPP (TAG 134 -> 1 -> 26 Sticker + 26 Audio)
// ============================================================================
const FIELD_STICKER = 26;
const FIELD_STICKER_AUDIO = 26;
const FIELD_SOUND_WRAPPER = 134;
const FIELD_FUTURE_PROOF_MESSAGE = 1;
const SIDECAR_CHUNK = 64 * 1024;
export const SOUND_STICKER_BYTES = Symbol.for('whatsapp.sound.sticker.wrapper');
const TAG134_INSTALLED = Symbol.for('whatsapp.sound.sticker.codec.installed');
const audioStickerBySha = new Map();

function varint(value) {
    const bytes = [];
    let v = value;
    do {
        let byte = v % 128;
        v = Math.floor(v / 128);
        if (v) byte |= 0x80;
        bytes.push(byte);
    } while (v);
    return Buffer.from(bytes);
}

function lengthField(field, payload) {
    return Buffer.concat([varint(field * 8 + 2), varint(payload.length), payload]);
}

export function buildSoundStickerWrapper(stickerMsg, audioMsg) {
    const stickerBytes = Buffer.concat([
        proto.Message.StickerMessage.encode(stickerMsg).finish(),
        lengthField(FIELD_STICKER_AUDIO, proto.Message.AudioMessage.encode(audioMsg).finish())
    ]);
    const innerMessage = lengthField(FIELD_STICKER, stickerBytes);
    return lengthField(FIELD_FUTURE_PROOF_MESSAGE, innerMessage);
}

function bacaVarint(buf, pos, end) {
    let val = 0, shift = 1;
    while (pos < end) {
        const b = buf[pos++];
        val += (b & 0x7f) * shift;
        if ((b & 0x80) === 0) return [val, pos];
        shift *= 128;
    }
    return null;
}

function cariFieldBytes(buf, sasaranField) {
    let pos = 0;
    const end = buf.length;
    while (pos < end) {
        const t = bacaVarint(buf, pos, end);
        if (!t) break;
        const [tag, p1] = t;
        const fieldNum = Math.floor(tag / 8);
        const wireType = tag & 7;
        if (wireType === 0) {
            const v = bacaVarint(buf, p1, end);
            if (!v) break;
            pos = v[1];
        } else if (wireType === 1) {
            pos = p1 + 8;
        } else if (wireType === 2) {
            const l = bacaVarint(buf, p1, end);
            if (!l) break;
            const [len, p2] = l;
            if (p2 + len > end) break;
            if (fieldNum === sasaranField) return buf.subarray(p2, p2 + len);
            pos = p2 + len;
        } else if (wireType === 5) {
            pos = p1 + 4;
        } else {
            break;
        }
    }
    return null;
}

export function installTag134Codec() {
    if (proto.Message[TAG134_INSTALLED]) return;
    proto.Message[TAG134_INSTALLED] = true;

    const origEncode = proto.Message.encode.bind(proto.Message);
    proto.Message.encode = function (message, writer) {
        let wrapper = message?.[SOUND_STICKER_BYTES];
        if (!wrapper && message?.stickerMessage?.fileSha256) {
            const shaKey = Buffer.from(message.stickerMessage.fileSha256).toString('base64');
            wrapper = audioStickerBySha.get(shaKey);
        }
        if (!wrapper) return origEncode(message, writer);
        const { stickerMessage: _hideSticker, ...rest } = message;
        const out = origEncode(rest, writer);
        out.uint32(FIELD_SOUND_WRAPPER * 8 + 2).bytes(wrapper);
        return out;
    };

    const origDecode = proto.Message.decode.bind(proto.Message);
    proto.Message.decode = function (reader, length) {
        let rawSlice = null;
        try {
            if (reader && reader.buf && typeof reader.pos === 'number') {
                const endPos = length === undefined ? reader.len : Math.min(reader.len, reader.pos + length);
                rawSlice = reader.buf.subarray(reader.pos, endPos);
            } else if (Buffer.isBuffer(reader) || reader instanceof Uint8Array) {
                rawSlice = length === undefined ? reader : reader.subarray(0, length);
            }
        } catch {}

        const decoded = origDecode(reader, length);

        try {
            if (!decoded?.stickerMessage && rawSlice && rawSlice.length > 4) {
                const wrapper = cariFieldBytes(rawSlice, FIELD_SOUND_WRAPPER);
                if (wrapper) {
                    const innerMsg = cariFieldBytes(wrapper, FIELD_FUTURE_PROOF_MESSAGE) || wrapper;
                    const stkBytes = cariFieldBytes(innerMsg, FIELD_STICKER);
                    if (stkBytes) {
                        decoded.stickerMessage = proto.Message.StickerMessage.decode(stkBytes);
                        const audBytes = cariFieldBytes(stkBytes, FIELD_STICKER_AUDIO);
                        if (audBytes) {
                            decoded._soundAudioMessage = proto.Message.AudioMessage.decode(audBytes);
                        }
                    }
                }
            }
        } catch {}

        return decoded;
    };
}

installTag134Codec();

export async function createStreamingSidecar(audioBuffer, mediaKey, fileEncSha256) {
    const { iv, cipherKey, macKey } = await getMediaKeys(Buffer.from(mediaKey), 'audio');
    const cipher = createCipheriv('aes-256-cbc', cipherKey, iv);
    const encrypted = Buffer.concat([cipher.update(audioBuffer), cipher.final()]);
    const mac = createHmac('sha256', macKey).update(iv).update(encrypted).digest().subarray(0, 10);
    const hash = createHash('sha256').update(encrypted).update(mac).digest();
    if (hash.length !== fileEncSha256.length || !timingSafeEqual(hash, Buffer.from(fileEncSha256))) {
        throw new MediaError('ERR-AUDIO-HASH', 'Hash audio tidak sepadan semasa membina sidecar WhatsApp.');
    }
    const parts = [];
    for (let start = 0; start < encrypted.length; start += SIDECAR_CHUNK) {
        const previous = start === 0 ? iv : encrypted.subarray(start - 16, start);
        const chunk = encrypted.subarray(start, start + SIDECAR_CHUNK);
        parts.push(createHmac('sha256', macKey).update(previous).update(chunk).digest().subarray(0, 10));
    }
    return Buffer.concat(parts);
}

const FALLBACK_WA_WEB_VERSION = [2, 3000, 1057607588];
let cachedWaVersion = null;
let cachedWaVersionAt = 0;

export async function resolveLatestWaVersion(forceRefresh = false) {
    if (!forceRefresh && cachedWaVersion && Date.now() - cachedWaVersionAt < 6 * 3600_000) {
        return cachedWaVersion;
    }
    try {
        const res = await fetchLatestWaWebVersion({});
        if (Array.isArray(res?.version) && res.version[2] >= FALLBACK_WA_WEB_VERSION[2]) {
            cachedWaVersion = res.version;
            cachedWaVersionAt = Date.now();
            return cachedWaVersion;
        }
    } catch {}

    try {
        const r = await fetch('https://web.whatsapp.com/sw.js', {
            headers: {
                'sec-fetch-site': 'none',
                'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
            }
        });
        const txt = await r.text();
        const m = txt.match(/client_revision[^\d]+(\d+)/i);
        if (m && Number(m[1]) >= FALLBACK_WA_WEB_VERSION[2]) {
            cachedWaVersion = [2, 3000, Number(m[1])];
            cachedWaVersionAt = Date.now();
            return cachedWaVersion;
        }
    } catch {}

    cachedWaVersion = [...FALLBACK_WA_WEB_VERSION];
    cachedWaVersionAt = Date.now();
    return cachedWaVersion;
}

export function cleanHalfRegisteredSession(sessionDir) {
    try {
        const credsPath = path.join(sessionDir, 'creds.json');
        if (!fs.existsSync(credsPath)) return false;
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        // Jika requestPairingCode sebelum ini tergantung separuh jalan (me.id tiada ':device' dan belum registered),
        // padam sesi separuh jalan supaya QR & Kod Pairing baharu sentiasa keluar serta-merta!
        if (!creds?.registered && creds?.me?.id && !String(creds.me.id).includes(':')) {
            fs.rmSync(sessionDir, { recursive: true, force: true });
            fs.mkdirSync(sessionDir, { recursive: true });
            return true;
        }
    } catch {}
    return false;
}

export function resolveOwnerSelfJid(user) {
    if (!user?.id) {
        throw new MediaError(
            'ERR-WA-DISCONNECTED',
            'WhatsApp belum tersambung lagi. Sila sambungkan WhatsApp pada bar status di atas (Scan QR atau guna Kod Pairing 8-Digit).',
            'user.id missing'
        );
    }
    return user.lid ? jidNormalizedUser(user.lid) : jidNormalizedUser(user.id);
}

function defaultSessionDir() {
    if (process.env.SESSION_DIR) return path.resolve(process.env.SESSION_DIR);
    if (process.platform !== 'win32' && fs.existsSync('/data')) {
        return '/data/sesi_login';
    }
    return path.resolve('sesi_login');
}

function masaFormat() {
    return new Date().toLocaleTimeString('ms-MY', { hour12: true });
}

function normalizePhoneDigits(phoneNumber) {
    let digits = String(phoneNumber || '').replace(/\D/g, '');
    if (digits.startsWith('0') && digits.length >= 10 && digits.length <= 11) {
        digits = '6' + digits;
    }
    if (digits.length < 8 || digits.length > 15) {
        throw new MediaError(
            'ERR-PAIR-PHONE',
            'Nombor telefon tidak sah. Sila masukkan nombor termasuk kod negara (contoh: 601116430239).',
            `Input="${phoneNumber}" -> digits="${digits}"`
        );
    }
    return digits;
}

export function createWaEngine(opts = {}) {
    const sessionDir = opts.sessionDir ? path.resolve(opts.sessionDir) : defaultSessionDir();
    const enableChatCommands = Boolean(opts.enableChatCommands ?? (process.env.ENABLE_CHAT_COMMANDS === 'true'));
    const vault = opts.vault || (opts.sessionDir
        ? { enabled: false, restoreIfMissing: async () => false, backup: async () => false, clear: async () => false }
        : createGithubSessionVault());
    let vaultBackupTimer = null;

    function scheduleVaultBackup(delayMs = 6000) {
        if (!vault.enabled) return;
        if (vaultBackupTimer) clearTimeout(vaultBackupTimer);
        vaultBackupTimer = setTimeout(() => {
            vaultBackupTimer = null;
            vault.backup(sessionDir).catch(() => {});
        }, delayMs);
        vaultBackupTimer.unref?.();
    }
    const failLogRalat = path.resolve('log_error.txt');
    const failLogAktiviti = path.resolve('log_aktiviti.txt');
    const failDahProses = path.join(sessionDir, 'dah_proses.json');

    const simpananMesej = new Map();
    const sejarahRalat = [];
    const kunciArahanChat = new Map();
    const sedangProsesVideo = new Set();
    const videoTerakhirChat = new Map();
    const stickerTerakhirChat = new Map();
    const cacheBufferSticker = new Map();
    const koleksiAlbumVideo = new Map();
    const albumAutoSticker = new Map();
    let giliranKerja = Promise.resolve();

    let senaraiDahProses = [];
    try {
        if (fs.existsSync(failDahProses)) {
            senaraiDahProses = JSON.parse(fs.readFileSync(failDahProses, 'utf8'));
        }
    } catch {}
    const mesejDahProses = new Set(senaraiDahProses);

    function tandakanDahProses(id) {
        if (!id || mesejDahProses.has(id)) return;
        mesejDahProses.add(id);
        try {
            const arr = [...mesejDahProses].slice(-500);
            fs.mkdirSync(path.dirname(failDahProses), { recursive: true });
            fs.writeFileSync(failDahProses, JSON.stringify(arr));
        } catch {}
    }

    function tulisKeLogAktiviti(teks) {
        try {
            fs.appendFileSync(failLogAktiviti, `[${new Date().toISOString()}] ${teks}\n`, 'utf8');
        } catch {}
    }

    function logRalat(kod, tajuk, errAtauButiran = '') {
        const butiran = errAtauButiran instanceof Error
            ? (errAtauButiran.stderr ? `${errAtauButiran.message} | ${String(errAtauButiran.stderr).trim().split('\n').pop()}` : errAtauButiran.message)
            : String(errAtauButiran || '');
        const baris = `[${masaFormat()}] ❌ [${kod}] ${tajuk}${butiran ? ` -> ${butiran}` : ''}`;
        console.error(baris);
        tulisKeLogAktiviti(baris);
        sejarahRalat.push(baris);
        if (sejarahRalat.length > 30) sejarahRalat.shift();
        try {
            fs.appendFileSync(failLogRalat, baris + '\n', 'utf8');
        } catch {}
        return baris;
    }

    function logInfo(kod, mesej) {
        const baris = `[${masaFormat()}] ℹ️ [${kod}] ${mesej}`;
        console.log(baris);
        tulisKeLogAktiviti(baris);
    }

    function simpanCacheSticker(msgId, stickerMsg, rawBuffer) {
        if (!rawBuffer) return;
        if (msgId) cacheBufferSticker.set(`id:${msgId}`, rawBuffer);
        if (stickerMsg?.fileSha256) {
            const sha = Buffer.from(stickerMsg.fileSha256).toString('base64');
            cacheBufferSticker.set(`sha:${sha}`, rawBuffer);
        }
        while (cacheBufferSticker.size > 80) {
            const firstKey = cacheBufferSticker.keys().next().value;
            cacheBufferSticker.delete(firstKey);
        }
    }

    // Connection state
    let connState = 'close'; // 'connecting' | 'open' | 'qr' | 'close'
    let currentSock = null;
    let botJid = null;
    let botName = null;
    let currentQrSvg = null;
    let currentPairingCode = null;
    let connectingPromise = null;
    let reconnectTimer = null;
    let activeGeneration = 0;

    function getOwnerJid() {
        if (connState !== 'open' || !currentSock?.user?.id) {
            throw new MediaError(
                'ERR-WA-DISCONNECTED',
                'WhatsApp belum tersambung lagi. Sila sambungkan WhatsApp pada bar status di atas (Scan QR atau guna Kod Pairing 8-Digit).',
                `state=${connState}`
            );
        }
        return resolveOwnerSelfJid(currentSock.user);
    }

    async function hantarStickerBiasa(sock, jid, stickerBuffer, isAnimated = false) {
        const options = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 60_000 };
        const media = await prepareWAMessageMedia(
            { sticker: stickerBuffer, isAnimated: Boolean(isAnimated), width: 512, height: 512 },
            options
        );
        if (!media?.stickerMessage) {
            throw new MediaError('ERR-WA-UPLOAD', 'Gagal memuat naik fail sticker ke pelayan WhatsApp.');
        }
        media.stickerMessage.width = 512;
        media.stickerMessage.height = 512;
        media.stickerMessage.isAnimated = Boolean(isAnimated);

        const userJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : jid;
        const message = generateWAMessageFromContent(jid, media, { userJid });

        simpananMesej.set(message.key.id, message.message);
        simpanCacheSticker(message.key.id, message.message?.stickerMessage, stickerBuffer);
        stickerTerakhirChat.set(jid, { msg: message, masa: Date.now() });
        mesejDahProses.add(message.key.id);

        tulisKeLogAktiviti(`SEND_WEB_STICKER id=${message.key.id} to=${jid} anim=${Boolean(isAnimated)}`);
        await sock.relayMessage(jid, message.message, { messageId: message.key.id });
        return message.key.id;
    }

    async function hantarMp3Lancar(sock, jid, mp3Buffer, durasiSaat, quotedMsg = null) {
        const options = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 60_000 };
        const saatTepat = Math.max(1, Math.round(durasiSaat || 1));

        const prepared = await prepareWAMessageMedia(
            {
                audio: mp3Buffer,
                mimetype: 'audio/mpeg',
                ptt: false,
                seconds: saatTepat
            },
            options
        );

        const audioMsg = prepared.audioMessage;
        if (audioMsg?.mediaKey && audioMsg?.fileEncSha256) {
            audioMsg.seconds = saatTepat;
            audioMsg.streamingSidecar = await createStreamingSidecar(
                mp3Buffer,
                audioMsg.mediaKey,
                audioMsg.fileEncSha256
            );
        }

        const userJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : jid;
        const message = generateWAMessageFromContent(
            jid,
            { audioMessage: audioMsg },
            quotedMsg ? { userJid, quoted: quotedMsg } : { userJid }
        );

        simpananMesej.set(message.key.id, message.message);
        mesejDahProses.add(message.key.id);
        await sock.relayMessage(jid, message.message, { messageId: message.key.id });
        return message.key.id;
    }

    async function hantarSoundSticker(sock, jid, stickerBuffer, audioBuffer, durationSec) {
        const options = { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 60_000 };

        const [visual, sound] = await Promise.all([
            prepareWAMessageMedia(
                { sticker: stickerBuffer, isAnimated: true, width: 512, height: 512 },
                options
            ),
            prepareWAMessageMedia(
                { audio: audioBuffer, mimetype: 'audio/ogg; codecs=opus', ptt: false, seconds: Math.max(1, Math.round(durationSec)) },
                options
            )
        ]);

        const audioMessage = sound.audioMessage;
        if (!visual.stickerMessage || !audioMessage?.mediaKey || !audioMessage.fileEncSha256) {
            throw new MediaError('ERR-WA-UPLOAD', 'Gagal memuat naik media sticker atau audio ke pelayan WhatsApp.');
        }

        visual.stickerMessage.width = 512;
        visual.stickerMessage.height = 512;
        visual.stickerMessage.isAnimated = true;
        delete visual.stickerMessage.stickerSentTs;
        visual.stickerMessage.isAvatar = false;
        visual.stickerMessage.isAiSticker = false;
        visual.stickerMessage.isLottie = false;

        audioMessage.streamingSidecar = await createStreamingSidecar(
            audioBuffer,
            audioMessage.mediaKey,
            audioMessage.fileEncSha256
        );

        const userJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : jid;
        const message = generateWAMessageFromContent(jid, visual, { userJid });

        const content = message.message;
        content.stickerMessage.isAnimated = true;
        const wrapper = buildSoundStickerWrapper(content.stickerMessage, audioMessage);
        content[SOUND_STICKER_BYTES] = wrapper;

        if (content.stickerMessage.fileSha256) {
            const shaKey = Buffer.from(content.stickerMessage.fileSha256).toString('base64');
            audioStickerBySha.set(shaKey, wrapper);
            setTimeout(() => audioStickerBySha.delete(shaKey), 10 * 60_000).unref?.();
        }

        simpananMesej.set(message.key.id, content);
        simpanCacheSticker(message.key.id, content.stickerMessage, stickerBuffer);
        stickerTerakhirChat.set(jid, {
            msg: { key: message.key, message: { stickerMessage: content.stickerMessage } },
            masa: Date.now()
        });
        mesejDahProses.add(message.key.id);

        await sock.relayMessage(jid, content, { messageId: message.key.id });
        return message.key.id;
    }

    function bukaBungkusanMesej(message) {
        let m = message;
        while (m) {
            if (m.deviceSentMessage?.message) m = m.deviceSentMessage.message;
            else if (m.ephemeralMessage?.message) m = m.ephemeralMessage.message;
            else if (m.futureProofMessage?.message) m = m.futureProofMessage.message;
            else if (m.viewOnceMessage?.message) m = m.viewOnceMessage.message;
            else if (m.viewOnceMessageV2?.message) m = m.viewOnceMessageV2.message;
            else if (m.viewOnceMessageV2Extension?.message) m = m.viewOnceMessageV2Extension.message;
            else if (m.associatedChildMessage?.message) m = m.associatedChildMessage.message;
            else if (m.groupMentionedMessage?.message) m = m.groupMentionedMessage.message;
            else if (m.editedMessage?.message?.protocolMessage?.editedMessage) m = m.editedMessage.message.protocolMessage.editedMessage;
            else if (m.documentWithCaptionMessage?.message) m = m.documentWithCaptionMessage.message;
            else break;
        }
        return m;
    }

    function cariMesejVideo(m) {
        if (!m) return null;
        const u = bukaBungkusanMesej(m);
        if (!u) return null;
        if (u.videoMessage) return { videoMessage: u.videoMessage };
        if (u.ptvMessage) return { videoMessage: u.ptvMessage };
        if (u.documentMessage && (
            u.documentMessage.mimetype?.startsWith('video/') ||
            /\.(mp4|mov|mkv|webm|avi|3gp)$/i.test(u.documentMessage.fileName || '')
        )) {
            return { documentMessage: u.documentMessage };
        }
        return null;
    }

    function ekstrakTeks(message) {
        const m = bukaBungkusanMesej(message);
        if (!m) return '';
        return (
            m.conversation ||
            m.extendedTextMessage?.text ||
            m.imageMessage?.caption ||
            m.videoMessage?.caption ||
            m.documentMessage?.caption ||
            m.buttonsResponseMessage?.selectedDisplayText ||
            m.listResponseMessage?.title ||
            m.templateButtonReplyMessage?.selectedDisplayText ||
            ''
        ).trim();
    }

    function dapatkanParentAlbumId(message) {
        const assoc = message?.messageContextInfo?.messageAssociation;
        if (assoc?.parentMessageKey?.id) return assoc.parentMessageKey.id;
        return null;
    }

    function adakahArahanStickerVideo(teks) {
        const kataPertama = teks.split(/\s+/)[0];
        return (
            kataPertama === '!sv' ||
            kataPertama === '!sa' ||
            kataPertama === '!svid' ||
            kataPertama === '!stickervid' ||
            kataPertama === '!stickeraudio' ||
            kataPertama === '!stikeraudio'
        );
    }

    function attachChatHandlers(sock) {
        function barisGiliranStickerVideo(chatJid, targetMediaMsg, namaPengirim) {
            const vidObj = targetMediaMsg.message.videoMessage || targetMediaMsg.message.documentMessage;
            const vidSha = vidObj?.fileSha256 ? Buffer.from(vidObj.fileSha256).toString('base64') : (targetMediaMsg.key?.id || randomUUID());
            const kunciUnik = `${chatJid}:${vidSha}`;
            const masaSekarang = Date.now();
            if (sedangProsesVideo.has(kunciUnik)) {
                logInfo('ERR-SV-02', `Video ini sedang diproses dalam barisan giliran (${chatJid}).`);
                return false;
            }
            if (kunciArahanChat.has(kunciUnik) && masaSekarang - kunciArahanChat.get(kunciUnik) < 4_000) {
                logInfo('ERR-SV-02', `Cooldown aktif (<4s) untuk video yang sama (${chatJid}).`);
                return false;
            }

            sedangProsesVideo.add(kunciUnik);
            kunciArahanChat.set(kunciUnik, masaSekarang);

            giliranKerja = giliranKerja.then(async () => {
                const mulaMasa = Date.now();
                const idUnik = `${mulaMasa}_${Math.random().toString(36).slice(2, 6)}`;
                const tmpInput = path.join(os.tmpdir(), `wa_in_${idUnik}.mp4`);

                try {
                    const saatVideoAsal = Number(vidObj?.seconds || 0) || HAD_MAKSIMUM_SAAT;
                    const durasiSasaran = Math.min(HAD_MAKSIMUM_SAAT, Math.max(1, saatVideoAsal));
                    console.log(`[${masaFormat()}] ⏳ [KILAT] Memproses video (${durasiSasaran}s) -> Sound Sticker 512x512 HD...`);

                    let bufferMedia;
                    try {
                        bufferMedia = await downloadMediaMessage(
                            targetMediaMsg,
                            'buffer',
                            {},
                            { logger, reuploadRequest: sock.updateMediaMessage }
                        );
                    } catch (dlErr) {
                        logRalat('ERR-DL-01', `Gagal muat turun video dari pelayan WhatsApp (Chat: ${chatJid})`, dlErr);
                        await sock.sendMessage(chatJid, { text: `❌ *[ERR-DL-01]* Gagal muat turun video ini daripada WhatsApp. Sila hantar semula video tersebut dan taip *.sv*.` });
                        return;
                    }
                    fs.writeFileSync(tmpInput, bufferMedia);

                    let converted;
                    try {
                        converted = await convertVideoToSticker(tmpInput, {
                            startSec: 0,
                            endSec: durasiSasaran,
                            author: namaPengirim || 'Web Studio Sticker'
                        });
                    } catch (ffErr) {
                        logRalat('ERR-FFMPEG-01', 'FFmpeg gagal menukar video kepada sticker WebP', ffErr);
                        await sock.sendMessage(chatJid, { text: `❌ *[ERR-FFMPEG-01]* Format video tidak disokong atau rosak semasa diproses.` });
                        return;
                    }

                    const saizKb = (converted.webpBuffer.length / 1024).toFixed(0);
                    try {
                        if (converted.hasAudio && converted.oggBuffer) {
                            await hantarSoundSticker(sock, chatJid, converted.webpBuffer, converted.oggBuffer, converted.durationSec);
                            const saat = ((Date.now() - mulaMasa) / 1000).toFixed(1);
                            console.log(`[${masaFormat()}] ✅ Sound Sticker (${saizKb}KB, ${converted.frames} frame) siap & dihantar dalam ${saat} saat!`);
                        } else {
                            const sent = await sock.sendMessage(chatJid, { sticker: converted.webpBuffer });
                            if (sent?.key?.id && sent?.message) {
                                simpananMesej.set(sent.key.id, sent.message);
                                simpanCacheSticker(sent.key.id, sent.message?.stickerMessage, converted.webpBuffer);
                                stickerTerakhirChat.set(chatJid, { msg: sent, masa: Date.now() });
                                mesejDahProses.add(sent.key.id);
                            }
                            const saat = ((Date.now() - mulaMasa) / 1000).toFixed(1);
                            console.log(`[${masaFormat()}] ✅ Sticker animasi (${saizKb}KB, tiada bunyi) siap dalam ${saat} saat!`);
                        }
                    } catch (upErr) {
                        logRalat('ERR-UP-01', 'Gagal memuat naik / menghantar sticker ke pelayan WhatsApp', upErr);
                        await sock.sendMessage(chatJid, { text: `❌ *[ERR-UP-01]* Gagal menghantar sticker ke WhatsApp (${upErr.message}).` }).catch(() => {});
                    }
                } catch (err) {
                    logRalat('ERR-SV-99', 'Ralat tidak dijangka semasa memproses video sticker', err);
                } finally {
                    sedangProsesVideo.delete(kunciUnik);
                    kunciArahanChat.set(kunciUnik, Date.now());
                    if (fs.existsSync(tmpInput)) {
                        try { fs.unlinkSync(tmpInput); } catch {}
                    }
                }
            });
            return true;
        }

        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            for (const msg of messages) {
                try {
                    if (!msg.key || msg.key.remoteJid === 'status@broadcast') continue;

                    const msgId = msg.key.id;
                    const chatJid = msg.key.remoteJid;
                    if (msgId && mesejDahProses.has(msgId)) continue;

                    if (msg._isOfflineNode) {
                        if (msgId) tandakanDahProses(msgId);
                        continue;
                    }

                    const teksRingkas = msg.message ? ekstrakTeks(msg.message) : '';
                    const kunciMsg = msg.message ? Object.keys(msg.message).join(',') : `STUB:${msg.messageStubType || 'none'}`;
                    tulisKeLogAktiviti(`UPSERT type=${type} id=${msgId} jid=${chatJid} fromMe=${!!msg.key.fromMe} keys=[${kunciMsg}] teks=${JSON.stringify(teksRingkas.slice(0, 60))}`);
                    if (teksRingkas && (teksRingkas.startsWith('.') || teksRingkas.startsWith('!') || teksRingkas.toLowerCase() === 'menu')) {
                        console.log(`[${masaFormat()}] 📩 Mesej masuk [${chatJid}]: "${teksRingkas}"`);
                    }

                    if (!msg.message) {
                        if (msg.messageStubType === proto.WebMessageInfo.StubType.CIPHERTEXT) {
                            logRalat(
                                'ERR-DEC-01',
                                `Mesej masuk gagal dibuka kuncinya (CIPHERTEXT) dari ${chatJid}`,
                                `ID=${msgId} | Sebab=${(msg.messageStubParameters || []).join(', ') || 'Sesi Signal sedang disegerakkan semula'}`
                            );
                        }
                        continue;
                    }

                    if (msg.message.protocolMessage && !msg.message.editedMessage) continue;

                    if (msgId) {
                        simpananMesej.set(msgId, msg.message);
                    }

                    const m = bukaBungkusanMesej(msg.message);
                    const namaPengirim = msg.pushName || botName || 'Boss';

                    const parentAlbumId = dapatkanParentAlbumId(msg.message) || dapatkanParentAlbumId(m);
                    if (m?.albumMessage && msgId) {
                        if (!koleksiAlbumVideo.has(msgId)) koleksiAlbumVideo.set(msgId, []);
                    }
                    if (m?.stickerMessage) {
                        stickerTerakhirChat.set(chatJid, { msg, masa: Date.now() });
                    }
                    if (cariMesejVideo(m)) {
                        const itemVid = { key: msg.key, message: cariMesejVideo(m) };
                        videoTerakhirChat.set(chatJid, { msg, masa: Date.now() });

                        if (parentAlbumId) {
                            const senarai = koleksiAlbumVideo.get(parentAlbumId) || [];
                            senarai.push(itemVid);
                            koleksiAlbumVideo.set(parentAlbumId, senarai);
                            const autoInfo = albumAutoSticker.get(parentAlbumId);
                            if (autoInfo && Date.now() - autoInfo.masa < 60_000) {
                                tandakanDahProses(msgId);
                                barisGiliranStickerVideo(chatJid, itemVid, namaPengirim);
                                continue;
                            }
                        }
                    }

                    const teksAsal = ekstrakTeks(msg.message);
                    if (!teksAsal) continue;

                    const adalahMenuTanpaSimbol = teksAsal.toLowerCase() === 'menu';
                    if (!adalahMenuTanpaSimbol && !teksAsal.startsWith('!') && !teksAsal.startsWith('.')) continue;

                    if (msgId) {
                        tandakanDahProses(msgId);
                    }
                    tulisKeLogAktiviti(`CMD_IN [${chatJid}] (${namaPengirim}): ${teksAsal}`);

                    const hantarKeChat = async (payload, pilihan = undefined) => {
                        const sent = await sock.sendMessage(chatJid, payload, pilihan);
                        if (sent?.key?.id && sent?.message) {
                            simpananMesej.set(sent.key.id, sent.message);
                            mesejDahProses.add(sent.key.id);
                        }
                        tulisKeLogAktiviti(`SENT_OK id=${sent?.key?.id || '-'} to=${chatJid}`);
                        return sent;
                    };

                    const teks = adalahMenuTanpaSimbol
                        ? '!menu'
                        : ('!' + teksAsal.slice(1).trim()).toLowerCase();

                    // Baca contextInfo & quotedMessage DAHULU sebelum menghantar status '{ quoted: msg }'
                    const contextInfo =
                        m?.extendedTextMessage?.contextInfo ||
                        m?.videoMessage?.contextInfo ||
                        m?.imageMessage?.contextInfo ||
                        m?.documentMessage?.contextInfo ||
                        m?.stickerMessage?.contextInfo ||
                        m?.audioMessage?.contextInfo ||
                        m?.albumMessage?.contextInfo ||
                        msg.message?.extendedTextMessage?.contextInfo;
                    const msgSimpananReply = contextInfo?.stanzaId ? bukaBungkusanMesej(simpananMesej.get(contextInfo.stanzaId)) : null;
                    const quotedUnwrapped = bukaBungkusanMesej(contextInfo?.quotedMessage) || msgSimpananReply;

                    const namaCommandPaparan = teksAsal.trim().split(/\s+/)[0];
                    await hantarKeChat({ text: `${namaCommandPaparan} sedang dijalankan` }, { quoted: msg }).catch((e) => {
                        logRalat('ERR-ACK-01', `Gagal menghantar status "${namaCommandPaparan} sedang dijalankan"`, e);
                    });

                    const kataPertama = teks.split(/\s+/)[0];
                    const adalahS = kataPertama === '!s' || kataPertama === '!sticker';
                    const adaGambarDisertakanAtauReply = Boolean(m?.imageMessage || quotedUnwrapped?.imageMessage);
                    const adaVideoTerakhirBaru = !adaGambarDisertakanAtauReply &&
                        videoTerakhirChat.has(chatJid) &&
                        (Date.now() - videoTerakhirChat.get(chatJid).masa < 10 * 60_000);
                    const adaVideoDisertakanAtauReply = Boolean(
                        cariMesejVideo(m) ||
                        cariMesejVideo(quotedUnwrapped) ||
                        cariMesejVideo(msgSimpananReply) ||
                        quotedUnwrapped?.albumMessage ||
                        (contextInfo?.stanzaId && koleksiAlbumVideo.has(contextInfo.stanzaId)) ||
                        adaVideoTerakhirBaru
                    );

                    // 🔊 .sv / .sa / .s (pada video) / .stickervid / .stickeraudio
                    if (adakahArahanStickerVideo(teks) || (adalahS && adaVideoDisertakanAtauReply)) {
                        const senaraiSasaran = [];
                        if (cariMesejVideo(m)) {
                            senaraiSasaran.push({ key: msg.key, message: cariMesejVideo(m) });
                            if (parentAlbumId) {
                                albumAutoSticker.set(parentAlbumId, { masa: Date.now() });
                                for (const v of (koleksiAlbumVideo.get(parentAlbumId) || [])) {
                                    if (v.key?.id !== msg.key.id) senaraiSasaran.push(v);
                                }
                            }
                        } else if (contextInfo?.stanzaId && koleksiAlbumVideo.has(contextInfo.stanzaId)) {
                            senaraiSasaran.push(...(koleksiAlbumVideo.get(contextInfo.stanzaId) || []));
                        } else if (cariMesejVideo(quotedUnwrapped) || cariMesejVideo(msgSimpananReply)) {
                            const vidDitemui = cariMesejVideo(quotedUnwrapped) || cariMesejVideo(msgSimpananReply);
                            const albumIdDariReply = dapatkanParentAlbumId(msgSimpananReply) || dapatkanParentAlbumId(quotedUnwrapped);
                            if (albumIdDariReply && (koleksiAlbumVideo.get(albumIdDariReply)?.length || 0) > 1) {
                                senaraiSasaran.push(...koleksiAlbumVideo.get(albumIdDariReply));
                            } else {
                                senaraiSasaran.push({
                                    key: {
                                        remoteJid: chatJid,
                                        id: contextInfo.stanzaId,
                                        participant: contextInfo.participant
                                    },
                                    message: vidDitemui
                                });
                            }
                        } else if (videoTerakhirChat.has(chatJid)) {
                            const rekodVid = videoTerakhirChat.get(chatJid);
                            if (Date.now() - rekodVid.masa < 10 * 60_000) {
                                const lastVid = rekodVid.msg;
                                const lastParent = dapatkanParentAlbumId(lastVid.message);
                                if (lastParent && (koleksiAlbumVideo.get(lastParent)?.length || 0) > 1) {
                                    senaraiSasaran.push(...koleksiAlbumVideo.get(lastParent));
                                } else {
                                    const lastUnwrapped = bukaBungkusanMesej(lastVid.message);
                                    if (cariMesejVideo(lastUnwrapped)) {
                                        senaraiSasaran.push({
                                            key: lastVid.key,
                                            message: cariMesejVideo(lastUnwrapped)
                                        });
                                    }
                                }
                            }
                        }

                        if (senaraiSasaran.length === 0) {
                            const jenisReply = quotedUnwrapped ? Object.keys(quotedUnwrapped).join(',') : 'tiada_reply';
                            logRalat('ERR-SV-01', `Arahan "${teksAsal}" diterima tetapi tiada video ditemui`, `Chat=${chatJid} | QuotedKeys=[${jenisReply}]`);
                            await hantarKeChat({
                                text: `⚠️ *[ERR-SV-01] Tiada Video Ditemui*\nSila hantar video dengan kapsyen *.sv* atau *reply (balas)* tepat pada mesej video dan taip *.sv*!`
                            });
                            continue;
                        }

                        if (senaraiSasaran.length > 1) {
                            await hantarKeChat({
                                text: `🎞️ Album: ${senaraiSasaran.length} video dijadikan stiker audio satu per satu...`
                            }, { quoted: msg });
                        }

                        for (const item of senaraiSasaran) {
                            barisGiliranStickerVideo(chatJid, item, namaPengirim);
                        }
                        continue;
                    }

                    // 🖼️ .sticker / .s (Gambar -> Sticker HD)
                    if (teks === '!sticker' || teks === '!s') {
                        let targetImgMsg = null;
                        if (m?.imageMessage) {
                            targetImgMsg = { key: msg.key, message: m };
                        } else if (quotedUnwrapped?.imageMessage) {
                            targetImgMsg = {
                                key: { remoteJid: msg.key.remoteJid, id: contextInfo.stanzaId, participant: contextInfo.participant },
                                message: quotedUnwrapped
                            };
                        }
                        if (!targetImgMsg) {
                            logRalat('ERR-STK-01', `Arahan "${teksAsal}" diterima tetapi tiada gambar/video ditemui`, `Chat=${chatJid}`);
                            await hantarKeChat({ text: `🖼️ *[ERR-STK-01]* Hantar gambar/video dengan kapsyen *.s*, atau *reply* pada gambar/video dengan *.s*!` });
                            continue;
                        }
                        const tmpIn = path.join(os.tmpdir(), `wa_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.jpg`);
                        try {
                            const buf = await downloadMediaMessage(targetImgMsg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
                            fs.writeFileSync(tmpIn, buf);
                            const { webpBuffer: stkBuf } = await convertImageToSticker(tmpIn, {
                                crop: { fitMode: 'fit' },
                                author: namaPengirim || 'Web Studio Sticker'
                            });
                            const sentStk = await hantarKeChat({ sticker: stkBuf });
                            if (sentStk?.key?.id) {
                                simpanCacheSticker(sentStk.key.id, sentStk.message?.stickerMessage, stkBuf);
                                stickerTerakhirChat.set(chatJid, { msg: sentStk, masa: Date.now() });
                            }
                        } catch (err) {
                            logRalat('ERR-STK-02', 'Gagal memproses sticker gambar (.s)', err);
                            await hantarKeChat({ text: `❌ *[ERR-STK-02]* Gagal menukar gambar kepada sticker (${err.message}).` });
                        } finally {
                            if (fs.existsSync(tmpIn)) try { fs.unlinkSync(tmpIn); } catch {}
                        }
                        continue;
                    }

                    // 🔄 .toimg / .img (Sticker -> Gambar HD 1024px)
                    if (kataPertama === '!toimg' || kataPertama === '!img' || kataPertama === '!topng') {
                        const ctx =
                            contextInfo ||
                            m?.stickerMessage?.contextInfo ||
                            m?.audioMessage?.contextInfo ||
                            m?.documentMessage?.contextInfo ||
                            msg.message?.extendedTextMessage?.contextInfo;
                        const qMsg = bukaBungkusanMesej(ctx?.quotedMessage);
                        const simpananAsal = ctx?.stanzaId ? bukaBungkusanMesej(simpananMesej.get(ctx.stanzaId)) : null;

                        let targetStickerMsg = null;
                        let cachedRawSticker = ctx?.stanzaId ? cacheBufferSticker.get(`id:${ctx.stanzaId}`) : null;

                        const stkDariReply =
                            (qMsg?.stickerMessage?.directPath || qMsg?.stickerMessage?.url ? qMsg.stickerMessage : null) ||
                            simpananAsal?.stickerMessage ||
                            qMsg?.stickerMessage ||
                            qMsg?.lottieStickerMessage?.message?.stickerMessage;

                        if (stkDariReply) {
                            if (!cachedRawSticker && stkDariReply.fileSha256) {
                                cachedRawSticker = cacheBufferSticker.get(`sha:${Buffer.from(stkDariReply.fileSha256).toString('base64')}`);
                            }
                            targetStickerMsg = {
                                key: { remoteJid: chatJid, id: ctx?.stanzaId, participant: ctx?.participant },
                                message: { stickerMessage: stkDariReply }
                            };
                        } else if (stickerTerakhirChat.has(chatJid)) {
                            const rekodStk = stickerTerakhirChat.get(chatJid);
                            if (Date.now() - rekodStk.masa < 5 * 60_000) {
                                const lastUnwrapped = bukaBungkusanMesej(rekodStk.msg.message);
                                if (lastUnwrapped?.stickerMessage) {
                                    const lastId = rekodStk.msg.key?.id;
                                    if (!cachedRawSticker && lastId) cachedRawSticker = cacheBufferSticker.get(`id:${lastId}`);
                                    if (!cachedRawSticker && lastUnwrapped.stickerMessage.fileSha256) {
                                        cachedRawSticker = cacheBufferSticker.get(`sha:${Buffer.from(lastUnwrapped.stickerMessage.fileSha256).toString('base64')}`);
                                    }
                                    targetStickerMsg = {
                                        key: rekodStk.msg.key,
                                        message: { stickerMessage: lastUnwrapped.stickerMessage }
                                    };
                                }
                            }
                        }

                        if (!targetStickerMsg && !cachedRawSticker) {
                            await hantarKeChat({ text: `🖼️ *[ERR-IMG-01] Tiada Sticker Ditemui*\nSila *reply* pada mana-mana sticker (biasa, bergerak, atau bersuara) dengan *.img*!` });
                            continue;
                        }

                        try {
                            const rawSticker = cachedRawSticker || await downloadMediaMessage(
                                targetStickerMsg,
                                'buffer',
                                {},
                                { logger, reuploadRequest: sock.updateMediaMessage }
                            );
                            const { jpegBuffer, thumbBuffer } = await convertToHdJpeg(rawSticker, { crop: { fitMode: 'fit' } });
                            await hantarKeChat({
                                image: jpegBuffer,
                                mimetype: 'image/jpeg',
                                width: 1024,
                                height: 1024,
                                jpegThumbnail: thumbBuffer
                            }, { quoted: msg });
                        } catch (err) {
                            logRalat('ERR-IMG-02', 'Gagal menukar sticker kepada gambar (.img)', err);
                            await hantarKeChat({ text: `❌ *[ERR-IMG-02]* Gagal menukar sticker kepada gambar (${err.message}).` });
                        }
                        continue;
                    }

                    // 🎵 .tomp3 / .mp3 / .audio
                    if (kataPertama === '!tomp3' || kataPertama === '!mp3' || kataPertama === '!audio' || kataPertama === '!lagu') {
                        const hantarSebagaiFail = /\b(doc|fail|file|download)\b/.test(teks);
                        let targetMedia = null;

                        if (cariMesejVideo(m)) {
                            targetMedia = { key: msg.key, message: cariMesejVideo(m) };
                        } else if (cariMesejVideo(quotedUnwrapped)) {
                            targetMedia = {
                                key: { remoteJid: chatJid, id: contextInfo.stanzaId, participant: contextInfo.participant },
                                message: cariMesejVideo(quotedUnwrapped)
                            };
                        } else if (quotedUnwrapped?.audioMessage || quotedUnwrapped?._soundAudioMessage) {
                            const aud = quotedUnwrapped.audioMessage || quotedUnwrapped._soundAudioMessage;
                            targetMedia = {
                                key: { remoteJid: chatJid, id: contextInfo.stanzaId, participant: contextInfo.participant },
                                message: { audioMessage: aud }
                            };
                        } else if (videoTerakhirChat.has(chatJid)) {
                            const rekodVid = videoTerakhirChat.get(chatJid);
                            if (Date.now() - rekodVid.masa < 60_000) {
                                const vm = cariMesejVideo(bukaBungkusanMesej(rekodVid.msg.message));
                                if (vm) targetMedia = { key: rekodVid.msg.key, message: vm };
                            }
                        }

                        if (!targetMedia) {
                            await hantarKeChat({ text: `🎵 *[ERR-MP3-01] Tiada Video/Audio Ditemui*\nSila hantar atau *reply* pada mana-mana video/voice note dan taip *.mp3*!` });
                            continue;
                        }

                        const tmpIn = path.join(os.tmpdir(), `wa_medin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.bin`);
                        try {
                            const buf = await downloadMediaMessage(targetMedia, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
                            fs.writeFileSync(tmpIn, buf);
                            const { mp3Buffer, durationSec: durasiTepat } = await convertMediaToMp3(tmpIn);
                            if (hantarSebagaiFail) {
                                await hantarKeChat({
                                    document: mp3Buffer,
                                    mimetype: 'audio/mpeg',
                                    fileName: `Audio_${new Date().toISOString().slice(0, 10)}_${durasiTepat}s.mp3`
                                }, { quoted: msg });
                            } else {
                                await hantarMp3Lancar(sock, chatJid, mp3Buffer, durasiTepat, msg);
                            }
                        } catch (err) {
                            logRalat('ERR-MP3-02', 'Gagal menukar media ke MP3 (.mp3)', err);
                            await hantarKeChat({ text: `❌ *[ERR-MP3-02]* Video ini tiada bunyi (mute) atau gagal ditukar ke MP3.` });
                        } finally {
                            if (fs.existsSync(tmpIn)) try { fs.unlinkSync(tmpIn); } catch {}
                        }
                        continue;
                    }

                    // 📋 Arahan Teks & Utiliti
                    let balasan = '';
                    if (teks === '!hai' || teks === '!hello' || teks === '!hi') {
                        balasan = `Hai ${namaPengirim}! 🤖\nSaya ialah Bot & Web Studio WhatsApp.\n\nTaip *menu* atau *.menu* untuk melihat semua fitur yang tersedia!`;
                    } else if (teks === '!menu' || teks === '!help') {
                        balasan =
`🤖 *SENARAI FITUR BOT & WEB STUDIO WHATSAPP* 🤖
Hai *${namaPengirim}*! Berikut adalah arahan pantas:

🎬 *FITUR STICKER & MEDIA*
1️⃣ *.sv* _(atau *.s* / *.sa* / *.stickeraudio* / *.stickervid*)_
   ↳ _Hantar/Reply video untuk dijadikan *Sticker Segi Empat 512x512 HD + Button Sound* 🔊_
2️⃣ *.s* _(atau *.sticker*)_
   ↳ _Hantar/Reply gambar untuk dijadikan *Sticker Gambar HD* 🖼️_
3️⃣ *.toimg* _(atau *.img*)_
   ↳ _Reply pada mana-mana sticker (biasa, bergerak, atau bersuara) untuk tukar jadi *Gambar HD 1024px* 🔄_
4️⃣ *.tomp3* _(atau *.mp3* / *.audio*)_
   ↳ _Reply pada video untuk ambil *Audio MP3 Jernih* (taip *.mp3 doc* untuk fail dokumen) 🎵_

🛠️ *FITUR UTILITI & HIBURAN*
5️⃣ *.kira <angka>* — Kalkulator pantas
6️⃣ *.waktu* — Semak waktu semasa Malaysia
7️⃣ *.jenaka* — Teka-teki & lawak pendek rawak
8️⃣ *.ping* — Uji status & kelajuan respon bot
9️⃣ *.info* — Maklumat sistem bot & Web Studio
🔟 *.log* — Semak senarai kod ralat terkini`;
                    } else if (teks === '!info') {
                        balasan = `🤖 *INFO BOT & WEB STUDIO*\n\n• *Enjin:* Node.js + Baileys Multi-Device\n• *Fitur Khas:* Sound Sticker (Tag 134 Protobuf + Opus Sidecar) + Visual Crop Web Studio\n• *Durasi Sticker:* Adaptif 1-20 Saat (<500KB Favorites Ready)\n• *Status:* Aktif 24/7 ⚡`;
                    } else if (teks === '!waktu') {
                        const sekarang = new Date().toLocaleString('ms-MY', { timeZone: 'Asia/Kuala_Lumpur' });
                        balasan = `⏰ Tarikh & Waktu sekarang:\n*${sekarang}*`;
                    } else if (teks === '!jenaka') {
                        const senaraiLawak = [
                            'Kenapa ayam lintas jalan? 🐔\nSebab dia nak pergi seberang sana! 😆',
                            'Banyak-banyak kotak, kotak apa yang tak boleh diangkat? 📦\nKotak penalti! ⚽😂',
                            'Ikan apa yang paling pemalas? 🐟\nIkan sardin, sebab duduk dalam tin je! 🤣',
                            'Burung apa yang boleh berdiri, boleh baring, tapi tak boleh duduk? 🐧\nBurung penguin! 😆',
                            'Kenapa komputer pergi jumpa doktor? 💻\nSebab dia kena virus! 🤒😂'
                        ];
                        balasan = senaraiLawak[Math.floor(Math.random() * senaraiLawak.length)];
                    } else if (teks === '!log' || teks === '!error' || teks === '!ralat') {
                        balasan = sejarahRalat.length === 0
                            ? `✅ *TIADA RALAT DIREKODKAN*\nSemua sistem berjalan lancar!`
                            : `🛠️ *LOG KOD RALAT TERKINI*\n\n${sejarahRalat.slice(-8).join('\n\n')}`;
                    } else if (teks === '!ping') {
                        balasan = `🏓 *Pong!* Bot & Web Studio sedang aktif! ⚡`;
                    } else if (teks.startsWith('!kira ')) {
                        const ungkapan = teks.slice(6).trim();
                        if (/^[0-9+\-*/().\s]+$/.test(ungkapan)) {
                            try {
                                const jawapan = Function(`"use strict"; return (${ungkapan})`)();
                                balasan = `🧮 *Kalkulator Bot*\n${ungkapan} = *${jawapan}*`;
                            } catch {
                                balasan = `❌ Format kiraan tidak sah. Contoh: *.kira 12 * 5*`;
                            }
                        } else {
                            balasan = `❌ Sila masukkan nombor dan simbol (+ - * /) sahaja.`;
                        }
                    } else {
                        balasan = `🤖 Arahan *"${teksAsal}"* tidak dikenali.\nSila taip *menu* atau *.menu* untuk melihat senarai penuh.`;
                    }

                    await hantarKeChat({ text: balasan });
                } catch (err) {
                    logRalat('ERR-MSG-99', 'Ralat semasa memproses mesej masuk', err);
                }
            }
        });
    }

    async function startInternal() {
        const gen = ++activeGeneration;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (currentSock) {
            try { currentSock.ev.removeAllListeners(); } catch {}
            try { currentSock.end?.(undefined); } catch {}
            currentSock = null;
        }

        connState = 'connecting';
        fs.mkdirSync(sessionDir, { recursive: true });
        cleanHalfRegisteredSession(sessionDir);
        const restoredFromCloud = await vault.restoreIfMissing(sessionDir);
        if (restoredFromCloud) {
            console.log('☁️ Sesi log masuk WhatsApp berjaya dipulihkan secara automatik daripada Vault Awan!');
            tulisKeLogAktiviti('VAULT_RESTORE_OK: Sesi dipulihkan daripada simpanan awan tersulit.');
        }
        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const origKeysSet = state.keys.set.bind(state.keys);
        state.keys.set = async (data) => {
            await origKeysSet(data);
            scheduleVaultBackup(8000);
        };

        const version = await resolveLatestWaVersion();

        if (gen !== activeGeneration) return;

        const sock = makeWASocket({
            version,
            browser: Browsers.ubuntu('Chrome'),
            logger,
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger)
            },
            printQRInTerminal: false,
            syncFullHistory: false,
            shouldSyncHistoryMessage: () => false,
            shouldIgnoreJid: (jid) => !jid || jid === 'status@broadcast' || jid.endsWith('@newsletter'),
            emitOwnEvents: false,
            markOnlineOnConnect: true,
            getMessage: async (key) => simpananMesej.get(key.id) || undefined
        });

        currentSock = sock;
        sock.ev.on('creds.update', async () => {
            await saveCreds();
            scheduleVaultBackup(5000);
        });

        sock.ws.on('CB:ack', (node) => {
            try {
                if (node?.attrs?.class === 'message' && node?.attrs?.error) {
                    logRalat(`ERR-WA-ACK-${node.attrs.error}`, `Pelayan WhatsApp menolak mesej keluar (ID=${node?.attrs?.id})`, JSON.stringify(node?.attrs));
                }
            } catch {}
        });

        sock.ws.on('CB:receipt', (node) => {
            try {
                const type = node?.attrs?.type || 'delivery';
                if (type === 'retry' || node?.attrs?.from?.includes('60430743511169') || node?.attrs?.from?.includes('601116430239')) {
                    tulisKeLogAktiviti(`WA_RECEIPT type=${type} id=${node?.attrs?.id} from=${node?.attrs?.from || '-'} rec=${node?.attrs?.recipient || '-'}`);
                }
            } catch {}
        });

        sock.ev.on('connection.update', (update) => {
            if (gen !== activeGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                connState = 'qr';
                try {
                    currentQrSvg = qrToSvg(qr);
                } catch (qrErr) {
                    logRalat('ERR-QR-01', 'Gagal menjana SVG QR', qrErr);
                }
                if (opts.printQrTerminal !== false) {
                    console.log('\n👉 Imbas QR di laman Web Studio (http://localhost:7860) atau di bawah:');
                    qrcode.generate(qr, { small: true });
                }
            }

            if (connection === 'open') {
                connState = 'open';
                currentQrSvg = null;
                currentPairingCode = null;
                botJid = sock.user?.id ? jidNormalizedUser(sock.user.id) : null;
                botName = sock.user?.name || sock.authState?.creds?.me?.name || 'Alif Ekal';
                sock.sendPresenceUpdate('available').catch(() => {});
                scheduleVaultBackup(1500);
                tulisKeLogAktiviti(`OPEN: Bot & Web Studio hidup sebagai ${botJid}`);
                console.log(`\n✅ WhatsApp Aktif: ${botName} (${botJid})`);
            } else if (connection === 'close') {
                connState = 'close';
                currentQrSvg = null;
                const statusCode = lastDisconnect?.error?.output?.statusCode || 'TIADA_KOD';
                const sebabRalat = lastDisconnect?.error?.message || 'Tiada butiran';

                if (statusCode === 440) {
                    logRalat('ERR-CONN-440', 'Konflik sesi! Ada tetingkap bot lain yang sedang guna sesi WhatsApp ini.', sebabRalat);
                } else if (statusCode === DisconnectReason.loggedOut || statusCode === 401) {
                    logRalat('ERR-CONN-401', 'Sesi lama WhatsApp tamat. Menyediakan QR & Kod Pairing baharu secara automatik...', sebabRalat);
                    botJid = null;
                    botName = null;
                    currentPairingCode = null;
                    try {
                        fs.rmSync(sessionDir, { recursive: true, force: true });
                        fs.mkdirSync(sessionDir, { recursive: true });
                    } catch {}
                    vault.clear().catch(() => {});
                } else {
                    if (statusCode === 405) {
                        cachedWaVersion = null;
                        cleanHalfRegisteredSession(sessionDir);
                    }
                    logRalat(`ERR-CONN-${statusCode}`, 'Sambungan WhatsApp terputus sementara (menyambung semula automatik...)', sebabRalat);
                }

                if (gen === activeGeneration) {
                    const delayMs = statusCode === 440 ? 4000 : 1200;
                    reconnectTimer = setTimeout(() => {
                        reconnectTimer = null;
                        if (gen === activeGeneration) {
                            start().catch((err) => logRalat('ERR-RECONN-01', 'Gagal menyambung semula WhatsApp', err));
                        }
                    }, delayMs);
                    reconnectTimer.unref?.();
                }
            }
        });

        if (enableChatCommands) {
            attachChatHandlers(sock);
        }
    }

    async function start() {
        if (connectingPromise) return connectingPromise;
        const p = startInternal().finally(() => {
            if (connectingPromise === p) connectingPromise = null;
        });
        connectingPromise = p;
        return p;
    }

    async function reconnect() {
        currentPairingCode = null;
        currentQrSvg = null;
        connectingPromise = null;
        await start();
    }

    async function logoutAndReset(clearCloud = true) {
        activeGeneration++;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (vaultBackupTimer) {
            clearTimeout(vaultBackupTimer);
            vaultBackupTimer = null;
        }
        if (currentSock) {
            try { await currentSock.logout(); } catch {}
            try { currentSock.ev.removeAllListeners(); } catch {}
            try { currentSock.end?.(undefined); } catch {}
            currentSock = null;
        }
        connState = 'close';
        botJid = null;
        botName = null;
        currentQrSvg = null;
        currentPairingCode = null;
        try {
            if (fs.existsSync(sessionDir)) {
                fs.rmSync(sessionDir, { recursive: true, force: true });
            }
            fs.mkdirSync(sessionDir, { recursive: true });
        } catch (err) {
            logRalat('ERR-LOGOUT-01', 'Gagal memadam fail sesi lama semasa reset', err);
        }
        if (clearCloud) {
            await vault.clear().catch(() => {});
        }
        connectingPromise = null;
        await start();
    }

    async function shutdown() {
        activeGeneration++;
        if (reconnectTimer) {
            clearTimeout(reconnectTimer);
            reconnectTimer = null;
        }
        if (vaultBackupTimer) {
            clearTimeout(vaultBackupTimer);
            vaultBackupTimer = null;
        }
        if (currentSock) {
            try { currentSock.ev.removeAllListeners(); } catch {}
            try { currentSock.end?.(undefined); } catch {}
            currentSock = null;
        }
        if (vault.enabled) {
            await vault.backup(sessionDir).catch(() => {});
        }
    }

    async function requestPairingCode(phoneNumber) {
        const digits = normalizePhoneDigits(phoneNumber);
        if (connState === 'open') {
            throw new MediaError(
                'ERR-WA-ALREADY-OPEN',
                'WhatsApp sudah pun aktif tersambung! Jika mahu tukar nombor, klik "Log Keluar & Reset" dahulu.',
                `botJid=${botJid}`
            );
        }

        // Jika sesi sebelum ini ada percubaan pairing tergantung atau tiada QR bersih, mulakan soket pendaftaran bersih dahulu
        const existingMeId = currentSock?.authState?.creds?.me?.id;
        if (!currentSock || connState === 'close' || currentPairingCode || (existingMeId && !String(existingMeId).includes(':'))) {
            await logoutAndReset(false);
        }

        // Tunggu sehingga soket mengeluarkan QR pertama (menandakan Noise handshake dengan pelayan WhatsApp sudah siap 100%)
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline && !currentQrSvg && connState !== 'open') {
            await new Promise((r) => setTimeout(r, 250));
        }

        if (connState === 'open') {
            throw new MediaError('ERR-WA-ALREADY-OPEN', 'WhatsApp sudah pun tersambung!');
        }
        if (!currentSock?.requestPairingCode) {
            throw new MediaError('ERR-PAIR-SOCK', 'Soket WhatsApp belum bersedia untuk menjana kod pairing. Sila cuba lagi dalam 2 saat.');
        }

        try {
            const rawCode = await currentSock.requestPairingCode(digits);
            const clean = String(rawCode || '').trim();
            const formatted = clean.length === 8 ? `${clean.slice(0, 4)}-${clean.slice(4)}` : clean;
            currentPairingCode = formatted;
            tulisKeLogAktiviti(`PAIR_CODE_GENERATED phone=${digits} code=${formatted}`);
            return { code: formatted };
        } catch (err) {
            logRalat('ERR-PAIR-FAIL', 'Gagal mendapatkan kod pairing 8-digit daripada WhatsApp', err);
            throw new MediaError(
                'ERR-PAIR-FAIL',
                'Gagal menjana kod pairing 8-digit. Sila tekan butang "Dapatkan Kod" sekali lagi.',
                err?.message || String(err)
            );
        }
    }

    async function waitForOpen(timeoutMs = 7000) {
        const end = Date.now() + timeoutMs;
        while (Date.now() < end && connState === 'connecting') {
            await new Promise((r) => setTimeout(r, 250));
        }
        return connState === 'open';
    }

    async function sendSoundStickerToOwner(webpBuffer, oggBuffer, durationSec = 5) {
        const ownerJid = getOwnerJid();
        try {
            if (oggBuffer && oggBuffer.length > 0) {
                tulisKeLogAktiviti(`SEND_WEB_SV start to=${ownerJid} webp=${webpBuffer.length}B ogg=${oggBuffer.length}B`);
                const messageId = await hantarSoundSticker(currentSock, ownerJid, webpBuffer, oggBuffer, durationSec);
                return { jid: ownerJid, messageId };
            }
            const messageId = await hantarStickerBiasa(currentSock, ownerJid, webpBuffer, true);
            return { jid: ownerJid, messageId };
        } catch (err) {
            if (err instanceof MediaError) throw err;
            logRalat('ERR-WA-SEND-SV', 'Gagal menghantar Sound Sticker ke WhatsApp pemilik', err);
            throw new MediaError('ERR-WA-SEND-SV', 'Gagal menghantar Sound Sticker ke ruang chat WhatsApp anda.', err?.message || String(err));
        }
    }

    async function sendImageStickerToOwner(webpBuffer) {
        const ownerJid = getOwnerJid();
        try {
            const messageId = await hantarStickerBiasa(currentSock, ownerJid, webpBuffer, false);
            return { jid: ownerJid, messageId };
        } catch (err) {
            if (err instanceof MediaError) throw err;
            logRalat('ERR-WA-SEND-STK', 'Gagal menghantar Sticker Gambar ke WhatsApp pemilik', err);
            throw new MediaError('ERR-WA-SEND-STK', 'Gagal menghantar Sticker Gambar ke ruang chat WhatsApp anda.', err?.message || String(err));
        }
    }

    async function sendMp3ToOwner(mp3Buffer, durationSec = 1, asDoc = false) {
        const ownerJid = getOwnerJid();
        try {
            if (asDoc) {
                const sent = await currentSock.sendMessage(ownerJid, {
                    document: mp3Buffer,
                    mimetype: 'audio/mpeg',
                    fileName: `Audio_${new Date().toISOString().slice(0, 10)}_${Math.max(1, Math.round(durationSec))}s.mp3`
                });
                if (sent?.key?.id && sent?.message) {
                    simpananMesej.set(sent.key.id, sent.message);
                    mesejDahProses.add(sent.key.id);
                }
                return { jid: ownerJid, messageId: sent?.key?.id || '' };
            }
            const messageId = await hantarMp3Lancar(currentSock, ownerJid, mp3Buffer, durationSec, null);
            return { jid: ownerJid, messageId };
        } catch (err) {
            logRalat('ERR-WA-SEND-MP3', 'Gagal menghantar Audio MP3 ke WhatsApp pemilik', err);
            throw new MediaError('ERR-WA-SEND-MP3', 'Gagal menghantar Audio MP3 ke ruang chat WhatsApp anda.', err?.message || String(err));
        }
    }

    async function sendHdVideoToOwner(mp4Buffer, meta = {}) {
        const ownerJid = getOwnerJid();
        try {
            const options = { upload: currentSock.waUploadToServer, mediaUploadTimeoutMs: 120_000 };
            const media = await prepareWAMessageMedia(
                {
                    video: mp4Buffer,
                    mimetype: 'video/mp4',
                    caption: 'Video Status HD siap! Tekan Forward -> My Status',
                    jpegThumbnail: meta.thumbBuffer && meta.thumbBuffer.length ? meta.thumbBuffer : undefined,
                    seconds: Math.max(1, Math.round(meta.durationSec || 1)),
                    width: meta.width || undefined,
                    height: meta.height || undefined
                },
                options
            );
            if (!media?.videoMessage) {
                throw new MediaError('ERR-WA-UPLOAD', 'Gagal memuat naik video HD ke pelayan WhatsApp.');
            }
            media.videoMessage.gifPlayback = false;
            if (meta.width) media.videoMessage.width = meta.width;
            if (meta.height) media.videoMessage.height = meta.height;
            media.videoMessage.seconds = Math.max(1, Math.round(meta.durationSec || 1));

            const userJid = currentSock.user?.id ? jidNormalizedUser(currentSock.user.id) : ownerJid;
            const message = generateWAMessageFromContent(ownerJid, media, { userJid });

            simpananMesej.set(message.key.id, message.message);
            mesejDahProses.add(message.key.id);

            tulisKeLogAktiviti(`SEND_WEB_HD_VIDEO id=${message.key.id} to=${ownerJid} bytes=${mp4Buffer.length}`);
            await currentSock.relayMessage(ownerJid, message.message, { messageId: message.key.id });
            return { jid: ownerJid, messageId: message.key.id };
        } catch (err) {
            if (err instanceof MediaError) throw err;
            logRalat('ERR-WA-SEND-HD', 'Gagal menghantar Video Status HD ke WhatsApp pemilik', err);
            throw new MediaError('ERR-WA-SEND-HD', 'Gagal menghantar Video Status HD ke ruang chat WhatsApp anda.', err?.message || String(err));
        }
    }

    function getStatus() {
        return {
            state: connState,
            botJid,
            botName,
            vaultEnabled: Boolean(vault.enabled),
            chatCommandsEnabled: enableChatCommands,
            qrSvg: currentQrSvg,
            pairingCode: currentPairingCode,
            recentErrors: sejarahRalat.slice(-10)
        };
    }

    return {
        start,
        shutdown,
        getStatus,
        waitForOpen,
        requestPairingCode,
        reconnect,
        logoutAndReset,
        sendSoundStickerToOwner,
        sendImageStickerToOwner,
        sendMp3ToOwner,
        sendHdVideoToOwner
    };
}
