// Isekaz Collection — images de couverture trouvées en ligne, pour « Ajouter une image » sur un tome.
// POST { isbn, serie, numero }  → { images: [{ url, source }] }  (Open Library, Amazon, Google Books)
// GET  ?url=…                   → l'image elle-même, avec CORS, pour pouvoir la recadrer / détourer dans le navigateur
//                                  (seulement depuis ces sites de couvertures, 8 Mo au plus).
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const GOOGLE_KEY = Deno.env.get("GOOGLE_BOOKS_KEY") ?? "";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { ...cors, "Content-Type": "application/json" } });
const HOTES = ["covers.openlibrary.org", "archive.org", "images-na.ssl-images-amazon.com", "m.media-amazon.com",
  "images-eu.ssl-images-amazon.com", "books.google.com", "books.googleusercontent.com"];
const autorise = (u: URL) => u.protocol === "https:" && HOTES.some((h) => u.hostname === h || u.hostname.endsWith("." + h));

// l'image existe-t-elle vraiment ? Renvoie une empreinte (taille + octets du milieu) pour écarter les doublons,
// ou null pour une vignette vide, un pixel transparent ou l'image « image not available » de Google.
async function empreinte(url: string): Promise<string | null> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": "IsekazCollection/1.0" } });
    if (!r.ok || !(r.headers.get("content-type") ?? "").startsWith("image/")) return null;
    const b = new Uint8Array(await r.arrayBuffer());
    if (b.byteLength < 2500) return null;
    const png = b[0] === 0x89 && b[1] === 0x50;
    if (png && b.byteLength < 12000 && url.includes("books.google")) return null; // vignette « image not available »
    const m = b.byteLength >> 1;
    return `${b.byteLength}:${[...b.slice(m, m + 16)].join(",")}`;
  } catch { return null; }
}
function isbn10(isbn13: string): string | null {
  if (!/^978\d{10}$/.test(isbn13)) return null;
  const c = isbn13.slice(3, 12);
  const s = [...c].reduce((a, x, i) => a + +x * (10 - i), 0);
  const k = (11 - (s % 11)) % 11;
  return c + (k === 10 ? "X" : String(k));
}
const grande = (u: string) => u.replace("http://", "https://").replace(/&edge=curl/g, "");

async function google(q: string): Promise<string[]> {
  const url = new URL("https://www.googleapis.com/books/v1/volumes");
  url.searchParams.set("q", q); url.searchParams.set("maxResults", "12"); url.searchParams.set("printType", "books");
  if (GOOGLE_KEY) url.searchParams.set("key", GOOGLE_KEY);
  try {
    const r = await fetch(url);
    if (!r.ok) return [];
    return ((await r.json()).items ?? []).map((it: any) => it.volumeInfo?.imageLinks?.thumbnail).filter(Boolean).map(grande);
  } catch { return []; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const u = new URL(req.url);

  // ---- proxy d'image (pour le canvas du site) ----
  const cible = u.searchParams.get("url");
  if (req.method === "GET" && cible) {
    let iu: URL;
    try { iu = new URL(cible); } catch { return json({ error: "adresse invalide" }, 400); }
    if (!autorise(iu)) return json({ error: "site non autorisé" }, 403);
    const r = await fetch(iu, { headers: { "User-Agent": "IsekazCollection/1.0" } });
    if (!r.ok) return json({ error: "image introuvable" }, 404);
    const type = r.headers.get("content-type") ?? "image/jpeg";
    if (!type.startsWith("image/")) return json({ error: "pas une image" }, 415);
    const b = await r.arrayBuffer();
    if (b.byteLength > 8_000_000) return json({ error: "image trop lourde" }, 413);
    return new Response(b, { headers: { ...cors, "Content-Type": type, "Cache-Control": "public, max-age=86400" } });
  }

  // ---- recherche ----
  let body: any = {};
  try { body = await req.json(); } catch { /* vide */ }
  const isbn = String(body.isbn ?? "").replace(/[^0-9]/g, "");
  const serie = String(body.serie ?? "").trim().slice(0, 120);
  const numero = Number(body.numero) || null;
  const essais: [string, string][] = [];
  if (/^97[89]\d{10}$/.test(isbn)) {
    const i10 = isbn10(isbn);
    essais.push([`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`, "Open Library"]);
    if (i10) essais.push([`https://images-na.ssl-images-amazon.com/images/P/${i10}.01.LZZZZZZZ.jpg`, "Amazon"],
      [`https://images-na.ssl-images-amazon.com/images/P/${i10}.08.LZZZZZZZ.jpg`, "Amazon"]);
    (await google(`isbn:${isbn}`)).forEach((x) => essais.push([x, "Google Livres"]));
  }
  if (serie) {
    const q = `intitle:"${serie.replace(/"/g, "")}"${numero ? ` ${numero}` : ""}`;
    (await google(q)).slice(0, 10).forEach((x) => essais.push([x, "Google Livres"]));
  }
  // chaque image est vérifiée : vides, « image not available » et doublons (même fichier à deux adresses) écartés
  const uniques = essais.filter(([u], i) => essais.findIndex(([v]) => v === u) === i).slice(0, 24);
  const emps = await Promise.all(uniques.map(([u]) => empreinte(u)));
  const vus = new Set<string>(), images: { url: string; source: string }[] = [];
  uniques.forEach(([url, source], i) => { const e = emps[i]; if (e && !vus.has(e)) { vus.add(e); images.push({ url, source }); } });
  return json({ images: images.slice(0, 16) });
});
