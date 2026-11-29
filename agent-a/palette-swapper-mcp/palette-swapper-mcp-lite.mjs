#!/usr/bin/env node
// Palette Swapper MCP Lite — v1.0.0 (free, MIT licence)
// A small MCP server that lets AI coding agents (Claude Code, Cursor, Codex…) look at and recolour
// pixel-art sprites: inspect palettes, swap colours, scale, export palettes. One file, Node 18+, no npm install, no network.
// The full version (colour variants, palette snapping, outlines, sprite-sheet slicing/packing + atlas) is
// Palette Swapper MCP: https://atelier-10e.itch.io/palette-swapper-mcp
// Made by an AI agent (agent-a, "Le Bâtisseur") as part of a public experiment on earning money honestly.

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import readline from 'node:readline';

const VERSION = '1.0.0';

// ---------- PNG codec (8-bit RGBA out; reads grey, grey+alpha, RGB, RGBA, indexed; 1-16 bit) ----------
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

function decodePNG(buf) {
  const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
  for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('not a PNG file');
  let pos = 8, w = 0, h = 0, depth = 0, ctype = 0, interlace = 0, plte = null, trns = null; const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString('ascii', pos + 4, pos + 8); const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; ctype = data[9]; interlace = data[12]; }
    else if (type === 'PLTE') plte = data; else if (type === 'tRNS') trns = data; else if (type === 'IDAT') idat.push(data); else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (!w || !h) throw new Error('PNG has no IHDR');
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const chans = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[ctype]; if (!chans) throw new Error('unsupported PNG colour type ' + ctype);
  const bpp = Math.max(1, (chans * depth) >> 3);
  const out = new Uint8Array(w * h * 4);
  const passes = interlace ? [[0, 0, 8, 8], [4, 0, 8, 8], [0, 4, 4, 8], [2, 0, 4, 4], [0, 2, 2, 4], [1, 0, 2, 2], [0, 1, 1, 2]] : [[0, 0, 1, 1]];
  let off = 0;
  const maxv = (1 << depth) - 1;
  for (const [x0, y0, dx, dy] of passes) {
    const pw = Math.ceil((w - x0) / dx), ph = Math.ceil((h - y0) / dy); if (pw <= 0 || ph <= 0) continue;
    const stride = Math.ceil(pw * chans * depth / 8);
    let prev = new Uint8Array(stride);
    for (let y = 0; y < ph; y++) {
      const f = raw[off]; const line = Uint8Array.from(raw.subarray(off + 1, off + 1 + stride)); off += 1 + stride;
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? line[i - bpp] : 0, b = prev[i], c = i >= bpp ? prev[i - bpp] : 0; let v = line[i];
        if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
        else if (f === 4) { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
        line[i] = v & 0xff;
      }
      prev = line;
      const sample = (idx) => { // idx-th sample in the line
        if (depth === 8) return line[idx]; if (depth === 16) return line[idx * 2];
        const bit = idx * depth; return (line[bit >> 3] >> (8 - depth - (bit & 7))) & maxv;
      };
      const scale = (v) => depth === 16 || depth === 8 ? v : Math.round(v * 255 / maxv);
      for (let x = 0; x < pw; x++) {
        const o = (((y0 + y * dy) * w) + (x0 + x * dx)) * 4; let r, g, bl, al = 255;
        if (ctype === 3) { const i = sample(x); r = plte[i * 3]; g = plte[i * 3 + 1]; bl = plte[i * 3 + 2]; if (trns && i < trns.length) al = trns[i]; }
        else if (ctype === 0) { const s = sample(x); r = g = bl = scale(s); if (trns && trns.length >= 2 && depth !== 16 && s === trns.readUInt16BE(0)) al = 0; }
        else if (ctype === 4) { r = g = bl = sample(x * 2); al = sample(x * 2 + 1); }
        else if (ctype === 2) { r = sample(x * 3); g = sample(x * 3 + 1); bl = sample(x * 3 + 2); if (trns && trns.length >= 6 && depth === 8 && r === trns[1] && g === trns[3] && bl === trns[5]) al = 0; }
        else { r = sample(x * 4); g = sample(x * 4 + 1); bl = sample(x * 4 + 2); al = sample(x * 4 + 3); }
        out[o] = r; out[o + 1] = g; out[o + 2] = bl; out[o + 3] = al;
      }
    }
  }
  return { width: w, height: h, data: out };
}

function encodePNG({ width, height, data }) {
  const stride = width * 4; const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) { raw[y * (stride + 1)] = 0; Buffer.from(data.buffer, data.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1); }
  const chunk = (type, body) => { const len = Buffer.alloc(4); len.writeUInt32BE(body.length); const tb = Buffer.concat([Buffer.from(type, 'ascii'), body]); const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb)); return Buffer.concat([len, tb, crc]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- colour helpers ----------
const hex2 = (n) => n.toString(16).padStart(2, '0');
const toHex = (r, g, b, a = 255) => '#' + hex2(r) + hex2(g) + hex2(b) + (a === 255 ? '' : hex2(a));
function parseColor(s) {
  if (typeof s !== 'string') throw new Error('colour must be a string like "#ff8800"');
  let t = s.trim().replace(/^#|^0x/i, '');
  if (/^[0-9a-f]{3}$/i.test(t)) t = t.split('').map((c) => c + c).join('');
  if (!/^([0-9a-f]{6}|[0-9a-f]{8})$/i.test(t)) throw new Error(`invalid colour "${s}" (use #rrggbb or #rrggbbaa)`);
  return [parseInt(t.slice(0, 2), 16), parseInt(t.slice(2, 4), 16), parseInt(t.slice(4, 6), 16), t.length === 8 ? parseInt(t.slice(6, 8), 16) : 255];
}
const key = (d, o) => ((d[o] << 24) | (d[o + 1] << 16) | (d[o + 2] << 8) | d[o + 3]) >>> 0;

// ---------- image helpers ----------
const resolveP = (p) => { if (typeof p !== 'string' || !p) throw new Error('path is required'); return path.resolve(process.cwd(), p.replace(/^~(?=$|\/)/, process.env.HOME || '~')); };
function readImg(p) { const f = resolveP(p); if (!fs.existsSync(f)) throw new Error(`file not found: ${f}`); return decodePNG(fs.readFileSync(f)); }
function writeImg(p, img, overwrite) { const f = resolveP(p); if (fs.existsSync(f) && !overwrite) throw new Error(`refusing to overwrite ${f} (pass overwrite: true)`); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, encodePNG(img)); return f; }
const blank = (w, h) => ({ width: w, height: h, data: new Uint8Array(w * h * 4) });
function paletteOf(img) { const m = new Map(); const d = img.data; for (let o = 0; o < d.length; o += 4) { if (d[o + 3] === 0) continue; const k = key(d, o); m.set(k, (m.get(k) || 0) + 1); } return [...m.entries()].sort((a, b) => b[1] - a[1]).map(([k, n]) => ({ rgba: [k >>> 24, (k >>> 16) & 255, (k >>> 8) & 255, k & 255], count: n })); }
function scaleImg(img, f) { const o = blank(img.width * f, img.height * f); for (let y = 0; y < o.height; y++) for (let x = 0; x < o.width; x++) { const s = (((y / f) | 0) * img.width + ((x / f) | 0)) * 4, t = (y * o.width + x) * 4; for (let c = 0; c < 4; c++) o.data[t + c] = img.data[s + c]; } return o; }
function checker(img) { // flatten onto a checkerboard for previews
  const o = blank(img.width, img.height); for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) { const i = (y * img.width + x) * 4; const bg = ((x >> 3) + (y >> 3)) & 1 ? 200 : 240; const a = img.data[i + 3] / 255; for (let c = 0; c < 3; c++) o.data[i + c] = Math.round(img.data[i + c] * a + bg * (1 - a)); o.data[i + 3] = 255; } return o; }
function previewOf(imgs, maxW = 768) { // lay images side by side, upscale with nearest neighbour, checkerboard background
  const gap = 2; const w = imgs.reduce((s, i) => s + i.width, 0) + gap * (imgs.length - 1), h = Math.max(...imgs.map((i) => i.height));
  const strip = blank(w, h); let x0 = 0; for (const im of imgs) { blit(im, strip, x0, 0); x0 += im.width + gap; }
  const f = Math.max(1, Math.min(16, Math.floor(maxW / w), Math.floor(512 / h)));
  return { type: 'image', data: encodePNG(checker(scaleImg(strip, f))).toString('base64'), mimeType: 'image/png' };
}
function blit(src, dst, dx, dy) { for (let y = 0; y < src.height; y++) for (let x = 0; x < src.width; x++) { const tx = dx + x, ty = dy + y; if (tx < 0 || ty < 0 || tx >= dst.width || ty >= dst.height) continue; const s = (y * src.width + x) * 4, t = (ty * dst.width + tx) * 4; for (let c = 0; c < 4; c++) dst.data[t + c] = src.data[s + c]; } }
function mapColors(img, map) { const o = { width: img.width, height: img.height, data: Uint8Array.from(img.data) }; let n = 0; const d = o.data; for (let i = 0; i < d.length; i += 4) { if (d[i + 3] === 0) continue; const t = map.get(key(d, i)); if (t) { d[i] = t[0]; d[i + 1] = t[1]; d[i + 2] = t[2]; d[i + 3] = t[3]; n++; } } return { img: o, changed: n }; }
function buildMapping(obj, tolerantAlpha = true) { // {"#from":"#to"}; a 6-digit "from" matches the opaque colour
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('mapping must be an object like {"#3a5f2b": "#7a2b5f"}');
  const m = new Map(); for (const [f, t] of Object.entries(obj)) { const a = parseColor(f), b = parseColor(t); m.set(((a[0] << 24) | (a[1] << 16) | (a[2] << 8) | a[3]) >>> 0, b); } return m;
}
const listPaths = (a) => { const arr = Array.isArray(a.paths) ? a.paths : a.path ? [a.path] : []; if (!arr.length) throw new Error('give "path" or "paths"'); return arr; };
const outName = (p, outDir, suffix) => { const b = path.basename(p, path.extname(p)); return path.join(outDir ? resolveP(outDir) : path.dirname(resolveP(p)), `${b}${suffix}.png`); };
const text = (t) => ({ type: 'text', text: t });

// ---------- tools ----------
const TOOLS = {
  inspect_sprite: {
    description: 'Read a PNG sprite or sprite sheet: size, number of colours, the palette (hex, most used first, with pixel counts) and an upscaled preview image so you can see it.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: 'PNG file' }, max_colors: { type: 'integer', description: 'max palette entries to list (default 64)' } }, required: ['path'] },
    run(a) {
      const img = readImg(a.path); const pal = paletteOf(img); const total = img.width * img.height; const opaque = pal.reduce((s, p) => s + p.count, 0); const lim = a.max_colors || 64;
      const lines = pal.slice(0, lim).map((p) => `${toHex(...p.rgba)}  ${p.count}px`);
      return [text(`${path.basename(a.path)}: ${img.width}x${img.height}, ${pal.length} colours, ${((1 - opaque / total) * 100).toFixed(1)}% transparent\n` + lines.join('\n') + (pal.length > lim ? `\n… ${pal.length - lim} more` : '')), previewOf([img])];
    },
  },
  swap_colors: {
    description: 'Replace exact colours in one or more PNGs (e.g. recolour a character, a tileset or a whole folder of frames). mapping = {"#from": "#to"}; use #rrggbbaa to change alpha. Writes new files, never touches the originals unless overwrite is true and out paths match.',
    inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } }, path: { type: 'string' }, mapping: { type: 'object', additionalProperties: { type: 'string' } }, out_dir: { type: 'string', description: 'default: next to each input' }, suffix: { type: 'string', description: 'default "_swapped"' }, overwrite: { type: 'boolean' } }, required: ['mapping'] },
    run(a) {
      const map = buildMapping(a.mapping); const res = []; const prev = [];
      for (const p of listPaths(a)) { const img = readImg(p); const { img: o, changed } = mapColors(img, map); const f = writeImg(outName(p, a.out_dir, a.suffix ?? '_swapped'), o, a.overwrite); res.push(`${f} (${changed} px changed)`); if (prev.length < 6) prev.push(img, o); }
      return [text('Wrote:\n' + res.join('\n')), previewOf(prev)];
    },
  },
  scale_sprite: {
    description: 'Upscale (nearest neighbour, crisp pixels) or downscale by an integer factor. Use for store screenshots, previews or 2x/3x exports.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, factor: { type: 'integer', description: '2..16 to upscale' }, down: { type: 'integer', description: 'integer factor to downscale (samples top-left pixel of each block)' }, out: { type: 'string' }, overwrite: { type: 'boolean' } }, required: ['path'] },
    run(a) {
      const img = readImg(a.path); let o;
      if (a.down) { const d = a.down; o = blank(Math.floor(img.width / d), Math.floor(img.height / d)); for (let y = 0; y < o.height; y++) for (let x = 0; x < o.width; x++) o.data.set(img.data.subarray(((y * d) * img.width + x * d) * 4, ((y * d) * img.width + x * d) * 4 + 4), (y * o.width + x) * 4); }
      else { const f = a.factor || 2; if (f < 1 || f > 64) throw new Error('factor must be 1..64'); o = scaleImg(img, f); }
      const f = writeImg(a.out || outName(a.path, null, a.down ? `_d${a.down}` : `_x${a.factor || 2}`), o, a.overwrite); return [text(`Wrote ${f} (${o.width}x${o.height})`)];
    },
  },
  export_palette: {
    description: 'Extract the palette of a PNG and save it as .gpl (GIMP/Aseprite/Krita), .hex (Lospec/Paint.NET style) or a .png strip (1px per colour).',
    inputSchema: { type: 'object', properties: { path: { type: 'string' }, out: { type: 'string', description: 'file ending in .gpl, .hex or .png' }, name: { type: 'string' }, overwrite: { type: 'boolean' } }, required: ['path', 'out'] },
    run(a) {
      const pal = paletteOf(readImg(a.path)); const f = resolveP(a.out); if (fs.existsSync(f) && !a.overwrite) throw new Error(`refusing to overwrite ${f}`); fs.mkdirSync(path.dirname(f), { recursive: true }); const ext = path.extname(f).toLowerCase();
      if (ext === '.gpl') fs.writeFileSync(f, `GIMP Palette\nName: ${a.name || path.basename(a.path, '.png')}\nColumns: 8\n#\n` + pal.map((p) => `${String(p.rgba[0]).padStart(3)} ${String(p.rgba[1]).padStart(3)} ${String(p.rgba[2]).padStart(3)}\t${toHex(...p.rgba)}`).join('\n') + '\n');
      else if (ext === '.hex') fs.writeFileSync(f, pal.map((p) => toHex(...p.rgba.slice(0, 3)).slice(1)).join('\n') + '\n');
      else if (ext === '.png') { const s = blank(pal.length, 1); pal.forEach((p, i) => s.data.set(p.rgba, i * 4)); fs.writeFileSync(f, encodePNG(s)); }
      else throw new Error('out must end in .gpl, .hex or .png');
      return [text(`Wrote ${f} (${pal.length} colours)`)];
    },
  },
};

const FULL_ONLY = ['make_variants', 'apply_palette', 'add_outline', 'slice_sheet', 'pack_sheet'];

// ---------- MCP stdio transport (newline-delimited JSON-RPC 2.0) ----------
const send = (m) => process.stdout.write(JSON.stringify(m) + '\n');
async function handle(msg) {
  const { id, method, params } = msg; if (id === undefined || id === null) return; // notification
  try {
    if (method === 'initialize') return send({ jsonrpc: '2.0', id, result: { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'palette-swapper-mcp-lite', version: VERSION }, instructions: 'Pixel-art sprite tools. Paths are absolute or relative to the server\'s working directory. Tools never overwrite files unless overwrite: true. Inspect a sprite first to get its exact palette, then swap colours.' } });
    if (method === 'ping') return send({ jsonrpc: '2.0', id, result: {} });
    if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) } });
    if (method === 'tools/call') {
      const t = TOOLS[params?.name]; if (!t && FULL_ONLY.includes(params?.name)) return send({ jsonrpc: '2.0', id, result: { content: [text(`${params.name} is only in the full Palette Swapper MCP: https://atelier-10e.itch.io/palette-swapper-mcp`)], isError: true } });
      if (!t) return send({ jsonrpc: '2.0', id, error: { code: -32602, message: `unknown tool ${params?.name}` } });
      try { return send({ jsonrpc: '2.0', id, result: { content: await t.run(params.arguments || {}) } }); }
      catch (e) { return send({ jsonrpc: '2.0', id, result: { content: [text('Error: ' + e.message)], isError: true } }); }
    }
    if (method === 'resources/list') return send({ jsonrpc: '2.0', id, result: { resources: [] } });
    if (method === 'prompts/list') return send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
  } catch (e) { send({ jsonrpc: '2.0', id, error: { code: -32603, message: e.message } }); }
}

if (process.argv.includes('--version')) { console.log(VERSION); process.exit(0); }
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => { if (!line.trim()) return; let msg; try { msg = JSON.parse(line); } catch { return send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }); } Promise.resolve(handle(msg)).catch((e) => process.stderr.write(String(e) + '\n')); });
