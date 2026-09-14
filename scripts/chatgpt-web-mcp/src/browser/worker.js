// Browser worker : le SEUL proprietaire du profil navigateur.
//
// Il est deliberement decouple du serveur MCP (processus, unite systemd et cycle
// de vie distincts). Le MCP doit rester utile quand le navigateur est en
// AUTH_REQUIRED ou CLOUDFLARE_BLOCKED, et le backend navigateur doit pouvoir
// etre remplace sans toucher au MCP.
//
// AUTORITE DE SESSION : toute lecture de ChatGPT part d'une page authentifiee de
// CE navigateur. Aucun cookie n'est exporte, aucune seconde pile HTTP n'est
// montee a cote. Pas de furtivite, pas de rotation d'IP, pas de resolution de
// CAPTCHA : un challenge se resout a la main, par Titou, dans cette fenetre.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { BROWSER_BIN, PROFILE_DIR, STATE_DIR } from "../config.js";

const PORT = Number(process.env.CGW_BROWSER_PORT || 8797);
const HOST = "127.0.0.1";
const ORIGIN = "https://chatgpt.com";
const DISCOVERY_PATH = path.join(STATE_DIR, "discovery.json");

export const STATES = ["READY", "AUTH_REQUIRED", "CHALLENGE_REQUIRED", "CLOUDFLARE_BLOCKED", "UI_CHANGED", "ERROR"];

let browser = null;
let page = null;
let state = "ERROR";
let detail = "non demarre";
let lastCheck = null;
// Endpoints JSON reellement appelles par l'application authentifiee. On ne
// devine aucun endpoint : on note ce que le navigateur fait de lui-meme.
let observed = loadDiscovery();
// Observation suspendue pendant une saisie d identifiants. Rien de ce qui
// transite alors ne doit etre lu, meme sous forme de noms de champs.
let observePaused = false;

// Surfaces d authentification : JAMAIS observees, meme hors saisie. Un identifiant,
// un mot de passe, un code 2FA ou un jeton de session n a aucune raison d etre lu,
// et le meilleur moyen de ne pas les journaliser est de ne pas les regarder.
const NEVER_OBSERVE = /\/(auth|login|signin|session|token|sentinel|challenge|password|mfa|otp)/i;

function loadDiscovery() {
  try { return JSON.parse(fs.readFileSync(DISCOVERY_PATH, "utf8")); }
  catch { return { endpoints: {}, updated_at: null }; }
}

function saveDiscovery() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  observed.updated_at = new Date().toISOString();
  const tmp = DISCOVERY_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(observed, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, DISCOVERY_PATH);
}

function setState(next, why) {
  if (state !== next) console.log(`[worker] etat ${state} -> ${next} (${why})`);
  state = next; detail = why; lastCheck = new Date().toISOString();
}

async function launch() {
  if (browser) return;
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  browser = await puppeteer.launch({
    executablePath: BROWSER_BIN,
    headless: false,               // un vrai navigateur complet, pas un mode headless
    userDataDir: PROFILE_DIR,      // profil persistant : la session survit au redemarrage
    args: [
      "--window-size=1280,900",
      "--disable-dev-shm-usage",
      "--no-first-run",
      "--no-default-browser-check",
    ],
  });
  const pages = await browser.pages();
  page = pages[0] || await browser.newPage();

  // Observation passive du trafic JSON de l'application. C'est la seule facon
  // legitime de connaitre le contrat reel sans le supposer.
  page.on("response", async (res) => {
    try {
      if (observePaused) return;
      const url = res.url();
      if (!url.startsWith(ORIGIN)) return;
      if (NEVER_OBSERVE.test(new URL(url).pathname)) return;
      const ct = res.headers()["content-type"] || "";
      if (!ct.includes("application/json")) return;
      const u = new URL(url);
      // Motif : les identifiants sont remplaces, pour ne stocker qu'une forme.
      const pattern = u.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, "{id}");
      const entry = observed.endpoints[pattern] || { method: res.request().method(), count: 0, keys: [] };
      entry.count += 1;
      if (entry.keys.length === 0) {
        const body = await res.json().catch(() => null);
        if (body && typeof body === "object") {
          entry.keys = Array.isArray(body) ? ["<array>"] : Object.keys(body).slice(0, 40);
        }
      }
      observed.endpoints[pattern] = entry;
    } catch { /* observation best-effort, jamais bloquante */ }
  });
}

/**
 * Requete JSON authentifiee, executee DANS la page.
 *
 * Les cookies ne suffisent pas : l application joint un en-tete Authorization
 * Bearer, obtenu de son propre endpoint de session. Sans lui, /backend-api/gizmos
 * repond 401 alors que la session est parfaitement valide -- ce qui faisait
 * conclure a tort "session invite".
 *
 * Le jeton est lu dans le contexte de la page, utilise, et jamais retourne ici :
 * il ne sort pas du navigateur, n est pas journalise, n est pas persiste.
 */
async function pageFetch(target, relPath, forceToken) {
  // Le jeton est mis en cache DANS la page. Sans cela chaque lecture coutait
  // deux requetes -- session puis contenu -- ce qui doublait la charge vue par
  // ChatGPT et declenchait des 429 a repetition sur le backfill. Ralentir en
  // demandant deux fois plus n aurait aucun sens.
  return await target.evaluate(async (p, force) => {
    const now = Date.now();
    if (force || !window.__cgwTok || now > window.__cgwTokExp) {
      window.__cgwTok = "";
      try {
        const sess = await fetch("/api/auth/session", { credentials: "include" });
        if (sess.ok) {
          window.__cgwTok = (await sess.json()).accessToken || "";
          window.__cgwTokExp = now + 5 * 60 * 1000;
        }
      } catch { /* pas de jeton : on tente en cookies seuls */ }
    }
    const headers = { accept: "application/json" };
    if (window.__cgwTok) headers.authorization = "Bearer " + window.__cgwTok;
    const r = await fetch(p, { method: "GET", credentials: "include", headers });
    const text = await r.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: r.status, body, truncated: body === null ? text.slice(0, 400) : null };
  }, relPath, Boolean(forceToken));
}

/** Un 401 peut signifier un jeton expire : on le renouvelle une fois avant de conclure. */
async function pageFetchWithRenewal(target, relPath) {
  const first = await pageFetch(target, relPath, false);
  if (first && first.status === 401) return await pageFetch(target, relPath, true);
  return first;
}

async function authStatusOf(target) {
  const r = await pageFetchWithRenewal(target, "/backend-api/gizmos/bootstrap").catch(() => null);
  return r ? r.status : 0;
}

/**
 * Choisit la page REELLEMENT authentifiee parmi les onglets ouverts.
 * pages[0] n est qu une convention : le flux de connexion peut avoir ouvert un
 * autre onglet, et c est lui qui porte la session.
 */
async function pickAuthenticatedPage() {
  const all = await browser.pages();
  const candidates = all.filter((t) => {
    try { return t.url().startsWith(ORIGIN); } catch { return false; }
  });
  for (const t of candidates) {
    if (await authStatusOf(t) === 200) return { target: t, status: 200 };
  }
  return { target: null, status: candidates.length ? await authStatusOf(candidates[0]) : 0 };
}

async function probe() {
  await launch();
  try {
    // Compteurs AVANT navigation : le verdict porte sur ce que la page appelle
    // maintenant, pas sur ce qu elle a appele un jour. Sans cette photo, une
    // unique visite anonyme condamnait le worker a AUTH_REQUIRED pour toujours.
    const before = {};
    for (const [k, v] of Object.entries(observed.endpoints)) before[k] = v.count || 0;
    const res = await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded", timeout: 45000 });
    const status = res ? res.status() : 0;
    const headers = res ? res.headers() : {};
    const html = await page.content();
    const url = page.url();

    if (headers["cf-mitigated"] === "challenge" || /just a moment|verifying you are human/i.test(html)) {
      setState("CHALLENGE_REQUIRED", `challenge Cloudflare (cf-ray=${headers["cf-ray"] || "?"})`);
      return;
    }
    if (status === 403) { setState("CLOUDFLARE_BLOCKED", `HTTP 403 sur ${url}`); return; }
    if (/\/auth\/login|\/api\/auth\/signin/.test(url) || /Log in|Se connecter/.test(html) && !/data-testid/.test(html)) {
      setState("AUTH_REQUIRED", "page de connexion"); return;
    }
    // Un compte connecte fait toujours au moins un appel JSON authentifie.
    await new Promise((r) => setTimeout(r, 4000));
    saveDiscovery();
    const paths = Object.keys(observed.endpoints)
      .filter((k) => (observed.endpoints[k].count || 0) > (before[k] || 0));
    // Une session deconnectee est servie par l experience anonyme (/unauth-*).
    // C est un fait clair, pas une UI inconnue : il faut une connexion humaine,
    // pas un diagnostic de derive d interface.
    if (paths.some((p) => p.includes("/unauth"))) {
      setState("AUTH_REQUIRED", "session anonyme (endpoints /unauth-*), connexion humaine requise");
      return;
    }
    if (paths.length === 0) { setState("UI_CHANGED", "aucun appel JSON observe"); return; }

    // Test DECISIF. Un visiteur anonyme appelle lui aussi /backend-api/* : ChatGPT
    // ouvre une session invite (plan_type=guest) qui repond 200 sur
    // /backend-api/conversations avec total=0. Se contenter de "un appel
    // backend-api a ete vu" declarait donc READY sur une session non connectee.
    // /backend-api/gizmos/bootstrap, lui, exige un vrai compte : 401 sinon.
    let probeAuth = await authStatusOf(page);
    if (probeAuth !== 200) {
      const picked = await pickAuthenticatedPage();
      if (picked.target) {
        page = picked.target;       // le worker suit la session, pas l onglet d origine
        probeAuth = 200;
        console.log("[worker] bascule sur l onglet authentifie");
      } else {
        probeAuth = picked.status;
      }
    }

    if (probeAuth === 401 || probeAuth === 403) {
      setState("AUTH_REQUIRED", "session invite (gizmos/bootstrap -> " + probeAuth + "), connexion humaine requise");
      return;
    }
    if (probeAuth !== 200) {
      setState("UI_CHANGED", "reponse inattendue sur gizmos/bootstrap : " + probeAuth);
      return;
    }
    observePaused = false;
    setState("READY", "session authentifiee (gizmos/bootstrap -> 200)");
  } catch (err) {
    setState("ERROR", String(err && err.message || err).slice(0, 200));
  }
}

/**
 * Execute un fetch JSON DEPUIS la page authentifiee. Le chemin doit rester
 * relatif a chatgpt.com et etre en lecture (GET) : ni URL arbitraire, ni
 * methode d'ecriture, ni JavaScript fourni par l'appelant.
 */
async function fetchJson(relPath) {
  if (state !== "READY") throw new Error(`navigateur non pret : ${state}`);
  if (!/^\/[A-Za-z0-9._~\-/?&=%]*$/.test(relPath)) throw new Error("chemin refuse");
  return await pageFetchWithRenewal(page, relPath);
}

const routes = {
  "GET /status": async () => ({
    state, detail, last_check: lastCheck,
    browser_running: Boolean(browser),
    profile: PROFILE_DIR,
    binary: BROWSER_BIN,
    display: process.env.DISPLAY || null,
  }),
  "POST /probe": async () => { await probe(); return { state, detail }; },
  "POST /login/start": async () => {
    await launch();
    await page.goto(ORIGIN + "/auth/login", { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    observePaused = true;
    setState("AUTH_REQUIRED", "fenetre de connexion ouverte, observation reseau suspendue, action humaine attendue");
    return { state, detail, observation: "SUSPENDUE", instructions: "Se connecter a la main sur le display distant. Aucun identifiant n'est demande ici, aucun n'est lu." };
  },
  // Ouvre UNE conversation dans l interface, uniquement pour que l application
  // appelle elle-meme son endpoint de lecture et que le contrat soit observe.
  // C est de la navigation dans l app, en lecture : rien n est envoye, cree ni
  // modifie. L identifiant est contraint a un UUID, donc pas d URL arbitraire.
  "POST /observe/conversation": async (url) => {
    const id = url.searchParams.get("id") || "";
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new Error("identifiant refuse");
    if (!page) throw new Error("aucune page");
    await page.goto(ORIGIN + "/c/" + id, { waitUntil: "domcontentloaded", timeout: 45000 });
    await new Promise((r) => setTimeout(r, 6000));
    saveDiscovery();
    const seen = Object.keys(observed.endpoints).filter((k) => /\/backend-api\/conversation\//.test(k));
    return { observed_paths: seen };
  },
  "GET /pages": async () => {
    // URLs et titres des onglets, rien de plus. De quoi comprendre ou vit la
    // session sans jamais lire le contenu d une page.
    if (!browser) return { pages: [] };
    const all = await browser.pages();
    const out = [];
    for (const t of all) out.push({ url: t.url(), title: await t.title().catch(() => null) });
    return { pages: out, current: page ? page.url() : null };
  },
  "GET /peek": async () => {
    // URL et titre uniquement. Jamais le contenu de la page : c est un outil de
    // diagnostic, pas une capture de ce que Titou est en train de taper.
    if (!page) return { url: null, title: null, detail: "aucune page" };
    return { url: page.url(), title: await page.title().catch(() => null), state, observation: observePaused ? "SUSPENDUE" : "ACTIVE" };
  },
  "GET /discovery": async () => Object.assign({ observation: observePaused ? "SUSPENDUE" : "ACTIVE" }, observed),
  "POST /observe/resume": async () => { observePaused = false; return { observation: "ACTIVE" }; },
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  const key = `${req.method} ${url.pathname}`;
  res.setHeader("content-type", "application/json");
  try {
    if (routes[key]) { res.end(JSON.stringify(await routes[key](url))); return; }
    if (req.method === "GET" && url.pathname === "/fetch") {
      const p = url.searchParams.get("path") || "";
      res.end(JSON.stringify(await fetchJson(p)));
      return;
    }
    res.statusCode = 404; res.end(JSON.stringify({ error: "route inconnue" }));
  } catch (err) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: String(err && err.message || err).slice(0, 300) }));
  }
});

server.listen(PORT, HOST, () => {
  console.log(`[worker] ecoute sur ${HOST}:${PORT}`);
  probe().catch((e) => setState("ERROR", String(e.message || e)));
});

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, async () => {
    try { if (browser) await browser.close(); } catch { /* rien */ }
    process.exit(0);
  });
}
