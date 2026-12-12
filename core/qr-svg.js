import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const QRCode = require('qrcode-terminal/vendor/QRCode/index.js');
const QRErrorCorrectLevel = require('qrcode-terminal/vendor/QRCode/QRErrorCorrectLevel.js');

export function qrToSvg(text, margin = 2) {
    if (!text) return '';
    const qr = new QRCode(-1, QRErrorCorrectLevel.L);
    qr.addData(String(text));
    qr.make();
    const count = qr.getModuleCount();
    const total = count + margin * 2;
    const parts = [];
    for (let r = 0; r < count; r++) {
        for (let c = 0; c < count; c++) {
            if (qr.isDark(r, c)) {
                parts.push(`M${c + margin},${r + margin}h1v1h-1z`);
            }
        }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="256" height="256" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#ffffff"/><path d="${parts.join('')}" fill="#0f172a"/></svg>`;
}
