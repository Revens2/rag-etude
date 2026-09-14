// Pipeline de collecte. Un seul chemin, quelle que soit la source.
import fs from "node:fs";
import path from "node:path";
import { LOCK_PATH, QUARANTINE_DIR, SYNC_BUDGET_MS, STATE_DIR, CONVIA_VAULT_PREFIX } from "./config.js";

import { db, upsertConversation, getConversation, setState, counters, kvSet, kvGet } from "./db.js";
import { loadPolicy } from "./policy.js";
import { toCanonical, contentHash } from "./canonical.js";
import { classifyStructural, projectExcluded, SCHEDULED, UNKNOWN } from "./filters/structural.js";
import { classifyRelevance, INCLUDE } from "./filters/relevance.js";
import { publish, unpublish, ackState, ackError, vaultPathFor } from "./publisher.js";

// Le miroir local du corpus. Lu seulement pour reperer les orphelins : le MCP
// n y ecrit jamais, toute ecriture passe par le spool.
const MIRROR_CONVIA_DIR = process.env.CGW_MIRROR_CONVIA_DIR
  || "/srv/vault-mirror/raw/assets/ConvIA/ChatGPT-Web";


// --- verrou ----------------------------------------------------------------
// Un seul verrou logique pour le timer, chatgpt_sync_start, le backfill et une
// sync manuelle : deux collectes ne travaillent jamais en parallele sur le meme
// compte.
export function acquireLock() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  let fd;
  try { fd = fs.openSync(LOCK_PATH, "wx"); }
  catch (err) {
    if (err.code !== "EEXIST") throw err;
    const holder = Number(fs.readFileSync(LOCK_PATH, "utf8").split("\n")[0] || 0);
    // Un verrou dont le proprietaire est mort ne doit pas bloquer la machine
    // pour toujours : on ne le reprend que si le pid n'existe plus.
    try { process.kill(holder, 0); return null; }
    catch { fs.unlinkSync(LOCK_PATH); fd = fs.openSync(LOCK_PATH, "wx"); }
  }
  fs.writeSync(fd, String(process.pid) + "\n" + new Date().toISOString() + "\n");
  fs.closeSync(fd);
  return { release() { try { fs.unlinkSync(LOCK_PATH); } catch { /* deja libere */ } } };
}

function quarantine(conv, verdict) {
  // Hors ConvIA, hors Vault, hors Drive. Volontairement pas de
  // raw/assets/ConvIA/.quarantine.
  fs.mkdirSync(QUARANTINE_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(QUARANTINE_DIR, conv.identity.replace(/[^A-Za-z0-9._-]/g, "_") + ".json");
  fs.writeFileSync(file, JSON.stringify({
    identity: conv.identity, conversation_id: conv.conversation_id, title: conv.title,
    project_id: conv.project_id, verdict, quarantined_at: new Date().toISOString(),
  }, null, 2), { mode: 0o600 });
}

/**
 * Traite une conversation de bout en bout. Idempotent : meme identite + meme
 * hash => NOOP, sans reecriture.
 */
export function processConversation(payload, ctx) {
  const policy = ctx.policy;
  const conv = toCanonical(payload, { account: ctx.account });
  const hash = contentHash(conv);
  const now = new Date().toISOString();
  const previous = getConversation(conv.identity);

  const base = {
    identity: conv.identity, conversation_id: conv.conversation_id, account: ctx.account || "",
    project_id: conv.project_id, title: conv.title,
    remote_created_at: conv.created_at ? conv.created_at.toISOString() : "",
    remote_updated_at: conv.updated_at ? conv.updated_at.toISOString() : "",
    content_hash: hash, last_seen: now,
  };

  // 1. Exclusions structurelles, AVANT toute question de pertinence.
  const structural = classifyStructural(payload, policy);
  const proj = projectExcluded(conv, policy);

  let classification = null;

  if (proj.excluded) { classification = "EXCLUDE_PROJECT"; }
  else if (structural.exclusion === "EXCLUDE_ARCHIVE") { classification = "EXCLUDE_ARCHIVE"; }
  else if (structural.exclusion === "EXCLUDE_TEMPORARY") { classification = "EXCLUDE_TEMPORARY"; }
  else if (structural.decision === SCHEDULED) { classification = "EXCLUDE_SCHEDULED"; }
  else if (structural.decision === UNKNOWN) { classification = "QUARANTINE"; }
  else if (proj.wait) { classification = "QUARANTINE"; }

  let relevance = null;
  if (!classification) {
    // 2. Pertinence, seulement maintenant.
    relevance = classifyRelevance(conv);
    classification = relevance.decision;
  }

  if (classification === "QUARANTINE") {
    quarantine(conv, { structural: structural, relevance: relevance, project: proj });
  }

  // 3. Une conversation deja publiee qui devient exclue doit sortir du corpus.
  const wasPublished = previous && previous.vault_path &&
    ["DELIVERED", "ACKED", "DELIVERY_PENDING"].includes(previous.publication_state);
  if (classification !== INCLUDE && wasPublished) {
    unpublish(previous.vault_path);
    upsertConversation(Object.assign({}, base, {
      structural: structural.decision, structural_version: structural.version,
      classification: classification, classification_version: relevance ? relevance.version : "",
      publication_state: "RETIRED", vault_path: previous.vault_path,
      spool_id: previous.spool_id, last_successful_sync: now,
    }));
    return { identity: conv.identity, classification: classification, action: "RETIRED" };
  }

  if (classification !== INCLUDE) {
    upsertConversation(Object.assign({}, base, {
      structural: structural.decision, structural_version: structural.version,
      classification: classification, classification_version: relevance ? relevance.version : "",
      publication_state: "FILTERED", vault_path: "", spool_id: "", last_successful_sync: now,
    }));
    return { identity: conv.identity, classification: classification, action: "FILTERED" };
  }

  // 4. NOOP si rien n'a change ET que la livraison precedente est confirmee.
  if (previous && previous.content_hash === hash) {
    const ack = ackState(previous.spool_id);
    if (ack === "ACKED" || previous.publication_state === "ACKED") {
      upsertConversation(Object.assign({}, base, {
        structural: structural.decision, structural_version: structural.version,
        classification: classification, classification_version: relevance.version,
        publication_state: "ACKED", vault_path: previous.vault_path,
        spool_id: previous.spool_id, last_successful_sync: now,
      }));
      return { identity: conv.identity, classification: classification, action: "NOOP" };
    }
  }

  // 5. Publication. L'intention est enregistree AVANT d'etre deposee : un crash
  // entre les deux laisse une ligne DELIVERY_PENDING dont l'etat reel se relit
  // dans le spool au run suivant, jamais un checkpoint mensonger.
  const vaultPath = previous && previous.vault_path ? previous.vault_path : vaultPathFor(conv);
  upsertConversation(Object.assign({}, base, {
    structural: structural.decision, structural_version: structural.version,
    classification: classification, classification_version: relevance.version,
    publication_state: "READY", vault_path: vaultPath, spool_id: "",
    last_successful_sync: previous ? previous.last_successful_sync : "",
  }));

  const receipt = publish(conv, ctx.exportedAt, { vaultPath: vaultPath });
  setState(conv.identity, "DELIVERY_PENDING", { spool_id: receipt.spool_id, vault_path: receipt.vault_path });
  return {
    identity: conv.identity, classification: classification,
    action: previous ? "UPDATE" : "CREATE", spool_id: receipt.spool_id,
  };
}

/**
 * Releve les accuses de reception du spool. Une conversation n'est livree que si
 * le pousseur a confirme l'ecriture sur Drive, jamais parce qu'on l'a recuperee.
 */
export function reconcileAcks() {
  const rows = db().prepare(
    "SELECT identity, spool_id FROM conversations" +
    " WHERE publication_state IN ('DELIVERY_PENDING','READY') AND spool_id<>''",
  ).all();
  let acked = 0;
  let failed = 0;
  for (const row of rows) {
    const st = ackState(row.spool_id);
    if (st === "ACKED") {
      setState(row.identity, "ACKED", { last_successful_sync: new Date().toISOString(), last_error: "" });
      acked += 1;
    } else if (st === "ERROR") {
      setState(row.identity, "ERROR", { last_error: ackError(row.spool_id) });
      failed += 1;
    }
  }
  return { acked: acked, failed: failed };
}

/**
 * Un run. Borne par le budget : a l'approche de :30 on cesse de prendre de
 * nouveaux elements, on termine l'element courant, on checkpointe et on sort.
 * Le run suivant reprend a l'offset conserve.
 */
/**
 * Retire les documents publies dont plus aucune ligne INCLUDE ne repond.
 *
 * Le retrait normal (section 16) suppose que la base se souvienne d avoir publie.
 * Si cette memoire est perdue -- base reinitialisee, restauration partielle -- le
 * document reste dans le corpus sans que rien ne le reclame : un orphelin, qui
 * continue d alimenter le RAG alors que sa conversation a ete jugee exclue.
 * Mesure le 2026-09-09 : deux fils hors sujet sont restes publies apres une
 * remise a zero.
 *
 * On ne se fie PAS a un inventaire partiel pour supprimer : seul l etat local des
 * publications fait foi ici, jamais l absence d une conversation cote ChatGPT.
 */
export function reconcileOrphans(mirrorDir) {
  const dir = mirrorDir || MIRROR_CONVIA_DIR;
  let fichiers = [];
  try { fichiers = fs.readdirSync(dir).filter((f) => f.endsWith(".md")); }
  catch { return { scanned: 0, retired: 0 }; }

  const vivants = new Set(
    db().prepare(
      "SELECT vault_path FROM conversations WHERE classification='INCLUDE'" +
      " AND publication_state IN ('READY','DELIVERY_PENDING','DELIVERED','ACKED')",
    ).all().map((r) => r.vault_path),
  );

  let retired = 0;
  for (const f of fichiers) {
    const vaultPath = CONVIA_VAULT_PREFIX + "/" + f;
    if (vivants.has(vaultPath)) continue;
    unpublish(vaultPath);
    retired += 1;
  }
  return { scanned: fichiers.length, retired };
}

export async function runSync(source, options) {
  const opts = options || {};
  const lock = acquireLock();
  if (!lock) return { outcome: "LOCKED", reason: "une collecte est deja active" };

  const started = Date.now();
  // Un budget de 0 est une valeur legitime (arret immediat, teste) : le ||
  // classique le confondrait avec "non fourni" et rendrait 7 minutes.
  const budget = opts.budgetMs === undefined ? SYNC_BUDGET_MS : opts.budgetMs;
  const deadline = started + budget;
  const policy = loadPolicy();
  const ctx = { policy: policy, account: opts.account || "default", exportedAt: new Date() };
  const stats = { seen: 0, created: 0, updated: 0, noop: 0, filtered: 0, retired: 0, errors: 0, pages: 0 };
  kvSet("last_sync_started", new Date().toISOString());
  const runRow = db().prepare("INSERT INTO runs (started_at, mode) VALUES (?,?)")
    .run(new Date().toISOString(), opts.mode || "incremental");
  const runId = runRow.lastInsertRowid;

  let outcome = "COMPLETED";
  try {
    reconcileAcks();
    // Recouvrement : on repart un cran avant le dernier offset traite pour ne
    // rien perdre a la frontiere entre deux runs.
    let offset = opts.resume === false ? 0 : Math.max(0, Number(kvGet("backfill_offset", "0")) - 2);
    const limit = opts.limit || 20;

    for (;;) {
      if (Date.now() > deadline) { outcome = "BUDGET_EXHAUSTED"; break; }
      const page = await source.listConversations(offset, limit);
      stats.pages += 1;
      if (!page.items || page.items.length === 0) break;

      for (const item of page.items) {
        if (Date.now() > deadline) { outcome = "BUDGET_EXHAUSTED"; break; }
        stats.seen += 1;
        try {
          const payload = await source.getConversation(item.conversation_id);
          const r = processConversation(payload, ctx);
          if (r.action === "CREATE") stats.created += 1;
          else if (r.action === "UPDATE") stats.updated += 1;
          else if (r.action === "NOOP") stats.noop += 1;
          else if (r.action === "RETIRED") stats.retired += 1;
          else stats.filtered += 1;
        } catch (err) {
          stats.errors += 1;
          // Une conversation en echec ne coule pas le run, et elle n'est jamais
          // consideree comme traitee : elle reste a reprendre.
          console.error("[sync] echec sur " + item.conversation_id + " : " + (err.message || err));
        }
      }
      offset += page.items.length;
      kvSet("backfill_offset", String(offset));
      if (outcome === "BUDGET_EXHAUSTED") break;
      if (!page.has_more) { kvSet("backfill_complete", "1"); break; }
    }
    reconcileAcks();
    // Apres coup : un orphelin ne doit pas survivre a un run complet.
    if (outcome === "COMPLETED") {
      const orph = reconcileOrphans();
      if (orph.retired > 0) stats.retired += orph.retired;
    }
  } catch (err) {
    outcome = "ERROR";
    stats.errors += 1;
    console.error("[sync] " + (err.message || err));
  } finally {
    lock.release();
  }

  const duration = Date.now() - started;
  db().prepare("UPDATE runs SET ended_at=?, outcome=?, stats_json=? WHERE run_id=?")
    .run(new Date().toISOString(), outcome, JSON.stringify(stats), runId);
  kvSet("last_sync_completed", new Date().toISOString());
  if (outcome === "COMPLETED") kvSet("last_success", new Date().toISOString());
  return { outcome: outcome, stats: stats, duration_ms: duration, counters: counters() };
}
