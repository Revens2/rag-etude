// Source navigateur. Ne connait AUCUN endpoint en dur : elle n'utilise que les
// chemins reellement observes par le worker sur le trafic de l'application
// authentifiee, enregistres dans discovery.json.
//
// Tant qu'un chemin d'inventaire n'a pas ete observe, cette source echoue
// explicitement au lieu de deviner une URL.
import { BROWSER_ENDPOINT } from "../config.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Espacement minimal entre deux lectures. Le backfill a pris un 429 en
// enchainant 129 fils d affilee : un 429 n est pas un obstacle a contourner,
// c est une demande de ralentir, et on la respecte.
const MIN_INTERVAL_MS = Number(process.env.CGW_MIN_INTERVAL_MS || 1200);
let lastCall = 0;

async function pace() {
  const wait = lastCall + MIN_INTERVAL_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastCall = Date.now();
}

async function call(pathname, params) {
  const url = new URL(pathname, BROWSER_ENDPOINT);
  for (const [k, v] of Object.entries(params || {})) url.searchParams.set(k, v);
  const res = await fetch(url, { method: pathname === "/fetch" || pathname === "/status" || pathname === "/discovery" ? "GET" : "POST" });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error || "worker: HTTP " + res.status);
  return body;
}

export class BrowserSource {
  constructor() {
    // Les drapeaux structurels (is_archived, is_temporary_chat,
    // is_automation_conversation, gizmo_id) vivent sur l ITEM D INVENTAIRE, pas
    // sur le detail du fil. Sans ce cache, le classifieur ne les trouve pas et
    // met tout en quarantaine -- ce qui est le bon reflexe, mais pour une
    // mauvaise raison.
    this._meta = new Map();
  }

  async status() { return await call("/status"); }
  async probe() { return await call("/probe"); }
  async loginStart() { return await call("/login/start"); }
  async discovery() { return await call("/discovery"); }

  async _endpoint(kind) {
    const disc = await this.discovery();
    const patterns = Object.keys(disc.endpoints || {});
    const wanted = {
      // Le motif est reconnu sur ce que l'application appelle vraiment, pas sur
      // une URL supposee.
      conversations: (p) => /\/backend-api\/conversations$/.test(p),
      // Pluriel : l application lit un fil via /backend-api/conversations/{id}.
      // Le singulier /backend-api/conversation/* sert a l envoi de messages, que
      // ce collecteur n appelle jamais.
      conversation: (p) => /\/backend-api\/conversations\/\{id\}$/.test(p),
      projects: (p) => /\/backend-api\/(gizmos|projects)/.test(p),
    }[kind];
    const found = patterns.find(wanted);
    if (!found) {
      throw new Error(
        `aucun endpoint '${kind}' observe. Naviguer dans l'interface avec le worker actif pour que le contrat soit observe, puis reessayer.`,
      );
    }
    return found;
  }

  async listConversations(offset, limit) {
    const base = await this._endpoint("conversations");
    const r = await call("/fetch", { path: `${base}?offset=${offset || 0}&limit=${limit || 28}&order=updated` });
    if (r.status !== 200 || !r.body) throw new Error("inventaire refuse : HTTP " + r.status);
    const items = r.body.items || [];
    for (const c of items) {
      const id = c.id || c.conversation_id;
      if (id) this._meta.set(id, c);
    }
    return {
      items: items.map((c) => ({ conversation_id: c.id || c.conversation_id, title: c.title, update_time: c.update_time })),
      offset: offset || 0, limit: limit || 28,
      total: r.body.total !== undefined ? r.body.total : null,
      has_more: items.length > 0 && (r.body.total === undefined || (offset || 0) + items.length < r.body.total),
    };
  }

  async getConversation(id) {
    const base = await this._endpoint("conversation");
    let r = null;
    // Reprise sur 429/503 avec attente croissante. Bornee : au-dela, on laisse
    // le fil non traite plutot que d insister -- il reviendra au run suivant.
    for (let essai = 0; essai < 4; essai += 1) {
      await pace();
      r = await call("/fetch", { path: base.replace("{id}", id) });
      if (r.status !== 429 && r.status !== 503) break;
      await sleep(5000 * Math.pow(2, essai));
    }
    if (r.status !== 200 || !r.body) throw new Error("lecture refusee : HTTP " + r.status);
    const meta = this._meta.get(id) || {};
    // Le detail apporte le contenu (mapping, current_node) ; l inventaire apporte
    // les drapeaux structurels. Les drapeaux passent EN DERNIER : sur ce point,
    // l inventaire fait autorite.
    return {
      conversation_id: id,
      ...r.body,
      is_archived: meta.is_archived,
      is_temporary_chat: meta.is_temporary_chat,
      is_do_not_remember: meta.is_do_not_remember,
      is_automation_conversation: meta.is_automation_conversation,
      async_status: meta.async_status,
      gizmo_id: meta.gizmo_id !== undefined ? meta.gizmo_id : r.body.gizmo_id,
      conversation_origin: meta.conversation_origin,
    };
  }

  async listProjects() {
    const base = await this._endpoint("projects");
    const r = await call("/fetch", { path: base });
    if (r.status !== 200 || !r.body) throw new Error("inventaire Projects refuse : HTTP " + r.status);
    const raw = r.body.items || r.body.gizmos || [];
    return raw.map((g) => {
      const res = g.resource || g;
      const gizmo = res.gizmo || res;
      return { id: gizmo.id || res.id, name: (gizmo.display && gizmo.display.name) || gizmo.name || "", conversation_count: res.conversation_count === undefined ? null : res.conversation_count };
    });
  }
}
