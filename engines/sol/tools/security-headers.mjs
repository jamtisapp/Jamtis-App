// Security headers for every page and asset the static server sends.
import { createHash } from "node:crypto";

const BASE = {
  "default-src": "'self'",
  "img-src": "'self' https: data: blob:",
  "connect-src": "'self' https:",
  "script-src": "'self'",
  "style-src": "'self' 'unsafe-inline'",
  "frame-src": "https://changenow.io https://dexscreener.com",
  "frame-ancestors": "'none'",
  "base-uri": "'self'",
  "form-action": "'self'",
};
const policy = (extra = []) => Object.entries(BASE).map(([k, v]) => k + " " + (k === "script-src" && extra.length ? v + " " + extra.join(" ") : v)).join("; ");

/** Hashes of the inline <script> blocks in a page, in CSP source form. */
export function inlineScriptHashes(html) {
  const out = new Set();
  for (const m of html.matchAll(/<script(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    // The HTML parser turns CRLF and lone CR into LF before the browser hashes the text.
    const text = m[1].replace(/\r\n?/g, "\n");
    out.add("'sha256-" + createHash("sha256").update(text, "utf8").digest("base64") + "'");
  }
  return [...out];
}

/* Legacy engine pages still carry one inline module each. Rather than 'unsafe-inline',
   script-src allows exactly those blocks by hash, computed from the bytes being served. */
export function htmlCsp(html) { return policy(inlineScriptHashes(html)); }

export function securityHeaders() {
  return {
    "content-security-policy": policy(),
    "x-frame-options": "DENY",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
  };
}
