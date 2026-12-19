// SPESH weekly collector. GitHub Actions runs this every Sunday.
// It visits each store's specials pages, reads the products, and writes specials.json.
// If a store fails, last week's items for that store are kept (for up to 10 days).

import { chromium } from 'playwright';
import fs from 'node:fs';

const CONTACT = 'sigilshanx@gmail.com'; // <-- put your real email here. Stores can see it in the user agent.
const USER_AGENT = `SPESH-specials-bot/1.0 (+${CONTACT})`;
const OUT = 'specials.json';
const PAUSE_MS = 4000;       // wait between pages, to be polite
const KEEP_OLD_DAYS = 10;    // keep last week's items for a store that failed this week

/* ------------------------------------------------------------------
   STORES: list the specials pages to read for each store.
   - The URLs below are best guesses. Open each in your browser and
     replace them with the real specials page address if they are wrong.
   - By default the script reads product data that most shop pages
     embed for Google (called JSON-LD). If a store has none, the log
     will say "0 items" and you add a "selectors" block for that page.
   Example of a selectors block:
     selectors: { card: '.product-card', name: '.name', price: '.price',
                  was: '.was-price', image: 'img', link: 'a' }
------------------------------------------------------------------ */
const STORES = [
  { name: 'Checkers',   pages: [{ url: 'https://www.checkers.co.za/specials', category: 'Specials' }] },
  { name: 'Pick n Pay', pages: [{ url: 'https://www.pnp.co.za/specials', category: 'Specials' }] },
  { name: 'Spar',       pages: [{ url: 'https://www.spar.co.za/Specials', category: 'Specials' }] },
  { name: 'OK Grocers', pages: [{ url: 'https://www.okfoods.co.za/specials', category: 'Specials' }] },
  { name: 'Woolworths', pages: [{ url: 'https://www.woolworths.co.za/cat/Food/Specials', category: 'Specials' }] }
];

/* ---------------- helpers ---------------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const clean = s => String(s || '').replace(/\s+/g, ' ').trim();
const today = () => new Date().toISOString().slice(0, 10);

function toNumber(v) {
  if (typeof v === 'number') return v;
  const m = String(v || '').replace(/\u00a0/g, ' ').match(/(\d+(?:[ ,]\d{3})*(?:[.,]\d{1,2})?)/);
  if (!m) return 0;
  let t = m[1].replace(/ /g, '');
  if (/,\d{1,2}$/.test(t)) t = t.replace(',', '.'); else t = t.replace(/,/g, '');
  return parseFloat(t) || 0;
}

function sizeOf(name) {
  const m = name.match(/(\d+(?:[.,]\d+)?\s?(?:kg|g|ml|l|litres?|pack|pk|s)\b)/i);
  return m ? m[1].replace(/\s+/g, '').replace(',', '.') : '';
}

function normalise(r, store, category) {
  const price = toNumber(r.price ?? r.priceText);
  let name = clean(r.name);
  if (!name || price <= 0) return null;
  const brand = clean(r.brand);
  const size = sizeOf(name);
  if (brand && name.toLowerCase().startsWith(brand.toLowerCase())) name = clean(name.slice(brand.length));
  const nameNoSize = size ? name.replace(new RegExp(size.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'), '') : name;
  const image = typeof r.image === 'object' && r.image ? r.image.url : r.image;
  const was = toNumber(r.was ?? r.wasText);
  return {
    key: slug(`${brand} ${nameNoSize} ${size}`),
    name, brand, size, category, store, price,
    was: was > price ? was : null,
    image: /^https:\/\//i.test(image || '') ? image : '',
    url: /^https?:\/\//i.test(r.url || '') ? r.url : '',
    seen: today()
  };
}

// Respect each site's robots.txt: skip pages the store asks bots not to visit.
async function allowedByRobots(url) {
  try {
    const u = new URL(url);
    const res = await fetch(u.origin + '/robots.txt', { headers: { 'user-agent': USER_AGENT } });
    if (!res.ok) return true;
    let applies = false;
    const disallowed = [];
    for (const line of (await res.text()).split(/\r?\n/)) {
      const [k, ...v] = line.split('#')[0].split(':');
      const key = k.trim().toLowerCase(), val = v.join(':').trim();
      if (key === 'user-agent') applies = val === '*';
      else if (applies && key === 'disallow' && val) disallowed.push(val);
    }
    return !disallowed.some(d => u.pathname.startsWith(d));
  } catch { return true; }
}

async function autoScroll(page) {
  for (let i = 0; i < 12; i++) { await page.mouse.wheel(0, 2500); await page.waitForTimeout(600); }
}

async function byJsonLd(page) {
  return page.evaluate(() => {
    const out = [];
    const walk = n => {
      if (!n || typeof n !== 'object') return;
      if (Array.isArray(n)) return n.forEach(walk);
      const types = [].concat(n['@type'] || []);
      if (types.includes('Product')) {
        const o = [].concat(n.offers || [])[0] || {};
        out.push({
          name: n.name,
          brand: typeof n.brand === 'object' ? (n.brand && n.brand.name) : n.brand,
          image: [].concat(n.image || [])[0],
          price: o.price ?? o.lowPrice,
          url: n.url || o.url
        });
      }
      Object.values(n).forEach(walk);
    };
    document.querySelectorAll('script[type="application/ld+json"]').forEach(s => {
      try { walk(JSON.parse(s.textContent)); } catch {}
    });
    return out;
  });
}

async function bySelectors(page, sel) {
  return page.$$eval(sel.card, (cards, s) => cards.map(c => {
    const q = x => (x ? c.querySelector(x) : null);
    const img = q(s.image), a = q(s.link) || c.querySelector('a');
    return {
      name: q(s.name)?.textContent,
      priceText: q(s.price)?.textContent,
      wasText: q(s.was)?.textContent,
      image: img ? (img.currentSrc || img.src || img.getAttribute('data-src')) : '',
      url: a ? a.href : ''
    };
  }), sel);
}

/* ---------------- main ---------------- */
const old = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : { items: [] };
const browser = await chromium.launch();
const ctx = await browser.newContext({ userAgent: USER_AGENT, locale: 'en-ZA' });
const results = {};

for (const store of STORES) {
  const got = [];
  for (const p of store.pages) {
    try {
      if (!(await allowedByRobots(p.url))) { console.log(`- ${store.name}: robots.txt asks bots to skip ${p.url}`); continue; }
      const page = await ctx.newPage();
      await page.goto(p.url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await page.waitForTimeout(3000);
      await autoScroll(page);
      const raw = p.selectors ? await bySelectors(page, p.selectors) : await byJsonLd(page);
      got.push(...raw.map(r => normalise(r, store.name, p.category)).filter(Boolean));
      await page.close();
    } catch (e) {
      console.log(`- ${store.name}: problem on ${p.url}: ${e.message.split('\n')[0]}`);
    }
    await sleep(PAUSE_MS);
  }
  results[store.name] = got;
}
await browser.close();

// Build the new file: fresh items, plus recent old items for stores that returned nothing.
const cutoff = Date.now() - KEEP_OLD_DAYS * 864e5;
const merged = new Map();
for (const store of STORES) {
  let items = results[store.name];
  let note = 'fresh';
  if (!items.length) {
    items = (old.items || []).filter(i => i.store === store.name && Date.parse(i.seen) >= cutoff);
    note = items.length ? 'FAILED, kept last week' : 'FAILED, nothing kept';
  }
  items.forEach(i => merged.set(i.key + '|' + i.store, i));
  console.log(`${store.name.padEnd(12)} ${String(items.length).padStart(4)} items  (${note})`);
}

if (!Object.values(results).some(a => a.length)) {
  console.error('Every store failed. specials.json was NOT changed.');
  process.exit(1); // makes the Action show a red cross, and GitHub emails you
}

fs.writeFileSync(OUT, JSON.stringify({ updated: new Date().toISOString(), items: [...merged.values()] }, null, 1));
console.log(`Saved ${merged.size} items to ${OUT}`);
