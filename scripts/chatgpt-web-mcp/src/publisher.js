// Publication ConvIA, via le spool d'ecriture du vault (adr/0020).
//
// POURQUOI PAS D'OUTBOX MAISON : le spool EST deja une outbox durable avec
// accuse de reception. Une intention deposee dans queue/ finit dans done/ (recu
// `ok`) ou failed/ (recu `echec`), et l'id sert de cle d'idempotence cote
// pousseur. En construire une seconde donnerait deux sources de verite pour le
// meme fait -- « la note est-elle vraiment sur Drive » -- et c'est exactement le
// genre de divergence qui produit des doublons.
//
// Le MCP n'ecrit donc jamais dans le miroir ni sur Drive : il depose une
// intention, et attend l'ACK.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  SPOOL_QUEUE, SPOOL_TMP, SPOOL_DONE, SPOOL_FAILED, CONVIA_VAULT_PREFIX,
} from "./config.js";
import { buildFilename, renderMarkdown } from "./canonical.js";

function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

export function vaultPathFor(conv) {
  return CONVIA_VAULT_PREFIX + "/" + buildFilename(conv, CONVIA_VAULT_PREFIX.length);
}

/**
 * Depose une intention d'ecriture. Atomique : le fichier est ecrit dans tmp/
 * puis renomme dans queue/, donc le pousseur ne peut jamais lire une intention
 * a moitie ecrite.
 * @returns {{spool_id:string, vault_path:string, content_hash:string}}
 */
export function publish(conv, exportedAt, options) {
  const opts = options || {};
  const vaultPath = opts.vaultPath || vaultPathFor(conv);
  const markdown = renderMarkdown(conv, exportedAt);
  const buf = Buffer.from(markdown, "utf8");

  // L'id derive de l'identite et du hash de contenu : redeposer exactement la
  // meme ecriture est un no-op cote pousseur (il voit done/<id>.json), et une
  // conversation modifiee produit un nouvel id donc une vraie mise a jour.
  const spoolId = crypto.createHash("sha256")
    .update(conv.identity + "|" + sha256(buf)).digest("hex").slice(0, 12);

  const intention = {
    id: spoolId,
    version: 1,
    op: "update", // update : etat final, tolere que la note existe deja
    path: vaultPath,
    contenu_b64: buf.toString("base64"),
    // PAS de sha256_attendu / md5_attendu. Ces champs sont un jeton de
    // concurrence optimiste : ils decrivent la note TELLE QU ELLE ETAIT quand on
    // l a lue, pour que le pousseur refuse d ecraser une edition concurrente.
    // Y mettre le hash du NOUVEAU contenu fait echouer chaque ecriture en
    // "conflit" (mesure le 2026-09-09 sur le canary). Nous sommes seul
    // redacteur de ChatGPT-Web/** et notre idempotence tient deja au
    // content_hash et a l id d intention : l etat final s applique sans CAS.
    origine: "chatgpt-web-mcp",
  };

  fs.mkdirSync(SPOOL_TMP, { recursive: true });
  const tmp = path.join(SPOOL_TMP, spoolId + ".json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(intention), { mode: 0o660 });
  fs.renameSync(tmp, path.join(SPOOL_QUEUE, spoolId + ".json"));
  return { spool_id: spoolId, vault_path: vaultPath, content_hash: "sha256:" + sha256(buf) };
}

/**
 * Etat d'une intention : DELIVERY_PENDING tant qu'elle est en file, ACKED quand
 * le pousseur a confirme l'ecriture sur Drive, ERROR s'il l'a refusee.
 */
export function ackState(spoolId) {
  if (!spoolId) return "UNKNOWN";
  if (fs.existsSync(path.join(SPOOL_DONE, spoolId + ".json"))) return "ACKED";
  if (fs.existsSync(path.join(SPOOL_FAILED, spoolId + ".json"))) return "ERROR";
  if (fs.existsSync(path.join(SPOOL_QUEUE, spoolId + ".json"))) return "DELIVERY_PENDING";
  return "UNKNOWN";
}

export function ackError(spoolId) {
  try {
    const raw = fs.readFileSync(path.join(SPOOL_FAILED, spoolId + ".json"), "utf8");
    return String(JSON.parse(raw).motif || "echec sans motif");
  } catch { return ""; }
}

/**
 * Retrait propre d'un document devenu non eligible (archive apres coup, deplace
 * dans le Project banni, reconnu comme tache planifiee). Passe par le meme
 * spool : c'est le seul mecanisme d'ecriture supporte.
 */
export function unpublish(vaultPath) {
  const spoolId = crypto.createHash("sha256").update("delete|" + vaultPath).digest("hex").slice(0, 12);
  const intention = { id: spoolId, version: 1, op: "delete", path: vaultPath, origine: "chatgpt-web-mcp" };
  fs.mkdirSync(SPOOL_TMP, { recursive: true });
  const tmp = path.join(SPOOL_TMP, spoolId + ".json.tmp");
  fs.writeFileSync(tmp, JSON.stringify(intention), { mode: 0o660 });
  fs.renameSync(tmp, path.join(SPOOL_QUEUE, spoolId + ".json"));
  return { spool_id: spoolId, vault_path: vaultPath };
}
