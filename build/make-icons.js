'use strict';
// Gera build/icon.ico, build/icon.png e src/assets/icon.png a partir de build/icon.svg
// Uso: node build/make-icons.js
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const root = path.join(__dirname, '..');
const svg = fs.readFileSync(path.join(__dirname, 'icon.svg'));
const render = (size) => sharp(svg, { density: Math.max(72, (size / 1024) * 72 * 4) }).resize(size, size).png().toBuffer();

(async () => {
  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const images = await Promise.all(icoSizes.map(render));

  // ICO com imagens PNG embutidas
  const header = Buffer.alloc(6 + 16 * images.length);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  let offset = header.length;
  images.forEach((img, i) => {
    const s = icoSizes[i];
    const e = 6 + i * 16;
    header.writeUInt8(s >= 256 ? 0 : s, e);
    header.writeUInt8(s >= 256 ? 0 : s, e + 1);
    header.writeUInt8(0, e + 2);
    header.writeUInt8(0, e + 3);
    header.writeUInt16LE(1, e + 4);
    header.writeUInt16LE(32, e + 6);
    header.writeUInt32LE(img.length, e + 8);
    header.writeUInt32LE(offset, e + 12);
    offset += img.length;
  });
  fs.writeFileSync(path.join(__dirname, 'icon.ico'), Buffer.concat([header, ...images]));

  const big = await render(1024);
  fs.writeFileSync(path.join(__dirname, 'icon.png'), big);
  fs.mkdirSync(path.join(root, 'src', 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'assets', 'icon.png'), await render(256));
  console.log('Ícones gerados.');
})();
