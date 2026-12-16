// Scans every English Pokémon and One Piece card price on TCGplayer (via TCGCSV),
// keeps a daily price history, and writes the 10 best "possibly undervalued" cards to data.json.
//   node build-picks.mjs                       daily run
//   BACKFILL_DAYS=120 node build-picks.mjs     first run: also download past days of history
// Needs Node 18+. For backfill it also needs 7-Zip installed (7zz or 7z).
// TCG_API_KEY is optional: if set, graded (PSA/ACE) values are looked up for the final ten.
import { readFile, writeFile, mkdir, readdir, rm, access } from "node:fs/promises";
import { gzipSync, gunzipSync } from "node:zlib";
import { execFileSync } from "node:child_process";

const FLOOR = +(process.env.PRICE_FLOOR ?? 10);   // USD: lowest price a pick can have
const KEEP = 2;                                   // USD: lowest price stored in the history
const BACKFILL = +(process.env.BACKFILL_DAYS ?? 0);
const TCG_KEY = process.env.TCG_API_KEY || "";
const T = "https://tcgcsv.com/tcgplayer";
const CATS = [[3, "Pokémon"], [79, "One Piece"]];
// Edit this list: characters people chase. Used as the popularity signal.
const POPULAR = ["charizard","pikachu","umbreon","mewtwo","mew ","eevee","gengar","rayquaza","lugia","espeon","gardevoir","greninja","lucario","blastoise","venusaur","dragonite","sylveon","giratina","luffy","zoro","shanks","ace","sabo","law","nami","uta","yamato","hancock","sanji","whitebeard","newgate","kaido","robin","boa"];

const sleep = ms => new Promise(r => setTimeout(r, ms));
const UA = { "User-Agent": "personal-card-picks-project" };
async function getJson(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(r.status + " " + url);
  return r.json();
}
const readGz = async f => { try { return JSON.parse(gunzipSync(await readFile(f)).toString()); } catch { return null; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const iso = d => d.toISOString().slice(0, 10);
const mean = a => a.reduce((x, y) => x + y, 0) / a.length;

// ---------- 1. Catalog: which products are single cards ----------
const NOW = Date.now();
const oldCatalog = await readGz("catalog.json.gz");
const cat = oldCatalog ? JSON.parse(JSON.stringify(oldCatalog)) : { groups: {}, products: {} };
const groupList = [];
for (const [cid, game] of CATS) {
  const groups = (await getJson(`${T}/${cid}/groups`)).results;
  for (const g of groups) {
    groupList.push([cid, g.groupId]);
    const old = cat.groups[g.groupId];
    const published = new Date(g.publishedOn).getTime();
    const recent = NOW - published < 120 * 864e5;
    if (old && !(recent && NOW - old[3] > 14 * 864e5)) continue; // known and stable: skip
    const prods = (await getJson(`${T}/${cid}/${g.groupId}/products`)).results;
    for (const p of prods) {
      const ex = Object.fromEntries((p.extendedData || []).map(e => [e.name, e.value]));
      if (!ex.Number) continue; // sealed boxes etc. have no card number
      cat.products[p.productId] = [p.name, g.groupId, ex.Number, ex.Rarity || "", p.imageUrl || ""];
    }
    cat.groups[g.groupId] = [g.name, new Date(g.publishedOn).getUTCFullYear(), game, old ? NOW : (recent ? NOW : 0), cid];
    await sleep(150);
  }
}
const strip = c => JSON.stringify({ g: Object.fromEntries(Object.entries(c.groups).map(([k, v]) => [k, v.slice(0, 3)])), p: c.products });
if (!oldCatalog || strip(cat) !== strip(oldCatalog)) await writeFile("catalog.json.gz", gzipSync(JSON.stringify(cat)));
console.log("Catalog:", Object.keys(cat.products).length, "single cards in", Object.keys(cat.groups).length, "sets");

function addRows(snap, rows) {
  for (const r of rows) {
    if (!cat.products[r.productId]) continue;
    const m = r.marketPrice;
    if (typeof m !== "number" || m < KEEP) continue;
    snap[r.productId + "|" + (r.subTypeName || "")] = Math.round(m * 100) / 100;
  }
}

// ---------- 2. Today's prices ----------
await mkdir("snapshots", { recursive: true });
const today = iso(new Date());
const snap = {};
for (const [cid, gid] of groupList) {
  try { addRows(snap, (await getJson(`${T}/${cid}/${gid}/prices`)).results); }
  catch (e) { console.warn("Prices failed for set", gid, e.message); }
  await sleep(120);
}
if (Object.keys(snap).length < 1000) throw new Error("Only got " + Object.keys(snap).length + " prices today, something is wrong.");
await writeFile(`snapshots/${today}.json.gz`, gzipSync(JSON.stringify(snap)));
console.log("Saved", Object.keys(snap).length, "prices for", today);

// ---------- 3. Optional: download past days from the TCGCSV archive ----------
if (BACKFILL > 0) {
  const sevenZip = (() => { for (const b of ["7zz", "7z"]) { try { execFileSync(b, ["i"], { stdio: "ignore" }); return b; } catch {} } return null; })();
  if (!sevenZip) throw new Error("7-Zip not found, cannot backfill.");
  for (let i = 1; i <= BACKFILL; i++) {
    const d = iso(new Date(NOW - i * 864e5));
    try { await access(`snapshots/${d}.json.gz`); continue; } catch {}
    const dir = `tmp-${d}`;
    try {
      const res = await fetch(`https://tcgcsv.com/archive/tcgplayer/prices-${d}.ppmd.7z`, { headers: UA });
      if (!res.ok) { console.warn("No archive for", d, res.status); continue; }
      await mkdir(dir, { recursive: true });
      await writeFile(`${dir}/a.7z`, Buffer.from(await res.arrayBuffer()));
      execFileSync(sevenZip, ["x", "-y", `-o${dir}`, `${dir}/a.7z`], { stdio: "ignore" });
      const s = {};
      for (const [cid] of CATS) {
        let groups = []; try { groups = await readdir(`${dir}/${d}/${cid}`); } catch {}
        for (const g of groups) {
          try { addRows(s, JSON.parse(await readFile(`${dir}/${d}/${cid}/${g}/prices`, "utf8")).results); } catch {}
        }
      }
      if (Object.keys(s).length > 500) { await writeFile(`snapshots/${d}.json.gz`, gzipSync(JSON.stringify(s))); console.log("Backfilled", d); }
    } catch (e) { console.warn("Backfill failed for", d, e.message); }
    await rm(dir, { recursive: true, force: true });
    await sleep(700);
  }
}

// ---------- 4. Work out price action for every card ----------
const files = (await readdir("snapshots")).filter(f => f.endsWith(".json.gz")).sort().slice(-400);
const dates = files.map(f => f.slice(0, 10));
const snaps = [];
for (const f of files) snaps.push((await readGz("snapshots/" + f)) ?? {});
const n = dates.length, todaySnap = snaps[n - 1];
console.log("History days available:", n);

function stats(arr) {
  const p = arr[n - 1];
  const last = k => arr.slice(Math.max(0, n - k)).filter(v => v != null);
  const w90 = last(90);
  if (w90.length < 60) return null;
  const ma90 = mean(w90), w30 = last(30), ma30 = w30.length >= 15 ? mean(w30) : ma90;
  const ago = k => { for (let i = n - 1 - k; i >= Math.max(0, n - 6 - k); i--) if (arr[i] != null) return arr[i]; return null; };
  const p7 = ago(7) ?? ma30, p30 = ago(30) ?? ma90;
  const w365 = last(365), ma365 = w365.length >= 200 ? mean(w365) : null;
  const rets = []; let prev = null;
  for (const v of w30) { if (prev) rets.push(Math.log(v / prev)); prev = v; }
  const vol = rets.length > 5 ? Math.sqrt(Math.max(0, mean(rets.map(r => r * r)) - mean(rets) ** 2)) : 0;
  return { p, ma90, ma30, ma365, dev90: p / ma90 - 1, mom7: p / p7 - 1, mom30: p / p30 - 1, vol };
}
const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
const scarcityOf = r => /secret|special illustration|hyper|alternate|manga|shiny|promo|sp\b|gold/i.test(r) ? "High"
  : /ultra|holo|super rare|double rare|illustration|leader|rare/i.test(r) ? "Medium" : "Low";
const cleanName = nm => nm.replace(/\s+-\s+(?=[A-Za-z0-9\/-]*\d)[A-Za-z0-9\/-]+$/, "").trim();

const candidates = [];
let scanned = 0;
for (const key of Object.keys(todaySnap)) {
  const [pid, sub] = key.split("|");
  const prod = cat.products[pid]; if (!prod) continue;
  scanned++;
  if (todaySnap[key] < FLOOR) continue;
  const arr = snaps.map(s => s[key]);
  const st = stats(arr);
  if (!st) continue;
  if (st.dev90 > -0.05 || st.vol > 0.10 || st.mom7 < -0.12) continue; // must be below average, not chaotic, not in freefall
  const grp = cat.groups[prod[1]], game = grp[2], year = grp[1];
  const name = cleanName(prod[0]);
  const pop = POPULAR.some(w => (name.toLowerCase() + " ").includes(w)) ? "High" : st.p >= 50 ? "Medium" : "Low";
  const scar = scarcityOf(prod[3]);
  const liq = st.vol < 0.03 ? "High" : st.vol < 0.06 ? "Medium" : "Low";
  const ed = /1st/i.test(sub) ? "1st Edition" : /promo/i.test(grp[0]) ? "Promo" : "Unlimited";
  const desir = ed === "Promo" ? "Promo" : (game === "Pokémon" && year <= 2003) ? "Vintage" : st.p >= 1000 ? "Trophy" : "Modern chase";
  let s = clamp(-st.dev90 / 0.30, 0, 1) * 35
    + { High: 15, Medium: 8, Low: 0 }[pop] + { High: 10, Medium: 5, Low: 0 }[scar] + { High: 10, Medium: 5, Low: 0 }[liq]
    + (st.ma365 ? (st.ma90 >= st.ma365 * 0.95 ? 10 : 0) : 5)
    + (st.mom7 > 0 ? 8 : st.mom7 > -0.03 ? 4 : st.mom7 < -0.05 ? -5 : 0)
    + (st.p >= 50 ? 7 : st.p >= 25 ? 3 : 0);
  const why = [
    `${Math.round(-st.dev90 * 100)}% below its 90-day average`,
    st.mom7 > 0.01 ? "turning up this week" : st.mom7 < -0.03 ? "still drifting down this week" : "flat this week",
    st.ma365 ? (st.ma90 >= st.ma365 * 0.95 ? "a dip within a steady longer-term trend" : "longer-term trend is weaker") : null,
    pop === "High" ? "popular character" : null,
  ].filter(Boolean).join(", ");
  candidates.push({
    key, pid, game, name, set: grp[0], year, num: prod[2], img0: prod[4], group: prod[1],
    rarity: prod[3] + (sub && sub !== "Normal" ? ` (${sub})` : ""), edition: ed,
    print: year >= new Date().getUTCFullYear() - 1 ? "In print" : "Out of print",
    pop, scar, liq, desir,
    trend: st.mom30 > 0.05 ? "Up" : st.mom30 < -0.05 ? "Down" : "Stable",
    cycle: st.p > st.ma30 && st.ma30 > st.ma90 ? "Rising" : st.p < st.ma30 && st.ma30 < st.ma90 ? "Falling" : "Stable",
    nm: st.p, avg30: st.ma30, score: Math.round(clamp(s / 95, 0, 1) * 100), why, arr,
  });
}
candidates.sort((a, b) => b.score - a.score);
console.log("Scanned", scanned, "cards; undervalued candidates:", candidates.length);

// ---------- 5. Choose ten (max 2 per set, max 7 per game, one per card name) ----------
const picks = [], perSet = {}, perGame = {}, seenNames = new Set();
for (const c of candidates) {
  const bare = c.name.toLowerCase().replace(/\(.*?\)/g, "").trim();
  if ((perSet[c.group] ?? 0) >= 2 || (perGame[c.game] ?? 0) >= 7 || seenNames.has(bare)) continue;
  seenNames.add(bare);
  picks.push(c); perSet[c.group] = (perSet[c.group] ?? 0) + 1; perGame[c.game] = (perGame[c.game] ?? 0) + 1;
  if (picks.length === 10) break;
}

// ---------- 6. Pictures, history, optional graded values ----------
await mkdir("images", { recursive: true });
async function saveImg(c) {
  if (!c.img0) return null;
  const file = `images/${c.pid}.jpg`;
  try { await access(file); return file; } catch {}
  for (const u of [c.img0.replace("_200w", "_in_1000x1000"), c.img0.replace("_200w", "_400w"), c.img0]) {
    try {
      const r = await fetch(u, { headers: UA });
      if (!r.ok) continue;
      await writeFile(file, Buffer.from(await r.arrayBuffer()));
      return file;
    } catch {}
  }
  console.warn("Picture download failed for", c.name);
  return c.img0;
}
let fx = (await readFile("data.json", "utf8").then(JSON.parse).catch(() => null))?.fx ?? 0.78;
for (const u of ["https://api.frankfurter.dev/v1/latest?base=USD&symbols=GBP", "https://api.frankfurter.app/latest?from=USD&to=GBP"]) {
  try { const r = await (await fetch(u)).json(); if (r.rates?.GBP) { fx = r.rates.GBP; break; } } catch {}
}
console.log("USD to GBP rate:", fx);

async function graded(c) {
  if (!TCG_KEY) return [null, null];
  try {
    const H = { "X-API-Key": TCG_KEY }, B = "https://api.tcgpricelookup.com/v1";
    const games = (await (await fetch(B + "/games", { headers: H })).json()).data ?? [];
    const gid = c.game === "Pokémon" ? "pokemon" : (games.find(x => /piece/i.test(x.id + x.name))?.id ?? "onepiece");
    const q = encodeURIComponent(c.name.replace(/\(.*?\)/g, "").trim());
    const list = (await (await fetch(`${B}/search?q=${q}&game=${gid}&limit=50`, { headers: H })).json()).data ?? [];
    const norm = s => String(s ?? "").split("/")[0].replace(/^0+/, "").toLowerCase();
    const hit = list.find(r => norm(r.number) === norm(c.num));
    if (!hit) return [null, null];
    const card = await (await fetch(`${B}/cards/${hit.id}`, { headers: H })).json();
    const g = (card.data ?? card).prices?.graded ?? {};
    return [[8, 9, 10].map(k => g[`psa_${k}`] ?? null), [8, 9, 10].map(k => g[`ace_${k}`] ?? null)];
  } catch (e) { console.warn("Graded lookup skipped for", c.name, e.message); return [null, null]; }
}

const out = { updated: new Date().toISOString(), fx, source: "TCGplayer market prices via TCGCSV", scanned, picks: [] };
for (const c of picks) {
  const hist = [];
  c.arr.forEach((v, i) => { if (v != null) hist.push([dates[i], v]); });
  const [psa, ace] = await graded(c);
  out.picks.push({
    game: c.game, name: c.name, set: c.set, year: c.year, num: c.num, rarity: c.rarity, edition: c.edition,
    print: c.print, pop: c.pop, scar: c.scar, liq: c.liq, desir: c.desir, trend: c.trend, cycle: c.cycle,
    nm: c.nm, avg30: c.avg30, score: c.score, why: c.why, psa, ace, hist, img: await saveImg(c),
  });
  console.log(`PICK ${c.score}: ${c.name} (${c.set}) $${c.nm} | ${c.why}`);
}
await writeFile("data.json", JSON.stringify(out));
console.log("Wrote data.json with", out.picks.length, "picks");
