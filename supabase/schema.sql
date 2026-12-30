-- Schéma de la base Isekaz Collection (déjà appliqué sur le projet Supabase "isekai-collection").
-- Gardé ici pour référence ou pour recréer la base.

create table public.series (
  id bigint generated always as identity primary key,
  titre text not null,
  edition text,
  editeur text,
  auteur text,
  nb_tomes int,
  statut text,
  created_at timestamptz default now(),
  unique (titre, edition, editeur)
);

create table public.volumes (
  id bigint generated always as identity primary key,
  serie_id bigint not null references public.series(id) on delete cascade,
  numero int not null,
  titre text,
  isbn13 text unique,
  date_parution date,
  couverture_url text,
  created_at timestamptz default now(),
  unique (serie_id, numero)
);
create index on public.volumes (serie_id);

-- Lecture publique, écriture réservée à la clé service_role (script d'import).
alter table public.series enable row level security;
alter table public.volumes enable row level security;
create policy "lecture publique series" on public.series for select using (true);
create policy "lecture publique volumes" on public.volumes for select using (true);

-- ===== Comptes et collections (migration « comptes_et_collections ») =====
alter table public.series drop constraint if exists series_titre_edition_editeur_key;
alter table public.series add constraint series_titre_edition_editeur_key unique nulls not distinct (titre, edition, editeur);
alter table public.series add column if not exists source text default 'manuel';

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  pseudo text unique not null check (char_length(pseudo) between 3 and 24),
  created_at timestamptz default now()
);
alter table public.profiles enable row level security;
create policy "profils visibles par tous" on public.profiles for select using (true);
create policy "modifier son profil" on public.profiles for update to authenticated
  using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

create or replace function public.handle_new_user() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.profiles (id, pseudo)
  values (new.id, coalesce(nullif(new.raw_user_meta_data->>'pseudo', ''), 'membre-' || left(new.id::text, 8)));
  return new;
end $$;
revoke execute on function public.handle_new_user() from anon, authenticated, public;
create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- quantite : 0 = pas possédé, 1 = possédé, 2+ = possédé avec doubles ; souhait = liste de souhaits
create table public.collection (
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  volume_id bigint not null references public.volumes(id) on delete cascade,
  quantite int not null default 0 check (quantite between 0 and 99),
  souhait boolean not null default false,
  updated_at timestamptz default now(),
  primary key (user_id, volume_id)
);
create index on public.collection (volume_id);
alter table public.collection enable row level security;
create policy "voir sa collection" on public.collection for select to authenticated using ((select auth.uid()) = user_id);
create policy "ajouter a sa collection" on public.collection for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "modifier sa collection" on public.collection for update to authenticated
  using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "retirer de sa collection" on public.collection for delete to authenticated using ((select auth.uid()) = user_id);

create or replace view public.mes_stats with (security_invoker = true) as
select user_id,
       count(*) filter (where quantite > 0) as tomes_possedes,
       coalesce(sum(greatest(quantite - 1, 0)), 0) as doubles,
       count(*) filter (where souhait) as souhaits,
       1 + count(*) filter (where quantite > 0) / 10 as niveau
from public.collection group by user_id;

-- ===== Langue des éditions (migration « langue_des_editions ») =====
-- fr, en, de, it, es, ja… : sert au filtre « Langue de l'édition » du site.
alter table public.series add column if not exists langue text not null default 'fr';
create index if not exists series_langue_idx on public.series (langue);

-- ===== Fiche produit (migration « fiche_produit ») =====
alter table public.volumes add column if not exists description text;
alter table public.volumes add column if not exists prix numeric(8,2);
alter table public.volumes add column if not exists devise text;
alter table public.volumes add column if not exists fiche_maj timestamptz;

-- ===== Types, public, éditions spéciales, ajouts des membres (migration « types_public_editions_speciales ») =====
alter table public.series add column if not exists type text not null default 'manga'
  check (type in ('manga','light_novel','artbook','dvd','bluray','vhs','figurine','goodies','jeu_video','cd','autre'));
alter table public.series add column if not exists public text check (public in ('shonen','seinen','shojo','josei','kodomo'));
alter table public.series add column if not exists genres text[] not null default '{}';
alter table public.series add column if not exists ajoute_par uuid references auth.users(id) on delete set null;
alter table public.volumes add column if not exists variante text
  check (variante in ('collector','limitee','jaquette_alt','premier_tirage','jaquette_coffret_dvd','coffret','starter','bundle','autre'));
alter table public.volumes add column if not exists variante_nom text check (char_length(variante_nom) <= 120);
alter table public.volumes add column if not exists contenu text check (char_length(contenu) <= 200);
alter table public.volumes add column if not exists photo_url text;
alter table public.volumes add column if not exists ajoute_par uuid references auth.users(id) on delete set null;
alter table public.volumes drop constraint if exists volumes_serie_id_numero_key;
create unique index if not exists volumes_serie_numero_variante_key
  on public.volumes (serie_id, numero, coalesce(variante, ''), coalesce(variante_nom, ''));
-- + règles d'ajout pour les membres connectés et stockage « photos » (voir la migration dans Supabase)

-- ===== Suivi de lecture, profils publics, classement (migration « lecture_profils_classement ») =====
alter table public.collection add column if not exists lu boolean not null default false;
alter table public.collection add column if not exists lu_le timestamptz;
alter table public.profiles add column if not exists public boolean not null default false;
alter table public.profiles add column if not exists bio text check (char_length(bio) <= 280);
create policy "voir les collections publiques" on public.collection for select
  using (exists (select 1 from public.profiles p where p.id = collection.user_id and p.public));
create or replace function public.classement(limite int default 50)
returns table (pseudo text, tomes bigint, series bigint, doubles bigint, lus bigint)
language sql stable security invoker set search_path = '' as $$
  select p.pseudo,
         count(*) filter (where c.quantite > 0) as tomes,
         count(distinct v.serie_id) filter (where c.quantite > 0) as series,
         coalesce(sum(greatest(c.quantite - 1, 0)), 0) as doubles,
         count(*) filter (where c.lu) as lus
  from public.profiles p
  join public.collection c on c.user_id = p.id
  join public.volumes v on v.id = c.volume_id
  where p.public
  group by p.pseudo
  order by tomes desc, series desc
  limit least(greatest(limite, 1), 200);
$$;
grant execute on function public.classement(int) to anon, authenticated;

-- ===== Genres (migration « genres_maj ») : remplis par la fonction « genres » (AniList) =====
alter table public.series add column if not exists genres_maj timestamptz;
create index if not exists series_genres_idx on public.series using gin (genres);
create index if not exists volumes_date_idx on public.volumes (date_parution);

-- ===== Séries suivies (migration « suivis_series ») : prochains tomes dans le planning et les alertes =====
create table if not exists public.suivis (
  user_id uuid not null references auth.users(id) on delete cascade default auth.uid(),
  serie_id bigint not null references public.series(id) on delete cascade,
  created_at timestamptz default now(),
  primary key (user_id, serie_id)
);
create index if not exists suivis_serie_idx on public.suivis (serie_id);
alter table public.suivis enable row level security;
create policy "voir ses suivis" on public.suivis for select to authenticated using ((select auth.uid()) = user_id);
create policy "suivre" on public.suivis for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "ne plus suivre" on public.suivis for delete to authenticated using ((select auth.uid()) = user_id);

-- ===== Compléter les tomes connus (migration « completer_volumes ») : couverture, date, prix, résumé venus de Google =====
-- Voir la migration dans Supabase : fonction public.completer_volumes(jsonb), réservée à la clé serveur.

-- ===== Profil (photo, bannière, réseaux) et autres titres (migration « profil_photos_reseaux_titres_alt ») =====
alter table public.profiles add column if not exists avatar_url text check (char_length(avatar_url) <= 500);
alter table public.profiles add column if not exists banniere_url text check (char_length(banniere_url) <= 500);
alter table public.profiles add column if not exists reseaux jsonb not null default '{}'::jsonb
  check (jsonb_typeof(reseaux) = 'object' and pg_column_size(reseaux) < 4000);
alter table public.series add column if not exists titres_alt text[] not null default '{}';
alter table public.series add column if not exists titres_maj timestamptz;
create index if not exists series_titres_alt_idx on public.series using gin (titres_alt);

-- ===== Couvertures (migration « series_a_illustrer ») : file des séries à compléter par Google Books, chaque jour =====
alter table public.series add column if not exists couv_maj timestamptz;
-- + fonction public.series_a_illustrer(limite) réservée à la clé serveur (voir la migration dans Supabase)

-- ===== Noms d'éditeurs unifiés (migration « editeurs_alias ») : « Comics USA » → Glénat, « Glénat Manga » → Glénat… =====
-- fonction public.editeur_canonique(text) + déclencheur series_editeur_canonique (avant insertion / changement d'éditeur)

-- ===== Tomes manquants (migration « series_a_trous ») : séries à numéros manquants, complétées chaque semaine par la BnF =====
alter table public.series add column if not exists trous_maj timestamptz;
-- + fonction public.series_a_trous(limite) réservée à la clé serveur (voir la migration dans Supabase)
-- (migration « series_a_illustrer_nouveaux_tomes ») : une série revient dans la file des couvertures si elle reçoit de nouveaux tomes sans image

-- ===== Contenu adulte et changement de pseudo (migration « nsfw_et_changement_pseudo ») =====
alter table public.series add column if not exists nsfw boolean not null default false;
alter table public.profiles add column if not exists anciens_pseudos text[] not null default '{}';
-- + fonction public.signaler_nsfw(serie) pour les membres connectés, déclencheur profils_garder_ancien_pseudo

-- ===== Outil de maintenance (migration « fusion_series_outil ») =====
-- public.fusionner_series(de, vers) : regroupe deux séries (numéros en double → « autre tirage »), réservé à la clé serveur

-- ===== Statut au Japon (migration « statut_vo ») : sert à dire si une édition française est terminée ou en cours =====
alter table public.series add column if not exists statut_vo text;
alter table public.series add column if not exists tomes_vo int;
alter table public.series add column if not exists vo_maj timestamptz;

-- ===== Titres et présentation (migration « titres_profil_bio_500 ») =====
-- profiles.bio : 500 caractères max ; profiles.titre : titre choisi parmi les succès ; classement() renvoie aussi titre et avatar

-- ===== GIF, cadrage et vues de profil (migration « gifs_profil_vues ») =====
-- stockage « photos » : jpeg/png/webp/gif, 8 Mo ; profiles.cadrage (zone affichée des images animées) ; profiles.vues
-- table profil_vues (une vue par visiteur et par jour) + fonction public.voir_profil(profil, visiteur)

-- ===== Photos des membres et ISBN rattachés (migration « photo_tome_et_isbn_rattaches ») =====
alter table public.volumes add column if not exists isbn_alt text[] not null default '{}';
-- volumes.isbn_alt : autres ISBN du même tome (faux « autres tirages » regroupés) ; un tel ISBN n'est jamais recréé (déclencheur volumes_isbn_rattache)
-- public.rattacher_tirage(tirage, vers) : clé serveur ; public.ajouter_photo_tome(volume, url) : membres, pour un tome sans photo
-- (migration « ajouter_isbn_alt_lot ») public.ajouter_isbn_alt(lignes jsonb) : clé serveur, rattache d'un coup d'autres ISBN à des tomes (import BnF complet)
-- (migration « editeur_canonique_ed ») editeur_canonique() retire « Éd. », « éd. », « Éditions » et unifie Tonkam, Ankama
-- (migrations « creer_tomes_import », « creer_tomes_import_v2 ») public.norm_titre(text) ; public.creer_tomes_import(lignes jsonb) :
--   un membre ajoute au catalogue les tomes de SA collection inconnus, avec les infos de son fichier (favori Mangacollec)
-- (migrations « creer_tomes_import_sans_isbn », « creer_tomes_import_titre_court ») : éditions sans ISBN (jaquettes alternatives) retrouvées
--   par série + numéro + nom d'édition ; titre court (« Tsugai : Daemons… » → « Tsugai ») si le titre complet est inconnu

-- Magazines de kiosque (sans ISBN) : code presse « L 8980 » et codes-barres reliés par les membres
alter table public.series add column if not exists codes_presse text[];
create index if not exists series_codes_presse_idx on public.series using gin (codes_presse);
-- lier_code_presse(serie, code) : membres connectés, seulement sur une série qui a déjà un code presse (30 codes max)

-- Admins : peuvent modifier / supprimer / ajouter n'importe quelle édition ou tome depuis le site
create table if not exists public.admins (user_id uuid primary key references auth.users(id) on delete cascade, ajoute_le timestamptz default now());
-- est_admin() ; politiques « admins … » sur series (ajout, modif, suppression) et volumes ; admin_possesseurs(ids) ; admin_fusionner(de, vers)

-- Lens IA (fonction lens, Gemini) : compteur d'analyses par membre et par jour
create table if not exists public.lens_usage (user_id uuid not null references auth.users(id) on delete cascade, jour date not null default current_date, n integer not null default 0, primary key (user_id, jour));
-- lens_compter(user, max) : serveur seulement ; 40 analyses/jour par membre, 300 pour les admins
-- lens_jour (total du site par jour) ; lens_cache (empreinte de l'image → résultat, 30 jours)
-- lens_reserver(user, admin, max_site) : part par membre 40/20/10/3 selon ce qui reste au site, 300 pour un admin

-- Couvertures Open Library (scripts/couvertures_ol.py, chaque nuit) : volumes.ol_maj = déjà demandé une fois
alter table public.volumes add column if not exists ol_maj timestamptz;
-- volumes_sans_image_ol(limite) : serveur seulement, tomes possédés/souhaités d'abord

-- ===== Moins de requêtes (migration « demarrage_et_series_maj ») =====
-- series.maj : date de dernière modification visible d'une série (ou de son nombre de tomes).
-- Le site garde une copie du catalogue et ne redemande que les séries changées depuis sa dernière visite.
-- Les colonnes de suivi des tâches de nuit (*_maj) ne comptent pas : sinon tout le catalogue changerait chaque nuit.
alter table public.series add column if not exists maj timestamptz not null default now();
create index if not exists series_maj_idx on public.series (maj);

create or replace function public.series_toucher() returns trigger
language plpgsql set search_path = '' as $$
begin
  if (to_jsonb(new) - array['maj','genres_maj','titres_maj','couv_maj','trous_maj','vo_maj'])
     is distinct from (to_jsonb(old) - array['maj','genres_maj','titres_maj','couv_maj','trous_maj','vo_maj']) then
    new.maj := now();
  else
    new.maj := old.maj;
  end if;
  return new;
end $$;
create trigger series_maj before update on public.series
  for each row execute function public.series_toucher();

-- un tome ajouté ou retiré change le nombre de tomes affiché : la série compte comme modifiée
create or replace function public.series_toucher_par_volumes() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'INSERT' then
    update public.series s set maj = now() where s.id in (select distinct serie_id from nouveaux);
  else
    update public.series s set maj = now() where s.id in (select distinct serie_id from anciens);
  end if;
  return null;
end $$;
revoke execute on function public.series_toucher_par_volumes() from public, anon, authenticated;
create trigger volumes_maj_serie_ins after insert on public.volumes
  referencing new table as nouveaux for each statement execute function public.series_toucher_par_volumes();
create trigger volumes_maj_serie_del after delete on public.volumes
  referencing old table as anciens for each statement execute function public.series_toucher_par_volumes();

-- séries supprimées (fusion de doublons…) : pour les retirer des copies locales
create table if not exists public.series_supprimees (
  id bigint primary key,
  le timestamptz not null default now()
);
create index if not exists series_supprimees_le_idx on public.series_supprimees (le);
alter table public.series_supprimees enable row level security;
create policy "lecture publique series_supprimees" on public.series_supprimees for select using (true);
create or replace function public.series_noter_suppression() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  insert into public.series_supprimees (id) select id from anciens
    on conflict (id) do update set le = now();
  return null;
end $$;
revoke execute on function public.series_noter_suppression() from public, anon, authenticated;
create trigger series_suppression after delete on public.series
  referencing old table as anciens for each statement execute function public.series_noter_suppression();

-- tout le compte du membre connecté en une requête (profil, collection, séries suivies, droits)
create or replace function public.demarrage() returns json
language sql stable security invoker set search_path = '' as $$
  select json_build_object(
    'profil', (select json_build_object('pseudo', p.pseudo) from public.profiles p where p.id = (select auth.uid())),
    'collection', coalesce((
      select json_agg(json_build_object('volume_id', c.volume_id, 'quantite', c.quantite, 'souhait', c.souhait,
                                        'lu', c.lu, 'lu_le', c.lu_le, 'serie_id', v.serie_id) order by c.volume_id)
      from public.collection c join public.volumes v on v.id = c.volume_id
      where c.user_id = (select auth.uid())), '[]'::json),
    'suivis', coalesce((select json_agg(s.serie_id) from public.suivis s where s.user_id = (select auth.uid())), '[]'::json),
    'admin', public.est_admin())
  where (select auth.uid()) is not null;
$$;
revoke execute on function public.demarrage() from public, anon;
grant execute on function public.demarrage() to authenticated;

-- ===== Couvertures Amazon (migration « couvertures_amazon ») : la source principale des couvertures =====
-- scripts/couvertures_amazon.py (chaque nuit) teste l'image Amazon de chaque tome en 978 et la garde si elle existe,
-- à la place de celle de Google / Open Library. amz_maj : tome déjà testé (trouvé ou non).
alter table public.volumes add column if not exists amz_maj timestamptz;

create or replace function public.volumes_pour_amazon(limite integer default 8000)
returns table (id bigint, isbn13 text, membres bigint, a_image boolean)
language sql stable security definer set search_path = '' as $$
  select v.id, v.isbn13, count(c.user_id) as membres, v.couverture_url is not null as a_image
  from public.volumes v
  left join public.collection c on c.volume_id = v.id and (c.quantite > 0 or c.souhait)
  where v.isbn13 like '978%' and v.photo_url is null and v.amz_maj is null
    and (v.couverture_url is null or v.couverture_url not like '%amazon.com%')
  group by v.id
  order by count(c.user_id) desc, (v.couverture_url is null) desc, v.id desc
  limit least(greatest(limite, 1), 20000);
$$;
revoke execute on function public.volumes_pour_amazon(integer) from public, anon, authenticated;
grant execute on function public.volumes_pour_amazon(integer) to service_role;
