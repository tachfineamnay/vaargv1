#!/usr/bin/env node
/**
 * Package the VAARG WooCommerce checkout bridge as a downloadable plugin ZIP.
 *
 * The archive is built with the Node standard library only (no dependency):
 * a deterministic deflate ZIP with a fixed timestamp, so the artifact and its
 * checksum are reproducible. The manifest is read from the plugin header, so
 * the packaged version can never drift from the source.
 *
 *   node scripts/package-woo-bridge.mjs
 */
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = join(root, 'integrations', 'wordpress', 'vaarg-woo-commerce-bridge');
const pluginSlug = 'vaarg-woo-commerce-bridge';
const outputZip = join(pluginDir, `${pluginSlug}.zip`);
const outputManifest = join(pluginDir, 'bridge-manifest.json');
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x2821; // 2026-01-01

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(FIXED_DOS_TIME, 10);
    local.writeUInt16LE(FIXED_DOS_DATE, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(FIXED_DOS_TIME, 12);
    central.writeUInt16LE(FIXED_DOS_DATE, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralBuffer = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralBuffer.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuffer, end]);
}

async function collect(directory, prefix) {
  const entries = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.name.endsWith('.zip')) continue;
    const absolute = join(directory, item.name);
    const name = `${prefix}/${item.name}`;
    if (item.isDirectory()) {
      entries.push(...(await collect(absolute, name)));
      continue;
    }
    entries.push({ name, data: await readFile(absolute) });
  }
  return entries;
}

const pluginFile = join(pluginDir, `${pluginSlug}.php`);
const header = await readFile(pluginFile, 'utf8');
const headerValue = (name) => {
  const match = new RegExp(`^ \\* ${name}:\\s*(.+)$`, 'm').exec(header);
  return match ? match[1].trim() : null;
};
const version = headerValue('Version');
const requiresPhp = headerValue('Requires PHP');
const requiresWoo = headerValue('WC requires at least');
const testedWoo = headerValue('WC tested up to');
if (!version || !requiresPhp || !requiresWoo) {
  throw new Error('The plugin header must declare Version, Requires PHP and WC requires at least');
}

const entries = await collect(pluginDir, pluginSlug);
const archive = zip(entries);
await mkdir(dirname(outputZip), { recursive: true });
await writeFile(outputZip, archive);
const manifest = {
  name: headerValue('Plugin Name') ?? 'VAARG WooCommerce Checkout Bridge',
  slug: pluginSlug,
  version,
  file: `${pluginSlug}.zip`,
  sha256: createHash('sha256').update(archive).digest('hex'),
  bytes: archive.length,
  requiresPhp,
  requiresWoo,
  testedWoo,
  files: entries.map((entry) => entry.name).sort(),
};
await writeFile(outputManifest, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(JSON.stringify({ event: 'woo_bridge_packaged', ...manifest }, null, 2));
