// Forme canonique d'une conversation ChatGPT, partagee par toutes les sources.
//
// C'est LE point de factorisation demande : la source export (chaine Windows) et
// la source navigateur (ce MCP) produisent le meme objet, donc le meme Markdown,
// donc les memes invariants ConvIA. Une divergence de rendu entre les deux
// creerait deux documents pour une seule conversation.
import crypto from "node:crypto";
import { CONVIA_SOURCE_KEY, PATH_BUDGET, SLUG_MAX_CHARS } from "./config.js";

const ROLE_MAP = { user: "user", assistant: "assistant", system: "system", tool: "assistant" };
// Memes intitules que convia/render/markdown.py cote Windows : un lecteur ne doit
// pas pouvoir deviner quel collecteur a produit le document.
const ROLE_HEADING = { user: "👤 User", assistant: "🤖 Assistant", system: "⚙️ System" };

export function stamp(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const d = new Date(n * 1000);
  return Number.isNaN(d.getTime()) ? null : d;
}

function iso(d) { return d ? d.toISOString() : null; }

// --- branche canonique -----------------------------------------------------
// Sans ca, une conversation regeneree cinq fois exporterait les cinq reponses
// comme si elles avaient toutes ete dites. On remonte de current_node vers la
// racine : c'est exactement ce que l'utilisateur voit dans l'interface.
export function currentBranch(mapping, currentNode) {
  const chain = [];
  const seen = new Set();
  let id = currentNode || deepestLeaf(mapping);
  while (id && mapping[id] && !seen.has(id)) {
    seen.add(id);
    chain.push({ id, node: mapping[id] });
    id = mapping[id].parent;
  }
  chain.reverse();
  return chain;
}

function deepestLeaf(mapping) {
  let bestId = null;
  let bestAt = -1;
  for (const [id, node] of Object.entries(mapping || {})) {
    const at = Number((node && node.message && node.message.create_time) || 0) || 0;
    if (at > bestAt) { bestId = id; bestAt = at; }
  }
  return bestId;
}

function partsText(message) {
  const content = (message && message.content) || {};
  const type = content.content_type;
  if (type === "text" || type === "multimodal_text" || type === "user_editable_context") {
    return (content.parts || []).filter((p) => typeof p === "string").join("\n\n").trim();
  }
  if (type === "code") return String(content.text || "").trim();
  return "";
}

function isHidden(message) {
  return Boolean(message && message.metadata && message.metadata.is_visually_hidden_from_conversation);
}

/**
 * Payload brut ChatGPT (schema d'export) -> conversation canonique.
 * Le payload est une donnee non fiable : rien n'en est execute ni interprete.
 */
export function toCanonical(payload, options) {
  const account = (options && options.account) || "";
  const conversationId = String(payload.conversation_id || payload.id || "");
  const messages = [];
  const models = [];

  // Deux formes coexistent selon l endpoint.
  //
  // -  : liste PLATE, deja resolue par le serveur sur la branche
  //   consultable. C est ce que rend /backend-api/conversations/{id}. On la
  //   prend telle quelle : le serveur fait autorite sur la branche active, et
  //   reconstruire un arbre qu il a deja resolu ne pourrait qu introduire des
  //   divergences.
  // -  : arbre parent/enfant, forme des exports. On remonte alors de
  //   current_node vers la racine pour ne garder que la branche active.
  const flat = Array.isArray(payload.messages) ? payload.messages : null;
  const entries = flat
    ? flat.map((m) => ({ id: m.id, node: { message: m } }))
    : currentBranch(payload.mapping || {}, payload.current_node);

  for (const entry of entries) {
    const m = entry.node && entry.node.message;
    if (!m || isHidden(m)) continue;
    const role = ROLE_MAP[(m.author && m.author.role) || ""] || "";
    if (!role) continue;
    const text = partsText(m);
    if (!text) continue;
    const model = role === "assistant" ? String((m.metadata && m.metadata.model_slug) || "") : "";
    if (model && !models.includes(model)) models.push(model);
    messages.push({ message_id: entry.id, role, timestamp: stamp(m.create_time), model, text });
  }
  return {
    source_key: CONVIA_SOURCE_KEY,
    account,
    conversation_id: conversationId,
    identity: CONVIA_SOURCE_KEY + ":" + (account || "default") + ":" + conversationId,
    title: String(payload.title || "Conversation ChatGPT"),
    project_id: String(payload.gizmo_id || payload.conversation_template_id || ""),
    created_at: stamp(payload.create_time),
    updated_at: stamp(payload.update_time),
    models,
    messages,
    // page_info.has_next_page : le fil continue au-dela de ce qui a ete lu.
    // On le porte explicitement plutot que de publier un extrait comme s il
    // etait la conversation entiere.
    truncated: Boolean(payload.page_info && payload.page_info.has_next_page),
    raw: payload,
  };
}

// --- hash canonique --------------------------------------------------------
// Porte sur le contenu et les metadonnees qui changent le document, jamais sur
// l'heure de collecte : sinon chaque run reecrirait tout pour rien.
export function contentHash(conv) {
  const h = crypto.createHash("sha256");
  h.update(conv.conversation_id + "\n");
  h.update((conv.title || "") + "\n");
  h.update((conv.project_id || "") + "\n");
  h.update((iso(conv.created_at) || "") + "\n");
  for (const m of conv.messages) {
    h.update(m.message_id + " " + m.role + " " + (iso(m.timestamp) || "") + " " + m.model + " " + m.text + "\n");
  }
  return "sha256:" + h.digest("hex");
}

// --- rendu Markdown --------------------------------------------------------
function yamlScalar(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return String(v);
  if (typeof v === "boolean") return v ? "true" : "false";
  return "'" + String(v).split("'").join("''") + "'";
}

function yamlBlock(obj) {
  const lines = [];
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (Array.isArray(v)) {
      if (v.length === 0) { lines.push(k + ": []"); continue; }
      lines.push(k + ":");
      for (const item of v) lines.push("- " + yamlScalar(item));
    } else {
      lines.push(k + ": " + yamlScalar(v));
    }
  }
  return lines.join("\n");
}

export function renderMarkdown(conv, exportedAt) {
  const front = {
    source: CONVIA_SOURCE_KEY,
    session_id: conv.conversation_id,
    title: conv.title,
    created_at: iso(conv.created_at),
    updated_at: iso(conv.updated_at),
    exported_at: exportedAt.toISOString(),
    models: conv.models,
    message_count: conv.messages.length,
    tool_call_count: 0,
    status: "ok",
    extraction_confidence: "high",
    source_files: ["chatgpt-web:live"],
    conversation_id: conv.conversation_id,
    identity: conv.identity,
    content_hash: contentHash(conv),
    collector: "chatgpt-web-mcp",
  };
  if (conv.project_id) front.project_id = conv.project_id;

  const body = ["# " + conv.title, ""];
  for (const m of conv.messages) {
    const heading = ROLE_HEADING[m.role] || m.role;
    let suffix = "";
    if (m.timestamp) suffix += " — " + iso(m.timestamp).slice(0, 19).replace("T", " ");
    if (m.model) suffix += " · " + m.model;
    body.push("## " + heading + suffix, "", m.text.trim(), "");
  }
  return "---\n" + yamlBlock(front) + "\n---\n\n" + body.join("\n").trimEnd() + "\n";
}

// --- nom de fichier --------------------------------------------------------
const NON_SLUG = /[^a-z0-9]+/g;
const COMBINING = /[̀-ͯ]/g;
const RESERVED = new Set(["con", "prn", "aux", "nul"]);

export function slugify(text, maxChars) {
  const limit = maxChars || SLUG_MAX_CHARS;
  let s = String(text || "").normalize("NFKD").replace(COMBINING, "").toLowerCase();
  s = s.replace(NON_SLUG, "-").replace(/^-+|-+$/g, "").slice(0, limit).replace(/^-+|-+$/g, "");
  if (!s || RESERVED.has(s)) s = ("conversation-" + s).replace(/-+$/, "");
  return s;
}

export function buildFilename(conv, dirLen) {
  const d = conv.created_at || conv.updated_at || new Date();
  const datePrefix = d.toISOString().slice(0, 10);
  const suffix = (conv.conversation_id || "unknown").split("-").join("").slice(0, 8) || "unknown";
  const budget = PATH_BUDGET - dirLen - datePrefix.length - suffix.length - 5 - 1;
  const maxSlug = Math.max(8, Math.min(SLUG_MAX_CHARS, budget));
  return datePrefix + "_" + slugify(conv.title, maxSlug) + "_" + suffix + ".md";
}
