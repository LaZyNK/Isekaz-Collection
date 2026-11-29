#!/usr/bin/env python3
"""
Isekaz Collection — import du catalogue complet de la BnF (Bibliographie nationale française, livres depuis 1970).

Au lieu d'interroger la BnF éditeur par éditeur (SRU), on télécharge ses fichiers complets (UNIMARC, ~4 Go, Licence Ouverte)
et on y repère TOUS les mangas publiés en France, y compris chez des éditeurs qu'on ne connaît pas encore :
  • éditeur ou label manga connu (Pika, Kana, Doki-Doki…) ;
  • ou œuvre traduite du japonais / coréen / chinois et classée bande dessinée ;
  • ou mots « manga, shōnen, seinen… » dans la collection ou le sujet.
Les tomes manquants sont ajoutés, et les autres ISBN d'un même tome (anciens tirages, réimpressions)
sont rattachés au tome (volumes.isbn_alt) : un scan ou un import avec un vieux code-barres le retrouve.

Source : BnF, Bibliographie nationale française — données sous Licence Ouverte (Etalab).

  python scripts/bnf_complet.py --fichiers dossier/ --dry-run      # analyse des fichiers déjà téléchargés
  python scripts/bnf_complet.py --telecharger dossier/              # télécharge puis importe
"""
import argparse
import glob
import os
import re
import sys
from collections import defaultdict

import requests
from pymarc import MARCReader

sys.path.insert(0, os.path.dirname(__file__))
import prefill_bnf as P  # noqa: E402  (même analyse des notices que le pré-remplissage)

LIEN_COMPLET = "https://transfert.bnf.fr/link/c06ebbc0-5dd9-44e8-966b-56c91dcf59c5"   # BNF-Livres_AAAA (depuis 1970)
LIEN_MENSUEL = "https://transfert.bnf.fr/link/3cb2cc24-4e35-48ef-9c8f-92c88a4ca6fa"   # nouveautés du mois

ASIE = {"jpn", "kor", "chi", "zho"}
BD = re.compile(r"bandes? dessin|roman graphique|\bcomics?\b|webtoon|manga|manhwa|manhua", re.I)


def sf_marc(rec, tag):
    """Champs d'une notice pymarc, au format attendu par prefill_bnf.analyse()."""
    out = []
    for f in rec.get_fields(tag):
        d = defaultdict(list)
        for s in getattr(f, "subfields", []) or []:
            code, val = (s.code, s.value) if hasattr(s, "code") else s
            d[code].append((val or "").strip())
        out.append(d)
    return out


P.sf = sf_marc  # analyse() lit les champs avec sf()


# ---------- Téléchargement (site GoAnywhere de la BnF : il faut cliquer dans les dossiers) ----------
def telecharger(dossier):
    from playwright.sync_api import sync_playwright
    os.makedirs(dossier, exist_ok=True)
    with sync_playwright() as pw:
        nav = pw.chromium.launch()
        page = nav.new_page(accept_downloads=True)

        def ouvrir(nom):
            page.get_by_role("link", name=nom, exact=True).click()
            page.wait_for_timeout(2500)

        def liens():
            return [t.strip() for t in page.locator("#fileTable a.ui-commandlink").all_inner_texts()]

        def recuperer(motif, garder):
            noms = [n for n in liens() if re.search(motif, n) and garder(n)]
            print(f"   {len(noms)} fichier(s)")
            for n in noms:
                cible = os.path.join(dossier, n)
                if os.path.exists(cible):
                    continue
                with page.expect_download(timeout=30 * 60 * 1000) as dl:
                    page.get_by_role("link", name=n, exact=True).click()
                dl.value.save_as(cible)
                print(f"   ⬇️  {n} ({os.path.getsize(cible) // 1_000_000} Mo)")

        # 1. le fichier complet le plus récent (BNF-Livres_AAAA → UNIMARC UTF-8)
        page.goto(LIEN_COMPLET, wait_until="networkidle")
        annees = sorted(n for n in liens() if re.fullmatch(r"BNF-Livres_\d{4}", n))
        if not annees:
            sys.exit("❌ dossiers BNF-Livres_AAAA introuvables (le site de la BnF a changé ?)")
        print(f"📦 {annees[-1]} (complet)")
        ouvrir(annees[-1])
        ouvrir(next(n for n in liens() if n.endswith("Unimarc_UTF8")))
        recuperer(r"Unimarc_2709\.UTF8$", lambda n: True)

        # 2. les fichiers mensuels (nouveautés depuis le fichier complet)
        page.goto(LIEN_MENSUEL, wait_until="networkidle")
        print("📦 mensuels")
        ouvrir("BNF_Livres_mensuel_Unimarc_UTF8")
        dossiers = [n for n in liens() if not re.search(r"\.\w+$", n)]
        if dossiers:  # rangés par année : on prend les deux dernières
            for d in sorted(dossiers)[-2:]:
                ouvrir(d)
                recuperer(r".", lambda n: re.search(r"\.(UTF8|mrc|iso|2709)", n, re.I))
                page.go_back(); page.wait_for_timeout(2000)
        else:
            recuperer(r".", lambda n: True)
        nav.close()


# ---------- Repérage des mangas ----------
EDITEURS_RE = [(nom, re.compile(r"(?<![a-z])" + re.escape(P.norm(cherche)) + r"(?![a-z])"), que_manga)
               for nom, (cherche, que_manga) in P.EDITEURS.items()]


GRAPHIES = {}


def editeur_de(rec, genre):
    pub = " ; ".join(v for tag in ("214", "210") for x in sf_marc(rec, tag) for v in x.get("c", []))
    np = P.norm(pub)
    for nom, (cherche, motif) in P.COLLECTIONS.items():  # labels manga publiés sous le nom d'un autre éditeur
        if re.search(motif, genre, re.I):
            return nom, True, pub
    for nom, rx, que_manga in EDITEURS_RE:
        if rx.search(np):
            return nom, que_manga, pub
    nom = re.sub(r"(?i)(^|\s)(mangas?|[ée]d\.|[ée]d(itions?)?|sas|sarl)(?=\s|,|$)", " ", pub.split(";")[0])
    nom = P.propre(re.sub(r"\s+", " ", nom)) or "Inconnu"
    return GRAPHIES.setdefault(P.cle(nom), nom), False, pub  # « Média système » = « Media système »


def lire(fichiers, stats):
    """Renvoie {isbn: tome} pour toutes les notices de manga, et {isbn: tous les ISBN de la notice}."""
    tomes = {}
    for chemin in fichiers:
        n0 = len(tomes)
        with open(chemin, "rb") as fh:
            for rec in MARCReader(fh, to_unicode=True, force_utf8=True, utf8_handling="replace", permissive=True):
                if rec is None:
                    stats["illisibles"] += 1
                    continue
                stats["notices"] += 1
                try:
                    t = P.analyse(rec)
                except Exception:  # notice abîmée : on passe
                    stats["illisibles"] += 1
                    continue
                if not t:
                    continue
                if t["langue"] and t["langue"] != "fre":
                    continue
                orig = {v for x in sf_marc(rec, "101") for v in x.get("c", [])}
                editeur, que_manga, pub = editeur_de(rec, t["genre"])
                manga = que_manga or P.MANGA_MOTS.search(t["genre"]) or (orig & ASIE and BD.search(t["genre"] + " " + pub))
                if not manga:
                    continue
                t["editeur"] = editeur
                t["autres_isbn"] = sorted({i for x in sf_marc(rec, "010") for i in map(P.isbn13, x.get("a", [])) if i} - {t["isbn13"]})
                vieux = tomes.get(t["isbn13"])
                if not vieux or (t["annee"] or "") > (vieux["annee"] or ""):
                    tomes[t["isbn13"]] = t
        print(f"   {os.path.basename(chemin)} : +{len(tomes) - n0} tomes manga (total {len(tomes)})", flush=True)
    return tomes


class Base(P.Base):
    canon_cache = {}

    def canonique(self, nom):
        if nom not in self.canon_cache:
            r = requests.post(f"{self.u}/rpc/editeur_canonique", headers=self.h, json={"nom": nom}, timeout=30)
            self.canon_cache[nom] = (r.json() if r.ok and isinstance(r.json(), str) and r.json() else nom)
        return self.canon_cache[nom]

    def volumes(self, sid):
        r = requests.get(f"{self.u}/volumes", headers=self.h, timeout=60,
                         params={"serie_id": f"eq.{sid}", "select": "id,numero,variante,variante_nom,isbn13,isbn_alt"})
        return r.json() if r.ok else []

    def isbn_alt(self, lignes):
        n = 0
        for i in range(0, len(lignes), 300):
            r = requests.post(f"{self.u}/rpc/ajouter_isbn_alt", headers=self.h, json={"lignes": lignes[i:i + 300]}, timeout=120)
            if r.ok:
                n += r.json() or 0
            else:
                print(f"      ❌ isbn_alt : {r.text[:200]}")
        return n


def titre_tome_propre(x):
    """Titre de tome, sauf s'il répète le nom de la série (« Red eyes sword 2 : Red eyes sword »)."""
    t, s_ = P.cle(x.get("titre_tome") or ""), P.cle(x["serie"])
    return "" if not t or t in s_ or s_ in t else t


# sous-titres répétés qui sont le nom complet de la série, pas un spin-off
PAS_SPINOFF = {P.cle(x) for x in ("Great teacher Onizuka", "Naruto next generations", "Shonan junaï gumi")}


def scinder(liste):
    """Un même titre BnF qui mélange plusieurs séries : un sous-titre répété sur au moins 3 numéros, qui croise un autre
    sous-titre répété au même numéro, est un spin-off (le plus fréquent reste la série principale). {nom: notices}"""
    nums = defaultdict(set)
    for x in liste:
        t = titre_tome_propre(x)
        if t:
            nums[t].add(x["numero"])
    rep = {t for t, ns in nums.items() if len(ns) >= 3 and t not in PAS_SPINOFF}
    if len(rep) < 1:
        return {None: liste}
    compte = defaultdict(int)
    for x in liste:
        t = titre_tome_propre(x)
        compte[t if t in rep else ""] += 1
    principal = max(compte, key=compte.get)
    conflit = any(len(nums[a_] & nums[b_]) for a_ in rep for b_ in rep | ({""} if principal == "" else set()) if a_ != b_ and b_ in nums) \
        or (principal == "" and any(len(nums[t] & {x["numero"] for x in liste if not titre_tome_propre(x)}) for t in rep))
    if not conflit:
        return {None: liste}
    noms, out = {}, defaultdict(list)
    for x in liste:
        t = titre_tome_propre(x)
        if t in rep and t != principal:
            noms.setdefault(t, P.propre(x["titre_tome"]))
            out[noms[t]].append(x)
        else:
            out[None].append(x)
    return dict(out)


def compatibles(a, b):
    """Deux notices décrivent-elles le même livre ? Même édition (arc, Full color…) et pas deux titres de tome différents."""
    if P.cle(P.edition_de(a) or "") != P.cle(P.edition_de(b) or ""):
        return False
    series = {P.cle(a["serie"]), P.cle(b["serie"])}

    def tome(x):  # « Red eyes sword 2 : Red eyes sword » : le sous-titre qui répète la série n'est pas un titre de tome
        t = P.cle(x.get("titre_tome") or "")
        return "" if not t or any(t in s_ or s_ in t for s_ in series) else t
    ta, tb = tome(a), tome(b)
    return not ta or not tb or ta == tb


def verifier_alt(base, tomes, dry_run):
    """Retire les ISBN rattachés à tort à un tome (ex. Freezer 1 et L'enfance de Goku 1, même numéro mais pas le même livre).
    Le livre retiré est ensuite ajouté normalement, dans sa bonne édition, par la suite de l'import."""
    vols, start = [], 0
    while True:
        r = requests.get(f"{base.u}/volumes", headers={**base.h, "Range": f"{start}-{start + 999}"}, timeout=60,
                         params={"select": "id,isbn13,isbn_alt", "isbn_alt": "neq.{}", "order": "id"})
        r.raise_for_status()
        vols += r.json()
        if len(r.json()) < 1000:
            break
        start += 1000
    retires = 0
    for v in vols:
        principal = tomes.get(v["isbn13"])
        if not principal:
            continue
        garder = [i for i in v["isbn_alt"] if not tomes.get(i) or compatibles(principal, tomes[i])]
        if len(garder) == len(v["isbn_alt"]):
            continue
        retires += len(v["isbn_alt"]) - len(garder)
        for i in set(v["isbn_alt"]) - set(garder):
            base.alts.discard(i)
            if dry_run:
                print(f"      à retirer : {i} ({tomes[i]['serie']} {P.edition_de(tomes[i]) or ''} {tomes[i]['numero']} {tomes[i]['titre_tome'] or ''})"
                      f" du tome {v['isbn13']} ({principal['serie']} {P.edition_de(principal) or ''} {principal['numero']} {principal['titre_tome'] or ''})")
        if not dry_run:
            requests.patch(f"{base.u}/volumes", headers=base.h, params={"id": f"eq.{v['id']}"}, json={"isbn_alt": garder}, timeout=60)
    print(f"   🔎 {len(vols)} tomes avec d'autres ISBN vérifiés : {retires} ISBN rattachés à tort {'(à blanc)' if dry_run else 'retirés'}")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--telecharger", help="dossier où télécharger les fichiers de la BnF, puis les importer")
    p.add_argument("--fichiers", help="dossier de fichiers UNIMARC déjà téléchargés")
    p.add_argument("--dry-run", action="store_true")
    a = p.parse_args()
    dossier = a.telecharger or a.fichiers
    if not dossier:
        sys.exit("❌ --telecharger DOSSIER ou --fichiers DOSSIER")
    if a.telecharger:
        telecharger(dossier)
    fichiers = sorted(f for f in glob.glob(os.path.join(dossier, "*")) if os.path.isfile(f))
    print(f"\n📚 {len(fichiers)} fichier(s) à lire")
    stats = defaultdict(int)
    tomes = lire(fichiers, stats)

    base = None
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
    if not a.dry_run and (not url or not key):
        sys.exit("❌ SUPABASE_URL et SUPABASE_SERVICE_KEY manquantes (ou --dry-run)")
    if url and key:  # même à blanc : on lit la base (sans rien écrire) pour compter ce qui manque
        base = Base(url, key)
        base.charger()
        nouveaux = [t for t in tomes.values() if t["isbn13"] not in base.isbns]
        print(f"   {len(nouveaux)} de ces ISBN ne sont pas encore dans la base")
        verifier_alt(base, tomes, a.dry_run)

    # séries = titre + éditeur + classe de format, comme le pré-remplissage
    bruts = defaultdict(list)
    for t in tomes.values():
        ed = base.canonique(t["editeur"]) if base else t["editeur"]
        bruts[(P.cle(t["serie"]), ed, P.edition_de(t))].append(t)
    # spin-offs rangés par la BnF sous le titre de la série (« L'attaque des titans. 4 : Before the fall ») : une édition à part
    groupes, sous_groupes = {}, set()
    for (k, ed, edition), liste in bruts.items():
        for nom, part in scinder(liste).items():
            cle_g = (k, ed, f"{edition} - {nom}" if (nom and edition) else (nom or edition))
            groupes.setdefault(cle_g, []).extend(part)
            if nom:
                sous_groupes.add(cle_g)

    ajoutes = rattaches = series_neuves = 0
    connus = (base.isbns | base.alts) if base else set()
    editeurs = defaultdict(int)
    deplaces = 0
    for (k, editeur, edition), liste in sorted(groupes.items(), key=lambda x: (x[0] not in sous_groupes, x[0][0], x[0][1], x[0][2] or "")):
        sous_g = (k, editeur, edition) in sous_groupes
        titre = max((x["serie"] for x in liste), key=lambda s: sum(c.isupper() for c in s))
        par_num = defaultdict(list)  # (numéro, variante, nom) -> notices, la plus récente en dernier
        for x in sorted(liste, key=lambda x: x["annee"] or ""):
            par_num[(x["numero"], x["variante"], (x["variante_nom"] or "").lower())].append(x)
        editeurs[editeur] += len(par_num)
        if a.dry_run:
            if base and P.cle(titre) in ("redeyessword", "bleach", "onepiece") and not edition:
                print(f"   exemple : {titre} ({editeur}) — {len(par_num)} numéros, "
                      f"{sum(len(n) for n in par_num.values())} notices, autres ISBN : {sum(len(x['autres_isbn']) for n in par_num.values() for x in n)}")
            continue
        if not sous_g and all(n["isbn13"] in connus for ns in par_num.values() for n in ns):
            continue  # rien de neuf : on ne recrée pas une fiche (ex. une édition renommée à la main)
        avant = len(base.series)
        sid = base.serie(titre, editeur, edition, next((x["auteur"] for x in liste if x["auteur"]), None),
                         next((x["public"] for x in liste if x["public"]), None), any(x.get("nsfw") for x in liste))
        if not sid:
            continue
        series_neuves += len(base.series) > avant
        vols = base.volumes(sid)
        pris = {(v["numero"], v["variante"], (v["variante_nom"] or "").lower()) for v in vols}
        if sous_g:  # tomes du spin-off rangés jusqu'ici dans la série principale : ils rejoignent leur édition
            isbns = [x["isbn13"] for x in liste]
            for i in range(0, len(isbns), 80):
                r = requests.get(f"{base.u}/volumes", headers=base.h, timeout=60, params={
                    "select": "id,serie_id,numero,variante,variante_nom", "isbn13": f"in.({','.join(isbns[i:i + 80])})"})
                for v in (r.json() if r.ok else []):
                    c = (v["numero"], v["variante"], (v["variante_nom"] or "").lower())
                    if v["serie_id"] != sid and c not in pris:
                        requests.patch(f"{base.u}/volumes", headers=base.h, params={"id": f"eq.{v['id']}"}, json={"serie_id": sid}, timeout=60)
                        pris.add(c)
                        deplaces += 1
            vols = base.volumes(sid)
        rows = []
        for cle_n, notices in par_num.items():
            x = notices[-1]
            if cle_n not in pris and x["isbn13"] not in base.isbns:
                rows.append({"serie_id": sid, "numero": x["numero"], "isbn13": x["isbn13"], "titre": x["titre_tome"],
                             "prix": x["prix"], "devise": "EUR" if x["prix"] else None,
                             "variante": x["variante"], "variante_nom": x["variante_nom"], "contenu": x["contenu"]})
        if rows:
            base.tomes(rows)
            base.isbns.update(r["isbn13"] for r in rows)
            ajoutes += len(rows)
            vols = base.volumes(sid)
        # les autres ISBN du même tome (anciens tirages) : rattachés au tome de la base
        par_cle = {(v["numero"], v["variante"], (v["variante_nom"] or "").lower()): v for v in vols}
        lignes = []
        for cle_n, notices in par_num.items():
            v = par_cle.get(cle_n)
            if not v:
                continue
            # seulement les notices du même livre : un autre titre de tome au même numéro, c'est un autre livre
            memes = [n for n in notices if compatibles(notices[-1], n)]
            tous = {n["isbn13"] for n in memes} | {i for n in memes for i in n["autres_isbn"]}
            nouveaux = sorted(tous - {v["isbn13"]} - set(v["isbn_alt"] or []) - base.isbns)
            if nouveaux:
                lignes.append({"id": v["id"], "isbns": nouveaux})
        if lignes:
            rattaches += base.isbn_alt(lignes)

    print(f"\n✅ {stats['notices']} notices lues ({stats['illisibles']} illisibles), {len(tomes)} notices de manga, "
          f"{len(groupes)} séries/éditions")
    print("   éditeurs :", ", ".join(f"{e} {n}" for e, n in sorted(editeurs.items(), key=lambda x: -x[1])[:60]))
    if not a.dry_run:
        print(f"   {series_neuves} nouvelles séries, {ajoutes} tomes ajoutés, {deplaces} tomes rangés dans leur spin-off, "
              f"{rattaches} tomes ont reçu d'autres ISBN")
    print(f"   {len(sous_groupes)} spin-offs repérés :", ", ".join(sorted(f"{k[0]} [{k[2]}]" for k in sous_groupes))[:3000])


if __name__ == "__main__":
    main()
