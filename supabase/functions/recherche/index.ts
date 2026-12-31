// Isekaz Collection — recherche à la volée.
// POST { q: "texte" }  ou  { isbn: "978..." }
// 1. cherche dans la base ; 2. sinon interroge Google Books (puis Open Library pour un ISBN) ;
// 3. ajoute les séries et tomes trouvés, pour que la recherche suivante soit instantanée.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
const GOOGLE_KEY = Deno.env.get("GOOGLE_BOOKS_KEY") ?? "";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });

type Tome = { titre: string; edition: string | null; editeur: string; auteur: string | null; langue: string;
              numero: number; isbn13: string; date: string | null; couverture: string | null;
              description?: string | null; prix?: number | null; devise?: string | null;
              variante?: string | null; variante_nom?: string | null; public?: string | null; ln?: boolean };

// Light novel : éditeur qui ne publie que des romans, ou Google le classe en « Fiction » sans « Comics »
const EDITEURS_LN = /^(lumen|ofelbe)$/i;
const estLN = (g: Tome[]) => g.some((t) => EDITEURS_LN.test(t.editeur.trim()) || t.ln);
// même titre au pluriel près, entre deux sources (« Enquêtes à la cour » / « enquête à la cour ») ;
// les chiffres et numéros (« Kingdom Hearts II » / « III ») restent distincts
const sansPluriel = (x: string) => x.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .split(/[^a-z0-9]+/).filter(Boolean).map((m) => m.length > 3 ? m.replace(/[sx]$/, "") : m).join("");

// Public visé (shōnen…) d'après les catégories / collections
function publicDe(txt: string): string | null {
  const t = txt.toLowerCase();
  if (/sh[oōô]u?jo/.test(t)) return "shojo";
  if (/josei/.test(t)) return "josei";
  if (/seinen/.test(t)) return "seinen";
  if (/kodomo/.test(t)) return "kodomo";
  if (/sh[oōô]u?nen/.test(t)) return "shonen";
  return null;
}
// Édition collector / limitée : c'est une édition spéciale du même tome, pas une autre série
const COLLECTOR = /\s*[-–:(]?\s*(?:[ée]dition\s+)?(collector|limit[ée]e|limited edition|sammelband|edizione limitata)\)?/i;
function sansCollector(t: { titre: string; edition: string | null }) {
  const full = `${t.titre} ${t.edition ?? ""}`;
  const m = full.match(COLLECTOR);
  if (!m) return { variante: null, variante_nom: null, edition: t.edition };
  const edition = t.edition ? clean(t.edition.replace(COLLECTOR, " ")).replace(/^[-–:\s]+|[-–:\s]+$/g, "") || null : null;
  return { variante: /limit/i.test(m[1]) ? "limitee" : "collector", variante_nom: clean(m[0].replace(/^[-–:(\s]+|\)$/g, "")), edition };
}

const clean = (s: string) => s.replace(/\s+/g, " ").trim();
const normT = (s: string) => s.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "");
// Langue probable d'après le groupe de l'ISBN (si Google ne la donne pas)
function langueIsbn(isbn: string): string {
  const pref: [string, string][] = [["97910", "fr"], ["9782", "fr"], ["9780", "en"], ["9781", "en"], ["9783", "de"],
    ["97884", "es"], ["97888", "it"], ["97912", "it"], ["9784", "ja"], ["97885", "pt"], ["97889", "ko"], ["97911", "ko"],
    ["97890", "nl"], ["97894", "nl"], ["97883", "pl"], ["9787", "zh"]];
  return pref.find(([p]) => isbn.startsWith(p))?.[1] ?? "autre";
}
const INCONNU = "Inconnu";
let quota = false; // Google a refusé (quota du jour épuisé)

// Google ne donne pas toujours l'éditeur : on le retrouve grâce au préfixe éditeur de l'ISBN
// (ex. 978-2-8116… et 979-10-433… = Pika) en le comparant aux autres tomes trouvés.
function resoudreEditeurs(tomes: Tome[]): Tome[] {
  const connus = tomes.filter((t) => t.editeur !== INCONNU);
  const out: Tome[] = [];
  for (const t of tomes) {
    if (t.editeur !== INCONNU) { out.push(t); continue; }
    let trouve: string | null = null;
    for (const len of [9, 8, 7]) {
      const c = connus.find((k) => k.isbn13.slice(0, len) === t.isbn13.slice(0, len));
      if (c) { trouve = c.editeur; break; }
    }
    if (trouve) out.push({ ...t, editeur: trouve }); // sinon on l'écarte : éditeur introuvable
  }
  return out;
}

function sansDoublons(tomes: Tome[]): Tome[] {
  const vus = new Set<string>();
  return tomes.filter((t) => !vus.has(t.isbn13) && vus.add(t.isbn13));
}

function editeurPropre(p: string): string {
  if (/^\s*comics[\s-]*usa\s*$/i.test(p)) return "Glénat"; // label de Glénat (premiers Dragon Ball) — comme editeur_canonique() en base
  return clean(p.replace(/(^|\s)(mangas?|[ée]ditions?|sas|sarl)(?=\s|,|$)/giu, " ").replace(/[,.]+$/, "")) || p;
}

// "Dragon Ball - Édition originale - Tome 04" → { titre: "Dragon Ball", edition: "Édition originale", numero: 4 }
function analyseTitre(full: string): { titre: string; edition: string | null; numero: number } | null {
  // « tome », « vol. », « T. », « Band »/« Bd. » (allemand), « tomo », « volumen », « n° », « 巻 »…
  const re = /[\s\-–,:.(]+(?:tome|tomo|volumen|vol(?:ume)?\.?|band|bd\.?|t\.?|n°|nr\.?|#)\s*0*(\d{1,3})\b.*$/i;
  let m = full.match(re);
  let base: string, numero: number;
  if (m && m.index !== undefined && m.index > 0) {
    numero = +m[1];
    base = full.slice(0, m.index);
  } else {
    m = full.match(/^(.*\D)\s+0*(\d{1,3})\s*$/);
    if (!m) return null;
    base = m[1];
    numero = +m[2];
  }
  if (!numero || numero > 300) return null;
  const parts = clean(base).replace(/[\s\-–:,]+$/, "").split(/\s+[-–:]\s+/);
  return { titre: clean(parts[0]), edition: parts.length > 1 ? clean(parts.slice(1).join(" - ")) : null, numero };
}

const sansHtml = (h?: string) => h ? clean(h.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ")
  .replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;/g, "'")).slice(0, 4000) : null;

// Fiche brute d'un ISBN chez Google (sert aussi aux one-shots et coffrets sans numéro de tome)
async function googleBrut(isbn: string): Promise<any | null> {
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", `isbn:${isbn}`);
  if (GOOGLE_KEY) url.searchParams.set("key", GOOGLE_KEY);
  const r = await fetch(url);
  if (!r.ok) { console.log("google", r.status); return null; }
  const items = (await r.json()).items ?? [];
  return items.find((it: any) => (it.volumeInfo?.industryIdentifiers ?? []).some((i: any) => i.identifier === isbn)) ?? items[0] ?? null;
}

function infosVente(it: any): { prix: number | null; devise: string | null } {
  const p = it?.saleInfo?.listPrice ?? it?.saleInfo?.retailPrice;
  return p?.amount ? { prix: Math.round(p.amount * 100) / 100, devise: p.currencyCode ?? null } : { prix: null, devise: null };
}

async function google(q: string, start = 0): Promise<Tome[]> {
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", q);
  url.searchParams.set("maxResults", "40");
  url.searchParams.set("startIndex", String(start));
  url.searchParams.set("printType", "books");
  if (GOOGLE_KEY) url.searchParams.set("key", GOOGLE_KEY);
  let r = await fetch(url);
  if (r.status >= 500) { await new Promise((ok) => setTimeout(ok, 800)); r = await fetch(url); } // panne passagère : un 2e essai
  if (!r.ok) { if (r.status === 429) quota = true; console.log("google", r.status, (await r.text()).slice(0, 120)); return []; }
  const items = (await r.json()).items ?? [];
  const out: Tome[] = [];
  for (const it of items) {
    const vi = it.volumeInfo ?? {};
    const isbn = (vi.industryIdentifiers ?? []).find((i: any) => i.type === "ISBN_13")?.identifier;
    if (!isbn || !/^97[89]\d{10}$/.test(isbn)) continue;
    const t = analyseTitre(clean(`${vi.title ?? ""} ${vi.subtitle ? "- " + vi.subtitle : ""}`)) ?? analyseTitre(vi.title ?? "");
    if (!t) continue;
    const cats = (vi.categories ?? []).join(" ");
    out.push({ ...t, ...sansCollector(t), public: publicDe(cats), ln: /fiction/i.test(cats) && !/comic|graphic|manga/i.test(cats),
      editeur: editeurPropre(vi.publisher ?? INCONNU), auteur: vi.authors?.[0] ?? null,
      langue: (vi.language || langueIsbn(isbn)).slice(0, 2),
      isbn13: isbn, date: /^\d{4}-\d{2}-\d{2}$/.test(vi.publishedDate ?? "") ? vi.publishedDate : null,
      couverture: vi.imageLinks?.thumbnail?.replace("http://", "https://") ?? null,
      description: sansHtml(vi.description), ...infosVente(it) });
  }
  return out;
}

async function openLibrary(isbn: string): Promise<Tome[]> {
  const r = await fetch(`https://openlibrary.org/api/books?bibkeys=ISBN:${isbn}&format=json&jscmd=data`);
  if (!r.ok) return [];
  const b = (await r.json())[`ISBN:${isbn}`];
  if (!b) return [];
  const t = analyseTitre(clean(`${b.title ?? ""} ${b.subtitle ? "- " + b.subtitle : ""}`));
  if (!t) return [];
  return [{ ...t, editeur: editeurPropre(b.publishers?.[0]?.name ?? INCONNU), auteur: b.authors?.[0]?.name ?? null,
    langue: langueIsbn(isbn),
    isbn13: isbn, date: null, couverture: b.cover?.medium ?? null }];
}

// ---------- BnF (dépôt légal) : connaît tous les livres publiés en France ----------
const ent = (x: string) => x.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
function champs(rec: string, tag: string): Record<string, string[]>[] {
  const out: Record<string, string[]>[] = [];
  for (const m of rec.matchAll(new RegExp(`<mxc:datafield[^>]*tag="${tag}"[^>]*>([\\s\\S]*?)</mxc:datafield>`, "g"))) {
    const d: Record<string, string[]> = {};
    for (const sf of m[1].matchAll(/<mxc:subfield code="(.)">([\s\S]*?)<\/mxc:subfield>/g)) (d[sf[1]] ??= []).push(ent(sf[2]).trim());
    out.push(d);
  }
  return out;
}
const prem = (f: Record<string, string[]>[], c: string) => f.find((x) => x[c]?.length)?.[c][0] ?? "";
const numDe = (x: string) => { const m = x.match(/(\d{1,3})/); const n = m ? +m[1] : 0; return n > 0 && n <= 300 ? n : null; };
function isbn13de(raw: string): string | null {
  let d = raw.replace(/[^0-9Xx]/g, "").toUpperCase();
  if (d.length === 10) { const c = "978" + d.slice(0, 9); d = c + ((10 - [...c].reduce((a, x, i) => a + +x * (i % 2 ? 3 : 1), 0) % 10) % 10); }
  return /^97[89]\d{10}$/.test(d) ? d : null;
}
const EDITION_MOTS = /full colou?r|perfect|deluxe|ultimate|kanzenban|en couleurs?|double|int[ée]grale|[ée]dition originale|star edition|nouvelle [ée]dition|new edition|bunko|\b\d+(?:e|re|ère|eme|ème)\s+partie\b/i;
const propreT = (x: string) => { const y = clean(x.replace(/[\[\]«»"]/g, "")).replace(/^[\s.,:;/=-]+|[\s.,:;/=-]+$/g, ""); return y ? y[0].toUpperCase() + y.slice(1) : y; };

async function bnf(q: string, cql?: string): Promise<Tome[]> {
  const mots = q.toLowerCase().split(/\s+/).filter((m) => m.length > 1);
  const url = new URL("https://catalogue.bnf.fr/api/SRU");
  url.searchParams.set("version", "1.2"); url.searchParams.set("operation", "searchRetrieve");
  url.searchParams.set("query", cql ?? `bib.title all "${q.replace(/"/g, "")}" and bib.doctype any "a"`);
  url.searchParams.set("recordSchema", "unimarcxchange"); url.searchParams.set("maximumRecords", "100");
  let txt = "";
  try { const r = await fetch(url, { headers: { "User-Agent": "IsekazCollection/1.0" } }); if (!r.ok) return []; txt = await r.text(); }
  catch { return []; }
  const out: (Tome & { taille: string })[] = [];
  const cible = cql?.match(/97[89]\d{10}/)?.[0]; // recherche par ISBN : la notice peut en porter plusieurs
  for (const rec of txt.split("<mxc:record").slice(1)) {
    const f = (t: string) => champs(rec, t);
    const isbns = f("010").flatMap((x) => x.a ?? []).map(isbn13de).filter(Boolean) as string[];
    const isbn = (cible && isbns.includes(cible)) ? cible : isbns[0];
    if (!isbn) continue;
    const t200 = f("200"), titre = prem(t200, "a"), sous = prem(t200, "i") || prem(t200, "e");
    let n = numDe(prem(t200, "h")), serie = n ? titre : "";
    // « Dragon Ball. full color : l'enfance de Goku. 1 » : un sous-titre d'édition ou d'arc = une édition à part (sa propre numérotation)
    const edNom = n && sous && EDITION_MOTS.test(sous)
      ? sous.split(/\s*:\s*|\s+[-–]\s+/).map(propreT).filter(Boolean).join(" - ").slice(0, 120) : null;
    if (!n) for (const tag of ["461", "410", "225"]) {
      for (const x of f(tag)) { const v = numDe(x.v?.[0] ?? ""); if (v) { n = v; serie = (x.t ?? x.a ?? [""])[0]; break; } }
      if (n) break;
    }
    // sans numéro : un one-shot (ou un hors-série) qui correspond à la recherche devient sa propre fiche
    if (!n && titre && mots.every((m) => `${titre} ${sous}`.toLowerCase().includes(m))) { n = 1; serie = sous ? `${titre} - ${sous}` : titre; }
    if (!n || !serie) continue;
    const langue = prem(f("101"), "a");
    if (langue && langue !== "fre") continue;
    const texte = `${titre} ${sous} ${prem(f("205"), "a")}`;
    if (/coffret|starter|bundle|pack\b/i.test(texte)) continue; // les coffrets arrivent par l'import complet
    const genre = ["225", "410", "461", "606", "608"].flatMap((t) => f(t).flatMap((x) => Object.values(x).flat())).join(" ");
    const editeur = editeurPropre(prem(f("214"), "c") || prem(f("210"), "c") || INCONNU);
    const annee = (`${prem(f("214"), "d")} ${prem(f("210"), "d")}`.match(/(19|20)\d{2}/) ?? [""])[0];
    const prix = (f("010").flatMap((x) => x.d ?? []).join(" ").match(/(\d+)[,.](\d{2})\s*(?:EUR|€)/));
    const taille = (f("215").flatMap((x) => x.d ?? []).join(" ").match(/(\d{2})\s*(?:x\s*\d+\s*)?cm/) ?? ["", ""])[1];
    const coll = /collector|[ée]dition limit[ée]e/i.test(texte);
    out.push({ titre: propreT(serie), edition: null, editeur, auteur: null, langue: "fr", numero: n, isbn13: isbn,
      date: null, couverture: null, prix: prix ? +`${prix[1]}.${prix[2]}` : null, devise: prix ? "EUR" : null,
      variante: coll ? (/limit/i.test(texte) ? "limitee" : "collector") : null, variante_nom: coll ? propreT(sous || "Édition collector") : null,
      public: publicDe(genre), taille, description: null, _annee: annee, _edNom: coll ? null : edNom } as any);
  }
  // Format → édition, avec des seuils fixes (comme le script BnF) : 16–20 cm = édition normale,
  // 21–24 cm = « Grand format » (perfect, deluxe…), 25 cm et plus = « Très grand format », 15 cm et moins = « Format poche ».
  const editionDeTaille = (x: string) => { const n = +x; return !n ? null : n <= 15 ? "Format poche" : n <= 20 ? null : n <= 24 ? "Grand format" : "Très grand format"; };
  // un ISBN par numéro : la notice la plus récente
  const garde = new Map<string, any>();
  for (const t of out as any[]) {
    t.edition = t._edNom ?? editionDeTaille(t.taille);
    const k = `${normT(t.titre)}|${t.editeur}|${t.edition}|${t.numero}|${t.variante ?? ""}`.toLowerCase();
    if (!garde.has(k) || (t._annee ?? "") > (garde.get(k)._annee ?? "")) garde.set(k, t);
  }
  return [...garde.values()].map(({ taille: _t, _annee: _a, _edNom: _e, ...t }) => t as Tome);
}

// Notice vidéo de la BnF (DVD, Blu-ray, VHS) par code EAN (champ 073). Titre = œuvre, sous-titres = édition, « vol. 3 » = numéro.
async function bnfVideo(ean: string): Promise<{ titre: string; edition: string | null; editeur: string; type: string; numero: number;
    titreTome: string; contenu: string | null; collector: boolean; annee: string } | null> {
  const url = new URL("https://catalogue.bnf.fr/api/SRU");
  url.searchParams.set("version", "1.2"); url.searchParams.set("operation", "searchRetrieve");
  url.searchParams.set("query", `bib.ean all "${ean}"`);
  url.searchParams.set("recordSchema", "unimarcxchange"); url.searchParams.set("maximumRecords", "3");
  let txt = "";
  try { const r = await fetch(url, { headers: { "User-Agent": "IsekazCollection/1.0" } }); if (!r.ok) return null; txt = await r.text(); }
  catch { return null; }
  for (const rec of txt.split("<mxc:record").slice(1)) {
    const f = (t: string) => champs(rec, t);
    if (!f("073").some((x) => (x.a ?? []).some((a) => a.replace(/\D/g, "") === ean))) continue;
    const t200 = f("200")[0] ?? {};
    const titre = propreT(t200.a?.[0] ?? "");
    if (!titre) continue;
    const parts = [...(t200.a ?? []).slice(1), ...(t200.e ?? []), ...(t200.h ?? []), ...(t200.i ?? [])].map(propreT).filter(Boolean);
    let numero = 1;
    const reste: string[] = [];
    for (const p of parts) {
      const m = p.match(/^(?:vol(?:ume)?\.?|box|coffret|partie|saison|disque|dvd|blu-?ray)\s*0*(\d{1,3})$/i) ?? p.match(/^0*(\d{1,3})$/);
      if (m && numero === 1) numero = +m[1]; else reste.push(p);
    }
    const desc = f("215").flatMap((x) => [...(x.a ?? []), ...(x.e ?? [])]).join(" ; ");
    const type = /\bvhs\b|vid[ée]ocassette/i.test(desc) ? "vhs" : /\bBD vid[ée]o|blu-?ray|\bBD\b/i.test(desc) ? "bluray" : "dvd";
    const texte = `${parts.join(" ")} ${desc}`;
    const collector = /collector|limit[ée]e|steelbook/i.test(texte);
    const edition = reste.filter((p) => !/^(images anim[ée]es|vid[ée]o)$/i.test(p)).join(" - ").slice(0, 120) || null;
    const editeur = editeurPropre((prem(f("214"), "c") || prem(f("210"), "c") || INCONNU).replace(/\s*\[.*?\]\s*/g, " ").trim());
    const annee = (`${prem(f("214"), "d")} ${prem(f("210"), "d")}`.match(/(19|20)\d{2}/) ?? [""])[0];
    return { titre, edition, editeur, type, numero, titreTome: [titre, ...parts].join(" - ").slice(0, 200), contenu: desc.slice(0, 200) || null, collector, annee };
  }
  return null;
}

// Range les tomes par série et les enregistre ; renvoie les id des séries touchées.
async function enregistrer(tomes: Tome[]): Promise<number[]> {
  // les tomes déjà connus (souvent venus de la BnF, sans image) récupèrent couverture, date exacte, prix et résumé
  const infos = tomes.filter((t) => t.couverture || t.date || t.prix || t.description)
    .map((t) => ({ isbn13: t.isbn13, couverture: t.couverture, date: t.date, prix: t.prix ?? null, devise: t.devise ?? null, description: t.description ?? null }));
  for (let i = 0; i < infos.length; i += 200) {
    const { error } = await db.rpc("completer_volumes", { lignes: infos.slice(i, i + 200) });
    if (error) console.log("completer", error.message);
  }
  const groupes = new Map<string, Tome[]>();
  for (const t of tomes) {
    const k = `${normT(t.titre)}|${normT(t.edition ?? "")}|${t.editeur.toLowerCase()}|${t.langue}`;
    groupes.set(k, [...(groupes.get(k) ?? []), t]);
  }
  const ids: number[] = [];
  for (const g of groupes.values()) {
    const s0 = g[0];
    // nom d'éditeur unifié comme en base (« Kana Éditions », « KANA » → « Kana ») : sinon une 2e fiche de la même série serait créée
    const { data: canon } = await db.rpc("editeur_canonique", { nom: s0.editeur });
    const s = { ...s0, editeur: typeof canon === "string" && canon ? canon : s0.editeur };
    // même série si le titre est identique à la ponctuation près (« Dr. Stone » = « Dr Stone »)
    const mot = (s.titre.match(/[\p{L}\p{N}]{2,}/u) ?? [s.titre])[0];
    const { data: cands } = await db.from("series").select("id, titre, edition").ilike("editeur", s.editeur).eq("langue", s.langue)
      .ilike("titre", `%${mot.replace(/[%_]/g, "")}%`).limit(500);
    const nt = normT(s.titre), ne = normT(s.edition ?? "");
    let id = cands?.find((c: any) => normT(c.titre) === nt && normT(c.edition ?? "") === ne)?.id
      // au pluriel près, chez le même éditeur (« enquête » / « enquêtes »)
      ?? cands?.find((c: any) => normT(c.edition ?? "") === ne && sansPluriel(c.titre) === sansPluriel(s.titre))?.id;
    if (!id) {
      // un de ces ISBN est déjà rangé dans une fiche : c'est la même série, même si Google l'écrit autrement (« … T17 »)
      const { data: connus } = await db.from("volumes").select("serie_id").in("isbn13", g.map((x) => x.isbn13)).limit(1);
      id = connus?.[0]?.serie_id;
    }
    let cree = false;
    if (!id) {
      const { data, error } = await db.from("series")
        .insert({ titre: s.titre, edition: s.edition, editeur: s.editeur, auteur: s.auteur, langue: s.langue, source: "recherche",
                  type: estLN(g) ? "light_novel" : "manga", public: g.map((x) => x.public).find(Boolean) ?? null })
        .select("id").single();
      if (error) { console.log("serie", error.message); continue; }
      id = data.id;
      cree = true;
    }
    ids.push(id);
    const { data: deja } = await db.from("volumes").select("numero, variante, variante_nom").eq("serie_id", id);
    const cle = (n: number, v?: string | null, vn?: string | null) => `${n}|${v ?? ""}|${(vn ?? "").toLowerCase()}`;
    const pris = new Set((deja ?? []).map((v: any) => cle(v.numero, v.variante, v.variante_nom)));
    const lignes = [];
    for (const t of g.sort((a, b) => a.numero - b.numero)) {
      const k = cle(t.numero, t.variante, t.variante_nom);
      if (pris.has(k)) continue;
      pris.add(k);
      lignes.push({ serie_id: id, numero: t.numero, isbn13: t.isbn13, date_parution: t.date, couverture_url: t.couverture,
        description: t.description ?? null, prix: t.prix ?? null, devise: t.devise ?? null,
        variante: t.variante ?? null, variante_nom: t.variante_nom ?? null });
    }
    // un par un : un ISBN déjà connu ailleurs ne bloque pas les autres
    let ajoutes = 0;
    for (const l of lignes) { const { error } = await db.from("volumes").insert(l); if (!error) ajoutes++; }
    // fiche toute neuve dont aucun tome n'a pu être ajouté (tous déjà ailleurs) : on ne laisse pas une fiche vide
    if (cree && !ajoutes) { await db.from("series").delete().eq("id", id); ids.pop(); }
  }
  return ids;
}

async function lireTome(isbn: string) {
  // ISBN principal, ou ISBN rattaché à un tome existant (même livre vendu sous un autre code)
  const { data } = await db.from("volumes").select("*, series(*)").or(`isbn13.eq.${isbn},isbn_alt.cs.{${isbn}}`).limit(1);
  return data?.[0] ?? null;
}

// Même tome, autre ISBN (ancien tirage, réimpression) : l'ISBN est rattaché au tome déjà connu au lieu d'en créer un autre
async function rattacher(isbn: string, t: Tome | null, ids: number[]) {
  if (!t || await lireTome(isbn)) return;
  for (const id of ids) {
    let q = db.from("volumes").select("id, isbn_alt").eq("serie_id", id).eq("numero", t.numero);
    q = t.variante ? q.eq("variante", t.variante) : q.is("variante", null);
    const { data } = await q.limit(1);
    const v = data?.[0];
    if (v) { await db.from("volumes").update({ isbn_alt: [...new Set([...(v.isbn_alt ?? []), isbn])] }).eq("id", v.id); return; }
  }
}

// Ajoute la série d'un ISBN (et ses autres tomes). Sans numéro de tome (one-shot, coffret…), il devient le n°1 de sa propre fiche.
// La BnF d'abord (gratuite, sans quota, connaît tous les livres français), puis Google et Open Library.
async function ajouterIsbn(isbn: string): Promise<number[]> {
  if (isbn.startsWith("9782") || isbn.startsWith("97910")) {
    const t = (await bnf("", `bib.isbn all "${isbn}"`)).find((x) => x.isbn13 === isbn);
    if (t) {
      const freres = (await bnf(t.titre)).filter((x) => normT(x.titre) === normT(t.titre) && normT(x.editeur) === normT(t.editeur)
        && normT(x.edition ?? "") === normT(t.edition ?? "") && x.isbn13 !== isbn);
      const ids = await enregistrer([t, ...freres]);
      await rattacher(isbn, t, ids);
      if (await lireTome(isbn)) return ids;
    }
  }
  let tomes = await google(`isbn:${isbn}`);
  if (!tomes.length) tomes = await openLibrary(isbn);
  if (!tomes.length) {
    const it = await googleBrut(isbn);
    const vi = it?.volumeInfo;
    if (!vi?.title) return [];
    const titre = clean(`${vi.title}${vi.subtitle ? " - " + vi.subtitle : ""}`).slice(0, 200);
    return enregistrer([{ titre, edition: null, editeur: editeurPropre(vi.publisher ?? INCONNU), auteur: vi.authors?.[0] ?? null,
      langue: (vi.language || langueIsbn(isbn)).slice(0, 2), numero: 1, isbn13: isbn,
      date: /^\d{4}-\d{2}-\d{2}$/.test(vi.publishedDate ?? "") ? vi.publishedDate : null,
      couverture: vi.imageLinks?.thumbnail?.replace("http://", "https://") ?? null,
      description: sansHtml(vi.description), ...infosVente(it) }]);
  }
  const t = tomes.find((x) => x.isbn13 === isbn) ?? tomes[0];
  // on profite de la recherche pour récupérer les autres tomes de la série
  const cible = t.editeur === INCONNU ? `intitle:"${t.titre}"` : `intitle:"${t.titre}" inpublisher:"${t.editeur}"`;
  const autres = (await Promise.all([0, 40].map((s) => google(cible, s)))).flat();
  const liste = resoudreEditeurs(sansDoublons([t, ...autres])).filter((a) => a.titre.toLowerCase() === t.titre.toLowerCase());
  // le tome scanné est toujours gardé, même si son éditeur reste inconnu
  const scanne = liste.find((a) => a.isbn13 === isbn) ?? t;
  const ids = await enregistrer([scanne, ...liste.filter((a) => a.isbn13 !== isbn && a.editeur === scanne.editeur)]);
  await rattacher(isbn, scanne, ids);
  return ids;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let body: any = {};
  try { body = await req.json(); } catch { /* corps vide */ }

  // Fiche produit : le tome + sa série, complétés (description, prix, date) au premier affichage
  const fiche = String(body.fiche ?? "").replace(/[^0-9]/g, "");
  if (fiche) {
    if (!/^97[89]\d{10}$/.test(fiche)) return json({ error: "ISBN-13 invalide" }, 400);
    let v = await lireTome(fiche);
    if (!v) { await ajouterIsbn(fiche); v = await lireTome(fiche); }
    if (!v) {
      // le numéro existe déjà avec un autre ISBN (réimpression, tirage spécial…) : rangé à part pour ne pas le perdre
      const t = (await google(`isbn:${fiche}`)).find((x) => x.isbn13 === fiche);
      if (t) await enregistrer([{ ...t, variante: t.variante ?? "autre", variante_nom: t.variante_nom ?? "Autre tirage (à vérifier)" }]);
      v = await lireTome(fiche);
    }
    if (!v) return json({ volume: null, source: "introuvable" });
    if (!v.fiche_maj) {
      const it = await googleBrut(fiche);
      const vi = it?.volumeInfo ?? {};
      const maj: Record<string, unknown> = { fiche_maj: new Date().toISOString() };
      if (!v.description && vi.description) maj.description = sansHtml(vi.description);
      const vente = infosVente(it);
      if (v.prix == null && vente.prix != null) { maj.prix = vente.prix; maj.devise = vente.devise; }
      if (!v.date_parution && /^\d{4}-\d{2}-\d{2}$/.test(vi.publishedDate ?? "")) maj.date_parution = vi.publishedDate;
      if (!v.couverture_url && vi.imageLinks?.thumbnail) maj.couverture_url = vi.imageLinks.thumbnail.replace("http://", "https://");
      if (!v.titre && vi.title) maj.titre = clean(`${vi.title}${vi.subtitle ? " - " + vi.subtitle : ""}`).slice(0, 200);
      await db.from("volumes").update(maj).eq("id", v.id);
      v = await lireTome(fiche);
    }
    return json({ volume: v, source: "base" });
  }

  // Compléter une série : couvertures, dates exactes, prix, résumés (et tomes manquants) en 1 ou 2 appels Google seulement
  const completer = Number(body.completer ?? 0);
  if (completer) {
    quota = false;
    const { data: se } = await db.from("series").select("id, titre, edition, editeur, langue").eq("id", completer).maybeSingle();
    if (!se) return json({ error: "série inconnue" }, 404);
    const { count: total } = await db.from("volumes").select("id", { count: "exact", head: true }).eq("serie_id", se.id);
    const memeEd = (t: Tome) => normT(t.edition ?? "") === normT(se.edition ?? "");
    // 1. BnF (gratuit, sans quota) : les tomes manquants de cette série, s'ils sont au dépôt légal
    let ajoutsBnf = 0;
    if (body.sources !== "google" && se.langue === "fr") {
      const procheEd = (a: string) => { const x = normT(a), y = normT(se.editeur ?? ""); return !!x && !!y && (x.includes(y) || y.includes(x)); };
      const bnfT = (await bnf(se.titre)).filter((t) => normT(t.titre) === normT(se.titre) && memeEd(t) && procheEd(t.editeur))
        .map((t) => ({ ...t, editeur: se.editeur }));
      const { data: avant } = await db.from("volumes").select("numero").eq("serie_id", se.id).is("variante", null);
      const pris = new Set((avant ?? []).map((v: any) => v.numero));
      const nouveaux = bnfT.filter((t) => !t.variante && !pris.has(t.numero));
      if (nouveaux.length) { await enregistrer(nouveaux); ajoutsBnf = nouveaux.length; }
      await db.from("series").update({ trous_maj: new Date().toISOString() }).eq("id", se.id);
    }
    if (body.sources === "bnf") return json({ serie: se.id, ajoutsBnf });
    const cible = `intitle:"${se.titre.replace(/"/g, "")}"${se.editeur && se.editeur !== INCONNU ? ` inpublisher:"${se.editeur.replace(/"/g, "")}"` : ""}`;
    const pages = [0, ...((total ?? 0) > 15 || se.edition ? [40] : []), ...((total ?? 0) > 60 ? [80] : [])];
    let tomes = (await Promise.all(pages.map((st) => google(cible, st)))).flat();
    if (!tomes.length && se.editeur) tomes = await google(`intitle:"${se.titre.replace(/"/g, "")}"`, 0); // éditeur mal écrit chez Google
    tomes = sansDoublons(tomes);
    // les tomes déjà connus sont complétés quel que soit leur titre chez Google ; on n'ajoute que ceux de la même série
    const infos = tomes.filter((t) => t.couverture || t.date || t.prix || t.description)
      .map((t) => ({ isbn13: t.isbn13, couverture: t.couverture, date: t.date, prix: t.prix ?? null, devise: t.devise ?? null, description: t.description ?? null }));
    let completes = 0;
    for (let i = 0; i < infos.length; i += 200) {
      const { data } = await db.rpc("completer_volumes", { lignes: infos.slice(i, i + 200) });
      completes += data ?? 0;
    }
    const memes = resoudreEditeurs(tomes).filter((t) => normT(t.titre) === normT(se.titre) && memeEd(t)
      && t.editeur.toLowerCase() === (se.editeur ?? "").toLowerCase() && t.langue === se.langue);
    if (memes.length) await enregistrer(memes);
    // Même tome, autre ISBN (réimpression, « Édition originale »…) : on reprend sa couverture, par numéro de tome.
    const parNumero = (liste: Tome[]) => {
      const m = new Map<number, Tome>();
      for (const t of liste) if (t.couverture && !t.variante && normT(t.titre) === normT(se.titre) && t.langue === se.langue)
        if (!m.has(t.numero) || memeEd(t)) m.set(t.numero, t);
      return m;
    };
    const { data: sans } = await db.from("volumes").select("id, numero").eq("serie_id", se.id).is("couverture_url", null).is("variante", null);
    let couvs = parNumero(tomes);
    if ((sans ?? []).filter((v: any) => !couvs.has(v.numero)).length > (sans ?? []).length / 2 && cible.includes("inpublisher")) {
      tomes = sansDoublons([...tomes, ...await google(`intitle:"${se.titre.replace(/"/g, "")}"`, 0)]); // l'éditeur s'écrit autrement chez Google
      couvs = parNumero(tomes);
    }
    for (const v of sans ?? []) {
      const t = couvs.get(v.numero);
      if (t) { await db.from("volumes").update({ couverture_url: t.couverture }).eq("id", v.id).is("couverture_url", null); completes++; }
    }
    if (quota) return json({ serie: se.id, quota: true }, 429); // on réessaiera demain, sans marquer la série comme faite
    await db.from("series").update({ couv_maj: new Date().toISOString() }).eq("id", se.id);
    return json({ serie: se.id, trouves: tomes.length, completes, ajoutsBnf, appels: pages.length });
  }

  // DVD / Blu-ray / VHS scanné (code EAN, pas un ISBN) : fiche créée depuis le dépôt légal de la BnF
  const video = String(body.video ?? "").replace(/[^0-9]/g, "");
  if (video) {
    if (!/^\d{12,13}$/.test(video) || /^97[89]/.test(video)) return json({ error: "EAN invalide" }, 400);
    const { data: deja } = await db.from("volumes").select("serie_id").or(`isbn13.eq.${video},isbn_alt.cs.{${video}}`).limit(1);
    if (deja?.length) return json({ series: [deja[0].serie_id], source: "base" });
    const v = await bnfVideo(video);
    if (!v) return json({ series: [], source: "introuvable" });
    const { data: canon } = await db.rpc("editeur_canonique", { nom: v.editeur });
    const editeur = typeof canon === "string" && canon ? canon : v.editeur;
    let { data: se } = await db.from("series").select("id").eq("titre", v.titre).eq("type", v.type).ilike("editeur", editeur)
      .filter("edition", v.edition ? "eq" : "is", v.edition ?? null).maybeSingle();
    if (!se) {
      const r = await db.from("series").insert({ titre: v.titre, edition: v.edition, editeur, langue: "fr", type: v.type, source: "bnf" }).select("id").single();
      if (r.error) { // même titre + édition + éditeur déjà présent (autre type) : on s'y range
        const { data: autre } = await db.from("series").select("id").eq("titre", v.titre).eq("editeur", editeur)
          .filter("edition", v.edition ? "eq" : "is", v.edition ?? null).maybeSingle();
        if (!autre) return json({ error: r.error.message }, 500);
        se = autre;
      } else se = r.data;
    }
    // (la mention collector / limitée reste dans le nom de l'édition, pas en variante : sinon un faux trou au n°1)
    await db.from("volumes").insert({ serie_id: se!.id, numero: v.numero, isbn13: video, titre: v.titreTome, contenu: v.contenu });
    return json({ series: [se!.id], source: "bnf" });
  }

  // Un tome manquant d'une série : ISBN possibles (BnF + Google), que le membre choisit lui-même. Rien n'est enregistré ici.
  const tomeQ = body.tome;
  if (tomeQ && Number(tomeQ.serie) && Number(tomeQ.numero)) {
    const n = Number(tomeQ.numero);
    const { data: se } = await db.from("series").select("id, titre, edition, editeur, langue").eq("id", Number(tomeQ.serie)).maybeSingle();
    if (!se) return json({ error: "série inconnue" }, 404);
    const titre = se.titre.replace(/"/g, "");
    const lots = await Promise.all([
      se.langue === "fr" ? bnf(se.titre).catch(() => []) : Promise.resolve([] as Tome[]),
      google(`intitle:"${titre}" ${n}`, 0).catch(() => []),
      se.editeur && se.editeur !== INCONNU ? google(`intitle:"${titre}" inpublisher:"${se.editeur.replace(/"/g, "")}"`, 0).catch(() => []) : Promise.resolve([] as Tome[]),
    ]);
    const proche = (a: string, b: string) => { const x = normT(a), y = normT(b); return !!x && !!y && (x === y || x.includes(y) || y.includes(x)); };
    const vus = new Set<string>();
    const cands = lots.flat().filter((t) => t.numero === n && t.isbn13 && proche(t.titre, se.titre) && !vus.has(t.isbn13) && vus.add(t.isbn13));
    const isbns = cands.map((t) => t.isbn13);
    const { data: connus } = isbns.length ? await db.from("volumes").select("isbn13, isbn_alt, serie_id, numero").or(`isbn13.in.(${isbns.join(",")}),isbn_alt.ov.{${isbns.join(",")}}`) : { data: [] };
    const ou = (i: string) => (connus ?? []).find((v: any) => v.isbn13 === i || (v.isbn_alt ?? []).includes(i));
    const score = (t: Tome) => (normT(t.edition ?? "") === normT(se.edition ?? "") ? 2 : 0) + (proche(t.editeur ?? "", se.editeur ?? "") ? 1 : 0);
    cands.sort((a, b) => score(b) - score(a));
    return json({ candidats: cands.slice(0, 12).map((t) => ({ isbn13: t.isbn13, titre: t.titre, edition: t.edition, editeur: t.editeur,
      date: t.date, couverture: t.couverture, memeEdition: score(t) === 3, deja: ou(t.isbn13) ? { serie: ou(t.isbn13).serie_id, numero: ou(t.isbn13).numero } : null })), quota });
  }

  const isbn = String(body.isbn ?? "").replace(/[^0-9Xx]/g, "");
  if (isbn) {
    if (!/^97[89]\d{10}$/.test(isbn)) return json({ error: "ISBN-13 invalide" }, 400);
    const v = await lireTome(isbn);
    if (v) return json({ series: [v.serie_id], source: "base" });
    const ids = await ajouterIsbn(isbn);
    return json({ series: ids, source: ids.length ? "ajout" : "introuvable" });
  }

  const q = clean(String(body.q ?? ""));
  if (q.length < 3 || q.length > 80) return json({ error: "Recherche trop courte ou trop longue" }, 400);
  const mots = q.toLowerCase().split(/\s+/);
  const garde = (t: Tome) => mots.every((m) => `${t.titre} ${t.edition ?? ""}`.toLowerCase().includes(m));
  const [pages, depuisBnf] = await Promise.all([Promise.all([google(`intitle:${q}`, 0), google(`intitle:${q}`, 40)]), bnf(q)]);
  let tomes = resoudreEditeurs(sansDoublons(pages.flat())).filter(garde);
  // 2e passage ciblé « titre + éditeur » pour compléter les tomes manquants (les 4 séries les plus fournies)
  const compte = new Map<string, { t: Tome; n: number }>();
  for (const t of tomes) {
    const k = `${t.titre}|${t.editeur}`.toLowerCase();
    compte.set(k, { t, n: (compte.get(k)?.n ?? 0) + 1 });
  }
  const cibles = [...compte.values()].sort((a, b) => b.n - a.n).slice(0, 4).map((c) => c.t);
  const complements = await Promise.all(cibles.flatMap((c) =>
    [0, 40].map((s) => google(`intitle:"${c.titre}" inpublisher:"${c.editeur}"`, s))));
  tomes = resoudreEditeurs(sansDoublons([...tomes, ...complements.flat()])).filter(garde);
  // la BnF complète les tomes français que Google n'a pas renvoyés (et ajoute les one-shots)
  tomes = sansDoublons([...tomes, ...depuisBnf.filter(garde)]);
  const ids = await enregistrer(tomes);
  return json({ series: [...new Set(ids)], source: tomes.length ? "ajout" : "introuvable" });
});
