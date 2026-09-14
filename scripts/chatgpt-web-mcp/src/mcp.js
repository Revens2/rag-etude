// Serveur MCP. Reste utile meme quand le navigateur est indisponible :
// l'etat, la policy, les compteurs, la quarantaine et la livraison ConvIA ne
// dependent pas de la session ChatGPT.
//
// AUCUN outil n'expose de shell, d'URL arbitraire, de JavaScript arbitraire, de
// cookie, de localStorage ni de secret. Les operations longues rendent un
// job_id.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import { db, counters, kvGet, kvSet } from "./db.js";
import { loadPolicy, banProject } from "./policy.js";
import { runSync, reconcileAcks } from "./sync.js";
import { BrowserSource } from "./sources/browser.js";
import { FixtureSource } from "./sources/fixture.js";
import { toCanonical } from "./canonical.js";
import { classifyStructural } from "./filters/structural.js";
import { classifyRelevance } from "./filters/relevance.js";
import {
  QUARANTINE_DIR, CONVIA_SOURCE_KEY, CONVIA_VAULT_PREFIX, DB_PATH,
} from "./config.js";

const browser = new BrowserSource();

// --- jobs ------------------------------------------------------------------
// Une sync peut durer plusieurs minutes : l'appel MCP rend immediatement un
// job_id et le client interroge chatgpt_sync_status.
const jobs = new Map();

function startJob(kind, fn) {
  const id = kind + "-" + Date.now().toString(36);
  const job = { job_id: id, kind, state: "RUNNING", started_at: new Date().toISOString(), result: null, error: null };
  jobs.set(id, job);
  Promise.resolve()
    .then(fn)
    .then((result) => { job.state = "DONE"; job.result = result; })
    .catch((err) => { job.state = "FAILED"; job.error = String(err && err.message || err).slice(0, 400); })
    .finally(() => { job.ended_at = new Date().toISOString(); });
  return job;
}

function ok(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

async function browserStatus() {
  try { return await browser.status(); }
  catch (err) {
    return { state: "ERROR", detail: "worker injoignable : " + String(err && err.message || err).slice(0, 160) };
  }
}

const server = new McpServer({ name: "chatgpt-web-mcp", version: "1.0.0" });

server.registerTool("chatgpt_health", {
  description: "Sante globale du service : MCP, base, navigateur, livraison ConvIA.",
  inputSchema: {},
}, async () => {
  const bs = await browserStatus();
  return ok({
    mcp: "OK",
    db: fs.existsSync(DB_PATH) ? "OK" : "ABSENTE",
    browser: bs.state,
    convia_source: CONVIA_SOURCE_KEY,
    convia_prefix: CONVIA_VAULT_PREFIX,
    counters: counters(),
    policy_settled: loadPolicy().project_denylist_settled,
    scheduled_discriminators_confirmed: loadPolicy().scheduled_discriminators_confirmed,
  });
});

server.registerTool("chatgpt_session_status", {
  description: "Etat d'authentification de la session ChatGPT.",
  inputSchema: {},
}, async () => {
  const bs = await browserStatus();
  return ok({
    auth_state: bs.state,
    detail: bs.detail,
    last_check: bs.last_check || null,
    relogin: "chatgpt_login_start puis connexion manuelle sur le display distant",
  });
});

server.registerTool("chatgpt_browser_status", {
  description: "Etat du browser worker : processus, profil, binaire, display.",
  inputSchema: {},
}, async () => ok(await browserStatus()));

server.registerTool("chatgpt_login_start", {
  description: "Ouvre la page de connexion dans le navigateur du VPS. Ne demande jamais de mot de passe ni de code : la connexion se fait a la main sur le display distant.",
  inputSchema: {},
}, async () => {
  try { return ok(await browser.loginStart()); }
  catch (err) { return ok({ error: String(err && err.message || err) }); }
});

server.registerTool("chatgpt_projects_list", {
  description: "Inventaire des Projects ChatGPT : id, nom, volume. Sert a designer le Project a bannir.",
  inputSchema: {},
}, async () => {
  const policy = loadPolicy();
  try {
    const projects = await browser.listProjects();
    const p = loadPolicy();
    p.known_projects = projects;
    fs.writeFileSync(path.join(path.dirname(DB_PATH), "projects.json"), JSON.stringify(projects, null, 2), { mode: 0o600 });
    return ok({ projects, excluded_project_ids: p.excluded_project_ids, settled: p.project_denylist_settled });
  } catch (err) {
    return ok({
      error: String(err && err.message || err),
      known_projects: policy.known_projects,
      excluded_project_ids: policy.excluded_project_ids,
      settled: policy.project_denylist_settled,
    });
  }
});

server.registerTool("chatgpt_project_ban", {
  description: "Enregistre durablement l'ID d'un Project a exclure. Jamais remis a zero automatiquement.",
  inputSchema: { project_id: z.string().min(1).describe("ID technique du Project, pas son nom") },
}, async ({ project_id }) => {
  const p = banProject(project_id);
  return ok({ excluded_project_ids: p.excluded_project_ids, settled: p.project_denylist_settled });
});

server.registerTool("chatgpt_conversations_list", {
  description: "Inventaire pagine des conversations. Lecture seule.",
  inputSchema: {
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(28),
  },
}, async ({ offset, limit }) => {
  try { return ok(await browser.listConversations(offset, limit)); }
  catch (err) { return ok({ error: String(err && err.message || err), items: [] }); }
});

server.registerTool("chatgpt_conversation_get", {
  description: "Metadonnees et verdict de filtrage d'une conversation. Ne renvoie pas le transcript integral.",
  inputSchema: { conversation_id: z.string().min(1) },
}, async ({ conversation_id }) => {
  try {
    const payload = await browser.getConversation(conversation_id);
    const conv = toCanonical(payload, { account: kvGet("account", "default") });
    const policy = loadPolicy();
    return ok({
      identity: conv.identity,
      title: conv.title,
      project_id: conv.project_id,
      created_at: conv.created_at,
      updated_at: conv.updated_at,
      message_count: conv.messages.length,
      models: conv.models,
      structural: classifyStructural(payload, policy),
      relevance: classifyRelevance(conv),
    });
  } catch (err) { return ok({ error: String(err && err.message || err) }); }
});

server.registerTool("chatgpt_sync_start", {
  description: "Demarre une collecte. Rend un job_id. Le meme verrou que le timer empeche toute collecte concurrente.",
  inputSchema: {
    mode: z.enum(["incremental", "backfill"]).default("incremental"),
    source: z.enum(["browser", "fixture"]).default("browser"),
    budget_ms: z.number().int().min(0).optional(),
  },
}, async ({ mode, source, budget_ms }) => {
  const src = source === "fixture" ? new FixtureSource() : browser;
  const job = startJob("sync", () => runSync(src, {
    mode,
    account: kvGet("account", "default"),
    budgetMs: budget_ms,
    resume: mode === "backfill",
  }));
  return ok({ job_id: job.job_id, state: job.state, source });
});

server.registerTool("chatgpt_sync_status", {
  description: "Etat d'un job de collecte, ou du dernier run si job_id est omis.",
  inputSchema: { job_id: z.string().optional() },
}, async ({ job_id }) => {
  if (job_id) {
    const job = jobs.get(job_id);
    return ok(job || { error: "job inconnu" });
  }
  const last = db().prepare("SELECT * FROM runs ORDER BY run_id DESC LIMIT 1").get();
  return ok({
    last_run: last || null,
    last_sync_started: kvGet("last_sync_started"),
    last_sync_completed: kvGet("last_sync_completed"),
    last_success: kvGet("last_success"),
    backfill_offset: kvGet("backfill_offset", "0"),
    backfill_complete: kvGet("backfill_complete", "0") === "1",
    counters: counters(),
    jobs: [...jobs.values()].map((j) => ({ job_id: j.job_id, kind: j.kind, state: j.state })),
  });
});

server.registerTool("chatgpt_sync_cancel", {
  description: "Demande l'arret d'un job de collecte.",
  inputSchema: { job_id: z.string().min(1) },
}, async ({ job_id }) => {
  const job = jobs.get(job_id);
  if (!job) return ok({ error: "job inconnu" });
  job.cancel_requested = true;
  return ok({ job_id, state: job.state, cancel_requested: true });
});

server.registerTool("chatgpt_quarantine_list", {
  description: "Conversations mises en quarantaine, avec le motif. La quarantaine vit hors ConvIA, hors Vault et hors Drive.",
  inputSchema: { limit: z.number().int().min(1).max(200).default(50) },
}, async ({ limit }) => {
  let files = [];
  try { files = fs.readdirSync(QUARANTINE_DIR).slice(0, limit); } catch { files = []; }
  const items = files.map((f) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(QUARANTINE_DIR, f), "utf8"));
      return {
        identity: raw.identity,
        title: raw.title,
        project_id: raw.project_id,
        structural_reason: raw.verdict && raw.verdict.structural && raw.verdict.structural.reason,
        relevance_reason: raw.verdict && raw.verdict.relevance && raw.verdict.relevance.reason,
        quarantined_at: raw.quarantined_at,
      };
    } catch { return { file: f, error: "illisible" }; }
  });
  return ok({ directory: QUARANTINE_DIR, count: items.length, items });
});

server.registerTool("chatgpt_convia_status", {
  description: "Etat de la livraison vers ConvIA : compteurs, accuses de reception du spool, chemin de publication.",
  inputSchema: {},
}, async () => {
  const acks = reconcileAcks();
  const rows = db().prepare(
    "SELECT publication_state, COUNT(*) n FROM conversations GROUP BY publication_state",
  ).all();
  return ok({
    convia_source: CONVIA_SOURCE_KEY,
    vault_prefix: CONVIA_VAULT_PREFIX,
    publication_states: rows,
    acks_this_call: acks,
    counters: counters(),
  });
});

const transport = new StdioServerTransport();
await server.connect(transport);
