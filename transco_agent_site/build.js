// Wraps every *.html file in this folder into a single Cloudflare
// Worker (pages-dist/_worker.js) that routes by URL path — index.html
// serves at both "/" and "/index.html", every other file serves at its
// own "/<name>.html". Run `node build.js` after editing any page, then
// `npx wrangler pages deploy pages-dist --project-name transco-site --branch main`
// from this same folder to push the update live (see the end of this file).
//
// Private preview build: `PREVIEW_API_ORIGIN=https://... node build.js`
// writes worker-preview.js instead, with every page pointed at that
// backend (not the live one) and marked noindex — deploy it under its
// own name, e.g. `npx wrangler deploy worker-preview.js --name
// transco-agent-site-preview`. worker.js is not touched by a preview build.
const fs = require('fs');
const path = require('path');

const LIVE_API_ORIGIN = 'https://transco-backend-production.up.railway.app';

// MAIN-DOMAIN SWITCH. Keep false until transcosydney.com.au + www are added
// to transco-site → Custom domains in Cloudflare and show Active. Then set
// true and deploy: my. and www. forward to the main address, and links in
// the site's scripts use it. Undo = false + deploy.
const MAIN_SITE_LIVE = false;
const MAIN_HOST = 'transcosydney.com.au';
const OLD_SITE = 'https://my.transcosydney.com.au';
const SITE = MAIN_SITE_LIVE ? 'https://' + MAIN_HOST : OLD_SITE;
const previewOrigin = process.env.PREVIEW_API_ORIGIN || null;

const htmlFiles = fs.readdirSync(__dirname).filter(f => f.endsWith('.html'));

// Browser-tab icon (same logo as the old transcosydney.com.au site),
// added to every page's <head> and served at /favicon.png.
const FAVICON_PNG = fs.readFileSync(path.join(__dirname, 'favicon.png')).toString('base64');
const FAVICON_TAGS = '<link rel="icon" type="image/png" href="/favicon.png"><link rel="apple-touch-icon" href="/favicon.png">';

const pages = {};
for (const file of htmlFiles) {
  let content = fs.readFileSync(path.join(__dirname, file), 'utf8');
  if (previewOrigin) content = content.split(LIVE_API_ORIGIN).join(previewOrigin);
  content = content.replace('</head>', FAVICON_TAGS + '</head>');
  pages['/' + file] = content;
  if (file === 'index.html') pages['/'] = content;
}

// Shared scripts the pages load (e.g. i18n.js — the site's Sinhala/Tamil
// translations). Everything except this build script and its output.
const NOT_SERVED = ['build.js', 'worker.js', 'worker-preview.js'];
const scripts = {};
for (const file of fs.readdirSync(__dirname).filter(f => f.endsWith('.js') && !NOT_SERVED.includes(f))) {
  scripts['/' + file] = fs.readFileSync(path.join(__dirname, file), 'utf8').split(OLD_SITE).join(SITE);
}
// Sri Lanka districts → towns: one list, kept in the backend (the chat's
// price menu uses it too) and served here for the booking forms.
scripts['/sl-cities.js'] = fs.readFileSync(path.join(__dirname, '..', 'transco_be', 'slCities.js'), 'utf8');

// My Transco as a home-screen app (account.html links it) — iPhones only
// allow notifications from a home-screen app.
const MANIFEST = JSON.stringify({
  name: 'My Transco', short_name: 'My Transco', id: '/account.html', start_url: '/account', scope: '/',
  display: 'standalone', background_color: '#fbfaf7', theme_color: '#182233',
  icons: [{ src: '/favicon.png', sizes: '192x192', type: 'image/png' }]
});

const extraHeaders = previewOrigin ? { 'x-robots-tag': 'noindex, nofollow' } : {};

// Pages that were removed or renamed — old links and bookmarks land on
// the replacement instead of a 404.
// /declaration-form was the old Hostinger site's link (to a Fillout form);
// it now opens our own declaration / drop-off form.
const redirects = {
  '/prices.html': '/box-info',
  '/declaration-form': '/dropoff',
  '/declaration-form.html': '/dropoff',
  // Other old Hostinger pages with no page of the same name here.
  '/box-shop.html': '/box-info',
  '/services.html': '/',
  '/home.html': '/'
};
// Host names that forward to the main address once it is live.
const FORWARD_HOSTS = MAIN_SITE_LIVE && !previewOrigin ? ['my.' + MAIN_HOST, 'www.' + MAIN_HOST] : [];

const worker = `const PAGES = ${JSON.stringify(pages)};
const SCRIPTS = ${JSON.stringify(scripts)};
const EXTRA_HEADERS = ${JSON.stringify(extraHeaders)};
const REDIRECTS = ${JSON.stringify(redirects)};
const FAVICON_PNG = ${JSON.stringify(FAVICON_PNG)};
const MANIFEST = ${JSON.stringify(MANIFEST)};
const FORWARD_HOSTS = ${JSON.stringify(FORWARD_HOSTS)};

export default {
  async fetch(request) {
    const url = new URL(request.url);
    // my. and www. → the main address, same page (302 so it can be undone).
    if (FORWARD_HOSTS.includes(url.hostname)) {
      return new Response(null, { status: 302, headers: { location: "https://${MAIN_HOST}" + url.pathname + url.search } });
    }
    if (url.pathname === "/favicon.png" || url.pathname === "/favicon.ico") {
      const bytes = Uint8Array.from(atob(FAVICON_PNG), ch => ch.charCodeAt(0));
      return new Response(bytes, { headers: { "content-type": "image/png", "cache-control": "public, max-age=86400", ...EXTRA_HEADERS } });
    }
    if (url.pathname === "/manifest.webmanifest") {
      return new Response(MANIFEST, { headers: { "content-type": "application/manifest+json", "cache-control": "public, max-age=3600", ...EXTRA_HEADERS } });
    }
    // Clean addresses: "/account" serves the same page as "/account.html".
    // The .html addresses must keep working — links already sent use them.
    const clean = url.pathname !== "/" && !url.pathname.includes(".") ? url.pathname.replace(/\\/$/, "") + ".html" : null;
    const moved = REDIRECTS[url.pathname] || (clean && REDIRECTS[clean]);
    if (moved) {
      return new Response(null, { status: 301, headers: { location: moved + url.search + url.hash, ...EXTRA_HEADERS } });
    }
    // Old ".html" links (WhatsApp, emails, bookmarks) forward to the clean
    // address; the browser keeps the #part and ?part stays on.
    if (PAGES[url.pathname] && url.pathname.endsWith(".html")) {
      const to = url.pathname === "/index.html" ? "/" : url.pathname.slice(0, -5);
      return new Response(null, { status: 301, headers: { location: to + url.search, ...EXTRA_HEADERS } });
    }
    const script = SCRIPTS[url.pathname];
    if (script) {
      return new Response(script, {
        headers: { "content-type": "application/javascript; charset=UTF-8", "cache-control": "public, max-age=300", ...EXTRA_HEADERS }
      });
    }
    const page = PAGES[url.pathname] || (clean && PAGES[clean]);
    if (!page) {
      return new Response("Not found", { status: 404, headers: EXTRA_HEADERS });
    }
    return new Response(page, {
      headers: { "content-type": "text/html; charset=UTF-8", ...EXTRA_HEADERS }
    });
  }
};
`;

// The live site is the Cloudflare Pages project behind
// https://my.transcosydney.com.au (pages-dist/_worker.js). Deploy with
// `npx wrangler pages deploy pages-dist --project-name transco-site --branch main`.
//
// worker.js (transco-agent-site.transcocargo.workers.dev, the old test
// address) only sends visitors on to the same page on the live address,
// so links already shared keep working. Browsers carry the #/... part
// of a link (e.g. #/join/<token>) across the redirect themselves.
// 302, not 301, so browsers don't remember it and it can be undone.
const LIVE_SITE = SITE;
const redirectWorker = `export default {
  fetch(request) {
    const url = new URL(request.url);
    return new Response(null, { status: 302, headers: { location: ${JSON.stringify(LIVE_SITE)} + url.pathname + url.search } });
  }
};
`;

if (previewOrigin) {
  fs.writeFileSync(path.join(__dirname, 'worker-preview.js'), worker);
} else {
  const pagesDir = path.join(__dirname, 'pages-dist');
  fs.mkdirSync(pagesDir, { recursive: true });
  fs.writeFileSync(path.join(pagesDir, '_worker.js'), worker);
  fs.writeFileSync(path.join(__dirname, 'worker.js'), redirectWorker);
}
console.log(`${previewOrigin ? 'worker-preview.js' : 'pages-dist/_worker.js (+ redirect worker.js)'} written, length:`, worker.length,
  '— routes:', Object.keys(pages).concat(Object.keys(scripts)).join(', '), previewOrigin ? `— API: ${previewOrigin}` : '');
