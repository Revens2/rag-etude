// Politique persistante. N'est JAMAIS remise a zero automatiquement : un
// inventaire de Projects qui echoue ne doit pas debannir un Project.
import fs from "node:fs";
import path from "node:path";
import { POLICY_PATH, STATE_DIR } from "./config.js";

const DEFAULT_POLICY = {
  version: 1,
  // Denylist par ID. Le nom ne peut pas servir de cle : un Project renomme
  // resterait banni, deux homonymes ne seraient pas confondus.
  excluded_project_ids: [],
  project_denylist_settled: false,
  known_projects: [],
  // Aucun discriminateur de tache planifiee n'est confirme tant qu'il n'a pas
  // ete OBSERVE sur des donnees reelles. Fail-closed par defaut.
  scheduled_discriminators_confirmed: false,
  signals: {
    archive: [{ path: "is_archived", truthy: true }],
    temporary: [
      { path: "is_do_not_remember", truthy: true },
      { path: "conversation_origin", equals: "temporary" },
    ],
    scheduled: [],
    scheduled_discriminator_paths: [],
  },
};

export function loadPolicy() {
  try {
    const raw = fs.readFileSync(POLICY_PATH, "utf8");
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_POLICY, ...parsed, signals: { ...DEFAULT_POLICY.signals, ...(parsed.signals || {}) } };
  } catch {
    return structuredClone(DEFAULT_POLICY);
  }
}

export function savePolicy(policy) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = path.join(STATE_DIR, ".policy.json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(policy, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, POLICY_PATH);
  return policy;
}

export function banProject(projectId) {
  const p = loadPolicy();
  if (!projectId) throw new Error("project_id vide");
  if (!p.excluded_project_ids.includes(projectId)) p.excluded_project_ids.push(projectId);
  p.project_denylist_settled = true;
  return savePolicy(p);
}
