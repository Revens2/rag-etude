#!/usr/bin/env node
// Outils de diagnostic. Meme logique que le MCP, utilisable sans client MCP.
import fs from "node:fs";
import { counters, kvGet, db } from "./db.js";
import { loadPolicy, banProject } from "./policy.js";
import { runSync, reconcileAcks } from "./sync.js";
import { BrowserSource } from "./sources/browser.js";
import { FixtureSource } from "./sources/fixture.js";
import {
  DB_PATH, QUARANTINE_DIR, PROFILE_DIR, SPOOL_QUEUE, CONVIA_VAULT_PREFIX, BROWSER_BIN,
} from "./config.js";

const browser = new BrowserSource();
const [, , cmd, ...args] = process.argv;

function print(obj) { console.log(JSON.stringify(obj, null, 2)); }

async function safe(fn, fallback) {
  try { return await fn(); } catch (err) { return Object.assign({ error: String(err && err.message || err) }, fallback || {}); }
}

/**
 * doctor distingue chaque maillon : un blocage ChatGPT ne doit pas etre confondu
 * avec un MCP casse ou une livraison ConvIA en panne.
 */
async function doctor() {
  const policy = loadPolicy();
  const bs = await safe(() => browser.status(), { state: "UNREACHABLE" });
  const disc = await safe(() => browser.discovery(), { endpoints: {} });
  const endpoints = Object.keys(disc.endpoints || {});
  const report = {
    MCP: fs.existsSync(new URL("./mcp.js", import.meta.url).pathname) ? "OK" : "KO",
    DB: fs.existsSync(DB_PATH) ? "OK" : "ABSENTE (creee au premier run)",
    Browser: bs.state || "UNREACHABLE",
    BrowserBinary: fs.existsSync(BROWSER_BIN) ? "OK " + BROWSER_BIN : "ABSENT " + BROWSER_BIN,
    Profile: fs.existsSync(PROFILE_DIR) ? "OK" : "ABSENT",
    // AUTH_REQUIRED prouve que chatgpt.com a repondu normalement : la page a ete
    // servie, elle demande juste une connexion. Le confondre avec un reseau
    // inconnu masquerait le fait que Cloudflare ne bloque pas ce navigateur.
    ChatGPTNetwork: bs.state === "CLOUDFLARE_BLOCKED" ? "BLOQUE"
      : (bs.state === "CHALLENGE_REQUIRED" ? "CHALLENGE"
      : (["READY", "AUTH_REQUIRED", "UI_CHANGED"].includes(bs.state) ? "OK" : "INCONNU")),
    Auth: bs.state === "READY" ? "OK" : (bs.state || "INCONNU"),
    ConversationEnumeration: endpoints.some((p) => /\/backend-api\/conversations$/.test(p)) ? "CONTRAT OBSERVE" : "NON OBSERVE",
    Filtering: policy.scheduled_discriminators_confirmed
      ? "ACTIF" : "FAIL-CLOSED (aucun discriminateur de tache planifiee confirme : tout part en quarantaine)",
    ProjectDenylist: policy.project_denylist_settled
      ? "TRANCHEE (" + policy.excluded_project_ids.length + " exclu(s))" : "NON TRANCHEE",
    ConvIADelivery: fs.existsSync(SPOOL_QUEUE) ? "SPOOL OK" : "SPOOL INTROUVABLE",
    VaultPrefix: CONVIA_VAULT_PREFIX,
    Quarantine: fs.existsSync(QUARANTINE_DIR)
      ? fs.readdirSync(QUARANTINE_DIR).length + " element(s)" : "vide",
    Timer: "voir: systemctl list-timers chatgpt-web-sync.timer",
  };
  print(report);
}

async function main() {
  switch (cmd) {
    case "doctor":
      return await doctor();

    case "status":
      return print({
        counters: counters(),
        last_sync_started: kvGet("last_sync_started"),
        last_sync_completed: kvGet("last_sync_completed"),
        last_success: kvGet("last_success"),
        backfill_offset: kvGet("backfill_offset", "0"),
        backfill_complete: kvGet("backfill_complete", "0") === "1",
        auth_state: (await safe(() => browser.status(), { state: "UNREACHABLE" })).state,
        last_run: db().prepare("SELECT * FROM runs ORDER BY run_id DESC LIMIT 1").get() || null,
      });

    case "browser-status":
      return print(await safe(() => browser.status(), { state: "UNREACHABLE" }));

    case "login":
      return print(await safe(() => browser.loginStart()));

    case "probe":
      return print(await safe(() => browser.probe()));

    case "discovery":
      return print(await safe(() => browser.discovery(), { endpoints: {} }));

    case "projects": {
      const res = await safe(() => browser.listProjects());
      if (Array.isArray(res)) return print({ projects: res, policy: loadPolicy().excluded_project_ids });
      return print({ error: res.error, known_projects: loadPolicy().known_projects });
    }

    case "ban-project": {
      if (!args[0]) { console.error("usage: ban-project <project_id>"); process.exit(2); }
      return print(banProject(args[0]));
    }

    case "sync-now": {
      const useFixture = args.includes("--fixture");
      const src = useFixture ? new FixtureSource() : browser;
      const budgetArg = args.find((a) => a.startsWith("--budget-ms="));
      return print(await runSync(src, {
        mode: args.includes("--backfill") ? "backfill" : "incremental",
        account: kvGet("account", "default"),
        budgetMs: budgetArg ? Number(budgetArg.split("=")[1]) : undefined,
        resume: !args.includes("--from-start"),
      }));
    }

    case "acks":
      return print(reconcileAcks());

    case "rollback":
      // Ne detruit rien : la DB, le profil et la quarantaine sont conserves pour
      // diagnostic. Seuls le timer et les services sont arretes.
      console.log([
        "sudo systemctl disable --now chatgpt-web-sync.timer",
        "sudo systemctl stop chatgpt-web-sync.service chatgpt-web-mcp.service chatgpt-web-browser.service",
        "sudo systemctl disable chatgpt-web-mcp.service chatgpt-web-browser.service",
        "# les 8 sources ConvIA historiques, le RAG et l entretien a :30 ne sont pas touches",
        "# etat conserve pour diagnostic : " + DB_PATH + ", " + PROFILE_DIR + ", " + QUARANTINE_DIR,
      ].join("\n"));
      return;

    default:
      console.log([
        "usage: chatgpt-web-mcp <commande>",
        "",
        "  doctor           diagnostic maillon par maillon",
        "  status           compteurs et dernier run",
        "  browser-status   etat du browser worker",
        "  login            ouvre la page de connexion (action humaine ensuite)",
        "  probe            reteste l acces a chatgpt.com",
        "  discovery        endpoints JSON reellement observes",
        "  projects         inventaire des Projects",
        "  ban-project <id> bannit un Project par son ID",
        "  sync-now         collecte immediate [--fixture] [--backfill] [--from-start] [--budget-ms=N]",
        "  acks             releve les accuses de reception du spool",
        "  rollback         affiche la procedure de retrait",
      ].join("\n"));
      process.exit(cmd ? 2 : 0);
  }
}

await main();
