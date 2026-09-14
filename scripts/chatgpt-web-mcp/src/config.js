// Chemins et constantes. Toute valeur volatile vient de l'environnement, avec un
// defaut verifie sur vps-etude.
import path from "node:path";

const env = process.env;

export const STATE_DIR = env.CGW_STATE_DIR || "/home/chatgptmcp/state";
export const DB_PATH = path.join(STATE_DIR, "chatgpt.db");
export const POLICY_PATH = path.join(STATE_DIR, "policy.json");
export const QUARANTINE_DIR = env.CGW_QUARANTINE_DIR || "/home/chatgptmcp/quarantine";
export const PROFILE_DIR = env.CGW_PROFILE_DIR || "/home/chatgptmcp/profile";
export const LOCK_PATH = path.join(STATE_DIR, "sync.lock");

// Outbox : le spool d'ecriture du vault (adr/0020) est deja une outbox durable
// avec accuse de reception. En reconstruire une seconde serait deux sources de
// verite pour le meme fait « la note est-elle sur Drive ».
export const SPOOL_DIR = env.CGW_SPOOL_DIR || "/srv/vault-spool";
export const SPOOL_QUEUE = path.join(SPOOL_DIR, "queue");
export const SPOOL_TMP = env.CGW_SPOOL_TMP || path.join(SPOOL_DIR, "tmp");
export const SPOOL_DONE = path.join(SPOOL_DIR, "done");
export const SPOOL_FAILED = path.join(SPOOL_DIR, "failed");

// Dossier ConvIA de la source. Doit correspondre au SourceSpec cote Windows :
// SourceSpec("chatgpt-web", "ChatGPT Web", "ChatGPT-Web", ...).
export const CONVIA_SOURCE_KEY = "chatgpt-web";
export const CONVIA_FOLDER = "ChatGPT-Web";
export const CONVIA_VAULT_PREFIX = `raw/assets/ConvIA/${CONVIA_FOLDER}`;

export const BROWSER_ENDPOINT = env.CGW_BROWSER_ENDPOINT || "http://127.0.0.1:8797";
export const BROWSER_BIN = env.CGW_BROWSER_BIN || "/home/chatgptmcp/browsers/chromium-1243/chrome-linux-arm64/chrome";
export const DISPLAY = env.CGW_DISPLAY || ":99";

// Politique de classement. Versionnee : changer la regle doit forcer un
// reclassement, pas laisser d'anciennes decisions incoherentes en base.
export const CLASSIFIER_VERSION = "cgw-relevance-v2-mots-entiers";
export const STRUCTURAL_VERSION = "cgw-structural-v1";

// Budget : la sync part a :20, l'entretien ConvIA part a :30. On arrete de
// prendre de nouveaux elements a 7 min pour finir proprement l'element courant.
export const SYNC_BUDGET_MS = Number(env.CGW_BUDGET_MS || 7 * 60 * 1000);
export const PATH_BUDGET = 240;
export const SLUG_MAX_CHARS = 48;
