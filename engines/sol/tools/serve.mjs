// Zero-dependency static server. Serves this folder and nothing else.
import { createServer } from "node:http";
import { readFile, stat } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { handleApi } from '../server/api.mjs';
import { securityHeaders, htmlCsp } from './security-headers.mjs';

try { process.loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

const ROOT = resolve(import.meta.dirname, "..");
const WEB = resolve(ROOT, "..", "..", "web");
const PORT = Number(process.env.PORT || 5187);

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff": "font/woff",
  ".webmanifest": "application/manifest+json",
};

createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    for (const [k, v] of Object.entries(securityHeaders())) res.setHeader(k, v);
    // The container healthcheck.
    if (url.pathname === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: true, service: 'web' }));
      return;
    }
    if (url.pathname === '/world.html') {
      res.writeHead(301, { location: '/resources.html', 'cache-control': 'public, max-age=86400' });
      res.end();
      return;
    }
    // The jamtis app (repo-root web/). /app is app.html with a base so its relative assets resolve under /jamtis/.
    if (url.pathname === '/') {
      res.writeHead(302, { location: '/app' + url.search, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (url.pathname === '/app' || url.pathname === '/app.html') {
      const html = (await readFile(join(WEB, 'app.html'), 'utf8')).replace('<head>', '<head><base href="/jamtis/">');
      res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store, must-revalidate', 'content-security-policy': htmlCsp(html) });
      res.end(html);
      return;
    }
    // The app's service worker lives at the root so it can control /app; it caches the shell only.
    if (url.pathname === '/app-sw.js') {
      res.writeHead(200, { 'content-type': TYPES['.js'], 'cache-control': 'no-cache', 'service-worker-allowed': '/' });
      res.end(await readFile(join(WEB, 'app-sw.js')));
      return;
    }
    // Engine modules the app imports (js/i18n.js) fetch i18n/<lang>.json relative to the page's /jamtis/ base.
    if (/^\/jamtis\/i18n\/[a-z]{2}\.json$/.test(url.pathname)) url.pathname = url.pathname.slice('/jamtis'.length);
    else if (url.pathname === '/jamtis' || url.pathname.startsWith('/jamtis/')) {
      let rel = decodeURIComponent(url.pathname.slice('/jamtis'.length)) || '/';
      if (rel.endsWith('/')) rel += 'index.html';
      if (!/^\/[a-zA-Z0-9_./-]+$/.test(rel) || rel.split('/').some(part => part === '..' || part.startsWith('.'))) throw new Error('unsafe path');
      const file = join(WEB, normalize(rel));
      if (!file.startsWith(WEB + '\\') && !file.startsWith(WEB + '/')) throw new Error('outside web');
      const body = await readFile(file);
      if (extname(file) === '.html') res.setHeader('content-security-policy', htmlCsp(body.toString('utf8')));
      res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store, must-revalidate' });
      res.end(body);
      return;
    }
    if (await handleApi(req,res,url)) return;
    let path = decodeURIComponent(url.pathname);
    if (path.endsWith("/")) path += "index.html";
    // Serve only public assets. Environment files, dependencies and server source are private.
    if (!/^\/[a-z-]+\.html$/.test(path) && !/^\/(assets|css|js|vendor|dist|shared)\/[a-zA-Z0-9_./-]+$/.test(path) && path !== '/data/resources.json' && !/^\/i18n\/[a-z]{2}\.json$/.test(path)) throw new Error('not public');
    if (path.split('/').some(part => part === '..' || part.startsWith('.'))) throw new Error('unsafe path');
    const file = join(ROOT, normalize(path).replace(/^(\.\.[/\\])+/, ""));
    if (!file.startsWith(ROOT + '\\') && !file.startsWith(ROOT + '/')) throw new Error("outside root");

    const info = await stat(file);
    const served = info.isDirectory() ? join(file, "index.html") : file;
    const body = await readFile(served);
    if (extname(served) === ".html") res.setHeader("content-security-policy", htmlCsp(body.toString("utf8")));
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] || "application/octet-stream",
      // Dev server: never let the browser hold a stale module.
      "cache-control": "no-store, must-revalidate",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/html; charset=utf-8" });
    res.end("<h1>404</h1>");
  }
}).listen(PORT, () => console.log("listening http://127.0.0.1:" + PORT));
