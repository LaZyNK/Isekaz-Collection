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

// l'image existe-t-elle vraiment (et n'est pas une vignette « pas de couverture » de 1 pixel) ?
async function existe(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { headers: { "User-Agent": "IsekazCollection/1.0" } });
    if (!r.ok) return false;
    const b = await r.arrayBuffer();
    return b.byteLength > 2500;
  } catch { return false; }
}
function isbn10(isbn13: string): string | null {
  if (!/^978\d{10}$/.test(isbn13)) return null;
  const c = isbn13.slice(3, 12);
  const s = [...c].reduce((a, x, i) => a + +x * (10 - i), 0);
  const k = (11 - (s % 11)) % 11;
  return c + (k === 10 ? "X" : String(k));
}
const grande = (u: string) => u.replace("http://", "https://").replace(/&edge=curl/g, "").replace(/zoom=\d/, "zoom=0");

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
  const cand: { url: string; source: string }[] = [];
  const ajoute = (url: string, source: string) => { if (url && !cand.some((c) => c.url === url)) cand.push({ url, source }); };

  if (/^97[89]\d{10}$/.test(isbn)) {
    const i10 = isbn10(isbn);
    const essais: [string, string][] = [[`https://covers.openlibrary.org/b/isbn/${isbn}-L.jpg?default=false`, "Open Library"]];
    if (i10) essais.push([`https://images-na.ssl-images-amazon.com/images/P/${i10}.08.LZZZZZZZ.jpg`, "Amazon"],
      [`https://images-na.ssl-images-amazon.com/images/P/${i10}.01.LZZZZZZZ.jpg`, "Amazon"]);
    const ok = await Promise.all(essais.map(([url]) => existe(url)));
    essais.forEach(([url, src], k) => ok[k] && ajoute(url, src));
    (await google(`isbn:${isbn}`)).forEach((x) => ajoute(x, "Google Livres"));
  }
  if (serie) {
    const q = `intitle:"${serie.replace(/"/g, "")}"${numero ? ` ${numero}` : ""}`;
    (await google(q)).slice(0, 10).forEach((x) => ajoute(x, "Google Livres"));
  }
  return json({ images: cand.slice(0, 16) });
});
