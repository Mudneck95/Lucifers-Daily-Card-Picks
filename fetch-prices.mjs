// Fetches prices, graded values, pictures and price history from TCG Price Lookup
// and writes data.json for daily-card-picks.html to read.
// Run:  TCG_API_KEY=your_key node fetch-prices.mjs      (Node 18 or newer)
// Keep your key out of the page and out of any file you upload. Use an environment variable.
import { readFile, writeFile } from "node:fs/promises";

const KEY = process.env.TCG_API_KEY;
if (!KEY) { console.error("Set TCG_API_KEY first."); process.exit(1); }
const BASE = "https://api.tcgpricelookup.com/v1";

// [game, name, set, number]. Must match the page's card list (name|number is the key).
const CARDS = [
  ["pokemon","Charizard","Base Set","4/102"],["pokemon","Blastoise","Base Set","2/102"],
  ["pokemon","Mewtwo","Base Set","10/102"],["pokemon","Gengar","Fossil","5/62"],
  ["pokemon","Lugia","Neo Genesis","9/111"],
  ["pokemon","Umbreon VMAX (Alternate Art)","Evolving Skies","215/203"],
  ["pokemon","Rayquaza VMAX (Alternate Art)","Evolving Skies","218/203"],
  ["pokemon","Espeon VMAX (Alternate Art)","Evolving Skies","270/203"],
  ["pokemon","Giratina V (Alternate Art)","Lost Origin","186/196"],
  ["pokemon","Charizard ex","Obsidian Flames","223/197"],
  ["pokemon","Mew ex","Paldean Fates","232/091"],["pokemon","Iono","Paldea Evolved","254/193"],
  ["pokemon","Pikachu with Grey Felt Hat","SVP Black Star Promos","085"],
  ["onepiece","Monkey.D.Luffy (Leader Alt Art)","Awakening of the New Era","OP05-060"],
  ["onepiece","Monkey.D.Luffy (Manga)","Awakening of the New Era","OP05-119"],
  ["onepiece","Shanks","Romance Dawn","OP01-120"],["onepiece","Roronoa Zoro (Alt Art)","Romance Dawn","OP01-025"],
  ["onepiece","Portgas.D.Ace (Alt Art)","Paramount War","OP02-013"],
  ["onepiece","Trafalgar Law (Alt Art)","Romance Dawn","OP01-002"],
  ["onepiece","Edward Newgate","Paramount War","OP02-004"],
];

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(path) {
  const res = await fetch(BASE + path, { headers: { "X-API-Key": KEY } });
  if (res.status === 429) { await sleep(5000); return api(path); }
  if (!res.ok) throw new Error(res.status + " " + path);
  await sleep(250);
  return res.json();
}
const norm = s => String(s ?? "").split("/")[0].replace(/^0+/, "").toLowerCase();
const read = async f => { try { return JSON.parse(await readFile(f, "utf8")); } catch { return null; } };

// The service's id for One Piece may differ from "onepiece", so look it up.
const games = (await api("/games")).data ?? [];
const gameId = g => g === "pokemon" ? "pokemon" : (games.find(x => /piece/i.test(x.id + x.name))?.id ?? g);

const ids = (await read("ids.json")) ?? {};
const out = { updated: new Date().toISOString(), cards: {} };

for (const [game, name, set, num] of CARDS) {
  const key = name + "|" + num;
  try {
    if (!ids[key]) {
      const q = encodeURIComponent(name.replace(/\(.*?\)/g, "").trim() + " " + set);
      const list = (await api(`/search?q=${q}&game=${gameId(game)}&limit=20`)).data ?? [];
      const hit = list.find(r => norm(r.number) === norm(num) && String(r.set).toLowerCase().includes(set.toLowerCase().split(" ")[0]))
               ?? list.find(r => norm(r.number) === norm(num));
      if (!hit) { console.warn("No match:", key); continue; }
      ids[key] = hit.id;
    }
    const j = await api("/cards/" + ids[key]);
    const c = j.data ?? j;
    const graded = c.prices?.graded ?? {};
    const grades = co => [8, 9, 10].map(n => graded[`${co}_${n}`] ?? null);

    const h = await api(`/cards/${ids[key]}/history?period=all`);
    const d = h.data ?? h;
    const arr = Array.isArray(d) ? d : (d.history ?? d.prices ?? d.points ?? Object.values(d).find(Array.isArray) ?? []);
    let hist = arr.map(p => [String(p.date ?? p.t ?? p.timestamp ?? "").slice(0, 10), p.market ?? p.price ?? p.value])
                  .filter(p => p[0] && typeof p[1] === "number");
    const cut = Date.now() - 90 * 864e5;
    hist = hist.filter((p, i) => new Date(p[0]) >= cut || i % 7 === 0); // keep file small
    const last30 = hist.filter(p => new Date(p[0]) >= Date.now() - 30 * 864e5).map(p => p[1]);

    out.cards[key] = {
      img: c.image ?? null,
      nm: c.prices?.conditions?.near_mint ?? c.prices?.market ?? null,
      avg30: last30.length ? last30.reduce((a, b) => a + b, 0) / last30.length : null,
      psa: grades("psa"),
      ace: grades("ace"),
      hist,
    };
    console.log("OK", key);
  } catch (e) { console.warn("Failed:", key, e.message); }
}
await writeFile("ids.json", JSON.stringify(ids, null, 1));
await writeFile("data.json", JSON.stringify(out));
console.log("Wrote data.json with", Object.keys(out.cards).length, "cards");
