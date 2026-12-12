export const PAGE_CACHE_MAX_SECONDS = 60;

// The viewer owns the cache key. An unrecognized header, including framework navigation
// headers, takes the private path. Hash the complete admitted variant rather than
// trimming user-controlled header values or putting them into a response.
export function pageViewerCode() {
  return `import cf from 'cloudfront';
var crypto = require('crypto');
var store = cf.kvs();
async function handler(event) {
  var r = event.request, headers = r.headers;
  delete headers['x-openship-page-key'];
  delete headers['x-forwarded-host'];
  var keys = Object.keys(headers).sort();
  var anonymous = r.method === 'GET' && !Object.keys(r.cookies || {}).length &&
    !Object.keys(r.querystring || {}).length && headers.accept &&
    /(?:^|,)\\s*text\\/html(?:\\s*[,;]|$)/i.test(headers.accept.value) &&
    keys.every(function(k) { return /^(host|accept|accept-language|accept-encoding|user-agent|upgrade-insecure-requests|sec-fetch-(dest|mode|site|user)|sec-ch-ua(-mobile|-platform)?)$/.test(k); });
  var release;
  if (anonymous) {
    try { release = await store.get('release'); } catch (e) { /* Serve through the origin. */ }
  }
  var variant = release ? crypto.createHash('sha256').update(JSON.stringify(keys.map(function(k) {
    return [k, headers[k]];
  }))).digest('hex') : 'private-' + event.context.requestId;
  headers['x-openship-page-key'] = {value: (release || '') + '/' + variant};
  headers['x-forwarded-host'] = {value: headers.host.value};
  return r;
}`;
}

// Ship this only in a cache-enabled package. Decide on the actual HTTP response,
// after middleware and rendering. Preserve the browser's policy and all Set-Cookie
// headers. A previous Lambda revision may still be serving during edge propagation.
export function pageCacheBootstrap(release: string) {
  return `import { channel } from 'node:diagnostics_channel';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
function staticPages(output) {
  if (output === null) return null; // Plain Node applications own their HTTP cache policy.
  const pages = new Set();
  const read = name => JSON.parse(readFileSync(join(import.meta.dirname, output, name), 'utf8'));
  try {
    const manifest = read('prerender-manifest.json');
    const routes = read('routes-manifest.json');
    const middleware = read('server/middleware-manifest.json');
    if (manifest.version !== 4 || Object.keys(middleware.middleware).length ||
        Object.values(routes.rewrites || {}).some(group => !Array.isArray(group) || group.length)) return pages;
    const functions = read('server/functions-config-manifest.json').functions;
    if (Object.keys(functions).some(key => /^\\/(?:_?middleware|proxy)$/.test(key))) return pages;
    for (const [path, page] of Object.entries(manifest.routes)) {
      if (page.initialRevalidateSeconds === false && !page.experimentalPPR &&
          (!page.renderingMode || page.renderingMode === 'STATIC')) pages.add((routes.basePath || '') + path);
    }
  } catch { return new Set(); } // Unknown framework output continues through Lambda.
  return pages;
}
const allowedPages = staticPages(openshipNextOutput);
channel('http.server.request.start').subscribe(({request, response}) => {
  const key = request.headers['x-openship-page-key'];
  const candidate = request.method === 'GET' && typeof key === 'string' &&
    (!allowedPages || allowedPages.has(request.url) || (request.url?.endsWith('/') && allowedPages.has(request.url.slice(0,-1)))) &&
    key.startsWith(${JSON.stringify(release + "/")}) && /^[a-f0-9]{64}$/.test(key.slice(key.indexOf('/') + 1));
  const write = response.writeHead;
  response.writeHead = function(status, reason, headers) {
    if (typeof reason !== 'string') { headers ??= reason; reason = undefined; }
    // Node allows both a header map and raw pairs, including repeated Set-Cookie.
    if (Array.isArray(headers)) {
      const seen = new Set();
      for (let i = 0; i < headers.length; i += 2) {
        const name = headers[i].toLowerCase();
        if (seen.has(name)) this.appendHeader(name, headers[i+1]);
        else this.setHeader(name, headers[i+1]);
        seen.add(name);
      }
    } else if (headers) {
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    }
    const control = String(this.getHeader('cache-control') || '');
    const directives = control.toLowerCase().split(',').map(s => s.trim());
    const vary = String(this.getHeader('vary') || '').toLowerCase().split(',').map(s => s.trim());
    const ttl = directives.filter(s => /^s-maxage=\\d+$/.test(s));
    const share = candidate && status === 200 && /^text\\/html(?:;|$)/i.test(String(this.getHeader('content-type'))) &&
      ttl.length === 1 && Number(ttl[0].slice(9)) > 0 && !this.hasHeader('set-cookie') &&
      !directives.some(s => /^(private|no-cache|no-store|stale-while-revalidate|stale-if-error)(=|$)/.test(s)) &&
      vary.every(s => /^(|accept|accept-encoding|accept-language|user-agent|host|rsc|next-router-state-tree|next-router-prefetch|next-router-segment-prefetch|next-url)$/.test(s));
    if (!share) {
      const browser = control.split(',').map(s => s.trim()).filter(s => s && !/^(public|s-maxage|stale-while-revalidate|stale-if-error)(=|$)/i.test(s));
      if (!browser.some(s => s.toLowerCase() === 'private')) browser.push('private');
      this.setHeader('cache-control', browser.join(', '));
    } else {
      const shared = Math.min(${PAGE_CACHE_MAX_SECONDS}, Number(ttl[0].slice(9)));
      this.setHeader('cache-control', control.replace(/s-maxage=\\d+/i, 's-maxage=' + shared) + ', stale-if-error=0');
    }
    return reason === undefined ? write.call(this, status) : write.call(this, status, reason);
  };
});
`;
}
