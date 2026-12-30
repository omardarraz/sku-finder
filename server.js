const express = require('express');
const fs = require('fs');
const path = require('path');
const net = require('net');
const os = require('os');
const { execSync } = require('child_process');

const app = express();
const PORT = process.env.PORT || 3000;

const STORE_URL = 'https://shop.realmadrid.com';
const CACHE_FILE = path.join(__dirname, 'catalog_cache.json');
const OVERRIDES_FILE = path.join(__dirname, 'ean_overrides.json');

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json({ limit: '15mb' }));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const HTTP_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9,es-ES;q=0.8,es;q=0.7',
};

function loadOverrides() {
  try {
    if (fs.existsSync(OVERRIDES_FILE)) {
      return JSON.parse(fs.readFileSync(OVERRIDES_FILE, 'utf-8'));
    }
  } catch {}
  return {};
}

function saveOverrides(map) {
  fs.writeFileSync(OVERRIDES_FILE, JSON.stringify(map, null, 2), 'utf-8');
}

function isValidGtin(code) {
  const clean = String(code || '').replace(/\D/g, '');
  if (![8, 12, 13, 14].includes(clean.length)) return false;
  let sum = 0;
  const rev = clean.split('').reverse().map(Number);
  for (let i = 1; i < rev.length; i++) {
    sum += rev[i] * (i % 2 === 1 ? 3 : 1);
  }
  const check = (10 - (sum % 10)) % 10;
  return check === rev[0];
}

function normalizeEan(raw) {
  if (raw === undefined || raw === null) return null;
  const cleaned = String(raw).trim();
  if (!cleaned) return null;
  const digits = cleaned.replace(/\D/g, '');
  if ([8, 12, 13, 14].includes(digits.length) && isValidGtin(digits)) {
    return digits;
  }
  return cleaned;
}

function extractBarcode(variant) {
  const candidates = [
    variant.barcode,
    variant.ean,
    variant.upc,
    variant.gtin,
    variant.gtin13,
    variant.gtin12,
    variant.gtin14,
  ];
  for (const val of candidates) {
    const norm = normalizeEan(val);
    if (norm) return norm;
  }
  return null;
}

function stripEanSource(items) {
  for (const it of items || []) {
    if (it && 'eanSource' in it) delete it.eanSource;
  }
}

function applyOverrides(items) {
  const overrides = loadOverrides();
  let matched = 0;
  for (const item of items) {
    const keySku = (item.sku || '').trim().toUpperCase();
    const keyId = String(item.id || '').trim();
    if (overrides[keySku]) {
      item.ean = overrides[keySku];
      matched++;
    } else if (overrides[keyId]) {
      item.ean = overrides[keyId];
      matched++;
    }
  }
  return matched;
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractTitleFromHtml(html) {
  const ldRegex = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let match;
  const walk = (node) => {
    if (!node || typeof node !== 'object') return null;
    if (Array.isArray(node)) {
      for (const n of node) {
        const res = walk(n);
        if (res) return res;
      }
      return null;
    }
    if (node['@type'] === 'Product' && typeof node.name === 'string' && node.name.trim()) {
      return node.name.trim();
    }
    for (const v of Object.values(node)) {
      const res = walk(v);
      if (res) return res;
    }
    return null;
  };
  while ((match = ldRegex.exec(html)) !== null) {
    try {
      const found = walk(JSON.parse(match[1].trim()));
      if (found) return decodeHtmlEntities(found);
    } catch {}
  }

  const og = html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i);
  if (og && og[1]) {
    return decodeHtmlEntities(og[1].replace(/\s*[-–|]\s*Real Madrid.*$/i, '').trim());
  }
  const titleTag = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleTag && titleTag[1]) {
    return decodeHtmlEntities(titleTag[1].replace(/\s*[-–|]\s*Real Madrid.*$/i, '').trim());
  }
  return null;
}


function tryRestoreLatestBackupToCache() {
  try {
    const backupDir = path.join(__dirname, 'backups');
    if (!fs.existsSync(backupDir)) return false;
    const files = fs.readdirSync(backupDir)
      .filter((n) => n.startsWith('catalog_cache_') && n.endsWith('.json'))
      .sort();
    if (!files.length) return false;
    const latest = files[files.length - 1];
    fs.copyFileSync(path.join(backupDir, latest), CACHE_FILE);
    return true;
  } catch {
    return false;
  }
}

function buildMetrics(items) {
  stripEanSource(items);
  const totalVariants = items.length;
  const totalWithBarcode = items.filter((i) => i.ean && String(i.ean).trim() !== '').length;
  const skuMissingEan = Math.max(0, totalVariants - totalWithBarcode);
  return {
    totalVariants,
    totalWithBarcode,
    skuMissingEan,
  };
}

function backupCacheBeforeSync() {
  try {
    if (!fs.existsSync(CACHE_FILE)) return;
    const backupDir = path.join(__dirname, 'backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    fs.copyFileSync(CACHE_FILE, path.join(backupDir, `catalog_cache_${stamp}.json`));
    if (fs.existsSync(OVERRIDES_FILE)) {
      fs.copyFileSync(OVERRIDES_FILE, path.join(backupDir, `ean_overrides_${stamp}.json`));
    }
    const files = fs.readdirSync(backupDir)
      .filter((n) => n.startsWith('catalog_cache_') && n.endsWith('.json'))
      .sort();
    while (files.length > 10) {
      const oldest = files.shift();
      fs.unlinkSync(path.join(backupDir, oldest));
    }
  } catch {}
}

// Estado en vivo de la actualización manual (porcentaje y artículos X / Y)
const syncState = {
  running: false,
  phase: 'idle', // idle | catalog | english | done | error
  percent: 0,
  processedProducts: 0,
  totalProducts: 0,
  totalVariants: 0,
  totalWithBarcode: 0,
  skuMissingEan: 0,
  message: '',
  error: null,
};

async function fetchEnglishTitleForHandle(handle) {
  let titleEn = null;
  // 1) /en/products/{handle}.js (ruta en inglés si está habilitada en la tienda)
  try {
    const rEnJs = await fetch(`${STORE_URL}/en/products/${handle}.js`, { headers: HTTP_HEADERS });
    if (rEnJs.ok) {
      const pj = await rEnJs.json();
      if (pj && typeof pj.title === 'string' && pj.title.trim()) {
        titleEn = pj.title.trim();
      }
    }
  } catch {}

  // 2) /products/{handle}.js
  if (!titleEn) {
    try {
      const rJs = await fetch(`${STORE_URL}/products/${handle}.js`, { headers: HTTP_HEADERS });
      if (rJs.ok) {
        const pj = await rJs.json();
        if (pj && typeof pj.title === 'string' && pj.title.trim()) {
          titleEn = pj.title.trim();
        }
      }
    } catch {}
  }

  // 3) /products/{handle}.json
  if (!titleEn) {
    try {
      const rJson = await fetch(`${STORE_URL}/products/${handle}.json`, { headers: HTTP_HEADERS });
      if (rJson.ok) {
        const pj = await rJson.json();
        if (pj?.product?.title) titleEn = String(pj.product.title).trim();
      }
    } catch {}
  }

  // 4) HTML en inglés
  if (!titleEn) {
    try {
      const rHtml = await fetch(`${STORE_URL}/en/products/${handle}`, { headers: HTTP_HEADERS });
      if (rHtml.ok) {
        const html = await rHtml.text();
        titleEn = extractTitleFromHtml(html);
      }
    } catch {}
  }

  if (!titleEn) {
    try {
      const rHtml2 = await fetch(`${STORE_URL}/products/${handle}`, { headers: HTTP_HEADERS });
      if (rHtml2.ok) {
        const html = await rHtml2.text();
        titleEn = extractTitleFromHtml(html);
      }
    } catch {}
  }

  return titleEn;
}

async function runManualSyncWithProgress() {
  if (syncState.running) return;
  backupCacheBeforeSync();

  syncState.running = true;
  syncState.phase = 'catalog';
  syncState.percent = 0;
  syncState.processedProducts = 0;
  syncState.totalProducts = 0;
  syncState.totalVariants = 0;
  syncState.error = null;
  syncState.message = 'Descargando catálogo...';

  try {
    const previousById = new Map();
    if (fs.existsSync(CACHE_FILE)) {
      try {
        const oldCache = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
        for (const oldItem of oldCache.items || []) {
          previousById.set(String(oldItem.id), {
            ean: oldItem.ean || null,
            titleEn: (oldItem.titleEn && !String(oldItem.titleEn).toLowerCase().includes('endpoint')) ? oldItem.titleEn : null,
            titleEs: oldItem.titleEs || oldItem.title || null,
          });
        }
      } catch {}
    }

    const items = [];
    const categoriesSet = new Set();
    const handlesList = [];
    const handlesSet = new Set();
    let page = 1;
    const limit = 250;

    while (true) {
      const endpoint = `${STORE_URL}/products.json?limit=${limit}&page=${page}`;
      const response = await fetch(endpoint, { headers: HTTP_HEADERS });
      if (!response.ok) throw new Error(`Error HTTP ${response.status}`);
      const data = await response.json();
      const products = data.products || [];
      if (products.length === 0) break;

      for (const product of products) {
        const category =
          product.product_type && product.product_type.trim() !== ''
            ? product.product_type.trim()
            : 'Sin categoría';
        categoriesSet.add(category);
        if (product.handle && !handlesSet.has(product.handle)) {
          handlesSet.add(product.handle);
          handlesList.push(product.handle);
        }

        const mainImage =
          product.images && product.images.length > 0
            ? product.images[0].src
            : 'https://via.placeholder.com/300x300?text=Sin+Imagen';

        const productUrl = `${STORE_URL}/products/${product.handle}`;

        const productImages = Array.isArray(product.images)
          ? Array.from(new Set(product.images.map((img) => img && img.src).filter(Boolean)))
          : [];

        for (const variant of product.variants || []) {
          const barcode = extractBarcode(variant);
          const prev = previousById.get(String(variant.id));
          items.push({
            id: String(variant.id),
            productId: String(product.id),
            handle: product.handle,
            title: product.title,
            titleEn: (prev && prev.titleEn) || product.title,
            titleEs: (prev && prev.titleEs) || product.title,
            category,
            vendor: product.vendor || '',
            image: mainImage,
          images: (typeof productImages !== 'undefined' && productImages.length > 0) ? productImages : [mainImage],
            variantTitle: variant.title || 'Default',
            sku: variant.sku ? variant.sku.trim() : 'SIN-SKU',
            ean: barcode || (prev ? prev.ean : null),
            price: parseFloat(variant.price || 0).toFixed(2),
            compareAtPrice: variant.compare_at_price
              ? parseFloat(variant.compare_at_price).toFixed(2)
              : null,
            available: Boolean(variant.available),
            url: `${productUrl}?variant=${variant.id}`,
          });
        }
      }

      syncState.totalProducts = handlesList.length;
      syncState.totalVariants = items.length;
      syncState.message = `Descargados ${handlesList.length} artículos (${items.length} variantes)...`;

      if (products.length < limit) break;
      page++;
      await sleep(160);
      if (page > 60) break;
    }

    // Fase 2: Obtener nombres en inglés para cada artículo (handle) y mostrar progreso real %
    syncState.phase = 'english';
    const total = handlesList.length;
    syncState.totalProducts = total;
    syncState.processedProducts = 0;

    const byHandleEn = new Map();
    const concurrency = 6;
    for (let i = 0; i < total; i += concurrency) {
      const slice = handlesList.slice(i, i + concurrency);
      await Promise.all(
        slice.map(async (handle) => {
          const sample = items.find((it) => it.handle === handle);
          const alreadyHasEn =
            sample &&
            sample.titleEn &&
            sample.titleEn !== sample.titleEs &&
            !String(sample.titleEn).toLowerCase().includes('endpoint');
          if (alreadyHasEn) {
            byHandleEn.set(handle, sample.titleEn);
            return;
          }
          const enTitle = await fetchEnglishTitleForHandle(handle);
          if (enTitle) byHandleEn.set(handle, enTitle);
        })
      );

      syncState.processedProducts = Math.min(i + slice.length, total);
      syncState.percent = total > 0 ? Math.round((syncState.processedProducts / total) * 100) : 100;
      syncState.message = `Actualizando: ${syncState.processedProducts}/${total} artículos (${syncState.percent}%)`;
      await sleep(60);
    }

    for (const it of items) {
      const en = byHandleEn.get(it.handle);
      if (en) it.titleEn = en;
    }

    applyOverrides(items);
    const metrics = buildMetrics(items);

    syncState.totalVariants = metrics.totalVariants;
    syncState.totalWithBarcode = metrics.totalWithBarcode;
    syncState.skuMissingEan = metrics.skuMissingEan;
    const payload = {
      storeUrl: STORE_URL,
      lastSync: new Date().toISOString(),
      ...metrics,
      categories: Array.from(categoriesSet).sort(),
      items,
    };

    fs.writeFileSync(CACHE_FILE, JSON.stringify(payload), 'utf-8');
    syncState.phase = 'done';
    syncState.percent = 100;
    syncState.processedProducts = total;
    syncState.message = `Completado: ${total}/${total} artículos (100%)`;
  } catch (err) {
    syncState.phase = 'error';
    syncState.error = err.message;
    syncState.message = `Error: ${err.message}`;
  } finally {
    syncState.running = false;
  }
}

function importDbPayload(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) throw new Error('Archivo o contenido vacío.');

  let imported = 0;
  const overrides = loadOverrides();
  const titleEsMap = {};
  const titleEnMap = {};

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed);
    const rows = Array.isArray(parsed) ? parsed : (parsed.items || []);
    for (const row of rows) {
      const sku = String(row.sku || row.SKU || row.ref || '').trim().toUpperCase();
      const ean = String(row.ean || row.EAN || row.barcode || '').trim();
      const titleEn = String(row.title_en || row.name_en || row.english || '').trim();
      const titleEs = String(row.title_es || row.title || row.name || '').trim();
      if (sku && ean) {
        overrides[sku] = ean;
        imported++;
      }
      if (sku && titleEn) titleEnMap[sku] = titleEn;
      if (sku && titleEs) titleEsMap[sku] = titleEs;
    }
  } else {
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const parts = line.split(/[;,|\t]+/).map((s) => s.trim().replace(/^["']|["']$/g, ''));
      const sku = (parts[0] || '').toUpperCase();
      if (!sku || /^sku|ref$/i.test(sku)) continue;
      const ean = parts[1] || '';
      const titleEn = parts[2] || '';
      const titleEs = parts[3] || '';
      if (ean) {
        overrides[sku] = ean;
        imported++;
      }
      if (titleEn) titleEnMap[sku] = titleEn;
      if (titleEs) titleEsMap[sku] = titleEs;
    }
  }

  saveOverrides(overrides);

  let catalog = null;
  if (fs.existsSync(CACHE_FILE)) {
    catalog = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
    const items = catalog.items || [];
    applyOverrides(items);
    for (const it of items) {
      const k = String(it.sku || '').trim().toUpperCase();
      if (titleEnMap[k]) it.titleEn = titleEnMap[k];
      if (titleEsMap[k]) it.titleEs = titleEsMap[k];
      if (!it.titleEn) it.titleEn = it.title || '';
      if (!it.titleEs) it.titleEs = it.title || '';
    }
    Object.assign(catalog, buildMetrics(items));
    catalog.lastDbImport = new Date().toISOString();
    fs.writeFileSync(CACHE_FILE, JSON.stringify(catalog), 'utf-8');
  }
  return { imported, catalog };
}

app.post('/api/import-db', (req, res) => {
  try {
    const content = req.body?.content ?? req.body?.csvText ?? '';
    return res.json(importDbPayload(content));
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.get('/api/catalog', async (req, res) => {
  try {
    if (!fs.existsSync(CACHE_FILE)) {
      tryRestoreLatestBackupToCache();
    }
    if (fs.existsSync(CACHE_FILE)) {
      const cat = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
      applyOverrides(cat.items || []);
      stripEanSource(cat.items || []);
      for (const it of cat.items || []) {
        if (it.titleEn && String(it.titleEn).toLowerCase().includes('endpoint')) {
          it.titleEn = it.title || it.titleEs || '';
        }
      }
      Object.assign(cat, buildMetrics(cat.items || []));
      return res.json(cat);
    }
    if (!syncState.running && syncState.phase === 'idle') {
      runManualSyncWithProgress();
    }
    return res.json({ items: [], totalVariants: 0,
  totalWithBarcode: 0,
  skuMissingEan: 0, totalWithBarcode: 0, syncing: true });
  } catch (error) {
    return res.status(500).json({ error: error.message });
  }
});

app.post('/api/sync', (req, res) => {
  if (!syncState.running) {
    runManualSyncWithProgress();
  }
  return res.json({ started: true, status: syncState });
});

app.get('/api/sync/status', (req, res) => {
  return res.json(syncState);
});

function listSystemPrinters() {
  const printers = [];
  try {
    if (process.platform === 'win32') {
      const out = execSync(
        'powershell -NoProfile -Command "Get-Printer | Select-Object Name,PortName,Shared,PrinterStatus | ConvertTo-Json"',
        { encoding: 'utf8', timeout: 5000 }
      ).trim();
      if (out) {
        const parsed = JSON.parse(out);
        const arr = Array.isArray(parsed) ? parsed : [parsed];
        for (const p of arr) {
          const isTcp = /\d+\.\d+\.\d+\.\d+|WSD|IP_/i.test(p.PortName || '');
          printers.push({ id: `sys:${p.Name}`, name: p.Name, type: isTcp ? 'WiFi / Red' : 'USB / Local', port: p.PortName || '', mode: 'system' });
        }
      }
    }
  } catch {}
  return printers;
}

function checkTcpPort(ip, port = 9100, timeoutMs = 220) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('timeout', () => { socket.destroy(); resolve(false); });
    socket.once('error', () => { socket.destroy(); resolve(false); });
    socket.connect(port, ip);
  });
}

function getLocalSubnetPrefix() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const netInfo of nets[name] || []) {
      if (netInfo.family === 'IPv4' && !netInfo.internal) {
        const parts = netInfo.address.split('.');
        if (parts.length === 4) return `${parts[0]}.${parts[1]}.${parts[2]}`;
      }
    }
  }
  return null;
}

async function scanWifiPrinters() {
  const prefix = getLocalSubnetPrefix();
  if (!prefix) return [];
  const found = [];
  for (let start = 1; start <= 254; start += 32) {
    const checks = [];
    for (let i = start; i < Math.min(start + 32, 255); i++) {
      const ip = `${prefix}.${i}`;
      checks.push(checkTcpPort(ip, 9100, 180).then((open) => {
        if (open) found.push({ id: `raw:${ip}:9100`, name: `Impresora WiFi (${ip})`, mode: 'raw9100', ip, rawPort: 9100 });
      }));
    }
    await Promise.all(checks);
  }
  return found;
}

app.get('/api/printers', async (req, res) => {
  const systemPrinters = listSystemPrinters();
  const wifiPrinters = req.query.scanWifi === '1' ? await scanWifiPrinters() : [];
  res.json({ printers: [...wifiPrinters, ...systemPrinters] });
});

app.post('/api/print-raw', (req, res) => {
  const { ip, port = 9100, zpl } = req.body || {};
  if (!ip || !zpl) return res.status(400).json({ error: 'Falta IP o ZPL' });
  const socket = new net.Socket();
  socket.setTimeout(4000);
  let done = false;
  const finish = (status, body) => { if (done) return; done = true; socket.destroy(); res.status(status).json(body); };
  socket.on('connect', () => { socket.write(zpl, 'utf8', () => { socket.end(); finish(200, { ok: true }); }); });
  socket.on('timeout', () => finish(504, { error: 'Tiempo de espera agotado' }));
  socket.on('error', (err) => finish(502, { error: err.message }));
  socket.connect(Number(port) || 9100, ip);
});

app.listen(PORT, () => {
  console.log(`TEST SKU TERMINAL v4.6.3 -> http://localhost:${PORT}`);
});
