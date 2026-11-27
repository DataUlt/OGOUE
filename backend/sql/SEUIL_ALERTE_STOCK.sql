-- ============================================================
-- Seuil d'alerte de stock bas, par article
-- ------------------------------------------------------------
-- Choisi par le gérant dans le catalogue. Quand le stock d'un article
-- descend à ce seuil ou en dessous, l'article est signalé « Stock bas »
-- (catalogue, cartes de vente, état des stocks).
--
-- NULL = pas d'alerte pour cet article. C'est le défaut : rien ne change
-- pour l'existant. N'a de sens que pour un article suivi en stock.
--
-- Relançable sans risque.
-- À exécuter dans Supabase : Dashboard > SQL Editor > New query
-- ============================================================

ALTER TABLE public.articles
    ADD COLUMN IF NOT EXISTS seuil_alerte NUMERIC(12, 2) NULL;

ALTER TABLE public.articles DROP CONSTRAINT IF EXISTS articles_seuil_alerte_check;
ALTER TABLE public.articles ADD CONSTRAINT articles_seuil_alerte_check
    CHECK (seuil_alerte IS NULL OR seuil_alerte >= 0);

NOTIFY pgrst, 'reload schema';

-- VERIFICATION
-- SELECT column_name, data_type FROM information_schema.columns
-- WHERE table_name = 'articles' AND column_name = 'seuil_alerte';
