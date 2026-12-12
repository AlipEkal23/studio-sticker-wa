import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export function applyAllPatches(rootDir = process.cwd()) {
    const patched = [];
    const alreadyPatched = [];

    const patchFile = (relPath, marker, applyFn) => {
        const fullPath = path.join(rootDir, relPath);
        if (!fs.existsSync(fullPath)) return;
        const orig = fs.readFileSync(fullPath, 'utf8');
        if (orig.includes(marker)) {
            alreadyPatched.push(relPath);
            return;
        }
        const next = applyFn(orig);
        if (next !== orig) {
            fs.writeFileSync(fullPath, next, 'utf8');
            patched.push(relPath);
        }
    };

    // 1. messages-send.js: @lid self-chat recognition & own-device skip
    patchFile(
        'node_modules/@whiskeysockets/baileys/lib/Socket/messages-send.js',
        'meLidUser',
        (src) => src.replace(
            /const \{ user: meUser, device: meDevice \} = jidDecode\(meId\);[\s\S]*?shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity \|\| s1 \|\| s2;/,
            `const { user: meUser, device: meDevice } = jidDecode(meId);
                const meLidUser = authState.creds?.me?.lid?.split(':')[0];
                if (!participant) {
                    devices.push({ user });
                    if (user !== meUser && user !== meLidUser) {
                        devices.push({ user: meUser });
                    }
                    if (additionalAttributes?.['category'] !== 'peer') {
                        const usyncTargets = (user === meUser || user === meLidUser) ? [meId] : [meId, jid];
                        const additionalDevices = await getUSyncDevices(usyncTargets, !!useUserDevicesCache, true);
                        devices.push(...additionalDevices);
                    }
                }
                const allJids = [];
                const meJids = [];
                const otherJids = [];
                const seenJids = new Set();
                for (const { user, device } of devices) {
                    const isMe = user === meUser || (!!meLidUser && user === meLidUser);
                    if (isMe && device === meDevice) {
                        continue;
                    }
                    const targetJid = jidEncode(isMe && isLid ? meLidUser || user : user, isLid ? 'lid' : 's.whatsapp.net', device);
                    if (seenJids.has(targetJid)) {
                        continue;
                    }
                    seenJids.add(targetJid);
                    if (isMe) {
                        meJids.push(targetJid);
                    }
                    else {
                        otherJids.push(targetJid);
                    }
                    allJids.push(targetJid);
                }
                await assertSessions(allJids, false);
                const [{ nodes: meNodes, shouldIncludeDeviceIdentity: s1 }, { nodes: otherNodes, shouldIncludeDeviceIdentity: s2 }] = await Promise.all([
                    createParticipantNodes(meJids, meMsg, extraAttrs),
                    createParticipantNodes(otherJids, message, extraAttrs)
                ]);
                participants.push(...meNodes);
                participants.push(...otherNodes);
                shouldIncludeDeviceIdentity = shouldIncludeDeviceIdentity || s1 || s2;`
        )
    );

    // 2. messages-recv.js: self-chat retry remoteJid, offline unavailable ACK, offline CIPHERTEXT ACK, _isOfflineNode tag
    patchFile(
        'node_modules/@whiskeysockets/baileys/lib/Socket/messages-recv.js',
        '_isOfflineNode',
        (src) => src
            .replace(
                'const remoteJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : attrs.recipient;',
                'const remoteJid = !isNodeFromMe || isJidGroup(attrs.from) ? attrs.from : (attrs.recipient || jidNormalizedUser(attrs.from));'
            )
            .replace(
                /if \(getBinaryNodeChild\(node, 'unavailable'\) && !encNode\) \{\s*await sendMessageAck\(node\);/,
                `if (getBinaryNodeChild(node, 'unavailable') && !encNode) {\n            await sendMessageAck(node);\n            if (node.attrs.offline) {\n                return;\n            }`
            )
            .replace(
                "if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT) {",
                "if (msg?.messageStubParameters?.[0] === MISSING_KEYS_ERROR_TEXT || node.attrs.offline) {"
            )
            .replace(
                "cleanMessage(msg, authState.creds.me.id);\n                    await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');",
                "cleanMessage(msg, authState.creds.me.id);\n                    if (node.attrs.offline) {\n                        msg._isOfflineNode = true;\n                    }\n                    await upsertMessage(msg, node.attrs.offline ? 'append' : 'notify');"
            )
    );

    // 3. event-buffer.js: zero-delay messages.upsert bypass & flush safety
    patchFile(
        'node_modules/@whiskeysockets/baileys/lib/Utils/event-buffer.js',
        "event !== 'messages.upsert'",
        (src) => src
            .replace(
                'if (isBuffering && BUFFERABLE_EVENT_SET.has(event)) {',
                "if (isBuffering && BUFFERABLE_EVENT_SET.has(event) && event !== 'messages.upsert') {"
            )
            .replace(
                /createBufferedFunction\(work\) \{\s*return async \(\.\.\.args\) => \{\s*buffer\(\);\s*try \{\s*return await work\(\.\.\.args\);\s*\}\s*finally \{[\s\S]*?\}\s*\};\s*\}/,
                `createBufferedFunction(work) {
            return async (...args) => {
                const wasBuffering = isBuffering;
                buffer();
                try {
                    return await work(...args);
                }
                finally {
                    if (!wasBuffering) {
                        flush();
                    }
                }
            };
        }`
            )
            .replace(
                'const type = messageUpsertList[0].type;',
                "const type = messageUpsertList.some(m => m.type === 'notify') ? 'notify' : messageUpsertList[0].type;"
            )
    );

    // 4. libsignal/src/session_cipher.js: sort open sessions first & promote decrypted closed session
    patchFile(
        'node_modules/libsignal/src/session_cipher.js',
        'sortedSessions',
        (src) => src
            .replace(
                /const errs = \[\];\s*for \(const session of sessions\) \{[\s\S]*?throw new errors\.SessionError\("No matching sessions found for message"\);/,
                `const errs = [];
        const sortedSessions = [...sessions].sort((a, b) => {
            const aOpen = a.indexInfo?.closed === -1 ? 1 : 0;
            const bOpen = b.indexInfo?.closed === -1 ? 1 : 0;
            if (aOpen !== bOpen) return bOpen - aOpen;
            return (b.indexInfo?.used || 0) - (a.indexInfo?.used || 0);
        });
        for (const session of sortedSessions) {
            let plaintext;
            try {
                plaintext = await this.doDecryptWhisperMessage(data, session);
                session.indexInfo.used = Date.now();
                return {
                    session,
                    plaintext
                };
            } catch (e) {
                errs.push(e);
            }
        }
        throw new errors.SessionError("No matching sessions found for message");`
            )
            .replace(
                /if \(record\.isClosed\(result\.session\)\) \{[\s\S]*?\}/,
                `if (record.isClosed(result.session)) {
                for (const s of record.getSessions()) {
                    if (s !== result.session && !record.isClosed(s)) {
                        record.closeSession(s);
                    }
                }
                record.openSession(result.session);
            }`
            )
    );

    return { patched, alreadyPatched };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const res = applyAllPatches();
    if (res.patched.length) {
        console.log(`[patch-baileys] Applied patches to: ${res.patched.join(', ')}`);
    }
}
