import { supabase } from "../db/supabase.js";
import { z } from "zod";
import { enregistrerMouvement, rapportStock } from "../utils/mouvements-stock.js";

// ============================================================
// Catalogue d'articles / services d'une organisation
// ------------------------------------------------------------
// Le catalogue est partage par toute l'organisation : c'est ce qui
// harmonise les libelles entre le gerant et ses agents.
// ============================================================

// Stock facultatif : vide = l'article n'est pas suivi en stock (services, ou
// commerçant sans stock). Le zéro, lui, est une vraie quantité : rupture de stock.
const stockSchema = z.preprocess(
  (v) => (v === undefined ? undefined : v === null || v === "" ? null : Number(v)),
  z.number().min(0).nullable()
);

const createSchema = z.object({
  name: z.string().trim().min(1).max(200),
  type: z.enum(["produits", "services"]).default("produits"),
  unitPrice: z.coerce.number().min(0).default(0),
  // Coût d'achat unitaire, facultatif : sert à valoriser le stock
  costPrice: stockSchema.optional(),
  stock: stockSchema.optional(),
  // Produit fabriqué par l'entreprise (sinon revendu tel quel). Ne compte que
  // pour une entreprise qui fait les deux (compte de résultat SYSCOHADA).
  fabrique: z.boolean().nullable().optional(),
  // Seuil d'alerte de stock bas, facultatif : vide = pas d'alerte
  seuilAlerte: stockSchema.optional(),
});

const updateSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  type: z.enum(["produits", "services"]).optional(),
  unitPrice: z.coerce.number().min(0).optional(),
  costPrice: stockSchema.optional(),
  stock: stockSchema.optional(),
  fabrique: z.boolean().nullable().optional(),
  seuilAlerte: stockSchema.optional(),
});

// Colonnes ajoutées par des migrations (sql/MODE_ACTIVITE.sql,
// sql/SEUIL_ALERTE_STOCK.sql) : tant que l'une manque en base, on lit et on
// écrit sans elle plutôt que de casser le catalogue.
const COLONNES = "id, name, type, unit_price, cost_price, stock, created_at";
const OPTIONNELLES = ["fabrique", "seuil_alerte"];
async function avecRepli(requete) {
  const absentes = new Set();
  // Retire d'une ligne à écrire les colonnes absentes de la base
  const garder = (ligne) => Object.fromEntries(Object.entries(ligne).filter(([k]) => !absentes.has(k)));
  for (;;) {
    const colonnes = [COLONNES, ...OPTIONNELLES.filter((c) => !absentes.has(c))].join(", ");
    const r = await requete(colonnes, garder);
    const manquante = r.error && OPTIONNELLES.find((c) => !absentes.has(c) && (r.error.message || "").includes(c));
    if (!manquante) return r;
    absentes.add(manquante);
  }
}

// Plusieurs articles d'un coup, pour l'etape de configuration
// qui suit la creation du compte.
const bulkSchema = z.object({
  articles: z.array(createSchema).min(1).max(100),
});

function transform(row) {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    unitPrice: Number(row.unit_price) || 0,
    // null = pas de suivi de stock ; sinon la quantité disponible
    stock: row.stock === null || row.stock === undefined ? null : Number(row.stock),
    costPrice: row.cost_price === null || row.cost_price === undefined ? null : Number(row.cost_price),
    fabrique: row.fabrique === true,
    // null = pas d'alerte de stock bas
    seuilAlerte: row.seuil_alerte === null || row.seuil_alerte === undefined ? null : Number(row.seuil_alerte),
    createdAt: row.created_at,
  };
}

/** Code Postgres renvoye quand l'index unique (organisation, nom) est viole. */
const UNIQUE_VIOLATION = "23505";

export async function listArticles(req, res) {
  try {
    const organizationId = req.user.organizationId;

    const { data, error } = await avecRepli((colonnes) => supabase
      .from("articles")
      .select(colonnes)
      .eq("organization_id", organizationId)
      .eq("is_active", true)
      .order("name", { ascending: true }));

    if (error) {
      console.error("Erreur listArticles:", error);
      return res.status(500).json({ error: "Internal server error" });
    }

    return res.json({ articles: (data || []).map(transform) });
  } catch (error) {
    console.error("Erreur listArticles:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

export async function createArticle(req, res) {
  try {
    const data = createSchema.parse(req.body);
    const organizationId = req.user.organizationId;

    // Sans organisation resolue, l'insertion echouerait avec une erreur
    // Postgres peu lisible : on le dit explicitement.
    if (!organizationId) {
      console.error("createArticle : organizationId absent pour", req.user);
      return res.status(400).json({ error: "Organisation introuvable pour cet utilisateur" });
    }

    const ligne = {
      organization_id: organizationId,
      name: data.name,
      type: data.type,
      unit_price: data.unitPrice,
      stock: data.stock ?? null,
      cost_price: data.costPrice ?? null,
      created_by: req.user.userId || req.user.sub || req.user.id,
      fabrique: data.fabrique ?? null,
      seuil_alerte: data.seuilAlerte ?? null,
    };
    const { data: row, error } = await avecRepli((colonnes, garder) => supabase
      .from("articles")
      .insert(garder(ligne))
      .select(colonnes)
      .single());

    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return res.status(409).json({ error: "Un article portant ce nom existe déjà" });
      }
      console.error("Erreur createArticle:", {
        code: error.code,
        message: error.message,
        details: error.details,
        hint: error.hint,
        organizationId,
        createdBy: req.user.userId || req.user.sub || req.user.id,
      });
      return res.status(500).json({ error: "Internal server error" });
    }

    // Stock initial : tracé comme premier mouvement, pour le stock de départ des rapports
    if (row.stock !== null && Number(row.stock) > 0) {
      await enregistrerMouvement({ organizationId, articleId: row.id, delta: Number(row.stock), motif: "initial" });
    }

    return res.status(201).json(transform(row));
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: "Validation error", details: error.issues });
    }
    console.error("Erreur createArticle:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * Creation en lot, utilisee par l'etape de configuration.
 * Les doublons sont ignores plutot que de faire echouer tout le lot :
 * l'utilisateur qui saisit deux fois le meme nom ne doit pas perdre
 * le reste de sa saisie.
 */
export async function createArticlesBulk(req, res) {
  try {
    const { articles } = bulkSchema.parse(req.body);
    const organizationId = req.user.organizationId;
    const createdBy = req.user.userId || req.user.sub || req.user.id;

    // Dedoublonnage a l'interieur du lot lui-meme (insensible a la casse)
    const seen = new Set();
    const rows = [];
    for (const a of articles) {
      const key = a.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      rows.push({
        organization_id: organizationId,
        name: a.name,
        type: a.type,
        unit_price: a.unitPrice,
        stock: a.stock ?? null,
        cost_price: a.costPrice ?? null,
        created_by: createdBy,
        fabrique: a.fabrique ?? null,
        seuil_alerte: a.seuilAlerte ?? null,
      });
    }

    const created = [];
    const ignored = [];

    // Insertion ligne par ligne : un nom deja present dans le catalogue
    // ne doit pas annuler les autres.
    for (const row of rows) {
      const { data, error } = await avecRepli((colonnes, garder) =>
        supabase.from("articles").insert(garder(row)).select(colonnes).single());

      if (error) {
        if (error.code === UNIQUE_VIOLATION) {
          ignored.push(row.name);
          continue;
        }
        console.error("Erreur createArticlesBulk:", error);
        return res.status(500).json({ error: "Internal server error" });
      }
      created.push(transform(data));
      if (data.stock !== null && Number(data.stock) > 0) {
        await enregistrerMouvement({ organizationId, articleId: data.id, delta: Number(data.stock), motif: "initial" });
      }
    }

    return res.status(201).json({ created, ignored });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: "Validation error", details: error.issues });
    }
    console.error("Erreur createArticlesBulk:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

export async function updateArticle(req, res) {
  try {
    const { id } = req.params;
    const data = updateSchema.parse(req.body);
    const organizationId = req.user.organizationId;

    const payload = { updated_at: new Date().toISOString() };

    // Stock avant modification : la variation devient un mouvement
    let stockAvant = null;
    if (data.stock !== undefined) {
      const { data: actuel } = await supabase
        .from("articles")
        .select("stock")
        .eq("id", id)
        .eq("organization_id", organizationId)
        .maybeSingle();
      stockAvant = actuel && actuel.stock !== null ? Number(actuel.stock) : 0;
    }
    if (data.name !== undefined) payload.name = data.name;
    if (data.type !== undefined) payload.type = data.type;
    if (data.unitPrice !== undefined) payload.unit_price = data.unitPrice;
    if (data.stock !== undefined) payload.stock = data.stock;
    if (data.costPrice !== undefined) payload.cost_price = data.costPrice;
    if (data.fabrique !== undefined) payload.fabrique = data.fabrique;
    if (data.seuilAlerte !== undefined) payload.seuil_alerte = data.seuilAlerte;

    const { data: row, error } = await avecRepli((colonnes, garder) => supabase
      .from("articles")
      .update(garder(payload))
      .eq("id", id)
      .eq("organization_id", organizationId)
      .eq("is_active", true)
      .select(colonnes)
      .maybeSingle());

    if (error) {
      if (error.code === UNIQUE_VIOLATION) {
        return res.status(409).json({ error: "Un article portant ce nom existe déjà" });
      }
      console.error("Erreur updateArticle:", error);
      return res.status(500).json({ error: "Internal server error" });
    }

    if (!row) {
      return res.status(404).json({ error: "Article introuvable" });
    }

    if (data.stock !== undefined && data.stock !== null) {
      const variation = Number(data.stock) - (stockAvant ?? 0);
      await enregistrerMouvement({ organizationId, articleId: row.id, delta: variation, motif: "correction" });
    }

    return res.json(transform(row));
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: "Validation error", details: error.issues });
    }
    console.error("Erreur updateArticle:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * POST /api/articles/:id/sortie — sortie de stock hors vente.
 * Produit abîmé, pris pour l'usage personnel, perdu ou volé : le stock baisse
 * et le mouvement garde son motif, pour l'état des stocks.
 */
const sortieSchema = z.object({
  quantite: z.coerce.number().positive(),
  motif: z.enum(["abime", "usage_personnel", "perte"]),
});
export async function sortieStock(req, res) {
  try {
    const { quantite, motif } = sortieSchema.parse(req.body);
    const organizationId = req.user.organizationId;
    const { data: article } = await supabase
      .from("articles")
      .select("id, name, stock")
      .eq("id", req.params.id)
      .eq("organization_id", organizationId)
      .eq("is_active", true)
      .maybeSingle();
    if (!article) return res.status(404).json({ error: "Article introuvable" });
    if (article.stock === null) return res.status(400).json({ error: "Cet article n'est pas suivi en stock." });
    if (quantite > Number(article.stock)) {
      return res.status(409).json({ error: `Il ne reste que ${Number(article.stock)} en stock pour « ${article.name} ».` });
    }
    // Condition sur la valeur lue : une vente simultanée ne fait pas passer le stock sous zéro
    const { data: maj } = await supabase
      .from("articles")
      .update({ stock: Number(article.stock) - quantite, updated_at: new Date().toISOString() })
      .eq("id", article.id)
      .eq("stock", article.stock)
      .select("id, stock")
      .maybeSingle();
    if (!maj) return res.status(409).json({ error: "Le stock vient de changer. Réessayez.", code: "STOCK_CONCURRENT" });
    await enregistrerMouvement({ organizationId, articleId: article.id, delta: -quantite, motif });
    return res.json({ ok: true, stock: Number(maj.stock) });
  } catch (error) {
    if (error?.name === "ZodError") {
      return res.status(400).json({ error: "Indiquez une quantité et le motif : abîmé, usage personnel ou perte." });
    }
    console.error("Erreur sortieStock:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * POST /api/articles/inventaire — corrige le stock après un comptage.
 * Reçoit l'écart constaté par article (stock compté − stock théorique à la
 * fin de la période inventoriée) et l'ajoute au stock actuel : les ventes
 * faites depuis restent comptées. Chaque correction est un mouvement
 * « inventaire ». Réservé au gérant.
 */
const inventaireSchema = z.object({
  ecarts: z.array(z.object({ id: z.string().uuid(), ecart: z.coerce.number() })).min(1).max(500),
});
export async function corrigerInventaire(req, res) {
  try {
    const { ecarts } = inventaireSchema.parse(req.body);
    const organizationId = req.user.organizationId;
    const corriges = [];
    const echecs = [];
    for (const { id, ecart } of ecarts) {
      if (!ecart) continue;
      const { data: article } = await supabase
        .from("articles")
        .select("id, name, stock")
        .eq("id", id)
        .eq("organization_id", organizationId)
        .eq("is_active", true)
        .maybeSingle();
      if (!article || article.stock === null) { echecs.push(id); continue; }
      const avant = Number(article.stock);
      const apres = Math.max(0, avant + ecart);
      const { data: maj } = await supabase
        .from("articles")
        .update({ stock: apres, updated_at: new Date().toISOString() })
        .eq("id", article.id)
        .eq("stock", article.stock)
        .select("id")
        .maybeSingle();
      if (!maj) { echecs.push(article.name); continue; }
      await enregistrerMouvement({ organizationId, articleId: article.id, delta: apres - avant, motif: "inventaire" });
      corriges.push({ id: article.id, stock: apres });
    }
    return res.json({ ok: true, corriges, echecs });
  } catch (error) {
    if (error?.name === "ZodError") return res.status(400).json({ error: "Comptage invalide." });
    console.error("Erreur corrigerInventaire:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * Suppression logique : les ventes deja enregistrees conservent le
 * libelle saisi a l'epoque, on ne veut donc pas casser l'historique.
 */
export async function deleteArticle(req, res) {
  try {
    const { id } = req.params;
    const organizationId = req.user.organizationId;

    const { data: row, error } = await supabase
      .from("articles")
      .update({ is_active: false, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("organization_id", organizationId)
      .eq("is_active", true)
      .select("id")
      .maybeSingle();

    if (error) {
      console.error("Erreur deleteArticle:", error);
      return res.status(500).json({ error: "Internal server error" });
    }

    if (!row) {
      return res.status(404).json({ error: "Article introuvable" });
    }

    return res.json({ message: "Article supprimé du catalogue" });
  } catch (error) {
    console.error("Erreur deleteArticle:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}

/**
 * GET /api/articles/rapport?debut=YYYY-MM-DD&fin=YYYY-MM-DD
 * Etat des stocks et liste de réapprovisionnement pour la période.
 */
export async function getRapportStock(req, res) {
  try {
    const { debut, fin } = req.query;
    const datePattern = /^\d{4}-\d{2}-\d{2}$/;
    if (!datePattern.test(String(debut || "")) || !datePattern.test(String(fin || ""))) {
      return res.status(400).json({ error: "Période invalide : indiquez debut et fin (AAAA-MM-JJ)." });
    }
    if (debut > fin) {
      return res.status(400).json({ error: "La date de début doit précéder la date de fin." });
    }
    const rapport = await rapportStock(req.user.organizationId, debut, fin);
    return res.json(rapport);
  } catch (error) {
    console.error("Erreur getRapportStock:", error);
    return res.status(500).json({ error: "Internal server error" });
  }
}
