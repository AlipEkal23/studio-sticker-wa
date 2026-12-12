import ffmpegStaticPath from 'ffmpeg-static';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const execFileAsync = promisify(execFile);

export class MediaError extends Error {
    constructor(code, message, details = '', meta = {}) {
        super(message);
        this.name = 'MediaError';
        this.code = code;
        this.details = details;
        this.meta = meta;
    }
}

let cachedFfmpegPath = null;
export function resolveFfmpegPath() {
    if (cachedFfmpegPath) return cachedFfmpegPath;
    if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
        cachedFfmpegPath = process.env.FFMPEG_PATH;
        return cachedFfmpegPath;
    }
    if (process.platform !== 'win32') {
        try {
            execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
            cachedFfmpegPath = 'ffmpeg';
            return cachedFfmpegPath;
        } catch {}
    }
    cachedFfmpegPath = ffmpegStaticPath || 'ffmpeg';
    return cachedFfmpegPath;
}

function formatFfmpegFailure(err) {
    const rawStderr = String(err?.stderr || err?.message || 'Unknown FFmpeg error').trim();
    const lines = rawStderr.split(/\r?\n/).filter(Boolean);
    return lines.slice(-6).join('\n');
}

export const HAD_MAKSIMUM_SAAT = 20;

const TANGGA_KUALITI_WEBP = [
    { fps: 28, kualiti: 74, saiz: 480 },
    { fps: 25, kualiti: 68, saiz: 448 },
    { fps: 22, kualiti: 60, saiz: 400 },
    { fps: 20, kualiti: 54, saiz: 368 },
    { fps: 18, kualiti: 48, saiz: 336 },
    { fps: 16, kualiti: 44, saiz: 312 },
    { fps: 14, kualiti: 40, saiz: 288 },
    { fps: 13, kualiti: 36, saiz: 264 },
    { fps: 11, kualiti: 32, saiz: 240 },
    { fps: 10, kualiti: 28, saiz: 208 },
    { fps: 9,  kualiti: 24, saiz: 176 },
    { fps: 8,  kualiti: 22, saiz: 144, noSharpen: true },
    { fps: 7,  kualiti: 18, saiz: 120, noSharpen: true },
    { fps: 6,  kualiti: 14, saiz: 96,  noSharpen: true }
];

function riffChunk(type, payload) {
    const header = Buffer.alloc(8);
    header.write(type, 0, 'ascii');
    header.writeUInt32LE(payload.length, 4);
    return Buffer.concat([header, payload, payload.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}

export function inspectWebp(data) {
    if (!Buffer.isBuffer(data) || data.length < 20 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WEBP') {
        throw new MediaError('ERR-WEBP-INVALID', 'Fail yang dihasilkan bukan format WebP yang sah.', `Buffer length=${data?.length || 0}`);
    }
    let offset = 12, width = 512, height = 512, animated = false, frames = 0, durationMs = 0;
    while (offset + 8 <= data.length) {
        const type = data.toString('ascii', offset, offset + 4);
        const size = data.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (body + size > data.length) break;
        if (type === 'VP8X') {
            animated = (data[body] & 0x02) !== 0;
            width = data.readUIntLE(body + 4, 3) + 1;
            height = data.readUIntLE(body + 7, 3) + 1;
        } else if (type === 'ANMF') {
            frames++;
            durationMs += data.readUIntLE(body + 12, 3);
        }
        offset = body + size + (size % 2);
    }
    return { width, height, animated, frames, durationMs };
}

export function addStickerMetadata(webpBuffer, packName = '', publisher = 'Web Studio Sticker') {
    const info = inspectWebp(webpBuffer);
    const json = Buffer.from(JSON.stringify({
        'sticker-pack-id': 'bot-whatsapp-sound-sticker',
        'sticker-pack-name': packName,
        'sticker-pack-publisher': publisher,
        'emojis': ['🔊']
    }), 'utf8');

    const tiff = Buffer.from([
        0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00,
        0x01, 0x00, 0x41, 0x57, 0x07, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x16, 0x00, 0x00, 0x00
    ]);
    tiff.writeUInt32LE(json.length, 14);
    const exif = riffChunk('EXIF', Buffer.concat([tiff, json]));

    const chunks = [];
    let offset = 12, hasVp8x = false, hasAlpha = false;
    while (offset + 8 <= webpBuffer.length) {
        const type = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);
        const end = offset + 8 + size + (size % 2);
        if (type === 'ALPH' || type === 'VP8L') hasAlpha = true;
        if (type !== 'EXIF') chunks.push(Buffer.from(webpBuffer.subarray(offset, end)));
        if (type === 'VP8X') hasVp8x = true;
        offset = end;
    }

    if (!hasVp8x) {
        const vp8x = Buffer.alloc(10);
        vp8x[0] = hasAlpha ? 0x10 : 0;
        vp8x.writeUIntLE(info.width - 1, 4, 3);
        vp8x.writeUIntLE(info.height - 1, 7, 3);
        chunks.unshift(riffChunk('VP8X', vp8x));
    }
    chunks[0][8] = chunks[0][8] | 0x08;

    const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), ...chunks, exif]);
    const riff = Buffer.alloc(8);
    riff.write('RIFF', 0, 'ascii');
    riff.writeUInt32LE(body.length, 4);
    return Buffer.concat([riff, body]);
}

export function ekstrakFramePertamaWebp(webpBuffer) {
    if (!Buffer.isBuffer(webpBuffer) || webpBuffer.length < 20 || webpBuffer.toString('ascii', 0, 4) !== 'RIFF' || webpBuffer.toString('ascii', 8, 12) !== 'WEBP') {
        return webpBuffer;
    }
    let offset = 12;
    while (offset + 8 <= webpBuffer.length) {
        const type = webpBuffer.toString('ascii', offset, offset + 4);
        const size = webpBuffer.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (body + size > webpBuffer.length) break;

        if (type === 'ANMF' && size > 16) {
            const wMinus1 = webpBuffer.readUIntLE(body + 6, 3);
            const hMinus1 = webpBuffer.readUIntLE(body + 9, 3);
            const subData = webpBuffer.subarray(body + 16, body + size);

            let subOff = 0, adaAlpha = false;
            const subChunks = [];
            while (subOff + 8 <= subData.length) {
                const sType = subData.toString('ascii', subOff, subOff + 4);
                const sSize = subData.readUInt32LE(subOff + 4);
                const sEnd = subOff + 8 + sSize + (sSize % 2);
                if (subOff + 8 + sSize > subData.length) break;
                if (sType === 'ALPH') adaAlpha = true;
                if (sType === 'ALPH' || sType === 'VP8 ' || sType === 'VP8L') {
                    subChunks.push(subData.subarray(subOff, Math.min(sEnd, subData.length)));
                }
                subOff = sEnd;
            }
            if (subChunks.length === 0) break;

            const bahagian = [Buffer.from('WEBP', 'ascii')];
            if (adaAlpha) {
                const vp8x = Buffer.alloc(10);
                vp8x[0] = 0x10;
                vp8x.writeUIntLE(wMinus1, 4, 3);
                vp8x.writeUIntLE(hMinus1, 7, 3);
                bahagian.push(riffChunk('VP8X', vp8x));
            }
            bahagian.push(...subChunks);

            const isi = Buffer.concat(bahagian);
            const kepalaRiff = Buffer.alloc(8);
            kepalaRiff.write('RIFF', 0, 'ascii');
            kepalaRiff.writeUInt32LE(isi.length, 4);
            return Buffer.concat([kepalaRiff, isi]);
        }
        offset = body + size + (size % 2);
    }
    return webpBuffer;
}

export function buildCropFilter(crop = {}, workingSize = 512, finalSize = 512) {
    const fitMode = crop?.fitMode === 'fit' ? 'fit' : 'crop';
    if (fitMode === 'fit') {
        const base = `scale=${workingSize}:${workingSize}:force_original_aspect_ratio=decrease:flags=lanczos,format=rgba,pad=${workingSize}:${workingSize}:(ow-iw)/2:(oh-ih)/2:color=#00000000`;
        return workingSize === finalSize ? base : `${base},scale=${finalSize}:${finalSize}:flags=bicubic`;
    }

    const hasExplicitBox = Number.isFinite(Number(crop?.size)) && Number(crop.size) > 0;
    if (hasExplicitBox) {
        const s = Math.max(2, Math.round(Number(crop.size)));
        const cx = Math.max(0, Math.round(Number(crop.x) || 0));
        const cy = Math.max(0, Math.round(Number(crop.y) || 0));
        const clampedCrop = `crop='min(iw,min(ih,${s}))':'min(iw,min(ih,${s}))':'max(0,min(iw-out_w,${cx}))':'max(0,min(ih-out_h,${cy}))'`;
        const scaled = `${clampedCrop},scale=${workingSize}:${workingSize}:flags=lanczos`;
        return workingSize === finalSize ? scaled : `${scaled},scale=${finalSize}:${finalSize}:flags=bicubic`;
    }

    const autoCrop = `scale=${workingSize}:${workingSize}:force_original_aspect_ratio=increase:flags=lanczos,crop=${workingSize}:${workingSize}:(iw-${workingSize})/2:(ih-${workingSize})/3`;
    return workingSize === finalSize ? autoCrop : `${autoCrop},scale=${finalSize}:${finalSize}:flags=bicubic`;
}

export async function extractOpusAudio(inputPath, outputPath, startSec = 0, durationSec = 20) {
    const ff = resolveFfmpegPath();
    await execFileAsync(ff, [
        '-y', '-threads', '0',
        '-ss', String(Math.max(0, Number(startSec) || 0)),
        '-t', String(Math.max(0.5, Number(durationSec) || 20)),
        '-i', inputPath,
        '-vn', '-sn', '-dn',
        '-ac', '1', '-ar', '48000',
        '-af', 'aresample=async=1:first_pts=0',
        '-c:a', 'libopus', '-b:a', '32k',
        '-application', 'audio',
        '-avoid_negative_ts', 'make_zero',
        '-map_metadata', '-1',
        '-f', 'ogg',
        outputPath
    ]);
}

export async function convertVideoToSticker(inputPath, opts = {}) {
    const ff = resolveFfmpegPath();
    const hadBytes = 480 * 1024;
    const sasaranIdeal = 452 * 1024;
    const startSec = Math.max(0, Number(opts.startSec) || 0);
    const rawDuration = opts.endSec !== undefined && Number(opts.endSec) > startSec
        ? Number(opts.endSec) - startSec
        : (Number(opts.durationSec) || HAD_MAKSIMUM_SAAT);
    const durasiSasaran = Math.min(HAD_MAKSIMUM_SAAT, Math.max(0.5, rawDuration));

    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tmpWebp = path.join(os.tmpdir(), `ws_vid_${uid}.webp`);
    const tmpOgg = path.join(os.tmpdir(), `ws_aud_${uid}.ogg`);
    const probeA = `${tmpWebp}.pa.webp`;
    const probeB = `${tmpWebp}.pb.webp`;

    // Anti-bintik latar (hqdn3d) + penajam teks halus (unsharp luma) supaya bajet 500KB fokus pada teks & wajah
    const buildVideoVf = (p) => {
        const base = `setpts=PTS-STARTPTS,fps=${p.fps},${buildCropFilter(opts.crop, p.saiz, 512)},hqdn3d=1.8:1.5:4:3`;
        return p.noSharpen ? base : `${base},unsharp=3:3:0.4:3:3:0.0`;
    };

    try {
        const audioTask = extractOpusAudio(inputPath, tmpOgg, startSec, durasiSasaran)
            .then(() => fs.existsSync(tmpOgg) && fs.statSync(tmpOgg).size > 300)
            .catch(() => false);

        let indeks = 2;
        try {
            if (durasiSasaran >= 2) {
                const rujukan = TANGGA_KUALITI_WEBP[2];
                const vfRujukan = buildVideoVf(rujukan);
                const tA = (startSec + durasiSasaran * 0.15).toFixed(2);
                const tB = (startSec + Math.max(0.5, durasiSasaran * 0.60)).toFixed(2);

                const jalankanProbe = (mula, failOut) => execFileAsync(ff, [
                    '-y', '-threads', '2',
                    '-ss', mula,
                    '-t', '0.5',
                    '-i', inputPath,
                    '-vf', vfRujukan,
                    '-vcodec', 'libwebp',
                    '-lossless', '0',
                    '-compression_level', '4',
                    '-q:v', String(rujukan.kualiti),
                    '-preset', 'default',
                    '-loop', '0',
                    '-an',
                    '-vsync', '0',
                    failOut
                ]);

                await Promise.all([jalankanProbe(tA, probeA), jalankanProbe(tB, probeB)]);
                const saiz1Saat = (fs.existsSync(probeA) ? fs.statSync(probeA).size : 0) +
                                  (fs.existsSync(probeB) ? fs.statSync(probeB).size : 0);
                if (saiz1Saat > 0) {
                    const anggaranPenuh = saiz1Saat * durasiSasaran * 0.96;
                    const nisbah = Math.max(0.08, anggaranPenuh / sasaranIdeal);
                    indeks = Math.round(2 + Math.log(nisbah) / Math.log(1.26));
                    indeks = Math.max(0, Math.min(TANGGA_KUALITI_WEBP.length - 1, indeks));
                }
            } else {
                indeks = 0;
            }
        } catch {
            indeks = durasiSasaran > 12 ? 5 : durasiSasaran > 6 ? 3 : 1;
        } finally {
            for (const f of [probeA, probeB]) {
                if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
            }
        }

        let sudahNaikKualiti = false;
        while (indeks < TANGGA_KUALITI_WEBP.length) {
            const p = TANGGA_KUALITI_WEBP[indeks];
            try {
                await execFileAsync(ff, [
                    '-y', '-threads', '2',
                    '-ss', String(startSec),
                    '-t', String(durasiSasaran),
                    '-i', inputPath,
                    '-vf', buildVideoVf(p),
                    '-vcodec', 'libwebp',
                    '-lossless', '0',
                    '-compression_level', '4',
                    '-q:v', String(p.kualiti),
                    '-preset', 'default',
                    '-loop', '0',
                    '-an',
                    '-vsync', '0',
                    tmpWebp
                ]);
            } catch (err) {
                throw new MediaError(
                    'ERR-FFMPEG-WEBP',
                    'Gagal menukar video kepada sticker WebP. Pastikan fail video tidak rosak.',
                    formatFfmpegFailure(err),
                    { startSec, durasiSasaran, step: p }
                );
            }

            const saizHasil = fs.statSync(tmpWebp).size;
            if (!sudahNaikKualiti && saizHasil < 350 * 1024 && indeks >= 1) {
                sudahNaikKualiti = true;
                const naik = Math.max(1, Math.min(indeks, Math.floor(Math.log(sasaranIdeal / Math.max(10_000, saizHasil)) / Math.log(1.28))));
                indeks = Math.max(0, indeks - naik);
                continue;
            }
            if (saizHasil <= hadBytes || indeks === TANGGA_KUALITI_WEBP.length - 1) {
                break;
            }
            sudahNaikKualiti = true;
            const lompatan = Math.max(1, Math.ceil(Math.log(saizHasil / (445 * 1024)) / Math.log(1.24)));
            indeks = Math.min(TANGGA_KUALITI_WEBP.length - 1, indeks + lompatan);
        }

        // Pengawal keselamatan mutlak: WhatsApp tolak sticker animasi > 500,000 bait (jadi petak kelabu kosong).
        // Jika video 20s terlalu padat walaupun pada tangga terendah, pendekkan durasi sedikit agar 100% < 500 KB.
        let durasiSebenar = durasiSasaran;
        for (let cubaan = 0; cubaan < 2; cubaan++) {
            const saizAkhir = fs.existsSync(tmpWebp) ? fs.statSync(tmpWebp).size : 0;
            if (saizAkhir <= hadBytes) break;
            const pTerendah = TANGGA_KUALITI_WEBP[TANGGA_KUALITI_WEBP.length - 1];
            durasiSebenar = Math.max(1, Number((durasiSebenar * ((hadBytes * 0.90) / saizAkhir)).toFixed(2)));
            await execFileAsync(ff, [
                '-y', '-threads', '2',
                '-ss', String(startSec),
                '-t', String(durasiSebenar),
                '-i', inputPath,
                '-vf', buildVideoVf(pTerendah),
                '-vcodec', 'libwebp',
                '-lossless', '0',
                '-compression_level', '5',
                '-q:v', String(pTerendah.kualiti),
                '-preset', 'default',
                '-loop', '0',
                '-an',
                '-vsync', '0',
                tmpWebp
            ]);
        }

        const hasAudio = await audioTask;
        const rawWebp = fs.readFileSync(tmpWebp);
        const info = inspectWebp(rawWebp);
        const webpBuffer = addStickerMetadata(rawWebp, '', opts.author || 'Web Studio Sticker');
        const oggBuffer = hasAudio && fs.existsSync(tmpOgg) ? fs.readFileSync(tmpOgg) : null;
        const actualSec = info.durationMs > 0 ? Math.max(1, Math.ceil(info.durationMs / 1000)) : Math.max(1, Math.ceil(durasiSasaran));

        return {
            webpBuffer,
            oggBuffer,
            hasAudio: Boolean(oggBuffer),
            durationSec: actualSec,
            frames: info.frames
        };
    } finally {
        for (const f of [tmpWebp, tmpOgg, probeA, probeB]) {
            if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
        }
    }
}

export async function convertImageToSticker(inputPath, opts = {}) {
    const ff = resolveFfmpegPath();
    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tmpOut = path.join(os.tmpdir(), `ws_imgstk_${uid}.webp`);
    try {
        const vf = buildCropFilter(opts.crop || { fitMode: 'fit' }, 512, 512);
        for (const q of [82, 68, 52, 36]) {
            try {
                await execFileAsync(ff, [
                    '-y', '-i', inputPath,
                    '-frames:v', '1',
                    '-vf', vf,
                    '-vcodec', 'libwebp',
                    '-lossless', '0',
                    '-q:v', String(q),
                    tmpOut
                ]);
            } catch (err) {
                throw new MediaError(
                    'ERR-FFMPEG-IMG-STICKER',
                    'Gagal menukar gambar kepada sticker WebP.',
                    formatFfmpegFailure(err),
                    { crop: opts.crop }
                );
            }
            const withMeta = addStickerMetadata(fs.readFileSync(tmpOut), '', opts.author || 'Web Studio Sticker');
            if (withMeta.length <= 98_000 || q === 36) {
                return { webpBuffer: withMeta };
            }
        }
        return { webpBuffer: addStickerMetadata(fs.readFileSync(tmpOut), '', opts.author || 'Web Studio Sticker') };
    } finally {
        if (fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch {}
    }
}

export async function convertMediaToMp3(inputPath, opts = {}) {
    const ff = resolveFfmpegPath();
    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tmpOut = path.join(os.tmpdir(), `ws_mp3_${uid}.mp3`);
    const args = ['-y', '-threads', '2'];
    const startSec = Number(opts.startSec) || 0;
    if (startSec > 0) {
        args.push('-ss', String(startSec));
    }
    if (opts.endSec !== undefined && Number(opts.endSec) > startSec) {
        args.push('-t', String(Number(opts.endSec) - startSec));
    }
    args.push(
        '-i', inputPath,
        '-vn', '-sn', '-dn',
        '-ac', '2',
        '-ar', '44100',
        '-af', 'aresample=async=1:first_pts=0',
        '-c:a', 'libmp3lame',
        '-b:a', '128k',
        '-write_xing', '0',
        '-id3v2_version', '0',
        '-map_metadata', '-1',
        '-f', 'mp3',
        tmpOut
    );

    try {
        await execFileAsync(ff, args);
        if (!fs.existsSync(tmpOut) || fs.statSync(tmpOut).size < 200) {
            throw new MediaError('ERR-MP3-SILENT', 'Fail ini tiada jalur bunyi (mute) untuk ditukar kepada MP3.', 'Output MP3 empty');
        }
        const mp3Buffer = fs.readFileSync(tmpOut);
        const durationSec = Math.max(1, Math.round(mp3Buffer.length / 16000));
        return { mp3Buffer, durationSec };
    } catch (err) {
        if (err instanceof MediaError) throw err;
        throw new MediaError(
            'ERR-FFMPEG-MP3',
            'Video/fail ini tiada bunyi (mute) atau gagal ditukar kepada MP3.',
            formatFfmpegFailure(err),
            { startSec, endSec: opts.endSec }
        );
    } finally {
        if (fs.existsSync(tmpOut)) try { fs.unlinkSync(tmpOut); } catch {}
    }
}

export async function convertToHdJpeg(inputBufferOrPath, opts = {}) {
    const ff = resolveFfmpegPath();
    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tmpIn = path.join(os.tmpdir(), `ws_hdin_${uid}.bin`);
    const tmpOut = path.join(os.tmpdir(), `ws_hdout_${uid}.jpg`);
    const tmpThumb = path.join(os.tmpdir(), `ws_hdth_${uid}.jpg`);

    try {
        const rawBuf = Buffer.isBuffer(inputBufferOrPath) ? inputBufferOrPath : fs.readFileSync(inputBufferOrPath);
        const preparedBuf = ekstrakFramePertamaWebp(rawBuf);
        fs.writeFileSync(tmpIn, preparedBuf);

        const cropStage = opts.crop
            ? `${buildCropFilter(opts.crop, 1024, 1024)},`
            : '';

        await Promise.all([
            execFileAsync(ff, [
                '-y', '-threads', '2',
                '-i', tmpIn,
                '-frames:v', '1',
                '-vf', `${cropStage}format=rgba,split[fg][bg];[bg]drawbox=c=white@1:t=fill[w];[w][fg]overlay=0:0,scale=1024:1024:flags=lanczos,format=yuvj420p`,
                '-q:v', '2',
                tmpOut
            ]),
            execFileAsync(ff, [
                '-y', '-threads', '1',
                '-i', tmpIn,
                '-frames:v', '1',
                '-vf', `${cropStage}format=rgba,split[fg][bg];[bg]drawbox=c=white@1:t=fill[w];[w][fg]overlay=0:0,scale=64:64:flags=bicubic,format=yuvj420p`,
                '-q:v', '6',
                tmpThumb
            ])
        ]);

        return {
            jpegBuffer: fs.readFileSync(tmpOut),
            thumbBuffer: fs.existsSync(tmpThumb) ? fs.readFileSync(tmpThumb) : Buffer.alloc(0)
        };
    } catch (err) {
        throw new MediaError(
            'ERR-FFMPEG-HD-JPEG',
            'Gagal menukar fail kepada Gambar HD JPEG.',
            formatFfmpegFailure(err),
            { crop: opts.crop }
        );
    } finally {
        for (const f of [tmpIn, tmpOut, tmpThumb]) {
            if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
        }
    }
}

async function probeVideoStream(inputPath) {
    const ff = resolveFfmpegPath();
    let stderr = '';
    try {
        await execFileAsync(ff, ['-hide_banner', '-i', inputPath]);
    } catch (err) {
        stderr = String(err?.stderr || '');
    }

    let durationSec = 0;
    const durMatch = stderr.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (durMatch) {
        durationSec = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);
    }

    const vidLine = stderr.split(/\r?\n/).find((l) => /Stream #\d+:\d+.*Video:/i.test(l)) || '';
    const audLine = stderr.split(/\r?\n/).find((l) => /Stream #\d+:\d+.*Audio:/i.test(l)) || '';

    const vCodecMatch = vidLine.match(/Video:\s*([a-zA-Z0-9_]+)/i);
    const videoCodec = vCodecMatch ? vCodecMatch[1].toLowerCase() : '';

    const pixMatch = vidLine.match(/Video:[^,]+,\s*([a-z0-9_]+)/i);
    const pixFmt = pixMatch ? pixMatch[1].toLowerCase() : '';

    const dimMatch = vidLine.match(/,\s*(\d{2,5})x(\d{2,5})(?:\s|,|\[)/);
    let width = dimMatch ? Number(dimMatch[1]) : 1080;
    let height = dimMatch ? Number(dimMatch[2]) : 1920;

    // Jika video telefon mempunyai metadata putaran 90/270 darjah, tukar lebar & tinggi
    if (/rotation of -?(?:90|270)\b/i.test(stderr) || /rotate\s*:\s*(?:90|270)\b/i.test(stderr)) {
        [width, height] = [height, width];
    }

    const aCodecMatch = audLine.match(/Audio:\s*([a-zA-Z0-9_]+)/i);
    const audioCodec = aCodecMatch ? aCodecMatch[1].toLowerCase() : '';

    return { durationSec, videoCodec, pixFmt, width, height, audioCodec };
}

export async function prepareHdStatusVideo(inputPath, opts = {}) {
    const ff = resolveFfmpegPath();
    const uid = `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const tmpOut = path.join(os.tmpdir(), `ws_hdvid_${uid}.mp4`);
    const tmpThumb = path.join(os.tmpdir(), `ws_hdvth_${uid}.jpg`);

    try {
        const probe = await probeVideoStream(inputPath);
        const fileSize = fs.statSync(inputPath).size;
        const startSec = Math.max(0, Number(opts.startSec) || 0);
        const rawEnd = opts.endSec !== undefined ? Number(opts.endSec) : undefined;
        const isTrimmed = startSec > 0.1 || (rawEnd !== undefined && probe.durationSec > 0 && rawEnd < probe.durationSec - 0.35);
        const targetDur = rawEnd !== undefined && rawEnd > startSec
            ? Math.max(0.5, rawEnd - startSec)
            : (probe.durationSec > startSec ? probe.durationSec - startSec : probe.durationSec);

        const rect = opts.cropRect;
        const hasCropRect = Boolean(rect && Number(rect.w) > 0 && Number(rect.h) > 0);
        let cropPrefix = '';
        let targetScaleExpr = "scale='min(1920,iw)':'min(1920,ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2";
        if (hasCropRect) {
            const cw = Math.max(2, Math.round(Number(rect.w)));
            const ch = Math.max(2, Math.round(Number(rect.h)));
            const cx = Math.max(0, Math.round(Number(rect.x) || 0));
            const cy = Math.max(0, Math.round(Number(rect.y) || 0));
            cropPrefix = `crop='min(iw,${cw})':'min(ih,${ch})':'max(0,min(iw-out_w,${cx}))':'max(0,min(ih-out_h,${cy}))',`;

            // Pastikan hasil potongan 16:9 / 9:16 / 4:3 / auto tepat pada resolusi HD
            const ratioHint = String(opts.targetRatio || '').trim();
            if (ratioHint === '16:9') {
                const outW = cw >= 1280 ? 1920 : 1280;
                const outH = cw >= 1280 ? 1080 : 720;
                targetScaleExpr = `scale=${outW}:${outH}:flags=lanczos,setsar=1`;
            } else if (ratioHint === '9:16') {
                const outW = cw >= 900 ? 1080 : 720;
                const outH = cw >= 900 ? 1920 : 1280;
                targetScaleExpr = `scale=${outW}:${outH}:flags=lanczos,setsar=1`;
            } else if (ratioHint === '4:3') {
                const outW = cw >= 1000 ? 1440 : 1280;
                const outH = cw >= 1000 ? 1080 : 960;
                targetScaleExpr = `scale=${outW}:${outH}:flags=lanczos,setsar=1`;
            } else if (ratioHint === 'auto') {
                const longSide = Math.max(1280, Math.min(1920, Math.max(cw, ch)));
                const scaleFactor = longSide / Math.max(cw, ch);
                const outW = Math.max(2, Math.round((cw * scaleFactor) / 2) * 2);
                const outH = Math.max(2, Math.round((ch * scaleFactor) / 2) * 2);
                targetScaleExpr = `scale=${outW}:${outH}:flags=lanczos,setsar=1`;
            }
        }

        const canStreamCopy = Boolean(
            !isTrimmed &&
            !hasCropRect &&
            probe.videoCodec === 'h264' &&
            probe.pixFmt.startsWith('yuv420p') &&
            !probe.pixFmt.includes('10') &&
            (!probe.audioCodec || probe.audioCodec === 'aac') &&
            fileSize <= 64 * 1024 * 1024
        );

        const thumbTask = execFileAsync(ff, [
            '-y', '-threads', '1',
            ...(startSec > 0 ? ['-ss', String(startSec)] : []),
            '-i', inputPath,
            '-frames:v', '1',
            '-vf', `${cropPrefix}scale=320:-2:flags=bicubic`,
            '-q:v', '4',
            tmpThumb
        ]).catch(() => {});

        if (canStreamCopy) {
            await Promise.all([
                execFileAsync(ff, [
                    '-y',
                    '-i', inputPath,
                    '-c', 'copy',
                    '-movflags', '+faststart',
                    tmpOut
                ]),
                thumbTask
            ]);
        } else {
            const encArgs = ['-y', '-threads', '2'];
            if (startSec > 0) encArgs.push('-ss', String(startSec));
            if (isTrimmed && targetDur > 0) encArgs.push('-t', String(targetDur));
            encArgs.push(
                '-i', inputPath,
                '-vf', `${cropPrefix}${targetScaleExpr}`,
                '-c:v', 'libx264',
                '-preset', 'veryfast',
                '-crf', '19',
                '-maxrate', '12M',
                '-bufsize', '24M',
                '-pix_fmt', 'yuv420p',
                '-c:a', 'aac',
                '-b:a', '192k',
                '-movflags', '+faststart',
                tmpOut
            );
            await Promise.all([execFileAsync(ff, encArgs), thumbTask]);
        }

        const outProbe = canStreamCopy ? probe : await probeVideoStream(tmpOut);
        return {
            mp4Buffer: fs.readFileSync(tmpOut),
            thumbBuffer: fs.existsSync(tmpThumb) ? fs.readFileSync(tmpThumb) : Buffer.alloc(0),
            width: outProbe.width || probe.width || 1080,
            height: outProbe.height || probe.height || 1920,
            durationSec: Number((outProbe.durationSec || targetDur || 1).toFixed(1)),
            streamCopied: canStreamCopy
        };
    } catch (err) {
        if (err instanceof MediaError) throw err;
        throw new MediaError(
            'ERR-FFMPEG-HD-STATUS',
            'Gagal menyediakan Video Status HD. Pastikan fail ialah video yang sah.',
            formatFfmpegFailure(err),
            { startSec: opts.startSec, endSec: opts.endSec }
        );
    } finally {
        for (const f of [tmpOut, tmpThumb]) {
            if (fs.existsSync(f)) try { fs.unlinkSync(f); } catch {}
        }
    }
}
