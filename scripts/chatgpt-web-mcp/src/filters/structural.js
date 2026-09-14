// Exclusions structurelles. Elles passent AVANT toute question de pertinence :
// une Scheduled Task tres technique reste exclue.
//
// PRINCIPE CENTRAL : ce module ne decide JAMAIS a partir du titre, de mots-cles,
// d'un horaire ou d'un jugement de modele. Il ne lit que des champs dont la
// signification a ete OBSERVEE sur des donnees reelles et inscrite dans la
// policy. Un champ inconnu, absent ou ambigu ne prouve pas « ce n'est pas une
// tache planifiee » : il produit ORIGIN_UNKNOWN, donc quarantaine.
import { STRUCTURAL_VERSION } from "../config.js";

export const NORMAL = "NORMAL_CONFIRMED";
export const SCHEDULED = "SCHEDULED_CONFIRMED";
export const UNKNOWN = "ORIGIN_UNKNOWN";

function getPath(obj, dotted) {
  let cur = obj;
  for (const part of dotted.split(".")) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = cur[part]; // nosemgrep: lecture seule, chemins issus de la policy locale, aucune assignation.
  }
  return cur;
}

/**
 * Un signal est un chemin de champ + la valeur qui prouve quelque chose.
 * Tant qu'un signal n'est pas marque `confirmed` dans la policy (c'est-a-dire
 * observe sur de vraies donnees), il ne peut PAS servir a innocenter une
 * conversation. Il peut seulement l'incriminer.
 */
function matches(signal, payload) {
  const value = getPath(payload, signal.path);
  if (value === undefined) return { present: false, hit: false };
  if ("equals" in signal) return { present: true, hit: value === signal.equals };
  if ("truthy" in signal) return { present: true, hit: signal.truthy ? Boolean(value) : !value };
  if ("nonEmpty" in signal) {
    const nz = value !== null && value !== "" && !(Array.isArray(value) && value.length === 0);
    return { present: true, hit: signal.nonEmpty ? nz : !nz };
  }
  return { present: true, hit: false };
}

/**
 * @returns {{decision:string, reason:string, evidence:object, version:string}}
 */
export function classifyStructural(payload, policy) {
  const evidence = {};
  const sig = policy.signals || {};

  // 1. Archive. Un champ d'archivage absent ne prouve pas « non archive ».
  for (const s of sig.archive || []) {
    const r = matches(s, payload);
    if (r.present) evidence["archive:" + s.path] = r.hit;
    if (r.present && r.hit) {
      return { decision: NORMAL, exclusion: "EXCLUDE_ARCHIVE", reason: "archive:" + s.path, evidence, version: STRUCTURAL_VERSION };
    }
  }

  // 2. Temporary Chat.
  for (const s of sig.temporary || []) {
    const r = matches(s, payload);
    if (r.present) evidence["temporary:" + s.path] = r.hit;
    if (r.present && r.hit) {
      return { decision: NORMAL, exclusion: "EXCLUDE_TEMPORARY", reason: "temporary:" + s.path, evidence, version: STRUCTURAL_VERSION };
    }
  }

  // 3. Scheduled Task. Preuve positive d'abord.
  for (const s of sig.scheduled || []) {
    const r = matches(s, payload);
    if (r.present) evidence["scheduled:" + s.path] = r.hit;
    if (r.present && r.hit) {
      return { decision: SCHEDULED, exclusion: "EXCLUDE_SCHEDULED", reason: "scheduled:" + s.path, evidence, version: STRUCTURAL_VERSION };
    }
  }

  // 4. Innocenter demande une preuve, pas une absence.
  //
  // `scheduled_discriminators_confirmed` n'est vrai que si un humain a observe,
  // sur des donnees reelles, un champ qui distingue effectivement une tache
  // planifiee d'une conversation normale ET que ce champ est present ici. Sans
  // cela, tout part en quarantaine : c'est volontairement couteux, parce que
  // l'alternative est de laisser entrer des taches planifiees en silence.
  const discriminators = sig.scheduled_discriminator_paths || [];
  const confirmed = Boolean(policy.scheduled_discriminators_confirmed);
  if (!confirmed) {
    return { decision: UNKNOWN, exclusion: "QUARANTINE", reason: "discriminateurs de tache planifiee non confirmes", evidence, version: STRUCTURAL_VERSION };
  }
  const allPresent = discriminators.length > 0 && discriminators.every((p) => getPath(payload, p) !== undefined);
  if (!allPresent) {
    return { decision: UNKNOWN, exclusion: "QUARANTINE", reason: "champ discriminant absent de ce payload", evidence, version: STRUCTURAL_VERSION };
  }
  return { decision: NORMAL, exclusion: null, reason: "discriminateurs presents et negatifs", evidence, version: STRUCTURAL_VERSION };
}

/**
 * Project banni. Applique meme si la conversation vient d'un inventaire global.
 * L'exclusion porte sur l'ID, jamais sur le nom : un Project renomme resterait
 * banni, et deux Projects homonymes ne seraient pas confondus.
 */
export function projectExcluded(conv, policy) {
  const denied = policy.excluded_project_ids || [];
  if (!conv.project_id) return { excluded: false, wait: false };
  if (denied.includes(conv.project_id)) return { excluded: true, wait: false };
  // Tant que Titou n'a pas designe le Project banni, une conversation DE Project
  // ne peut pas etre publiee : on ne sait pas encore si elle appartient au
  // Project a exclure.
  if (!policy.project_denylist_settled) return { excluded: false, wait: true };
  return { excluded: false, wait: false };
}
