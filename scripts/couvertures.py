#!/usr/bin/env python3
"""
Isekaz Collection — remplit les couvertures (et dates exactes, prix, résumés) des tomes qui n'en ont pas.

La BnF ne fournit pas d'images : on demande à Google Books, série par série, via la fonction « recherche »
(mode { completer: id }, 1 à 3 appels Google par série). Les séries possédées ou suivies par des membres passent en premier.
Google limite à environ 1 000 appels par jour : le script s'arrête tout seul quand le quota du jour est épuisé,
et reprend où il en était le lendemain (une série traitée n'est retentée qu'au bout de 30 jours).

  python scripts/couvertures.py --series 300
"""
import argparse, os, sys, time
import requests


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--series", type=int, default=300, help="nombre maximum de séries à traiter")
    p.add_argument("--ids", default="", help="séries précises à traiter d'abord (ex. 1,67)")
    p.add_argument("--max-appels", type=int, default=550,
                   help="appels Google au plus (quota ≈ 1 000/jour) : le reste est gardé pour le site (recherches, images des tomes)")
    p.add_argument("--trous", action="store_true",
                   help="chercher à la BnF les tomes manquants des séries à trous (gratuit, sans quota Google)")
    a = p.parse_args()
    url, key = os.environ.get("SUPABASE_URL"), os.environ.get("SUPABASE_SERVICE_KEY")
    if not url or not key:
        sys.exit("❌ SUPABASE_URL et SUPABASE_SERVICE_KEY doivent être définies.")
    h = {"apikey": key, "Authorization": f"Bearer {key}", "Content-Type": "application/json"}
    rpc = "series_a_trous" if a.trous else "series_a_illustrer"
    r = requests.post(f"{url}/rest/v1/rpc/{rpc}", headers=h, json={"limite": a.series}, timeout=120)
    r.raise_for_status()
    liste = r.json()
    prio = [{"id": int(x)} for x in a.ids.replace(" ", "").split(",") if x.isdigit()]
    liste = prio + [s for s in liste if s["id"] not in {p["id"] for p in prio}]
    print(f"🔎 {len(liste)} séries à trous à compléter (BnF)" if a.trous else f"🖼️  {len(liste)} séries avec des tomes sans couverture à traiter")
    total, appels, ajouts = 0, 0, 0
    for i, s in enumerate(liste, 1):
        if not a.trous and appels >= a.max_appels:
            print(f"⏸️  {appels} appels Google utilisés : le reste du quota est gardé pour le site — suite demain")
            break
        try:
            res = requests.post(f"{url}/functions/v1/recherche", headers=h, json={"completer": s["id"], **({"sources": "bnf"} if a.trous else {})}, timeout=150)
        except Exception as e:
            print(f"   ⚠️  série {s['id']} : {str(e)[:100]}")
            time.sleep(5)
            continue
        if res.status_code == 429:
            print(f"⏸️  quota Google du jour atteint après {i - 1} séries — suite demain")
            break
        if not res.ok:
            print(f"   ⚠️  série {s['id']} : HTTP {res.status_code}")
            continue
        d = res.json()
        total += d.get("completes", 0)
        ajouts += d.get("ajoutsBnf", 0)
        appels += d.get("appels", 1) + 1  # +1 : 2e recherche sans éditeur, parfois
        if i % 20 == 0:
            print(f"   {i}/{len(liste)} séries · {ajouts} tomes ajoutés · {total} tomes complétés · ~{appels} appels Google")
        time.sleep(1.0 if a.trous else 0.5)  # on reste poli avec la BnF
    print(f"✅ {ajouts} tomes manquants ajoutés (BnF), {total} tomes complétés (couverture, date, prix ou résumé), ~{appels if not a.trous else 0} appels Google")


if __name__ == "__main__":
    main()
