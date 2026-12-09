#!/usr/bin/env python3
"""Couvertures manquantes via Open Library (gratuit, sans clé, sans toucher au quota Google).

Pour chaque tome sans image qui a un ISBN, on demande à Open Library s'il connaît sa couverture :
  https://covers.openlibrary.org/b/isbn/<ISBN>-L.jpg?default=false   (404 s'il n'en a pas)
Les tomes possédés ou souhaités par des membres passent en premier. Chaque tome n'est demandé qu'une fois
(colonne volumes.ol_maj), trouvé ou non.

Open Library limite les recherches par ISBN à 100 par adresse IP toutes les 5 minutes : on en fait une
toutes les 3,1 secondes, et on s'arrête net s'il répond 403 (limite atteinte).
"""
import argparse
import os
import sys
import time

import requests

OL = "https://covers.openlibrary.org/b/isbn/{}-L.jpg?default=false"
UA = {"User-Agent": "IsekazCollection/1.0 (catalogue collaboratif de mangas)"}


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--max", type=int, default=6500, help="tomes à vérifier au plus (≈ 5 h 40 à 3,1 s par tome)")
    p.add_argument("--pause", type=float, default=3.1, help="secondes entre deux demandes à Open Library")
    a = p.parse_args()
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        sys.exit("❌ SUPABASE_URL et SUPABASE_SERVICE_KEY doivent être définies.")
    h = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    r = requests.post(f"{url}/rest/v1/rpc/volumes_sans_image_ol", headers=h, json={"limite": a.max}, timeout=120)
    r.raise_for_status()
    liste = r.json()
    print(f"🔎 {len(liste)} tomes sans image à vérifier chez Open Library "
          f"({sum(1 for v in liste if v['membres'])} possédés ou souhaités par des membres)")
    trouves = 0
    s = requests.Session()
    s.headers.update(UA)
    for i, v in enumerate(liste, 1):
        lien = OL.format(v["isbn13"])
        t0 = time.time()
        try:
            res = s.get(lien, allow_redirects=True, timeout=30, stream=True)
            debut = next(res.iter_content(4096), b"") if res.status_code == 200 else b""
            res.close()
        except Exception as e:
            print(f"   ⚠️  {v['isbn13']} : {str(e)[:80]}")
            time.sleep(10)
            continue
        if res.status_code == 403:
            print(f"⏸️  Open Library demande de ralentir après {i - 1} tomes — suite au prochain passage")
            break
        maj = {"ol_maj": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}
        # une vraie image (et pas une vignette vide) : on garde l'adresse « -L » (grande taille)
        image = res.headers.get("content-type", "").startswith("image/") and len(debut) > 1000
        if res.status_code == 200 and image:
            maj["couverture_url"] = lien.replace("?default=false", "")
            trouves += 1
        # on ne remplace jamais une image arrivée entre-temps
        q = f"{url}/rest/v1/volumes?id=eq.{v['id']}"
        if "couverture_url" in maj:
            q += "&couverture_url=is.null"
        u = requests.patch(q, headers=h, json=maj, timeout=30)
        if not u.ok:
            print(f"   ⚠️  tome {v['id']} : HTTP {u.status_code}")
        if i % 200 == 0:
            print(f"   {i}/{len(liste)} vérifiés · {trouves} couvertures trouvées")
        time.sleep(max(0.0, a.pause - (time.time() - t0)))  # 1 demande toutes les 3,1 s au plus, réponse comprise
    print(f"✅ {trouves} couvertures trouvées chez Open Library")


if __name__ == "__main__":
    main()
