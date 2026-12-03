'use strict';
const electron = require('electron');
const { app, BrowserWindow, ipcMain, dialog, clipboard, nativeImage, shell } = electron;

// Área de transferência: compatível com a API nova (ClipboardItem, Electron 45+) e a antiga
async function clipboardReadPng() {
  if (typeof clipboard.readImage === 'function') {
    const img = clipboard.readImage();
    return img.isEmpty() ? null : img.toPNG();
  }
  const items = await clipboard.read();
  for (const item of items) {
    const type = item.types.find((t) => t.startsWith('image/'));
    if (type) return Buffer.from(await (await item.getType(type)).arrayBuffer());
  }
  return null;
}
async function clipboardWritePng(buf) {
  if (typeof clipboard.writeImage === 'function') {
    clipboard.writeImage(nativeImage.createFromBuffer(buf));
    return;
  }
  await clipboard.write([new electron.ClipboardItem({ 'image/png': new Blob([buf], { type: 'image/png' }) })]);
}
const path = require('path');
const fs = require('fs/promises');
const { pathToFileURL } = require('url');
const sharp = require('sharp');
const ndarray = require('ndarray');

// Resolução de entrada do modelo (ISNet do @imgly usa 1024x1024)
const MODEL_RES = 1024;

let win = null;
let bgLib = null;
/** Imagem atual em memória (pixels originais, já orientados pelo EXIF) */
let current = null; // { width, height, data: Buffer RGBA, density, name, dir }

function lib() {
  if (!bgLib) bgLib = require('@imgly/background-removal-node');
  return bgLib;
}

// Pasta com os modelos ONNX empacotados (funciona também dentro do app.asar.unpacked)
function modelPublicPath() {
  let dir = path.dirname(require.resolve('@imgly/background-removal-node'));
  dir = dir.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);
  return pathToFileURL(dir).href + '/';
}

function createWindow() {
  win = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#17181c',
    title: 'KBackgroundRemover',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.on('before-input-event', (_e, input) => {
    if (input.type === 'keyDown' && input.key === 'F12') win.webContents.toggleDevTools();
  });
  // Links externos abrem no navegador
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

/** Decodifica qualquer imagem suportada pelo sharp para RGBA 8-bit, aplicando a orientação EXIF. */
async function decodeImage(input, name, dir) {
  const meta = await sharp(input, { limitInputPixels: false }).metadata();
  const { data, info } = await sharp(input, { limitInputPixels: false })
    .rotate() // aplica orientação EXIF
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4 || data.length !== info.width * info.height * 4) {
    throw new Error(`Formato de pixel inesperado (${info.channels} canais).`);
  }
  current = {
    width: info.width,
    height: info.height,
    data,
    density: meta.density,
    name,
    dir,
  };
  return {
    width: info.width,
    height: info.height,
    rgba: new Uint8Array(data.buffer, data.byteOffset, data.length),
    name,
    format: meta.format,
    hasAlpha: !!meta.hasAlpha,
  };
}

ipcMain.handle('open-dialog', async () => {
  const r = await dialog.showOpenDialog(win, {
    title: 'Abrir imagem',
    properties: ['openFile'],
    filters: [
      { name: 'Imagens', extensions: ['png', 'jpg', 'jpeg', 'webp', 'tif', 'tiff', 'gif', 'avif', 'heic', 'bmp', 'svg'] },
      { name: 'Todos os arquivos', extensions: ['*'] },
    ],
  });
  return r.canceled ? null : r.filePaths[0];
});

ipcMain.handle('load-image', async (_e, filePath) => {
  const buf = await fs.readFile(filePath);
  const parsed = path.parse(filePath);
  return decodeImage(buf, parsed.name, parsed.dir);
});

ipcMain.handle('paste-image', async () => {
  const png = await clipboardReadPng();
  if (!png) return null;
  return decodeImage(png, 'colado', app.getPath('pictures'));
});

/**
 * Executa a segmentação. A imagem é reduzida com Lanczos para a resolução do modelo (evita aliasing),
 * e a máscara resultante é ampliada com interpolação bicúbica para o tamanho original.
 * Os pixels originais nunca são alterados – apenas a máscara é gerada.
 */
ipcMain.handle('segment', async (e, { model }) => {
  if (!current) throw new Error('Nenhuma imagem carregada.');
  const { width: W, height: H, data } = current;
  const send = (stage, value) => e.sender.send('progress', { stage, value });

  send('Preparando imagem…', 0.05);
  const small = await sharp(data, { raw: { width: W, height: H, channels: 4 }, limitInputPixels: false })
    .resize(MODEL_RES, MODEL_RES, { fit: 'fill', kernel: 'lanczos3' })
    .ensureAlpha()
    .raw()
    .toBuffer();
  const tensor = ndarray(new Uint8Array(small), [MODEL_RES, MODEL_RES, 4]);

  send('Carregando modelo de IA…', 0.1);
  const blob = await lib().removeBackground(tensor, {
    publicPath: modelPublicPath(),
    model: model || 'medium',
    output: { format: 'image/x-rgba8' },
    progress: (key, cur, total) => {
      if (key.startsWith('fetch')) send('Carregando modelo de IA…', 0.1 + 0.4 * (total ? cur / total : 0));
      else if (key.startsWith('compute')) send('Analisando imagem…', cur >= total ? 0.85 : 0.55);
    },
  });
  const rgba = new Uint8Array(await blob.arrayBuffer());
  const low = Buffer.alloc(MODEL_RES * MODEL_RES);
  for (let i = 0; i < low.length; i++) low[i] = rgba[i * 4 + 3];

  send('Ampliando máscara…', 0.9);
  let mask = await sharp(low, { raw: { width: MODEL_RES, height: MODEL_RES, channels: 1 } })
    .resize(W, H, { fit: 'fill', kernel: 'cubic' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  let out = mask.data;
  if (mask.info.channels !== 1) {
    // garante 1 canal
    const c = mask.info.channels;
    const tmp = Buffer.alloc(W * H);
    for (let i = 0; i < tmp.length; i++) tmp[i] = out[i * c];
    out = tmp;
  }
  send('Concluído', 1);
  return { mask: new Uint8Array(out.buffer, out.byteOffset, out.length), lowMask: new Uint8Array(low) };
});

async function encode({ rgba, width, height, format, channels = 4 }) {
  let img = sharp(Buffer.from(rgba.buffer, rgba.byteOffset, rgba.byteLength), {
    raw: { width, height, channels },
    limitInputPixels: false,
  });
  if (current && current.density) img = img.withMetadata({ density: current.density });
  switch (format) {
    case 'webp':
      return img.webp({ lossless: true, effort: 6 }).toBuffer();
    case 'tiff':
      return img.tiff({ compression: 'lzw' }).toBuffer();
    case 'jpg':
      return img.removeAlpha().jpeg({ quality: 100, chromaSubsampling: '4:4:4', mozjpeg: false }).toBuffer();
    case 'png':
    default:
      return img.png({ compressionLevel: 9, adaptiveFiltering: true }).toBuffer();
  }
}

const FORMAT_FILTERS = {
  png: { name: 'PNG (sem perdas)', extensions: ['png'] },
  webp: { name: 'WebP (sem perdas)', extensions: ['webp'] },
  tiff: { name: 'TIFF (sem perdas)', extensions: ['tif', 'tiff'] },
  jpg: { name: 'JPEG (qualidade 100)', extensions: ['jpg', 'jpeg'] },
};

ipcMain.handle('save-image', async (_e, payload) => {
  const fmt = payload.format || 'png';
  const ext = FORMAT_FILTERS[fmt].extensions[0];
  const base = current ? current.name : 'imagem';
  const dir = current ? current.dir : app.getPath('pictures');
  const r = await dialog.showSaveDialog(win, {
    title: payload.title || 'Exportar',
    defaultPath: path.join(dir, `${base}${payload.suffix || '_sem_fundo'}.${ext}`),
    filters: [FORMAT_FILTERS[fmt]],
  });
  if (r.canceled || !r.filePath) return null;
  const buf = await encode(payload);
  await fs.writeFile(r.filePath, buf);
  return r.filePath;
});

ipcMain.handle('copy-image', async (_e, payload) => {
  const buf = await encode({ ...payload, format: 'png' });
  await clipboardWritePng(buf);
  return true;
});

ipcMain.handle('show-in-folder', (_e, p) => shell.showItemInFolder(p));

/* ------------------------------------------------------------------ atualizações */
const REPO = 'kenyshirata/KBackgroundRemover';
const RELEASES_URL = `https://github.com/${REPO}/releases/latest`;
// A versão portátil não pode se auto-instalar: apenas avisa e abre a página de download
const isPortable = !!process.env.PORTABLE_EXECUTABLE_DIR;
let autoUpdater = null;
let updateState = { status: 'idle' };

function sendUpdate(state) {
  updateState = { ...state, version: app.getVersion(), portable: isPortable };
  if (win && !win.isDestroyed()) win.webContents.send('update-status', updateState);
}

function isNewer(remote, local) {
  const a = remote.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  const b = local.replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) if ((a[i] || 0) !== (b[i] || 0)) return (a[i] || 0) > (b[i] || 0);
  return false;
}

async function checkPortable() {
  sendUpdate({ status: 'checking' });
  try {
    const res = await electron.net.fetch(`https://api.github.com/repos/${REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'KBackgroundRemover' },
    });
    if (!res.ok) throw new Error(`GitHub respondeu ${res.status}`);
    const rel = await res.json();
    if (isNewer(rel.tag_name, app.getVersion())) sendUpdate({ status: 'available-portable', newVersion: rel.tag_name.replace(/^v/, '') });
    else sendUpdate({ status: 'latest' });
  } catch (err) {
    sendUpdate({ status: 'error', message: String((err && err.message) || err) });
  }
}

function checkForUpdates() {
  if (!app.isPackaged) { sendUpdate({ status: 'dev' }); return; }
  if (isPortable) { checkPortable(); return; }
  autoUpdater.checkForUpdates().catch((err) => sendUpdate({ status: 'error', message: String(err.message || err).split('\n')[0] }));
}

function setupUpdater() {
  if (app.isPackaged && !isPortable) {
    ({ autoUpdater } = require('electron-updater'));
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;
    autoUpdater.on('checking-for-update', () => sendUpdate({ status: 'checking' }));
    autoUpdater.on('update-available', (info) => sendUpdate({ status: 'downloading', newVersion: info.version, percent: 0 }));
    autoUpdater.on('update-not-available', () => sendUpdate({ status: 'latest' }));
    autoUpdater.on('download-progress', (p) => sendUpdate({ status: 'downloading', newVersion: updateState.newVersion, percent: p.percent }));
    autoUpdater.on('update-downloaded', (info) => sendUpdate({ status: 'ready', newVersion: info.version }));
    autoUpdater.on('error', (err) => sendUpdate({ status: 'error', message: String((err && err.message) || err).split('\n')[0] }));
  }
  setTimeout(checkForUpdates, 4000);
  setInterval(checkForUpdates, 6 * 60 * 60 * 1000);
}

ipcMain.handle('update-get', () => ({ ...updateState, version: app.getVersion(), portable: isPortable }));
ipcMain.handle('update-check', () => { checkForUpdates(); return true; });
// isSilent=true: o instalador é "assistido" (oneClick=false), então sem isso abriria o assistente de instalação.
// isForceRunAfter=true: reabre o app já atualizado.
ipcMain.handle('update-install', () => {
  if (autoUpdater && updateState.status === 'ready') setImmediate(() => autoUpdater.quitAndInstall(true, true));
});
ipcMain.handle('update-open-page', () => shell.openExternal(RELEASES_URL));

app.whenReady().then(() => {
  createWindow();
  setupUpdater();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
