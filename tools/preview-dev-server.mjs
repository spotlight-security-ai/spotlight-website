// Local preview server: `npm run preview:dev`, then open http://127.0.0.1:8899/assessment-preview
//
// Serves the site with the same Content-Security-Policy as netlify.toml and runs the
// real preview functions against an in-memory store. Email, Pipedrive and Slack are
// FAKES: nothing leaves this computer. Sent emails and lead deliveries are listed at
// /__dev/outbox, and each email link is printed to the console.

import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPreviewService, memoryStore } from '../netlify/lib/preview-service.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.env.PORT || 8899);
const ORIGIN = `http://127.0.0.1:${PORT}`;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp4': 'video/mp4',
  '.txt': 'text/plain; charset=utf-8', '.conf': 'text/plain; charset=utf-8', '.webp': 'image/webp', '.gif': 'image/gif',
};

const toml = await readFile(join(ROOT, 'netlify.toml'), 'utf8');
const policies = [...toml.matchAll(/for = "\/(assessment-[a-z]+)\*"[\s\S]*?Content-Security-Policy = "([^"]+)"/g)].map(match => [match[1], match[2]]);
const BLOCKED = /^\/(?:netlify|node_modules|tests|tools|docs)\//;

const outbox = { emails: [], deliveries: [] };
const store = memoryStore();
const fakeFetch = async (url, init = {}) => {
  const target = new URL(url);
  const body = init.body ? JSON.parse(init.body) : null;
  outbox.deliveries.push({ at: new Date().toISOString(), service: target.hostname.includes('slack') ? 'slack' : 'pipedrive', method: init.method || 'GET', path: target.pathname, body });
  const json = data => new Response(JSON.stringify({ success: true, data }), { status: 200, headers: { 'content-type': 'application/json' } });
  if (target.hostname === 'hooks.slack.com') return new Response('ok', { status: 200 });
  if (target.pathname.endsWith('/search')) return json({ items: [] });
  if (target.pathname === '/api/v2/persons') return json({ id: 1 });
  if (target.pathname === '/api/v1/leads') return json({ id: 'local-lead' });
  if (target.pathname === '/api/v1/notes') return json({ id: 1 });
  return new Response('{}', { status: 404 });
};
const fakeMail = async (config, message) => {
  const link = message.text.match(/https?:\/\/\S+/)?.[0] || '';
  outbox.emails.push({ at: new Date().toISOString(), from: config.from, to: message.to, subject: message.subject, text: message.text, link });
  console.log(`\n[fake email] to ${message.to}\n${link}\n`);
};
const service = createPreviewService({
  env: {
    SPOTLIGHT_PREVIEW_LEADS_ENABLED: process.env.PREVIEW_EMAIL_OFF ? 'false' : 'true',
    SPOTLIGHT_PREVIEW_EMAIL_FROM: 'sales@spotlightsecurity.ai',
    SPOTLIGHT_PREVIEW_SES_ACCESS_KEY_ID: 'AKIALOCALDEVONLY0000',
    SPOTLIGHT_PREVIEW_SES_SECRET_ACCESS_KEY: 'local-development-only-not-a-real-secret',
    SPOTLIGHT_PREVIEW_PIPEDRIVE_DOMAIN: 'local-dev',
    SPOTLIGHT_PREVIEW_PIPEDRIVE_API_TOKEN: 'localdevelopmentonlytoken000000000000000',
    SPOTLIGHT_PREVIEW_SLACK_WEBHOOK_URL: 'https://hooks.slack.com/services/LOCAL/DEV/ONLY',
    SPOTLIGHT_PREVIEW_DEV_ORIGINS: ORIGIN,
  },
  store,
  fetchImpl: fakeFetch,
  sendMail: fakeMail,
});
const context = { ip: '127.0.0.1', site: { url: ORIGIN, name: 'local' }, deploy: { context: 'dev' } };

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function sendWeb(response, webResponse) {
  response.writeHead(webResponse.status, Object.fromEntries(webResponse.headers));
  response.end(Buffer.from(await webResponse.arrayBuffer()));
}

createServer(async (request, response) => {
  try {
    const url = new URL(request.url, ORIGIN);
    if (url.pathname === '/__dev/outbox') {
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      return response.end(JSON.stringify(outbox, null, 2));
    }
    if (url.pathname.startsWith('/api/preview/')) {
      const body = ['GET', 'HEAD'].includes(request.method) ? undefined : await readBody(request);
      const headers = Object.fromEntries(['origin', 'content-type', 'content-length'].filter(name => request.headers[name]).map(name => [name, request.headers[name]]));
      const webRequest = new Request(url, { method: request.method, headers, body });
      const handler = { '/api/preview/status': service.handleStatus, '/api/preview/request': service.handleRequest, '/api/preview/verify': service.handleVerify }[url.pathname];
      return sendWeb(response, handler ? await handler(webRequest, context) : new Response('{"error":"not_found"}', { status: 404 }));
    }
    if (url.pathname === '/__dev/maintain' && request.method === 'POST') {
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(JSON.stringify(await service.maintain()));
    }
    let path = decodeURIComponent(url.pathname);
    if (BLOCKED.test(path)) path = '/404.html';
    if (path.endsWith('/')) path += 'index.html';
    let file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT.endsWith(sep) ? ROOT : ROOT + sep)) throw new Error('outside root');
    if (!extname(file)) file += '.html';
    const info = await stat(file).catch(() => null);
    const missing = !info?.isFile();
    if (missing) file = join(ROOT, '404.html');
    const headers = { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    for (const [page, policy] of policies) if (url.pathname.startsWith(`/${page}`)) headers['content-security-policy'] = policy;
    response.writeHead(missing || BLOCKED.test(url.pathname) ? 404 : 200, headers);
    response.end(await readFile(file));
  } catch (error) {
    response.writeHead(500, { 'content-type': 'text/plain' });
    response.end(`dev server error: ${error.message}`);
  }
}).listen(PORT, '127.0.0.1', () => {
  console.log(`Preview dev server: ${ORIGIN}/assessment-preview  (fake email, Pipedrive and Slack; outbox at ${ORIGIN}/__dev/outbox)`);
});
