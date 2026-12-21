#!/usr/bin/env node
'use strict';
// Minimal long-running app: HTTP health endpoint + WebSocket upgrade proxy
// to a local xray VLESS+WS inbound. UUID comes only from env (no fallback),
// so this code is safe to keep in a public repo.
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');
const zlib = require('zlib');
const net = require('net');
const { spawn } = require('child_process');

const PORT = Number(process.env.PORT || 8080);
const XRAY_PORT = PORT + 1000 < 65535 ? PORT + 1000 : PORT - 1000;
const UUID = process.env.UUID || '';
const WS_PATH = (process.env.WS_PATH || '/app-ws').replace(/^\/?/, '/');
const HERE = __dirname;
const XRAY_BIN = path.join(HERE, 'xray');
const XRAY_ZIP_URL =
  process.env.XRAY_ZIP_URL ||
  `https://github.com/XTLS/Xray-core/releases/download/v26.10.21/Xray-linux-${
    process.arch === 'arm64' ? 'arm64-v8a' : '64'
  }.zip`;

if (!UUID) {
  console.error('WARN: UUID env var not set, proxy inbound disabled until set');
}

function fetchToFile(url, dest, redirectsLeft) {
  const left = redirectsLeft == null ? 5 : redirectsLeft;
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https') ? https : http;
    const req = mod.get(url, { timeout: 120000, headers: { 'User-Agent': 'cubecen-node/1.0' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        if (left <= 0) return reject(new Error('too many redirects'));
        return fetchToFile(res.headers.location, dest, left - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`download HTTP ${res.statusCode}`));
      }
      const out = fs.createWriteStream(dest);
      res.pipe(out);
      out.on('finish', () => out.close(resolve));
      out.on('error', reject);
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('download timeout')));
  });
}

function extractXray(zipBuf, destPath) {
  const sig = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
  let off = 0;
  while (true) {
    const idx = zipBuf.indexOf(sig, off);
    if (idx < 0) break;
    const method = zipBuf.readUInt16LE(idx + 8);
    const compSize = zipBuf.readUInt32LE(idx + 18);
    const nameLen = zipBuf.readUInt16LE(idx + 26);
    const extraLen = zipBuf.readUInt16LE(idx + 28);
    const name = zipBuf.slice(idx + 30, idx + 30 + nameLen).toString('utf8');
    const dataStart = idx + 30 + nameLen + extraLen;
    if (path.basename(name) === 'xray' && compSize > 0) {
      const comp = zipBuf.slice(dataStart, dataStart + compSize);
      const data = method === 8 ? zlib.inflateRawSync(comp) : comp;
      fs.writeFileSync(destPath, data, { mode: 0o755 });
      return true;
    }
    off = dataStart + compSize;
  }
  return false;
}

async function ensureXray() {
  if (fs.existsSync(XRAY_BIN)) return;
  const zipPath = path.join(HERE, 'xray.zip');
  console.log('downloading xray...');
  await fetchToFile(XRAY_ZIP_URL, zipPath);
  if (!extractXray(fs.readFileSync(zipPath), XRAY_BIN)) throw new Error('xray not found in zip');
  fs.unlinkSync(zipPath);
  console.log('xray ready');
}

function startXray() {
  const config = {
    log: { loglevel: 'warning' },
    inbounds: [{
      listen: '127.0.0.1',
      port: XRAY_PORT,
      protocol: 'vless',
      settings: { clients: [{ id: UUID, email: 'cubecen-ws' }], decryption: 'none' },
      streamSettings: { network: 'ws', security: 'none', wsSettings: { path: WS_PATH } },
      sniffing: { enabled: true, destOverride: ['http', 'tls', 'quic'] },
    }],
    outbounds: [{ protocol: 'freedom', tag: 'direct' }, { protocol: 'blackhole', tag: 'block' }],
  };
  const cfgPath = path.join(HERE, 'xray-config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(config));
  const child = spawn(XRAY_BIN, ['run', '-config', cfgPath], { stdio: 'inherit' });
  child.on('exit', (code) => {
    console.error(`xray exited code=${code}, restarting in 2s`);
    setTimeout(startXray, 2000);
  });
}

const server = http.createServer((req, res) => {
  if (req.url === '/' || req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok\n');
  } else {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found\n');
  }
});

server.on('upgrade', (req, socket, head) => {
  if (!req.url || !req.url.startsWith(WS_PATH)) {
    socket.destroy();
    return;
  }
  const upstream = net.connect(XRAY_PORT, '127.0.0.1', () => {
    const lines = [`${req.method} ${req.url} HTTP/${req.httpVersion}`];
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
    }
    upstream.write(lines.join('\r\n') + '\r\n\r\n');
    if (head && head.length) upstream.write(head);
    upstream.pipe(socket);
    socket.pipe(upstream);
  });
  upstream.on('error', () => socket.destroy());
  socket.on('error', () => upstream.destroy());
});

// Listen first so platform health checks pass even while xray downloads;
// retry xray setup in the background instead of exiting.
server.listen(PORT, '0.0.0.0', () => console.log(`listening on ${PORT}, ws path ${WS_PATH}`));

(async function bootXray() {
  if (!UUID) return;
  try {
    await ensureXray();
    startXray();
  } catch (e) {
    console.error('xray setup failed, retrying in 30s:', e.message);
    setTimeout(bootXray, 30000);
  }
})();
