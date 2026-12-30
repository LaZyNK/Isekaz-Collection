#!/usr/bin/env python3
"""Couvertures via Amazon : la source principale des couvertures (gratuite, sans clé, sans quota).

Pour chaque tome avec un ISBN en 978 (Amazon n'a pas d'ISBN-10 pour les 979), on demande l'image Amazon :
  https://images-na.ssl-images-amazon.com/images/P/<ISBN-10>.01.LZZZZZZZ.jpg   (puis .08 en second essai)
Amazon répond toujours 200 : une image de moins de 2,5 Ko est un pixel vide (pas de couverture).
Quand Amazon a la couverture, elle remplace celle de Google / Open Library (meilleure qualité, toujours la bonne
édition puisqu'elle suit l'ISBN). Une photo ajoutée par un membre n'est jamais touchée.
Chaque tome n'est testé qu'une fois (colonne volumes.amz_maj), trouvé ou non. Tomes des membres d'abord.
Mesuré sur un échantillon fin 2026 : 97 % des tomes sans image trouvés, 100 % des tomes possédés.

  python scripts/couvertures_amazon.py --max 8000   (par paquets de 1000 : limite de l'API Supabase)
"""
import argparse
import os
import sys
import time

import requests

AMZ = "https://images-na.ssl-images-amazon.com/images/P/{}.{}.LZZZZZZZ.jpg"
UA = {"User-Agent": "IsekazCollection/1.0 (catalogue collaboratif de mangas)"}


def isbn10(isbn13):
    if not (isbn13 and len(isbn13) == 13 and isbn13.startswith("978") and isbn13.isdigit()):
        return None
    c = isbn13[3:12]
    k = (11 - sum(int(x) * (10 - i) for i, x in enumerate(c)) % 11) % 11
    return c + ("X" if k == 10 else str(k))


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--max", type=int, default=8000, help="tomes à tester au plus (≈ 1 s par tome)")
    p.add_argument("--pause", type=float, default=0.5, help="secondes entre deux demandes à Amazon")
    a = p.parse_args()
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        sys.exit("❌ SUPABASE_URL et SUPABASE_SERVICE_KEY doivent être définies.")
    h = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    s = requests.Session()
    s.headers.update(UA)
    trouves, i, stop = 0, 0, False
    # l'API Supabase renvoie 1000 lignes au plus par appel : on redemande la suite par paquets
    # (un tome testé reçoit amz_maj, il ne revient donc pas dans le paquet suivant)
    while i < a.max and not stop:
        r = requests.post(f"{url}/rest/v1/rpc/volumes_pour_amazon", headers=h, json={"limite": min(1000, a.max - i)}, timeout=120)
        r.raise_for_status()
        liste = r.json()
        if not liste:
            print("🎉 plus aucun tome à tester")
            break
        print(f"🔎 paquet de {len(liste)} tomes "
              f"({sum(1 for v in liste if v['membres'])} chez des membres, {sum(1 for v in liste if not v['a_image'])} sans image)")
        n, stop = traiter(liste, s, h, url, a, i)
        trouves += n
        i += len(liste)
    print(f"✅ {trouves} couvertures Amazon enregistrées ({i} tomes testés)")


def traiter(liste, s, h, url, a, deja):
    """Teste un paquet de tomes ; renvoie (couvertures trouvées, faut-il s'arrêter parce qu'Amazon refuse)."""
    trouves, refus = 0, 0
    for n, v in enumerate(liste, 1):
        i = deja + n
        i10 = isbn10(v["isbn13"])
        image, bloque = None, False
        for variante in ("01", "08"):
            lien = AMZ.format(i10, variante)
            try:
                res = s.get(lien, timeout=30)
            except Exception as e:
                print(f"   ⚠️  {v['isbn13']} : {str(e)[:80]}")
                bloque = True
                break
            if res.status_code in (403, 429, 503):
                bloque = True
                break
            if res.ok and res.headers.get("content-type", "").startswith("image/") and len(res.content) >= 2500:
                image = lien
                break
            time.sleep(a.pause)
        if bloque:
            refus += 1
            if refus >= 5:
                print(f"⏸️  Amazon refuse les demandes après {i - 1} tomes : suite au prochain passage")
                return trouves, True
            time.sleep(30)
            continue
        refus = 0
        maj = {"amz_maj": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        if image:
            maj["couverture_url"] = image
            trouves += 1
        u = requests.patch(f"{url}/rest/v1/volumes?id=eq.{v['id']}", headers=h, json=maj, timeout=30)
        if not u.ok:
            print(f"   ⚠️  tome {v['id']} : HTTP {u.status_code}")
        if i % 500 == 0:
            print(f"   {i} testés · {trouves} couvertures Amazon dans ce paquet")
        time.sleep(a.pause)
    return trouves, False


if __name__ == "__main__":
    main()
