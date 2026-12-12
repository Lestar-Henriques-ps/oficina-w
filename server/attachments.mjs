import multer from 'multer';
import { randomUUID, createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises';
import { join, basename } from 'node:path';

export const IMAGE_LIMITS = Object.freeze({ bytes: 3 * 1024 * 1024, dimension: 8192, pixels: 20_000_000, perMessage: 3 });
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

/** Detect content independently of the user-supplied extension and MIME type. */
export function inspectImage(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length || buffer.length > IMAGE_LIMITS.bytes) throw fail('Envie uma imagem de até 3 MB.', 413);
  let mimeType, extension, width, height;
  if (buffer.length >= 33 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    if (buffer.toString('ascii', 12, 16) !== 'IHDR' || buffer.readUInt32BE(8) !== 13) throw fail('Cabeçalho PNG inválido.');
    width = buffer.readUInt32BE(16); height = buffer.readUInt32BE(20);
    let offset = 8, hasData = false, hasEnd = false;
    while (offset + 12 <= buffer.length) {
      const length = buffer.readUInt32BE(offset);
      if (length > buffer.length - offset - 12) throw fail('A imagem PNG está incompleta.');
      const kind = buffer.toString('ascii', offset + 4, offset + 8);
      if (kind === 'IDAT') hasData = true;
      offset += length + 12;
      if (kind === 'IEND') { hasEnd = length === 0 && offset === buffer.length; break; }
    }
    if (!hasData || !hasEnd) throw fail('A imagem PNG está incompleta.');
    mimeType = 'image/png'; extension = 'png';
  } else if (buffer.length >= 12 && buffer[0] === 255 && buffer[1] === 216 && buffer[buffer.length - 2] === 255 && buffer[buffer.length - 1] === 217) {
    let offset = 2;
    const frames = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 255) throw fail('Estrutura JPEG inválida.');
      while (buffer[offset] === 255) offset++;
      const marker = buffer[offset++];
      if (marker === 0xda || marker === 0xd9) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      const length = buffer.readUInt16BE(offset);
      if (length < 2 || offset + length > buffer.length) throw fail('A imagem JPEG está incompleta.');
      if (frames.has(marker)) {
        if (length < 8) throw fail('Quadro JPEG inválido.');
        height = buffer.readUInt16BE(offset + 3); width = buffer.readUInt16BE(offset + 5); break;
      }
      offset += length;
    }
    if (!width || !height) throw fail('Não foi possível identificar as dimensões do JPEG.');
    mimeType = 'image/jpeg'; extension = 'jpg';
  } else if (buffer.length >= 25 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    if (buffer.readUInt32LE(4) + 8 !== buffer.length) throw fail('A imagem WebP está incompleta.');
    const kind = buffer.toString('ascii', 12, 16);
    if (kind === 'VP8X' && buffer.length >= 30) {
      if (buffer[20] & 2) throw fail('Use uma imagem WebP estática, sem animação.');
      width = 1 + buffer.readUIntLE(24, 3); height = 1 + buffer.readUIntLE(27, 3);
    } else if (kind === 'VP8 ' && buffer.length >= 30 && buffer[23] === 157 && buffer[24] === 1 && buffer[25] === 42) {
      width = buffer.readUInt16LE(26) & 0x3fff; height = buffer.readUInt16LE(28) & 0x3fff;
    } else if (kind === 'VP8L' && buffer.length >= 25 && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21); width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
    } else throw fail('Formato WebP não reconhecido. Salve como PNG ou JPEG.');
    mimeType = 'image/webp'; extension = 'webp';
  } else throw fail('Formato inválido. Envie uma imagem PNG, JPEG ou WebP.');
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > IMAGE_LIMITS.dimension || height > IMAGE_LIMITS.dimension || width * height > IMAGE_LIMITS.pixels) throw fail('A imagem deve ter até 8.192 pixels por lado e 20 megapixels.');
  return { mimeType, extension, width, height };
}

export function createAttachmentService(store, dataDir) {
  const directory = join(dataDir, 'attachments');
  store.raw.exec('CREATE TABLE IF NOT EXISTS attachments (id TEXT PRIMARY KEY, data TEXT NOT NULL, created_at TEXT NOT NULL);');
  const publicItem = ({ filename, sha256, ...item }) => ({ ...item, url: `/api/attachments/${item.id}/content` });
  const get = (id) => {
    if (typeof id !== 'string' || !UUID.test(id)) throw fail('Imagem inválida.', 400);
    const row = store.raw.prepare('SELECT data FROM attachments WHERE id=?').get(id);
    if (!row) throw fail('Imagem não encontrada.', 404);
    const item = JSON.parse(row.data);
    if (!new RegExp(`^${id}\\.(png|jpg|webp)$`, 'i').test(item.filename)) throw fail('Referência de imagem inválida.', 500);
    return item;
  };
  return {
    get,
    list: () => store.raw.prepare('SELECT data FROM attachments ORDER BY created_at DESC LIMIT 200').all().map((row) => publicItem(JSON.parse(row.data))),
    async upload(buffer, originalName = 'imagem') {
      const format = inspectImage(buffer);
      const sha256 = createHash('sha256').update(buffer).digest('hex');
      const duplicate = store.raw.prepare('SELECT data FROM attachments WHERE json_extract(data,\'$.sha256\')=? LIMIT 1').get(sha256);
      if (duplicate) return { ...publicItem(JSON.parse(duplicate.data)), duplicate: true };
      const id = randomUUID();
      const item = { id, name: basename(String(originalName).replaceAll('\\', '/')).replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 180) || `imagem.${format.extension}`, filename: `${id}.${format.extension}`, sha256, size: buffer.length, mimeType: format.mimeType, width: format.width, height: format.height, createdAt: new Date().toISOString() };
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, item.filename), buffer, { flag: 'wx', mode: 0o600 });
      try {
        store.transaction(() => {
          store.raw.prepare('INSERT INTO attachments(id,data,created_at) VALUES(?,?,?)').run(id, JSON.stringify(item), item.createdAt);
          store.addActivity('image_uploaded', 'Imagem adicionada', { attachmentId: id, name: item.name });
        });
      } catch (error) { await unlink(join(directory, item.filename)).catch(() => {}); throw error; }
      return publicItem(item);
    },
    async content(id) {
      const item = get(id);
      const buffer = await readFile(join(directory, item.filename));
      if (createHash('sha256').update(buffer).digest('hex') !== item.sha256) throw fail('A imagem armazenada não passou na verificação de integridade.', 500);
      return { item: publicItem(item), buffer };
    },
    async resolveAttachments(ids = []) {
      if (!Array.isArray(ids) || ids.length > IMAGE_LIMITS.perMessage || new Set(ids).size !== ids.length) throw fail('Envie até 3 imagens diferentes por mensagem.');
      return Promise.all(ids.map(async (id) => {
        const { item, buffer } = await this.content(id);
        return { id, name: item.name, mimeType: item.mimeType, dataUrl: `data:${item.mimeType};base64,${buffer.toString('base64')}` };
      }));
    }
  };
}

export function registerAttachmentRoutes(app, store, dataDir) {
  const service = createAttachmentService(store, dataDir);
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: IMAGE_LIMITS.bytes, files: 1, fields: 0, parts: 1 } });
  app.post('/api/attachments', upload.single('file'), async (req, res) => {
    if (!req.file) throw fail('Selecione uma imagem.');
    res.status(201).json(await service.upload(req.file.buffer, req.file.originalname));
  });
  app.get('/api/attachments/:id/content', async (req, res) => {
    const { item, buffer } = await service.content(req.params.id);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Content-Disposition', `inline; filename="${item.id}.${item.mimeType === 'image/jpeg' ? 'jpg' : item.mimeType.split('/')[1]}"`);
    res.type(item.mimeType).send(buffer);
  });
  return { state: () => ({ attachments: service.list() }), resolveAttachments: service.resolveAttachments.bind(service), service };
}
