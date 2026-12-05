'use strict';
/*
 * Cewb.io-compatible game server (Node.js, deployable on Render).
 * - serves the static client from ./public
 * - GET /gethosts  -> server list for the client's server selector
 * - WebSocket (subprotocol "echo-protocol", binary, schemapack) game protocol
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------- load the shared protocol definitions (same files the client uses) ----------
global.window = global;
require('./public/js/schemapack.js');
const run = (f) => vm.runInThisContext(fs.readFileSync(path.join(__dirname, 'public/js', f), 'utf8'), { filename: f });
run('vars.js');
run('shared.js');

const Game = require('./game');

const PORT = process.env.PORT || 10000;
const MAX_PLAYERS = parseInt(process.env.MAX_PLAYERS || '30', 10);
const SERVER_NAME = process.env.SERVER_NAME || 'Render-1';

// ---------- static http ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript', '.css': 'text/css',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg', '.wav': 'audio/wav', '.json': 'application/json', '.ico': 'image/x-icon',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
};
const ROOT = path.join(__dirname, 'public');

const game = new Game();

const server = http.createServer((req, res) => {
  let url = decodeURIComponent((req.url || '/').split('?')[0]);
  if (url === '/health') { res.writeHead(200); return res.end('ok'); }
  if (url === '/gethosts') {
    // client does JSON.parse(data) itself, so send it as plain text
    const host = req.headers.host;
    const obj = {}; obj[host] = ['USA', game.playerCount(), String(MAX_PLAYERS), SERVER_NAME];
    res.writeHead(200, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end(JSON.stringify(obj));
  }
  if (url === '/') url = '/index.html';
  else if (url.startsWith('/public/')) url = url.slice('/public'.length);
  const file = path.normalize(path.join(ROOT, url));
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'public, max-age=3600',
    });
    res.end(data);
  });
});

// ---------- websocket ----------
const { WebSocketServer } = require('ws');
const wss = new WebSocketServer({
  server,
  maxPayload: 4096,
  handleProtocols: (protocols) => (protocols.has('echo-protocol') ? 'echo-protocol' : false),
});

wss.on('connection', (ws, req) => {
  if (game.playerCount() >= MAX_PLAYERS) {
    game.sendRaw(ws, MSG.error, errorsSchema, { __empty: 0, id: Errors.full });
    ws.close();
    return;
  }
  game.connect(ws);
});

// keep Render's proxy from dropping idle sockets
setInterval(() => wss.clients.forEach((c) => { if (c.readyState === 1) c.ping(); }), 25000);

game.start();
server.listen(PORT, () => console.log('Game server listening on :' + PORT));
