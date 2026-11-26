/* GET /api/v1/openapi.json and GET /api/v1/docs.
 *
 * The docs page is rendered on the server, once, from docs/api/openapi.json, so it
 * can never disagree with the spec the tests check the router against. No client
 * JavaScript: the page ships with a CSP that forbids scripts entirely. Every string
 * from the spec is HTML-escaped. Colors and type follow css/app.css. */
import { readFileSync } from 'node:fs';
import { ApiError } from './errors.mjs';
import { LIMITS } from './limits.mjs';

const SPEC_URL = new URL('../../docs/api/openapi.json', import.meta.url);
export const DOCS_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Error responses share one schema; say what each status means here. */
const STATUS_TEXT = {
  400: 'Invalid parameter or body. The message names the field.',
  401: 'Bad signature, or a bad or revoked API key.',
  404: 'Not found (no such coin, or not a pad coin).',
  413: 'Body too large.',
  415: 'Body must be `application/json`.',
  422: 'Refused: the safety check or the simulation failed. The message says why. Nothing to sign.',
  429: 'Rate limit reached. Wait `Retry-After` seconds.',
  501: 'Not live yet.',
  502: 'An upstream source (RPC, DexScreener, GeckoTerminal, Jupiter) failed. Retry.',
  503: 'Temporarily unavailable or not configured on this server.',
};

let cache = null;
function load() {
  if (cache) return cache;
  let text;
  try { text = readFileSync(SPEC_URL, 'utf8'); } catch { throw new ApiError('unavailable', 'The API description is not available on this server.'); }
  const spec = JSON.parse(text);
  cache = { text, spec, html: render(spec) };
  return cache;
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** `code` spans in spec text become <code>; everything else stays escaped text. */
const prose = (s) => esc(s).replace(/`([^`]+)`/g, '<code>$1</code>');
const slug = (s) => String(s).replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase();

function deref(spec, node) {
  let n = node, guard = 0;
  while (n && n.$ref && guard++ < 10) n = n.$ref.replace(/^#\//, '').split('/').reduce((o, k) => o?.[k], spec);
  return n ?? {};
}
function typeOf(spec, schema) {
  const s = deref(spec, schema);
  if (s.enum) return s.enum.map((v) => JSON.stringify(v)).join(' | ');
  if (s.const !== undefined) return JSON.stringify(s.const);
  if (s.allOf) return s.allOf.map((x) => typeOf(spec, x)).join(' & ');
  if (s.type === 'array') return `${typeOf(spec, s.items)}[]`;
  const t = Array.isArray(s.type) ? s.type.join(' | ') : s.type ?? 'object';
  if (schema?.$ref) {
    const name = schema.$ref.split('/').pop();
    if (name === 'Address') return 'address (base58)';
    if (name === 'BaseUnits') return 'string (base units)';
    return name;
  }
  return s.pattern && t === 'string' ? `string /${s.pattern}/` : t;
}
function fieldsOf(spec, schema) {
  const s = deref(spec, schema);
  if (s.allOf) return s.allOf.flatMap((x) => fieldsOf(spec, x));
  const required = new Set(s.required ?? []);
  return Object.entries(s.properties ?? {}).map(([name, p]) => ({ name, type: typeOf(spec, p), required: required.has(name), def: deref(spec, p).default, about: p.description ?? deref(spec, p).description }));
}
const fieldList = (rows) => rows.length ? `<dl class="fields">${rows.map((r) => `<div><dt><code>${esc(r.name)}</code>${r.required ? '<span class="req">required</span>' : ''}</dt><dd><span class="type">${esc(r.type)}</span>${r.def !== undefined ? ` <span class="def">default ${esc(JSON.stringify(r.def))}</span>` : ''}${r.about ? `<br>${prose(r.about)}` : ''}</dd></div>`).join('')}</dl>` : '';

function render(spec) {
  const ops = [];
  for (const [path, methods] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(methods)) ops.push({ path, method: method.toUpperCase(), op, tag: op.tags?.[0] ?? 'other' });
  }
  const tags = [...new Set(ops.map((o) => o.tag))];
  const nav = tags.map((t) => `<li><span class="navtag">${esc(t)}</span><ul>${ops.filter((o) => o.tag === t).map((o) => `<li><a href="#${slug(o.op.operationId)}"><span class="m m-${o.method.toLowerCase()}">${o.method}</span> ${esc(o.path)}</a></li>`).join('')}</ul></li>`).join('');
  const limits = Object.entries(LIMITS).map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td class="num">${v.anon}</td><td class="num">${v.keyed}</td><td>per ${v.windowSeconds === 60 ? 'minute' : v.windowSeconds === 3600 ? 'hour' : `${v.windowSeconds} s`}</td></tr>`).join('');
  const sections = ops.map(({ path, method, op }) => {
    const params = (op.parameters ?? []).map((p) => deref(spec, p)).map((p) => ({ name: `${p.name}`, type: `${p.in} · ${typeOf(spec, p.schema)}`, required: !!p.required, def: deref(spec, p.schema).default, about: p.description }));
    const body = op.requestBody ? fieldsOf(spec, op.requestBody.content?.['application/json']?.schema) : [];
    const responses = Object.entries(op.responses ?? {}).map(([code, r]) => {
      const text = r.$ref ? (STATUS_TEXT[code] ?? deref(spec, r).description) : r.description;
      return `<li><span class="code ${code < 300 ? 'ok' : ''}">${esc(code)}</span> ${prose(text)}</li>`;
    }).join('');
    const okSchema = Object.entries(op.responses ?? {}).find(([c]) => c < 300)?.[1]?.content?.['application/json']?.schema;
    const okFields = okSchema ? fieldsOf(spec, okSchema) : [];
    return `<section class="op" id="${slug(op.operationId)}" aria-labelledby="h-${slug(op.operationId)}">
<h3 id="h-${slug(op.operationId)}"><span class="m m-${method.toLowerCase()}">${method}</span> <code class="path">/api/v1${esc(path)}</code></h3>
<p class="summary">${prose(op.summary)}</p>
${op.description ? `<p class="desc">${prose(op.description)}</p>` : ''}
${params.length ? `<h4>Parameters</h4>${fieldList(params)}` : ''}
${body.length ? `<h4>JSON body</h4>${fieldList(body)}` : ''}
<h4>Responses</h4><ul class="responses">${responses}</ul>
${okFields.length ? `<details class="shape"><summary>Response fields (${okFields.length})</summary>${fieldList(okFields)}</details>` : ''}
</section>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>jamtis API v1</title>
<meta name="description" content="${esc(spec.info.summary)}">
<style>
:root{--ink-0:#090909;--ink-1:#101010;--ink-2:#181818;--line:#2a2a2a;--line-hi:#393939;--orange:#ff6600;--silver:#ededed;--muted:#a3a3a3;--good:#3ddc97;
--sans:-apple-system,BlinkMacSystemFont,"Segoe UI",Inter,system-ui,sans-serif;--mono:ui-monospace,"SF Mono","JetBrains Mono","Cascadia Mono",Consolas,monospace}
*,*::before,*::after{box-sizing:border-box}
html{-webkit-text-size-adjust:100%;scroll-padding-top:16px}
body{margin:0;background:var(--ink-0);color:var(--silver);font:400 16px/1.6 var(--sans)}
a{color:var(--orange);text-underline-offset:3px}
a:hover{color:#ff8533}
summary:hover{color:var(--orange)}
a:focus-visible,summary:focus-visible{outline:2px solid var(--orange);outline-offset:3px;border-radius:2px}
code{font-family:var(--mono);font-size:.88em;background:var(--ink-2);border:1px solid var(--line);border-radius:3px;padding:.05em .35em;overflow-wrap:anywhere}
h1,h2,h3,h4{margin:0;letter-spacing:-.02em;line-height:1.2}
.wrap{max-width:1180px;margin:0 auto;padding:20px 16px 64px}
header{border-bottom:1px solid var(--line);padding-bottom:20px;margin-bottom:24px}
.eyebrow{font:700 11px/1 var(--mono);letter-spacing:.14em;text-transform:uppercase;color:var(--orange);margin:0 0 10px}
h1{font-size:clamp(28px,7vw,44px);font-weight:800}
.lede{color:var(--muted);max-width:60ch;margin:10px 0 0}
.links{display:flex;flex-wrap:wrap;gap:8px 16px;margin-top:14px;font-size:15px}
.facts{display:grid;gap:12px;margin:0 0 28px}
.fact{background:var(--ink-1);border:1px solid var(--line);border-radius:6px;padding:14px 16px}
.fact h2{font-size:15px;margin-bottom:6px}
.fact p,.fact li{color:var(--muted);font-size:15px}
.fact ul{margin:0;padding-left:18px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line)}
thead th{color:var(--muted);font-weight:600}
.num{font-family:var(--mono);font-variant-numeric:tabular-nums}
.toc{background:var(--ink-1);border:1px solid var(--line);border-radius:6px;margin-bottom:24px}
.toc summary{cursor:pointer;padding:12px 16px;font-weight:700;min-height:44px;display:flex;align-items:center}
.toctitle{margin:0;padding:14px 16px 0;font-weight:700}
.toc-d{display:none}
nav ul{list-style:none;margin:0;padding:0}
.toc ul ul{padding:0}
.toc>ul,.toc nav>ul{padding:0 16px 12px}
.navtag{display:block;font:700 11px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:14px 0 6px}
nav a{display:flex;gap:8px;align-items:center;padding:7px 0;color:var(--silver);text-decoration:none;font-family:var(--mono);font-size:13px;min-height:36px;overflow-wrap:anywhere}
nav a:hover{color:var(--orange)}
.m{flex:none;display:inline-block;min-width:44px;text-align:center;font:700 11px/1 var(--mono);padding:5px 6px;border-radius:3px;border:1px solid var(--line-hi);color:var(--silver);vertical-align:2px}
.m-post{background:var(--orange);border-color:var(--orange);color:#090909}
.op{border-top:1px solid var(--line);padding:24px 0}
.op h3{font-size:17px;display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.path{background:none;border:0;padding:0;font-size:15px}
.summary{font-weight:600;margin:10px 0 4px}
.desc{color:var(--muted);max-width:75ch;margin:0}
.op h4{font:700 11px/1 var(--mono);letter-spacing:.12em;text-transform:uppercase;color:var(--muted);margin:18px 0 8px}
.fields{margin:0;display:grid;gap:8px}
.fields>div{background:var(--ink-1);border:1px solid var(--line);border-radius:4px;padding:8px 12px}
.fields dt{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.fields dd{margin:4px 0 0;color:var(--muted);font-size:14px}
.type{font-family:var(--mono);font-size:13px;color:var(--silver);overflow-wrap:anywhere}
.req{font:700 10px/1 var(--mono);text-transform:uppercase;letter-spacing:.1em;color:var(--orange)}
.def{font-family:var(--mono);font-size:12px}
.responses{list-style:none;margin:0;padding:0;display:grid;gap:4px;font-size:14px;color:var(--muted)}
.code{display:inline-block;min-width:38px;font:700 12px/1.6 var(--mono);color:var(--silver)}
.code.ok{color:var(--good)}
.toc summary::before,.shape summary::before{content:"▸";display:inline-block;width:1.2em;color:var(--orange)}
.toc[open] summary::before,.shape[open] summary::before{content:"▾"}
.shape{margin-top:14px}
.shape summary{cursor:pointer;color:var(--silver);font-size:14px;font-weight:600;min-height:44px;display:flex;align-items:center}
.shape .fields{margin-top:4px}
@media (min-width:600px){
 .fields>div{display:grid;grid-template-columns:minmax(150px,220px) minmax(0,1fr);gap:4px 16px;align-items:baseline}
 .fields dd{margin:0}
}
footer{border-top:1px solid var(--line);margin-top:32px;padding-top:20px;color:var(--muted);font-size:14px}
@media (min-width:900px){
 .wrap{display:grid;grid-template-columns:260px minmax(0,1fr);gap:0 40px;padding:32px 24px 80px}
 header,.facts,footer{grid-column:1/-1}
 .facts{grid-template-columns:repeat(3,minmax(0,1fr))}
 .toc-m{display:none}
 .toc-d{display:block;position:sticky;top:16px;align-self:start;max-height:calc(100vh - 32px);overflow:auto}
}
@media (prefers-reduced-motion:no-preference){html{scroll-behavior:smooth}}
</style>
</head>
<body>
<div class="wrap">
<header>
<p class="eyebrow">Public API · v1</p>
<h1>jamtis API</h1>
<p class="lede">${prose(spec.info.summary)} ${prose(spec.info.description)}</p>
<p class="links"><a href="/api/v1/openapi.json">OpenAPI 3.1 spec</a><a href="/api/v1/params">Live parameters (/params)</a><a href="#security">Security model</a></p>
</header>
<details class="toc toc-m"><summary>Endpoints (${ops.length})</summary><nav aria-label="Endpoints, compact"><ul>${nav}</ul></nav></details>
<div class="facts">
<section class="fact" aria-labelledby="f-basics"><h2 id="f-basics">Basics</h2><ul>
<li>Base path <code>/api/v1</code>. JSON in, JSON out. Any origin may call it.</li>
<li>Amounts are base-unit integers as strings: lamports, wXMR with 12 decimals, coins with 6.</li>
<li>Errors: <code>{"error":{"code","message"}}</code> with a stable <code>code</code>.</li>
</ul></section>
<section class="fact" aria-labelledby="f-keys"><h2 id="f-keys">Keys are optional</h2><ul>
<li>Everything works without a key, at lower limits.</li>
<li>A key only raises limits. Get one by signing a message with a wallet: <a href="#createkey"><code>POST /keys</code></a>.</li>
<li>Send it as <code>Authorization: Bearer mcp_…</code>. A bad or revoked key is refused with 401.</li>
</ul></section>
<section class="fact" aria-labelledby="f-limits"><h2 id="f-limits">Rate limits</h2>
<table><thead><tr><th scope="col">Class</th><th scope="col">No key</th><th scope="col">Key</th><th scope="col">Window</th></tr></thead><tbody>${limits}</tbody></table>
<p>Every response carries <code>X-RateLimit-Limit</code>, <code>-Remaining</code> and <code>-Reset</code>. A 429 adds <code>Retry-After</code>.</p></section>
</div>
<nav class="toc toc-d" aria-label="Endpoints"><p class="toctitle">Endpoints</p><ul>${nav}</ul></nav>
<main>
${sections}
<section class="op" id="security" aria-labelledby="h-security">
<h3 id="h-security">Security model</h3>
<ul class="responses">
<li>Builds return <strong>unsigned</strong> transactions. The server never holds a user key and never sends a transaction. You sign, and you broadcast through your own RPC.</li>
<li>Before any build is returned, it passes a guard and a simulation. The guard allows only the listed programs, only declared SOL transfers and only listed writable accounts, and keeps the compute budget under the caps in <code>/params</code>. Anything else is refused with 422.</li>
<li>Do not trust the server either: verify every build locally before signing. The SDK's <code>verify()</code> re-checks programs, payees, amounts and slippage against your own request, and can simulate.</li>
<li>Fees from coins launched here are split on chain by the vault program. The API cannot change where they go.</li>
</ul>
</section>
</main>
<footer>Generated from <a href="/api/v1/openapi.json">openapi.json</a> (${esc(spec.info.version)}). Same spec the server's tests check every route against.</footer>
</div>
</body>
</html>`;
}

export function openapi() { return { raw: load().text, contentType: 'application/json; charset=utf-8', cacheSeconds: 300 }; }
export function docs() { return { raw: load().html, contentType: 'text/html; charset=utf-8', cacheSeconds: 300, headers: { 'content-security-policy': DOCS_CSP, 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' } }; }
