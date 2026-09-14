// Filtre de pertinence. Applique UNIQUEMENT apres les exclusions structurelles.
//
// Juge le sujet principal de l'ENSEMBLE du fil, pas le titre ni les trois
// premiers messages. Un fil majoritairement technique avec quelques passages
// personnels est conserve ENTIER ; l'inverse est exclu entier. On ne decoupe
// jamais un transcript.
//
// Priorite assumee : precision du RAG > rappel. Dans le doute, quarantaine.
import { CLASSIFIER_VERSION } from "../config.js";

export const INCLUDE = "INCLUDE";
export const EXCLUDE_RELEVANCE = "EXCLUDE_RELEVANCE";
export const QUARANTINE = "QUARANTINE";

// Termes techniques. Volontairement larges : le perimetre demande couvre IA,
// dev, infra, reseau, stockage, hardware, VR, vision, 3D, secu, CI, et la
// conception/organisation d'un projet technique.
const TECH = [
  "ia","llm","gpt","claude","gemini","mistral","modele","model","agent","agents","mcp","rag",
  "prompt","embedding","token","inference","finetune","dataset",
  "code","coder","dev","developpement","python","javascript","typescript","node","rust","golang",
  "bash","shell","script","fonction","function","classe","api","sdk","librairie","framework",
  "bug","debug","erreur","exception","stacktrace","refactor","test","pytest","lint",
  "git","github","gitlab","commit","branche","merge","pull request","pr","ci","cd","pipeline",
  "docker","compose","conteneur","container","kubernetes","systemd","service","timer","cron",
  "vps","serveur","server","linux","debian","ubuntu","ssh","nginx","apache","port","firewall",
  "reseau","network","dns","ip","vpn","netbird","tailscale","wireguard","proxy","tunnel",
  "nas","stockage","storage","disque","raid","backup","sauvegarde","sqlite","postgres","mysql",
  "base de donnees","database","index","requete","query","schema",
  "hardware","cpu","gpu","ram","carte mere","pc","laptop","vram","cuda",
  "quest","vr","xr","unreal","unity","blender","3d","mesh","shader","rgb-d","depth","vision",
  "opencv","slam","pointcloud","photogrammetrie",
  "arion","convia","wiki","vault","obsidian","homelab","automatisation","workflow","scraping",
  "securite","security","vulnerabilite","cve","chiffrement","tls","certificat","auth","oauth",
  "architecture","conception","refonte","migration","deploiement","monitoring","log","logs",
];

// Termes non techniques. Ne servent JAMAIS a exclure a eux seuls : ils ne font
// que contrebalancer le signal technique.
const NON_TECH = [
  "recette","cuisine","cuisiner","repas","diner","gateau","ingredient","menu","restaurant",
  "menage","lessive","aspirateur","rangement","deco","meuble",
  "medecin","symptome","douleur","rhume","grippe","medicament","ordonnance","dentiste",
  "vacances","voyage","hotel","plage","film","serie","musique","chanson","roman",
  "cadeau","anniversaire","mariage","famille","copine","copain","ami","amie",
  "sport","foot","muscu","course a pied","yoga","meditation",
  "impots","banque","assurance","loyer","facture","credit",
];

function normalize(text) {
  return String(text || "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase();
}

// Correspondance sur MOTS ENTIERS, pas sur sous-chaines.
//
// Le comptage naif par `includes` produisait des faux positifs massifs : "ia" se
// trouve dans quantite de mots francais courants, "pc", "vr", "ip" et "3d" aussi.
// Mesure du 2026-09-09 sur des conversations reelles du compte : un fil de
// nettoyage de bouteille marquait 15 termes techniques, contre 104 et 111 pour de
// vrais fils d infrastructure. Le signal existait, il etait noye dans le bruit.
const _cache = new Map();

function isMotChar(c) {
  return (c >= "a" && c <= "z") || (c >= "0" && c <= "9");
}

// Recherche litterale insensible a la casse avec bornes [a-z0-9].
// Pas de RegExp dynamique : le terme est un litteral (pas de ReDoS).
function termRegex(term) {
  let re = _cache.get(term);
  if (!re) {
    const needle = term.toLowerCase();
    // Bornes sur caracteres alphanumeriques plutot que \b : \b coupe sur les
    // accents, ce qui ferait matcher "ia" dans "matériau".
    re = {
      test(haystack) {
        const hay = String(haystack).toLowerCase();
        let i = -1;
        while ((i = hay.indexOf(needle, i + 1)) !== -1) {
          const before = i > 0 ? hay[i - 1] : "";
          const after = i + needle.length < hay.length ? hay[i + needle.length] : "";
          if (!isMotChar(before) && !isMotChar(after)) return true;
        }
        return false;
      },
    };
    _cache.set(term, re);
  }
  return re;
}

function countTerms(haystack, terms) {
  let hits = 0;
  const seen = new Set();
  for (const term of terms) {
    if (termRegex(term).test(haystack)) { hits += 1; seen.add(term); }
  }
  return { hits, seen };
}

/**
 * Parcourt TOUT le fil, pas un echantillon : une longue conversation doit etre
 * lue assez pour que son sujet global soit celui qui decide.
 */
export function classifyRelevance(conv) {
  const userText = conv.messages.filter((m) => m.role === "user").map((m) => m.text).join("\n");
  const allText = conv.messages.map((m) => m.text).join("\n");
  const hay = normalize(conv.title + "\n" + allText);
  const hayUser = normalize(conv.title + "\n" + userText);

  const tech = countTerms(hay, TECH);
  const nonTech = countTerms(hay, NON_TECH);
  // Les messages de l'utilisateur portent le sujet reel : l'assistant peut
  // digresser techniquement dans une conversation qui ne l'est pas.
  const techUser = countTerms(hayUser, TECH);

  const chars = allText.length;
  const evidence = {
    tech_terms: tech.hits, non_tech_terms: nonTech.hits, tech_terms_user: techUser.hits,
    chars, messages: conv.messages.length,
  };

  // Un fil trop court ne porte pas assez de signal pour trancher son sujet.
  if (chars < 200 || conv.messages.length < 2) {
    return { decision: QUARANTINE, reason: "fil trop court pour juger le sujet global", evidence, version: CLASSIFIER_VERSION };
  }

  // Signal technique franc et dominant.
  if (tech.hits >= 4 && tech.hits >= nonTech.hits * 2 && techUser.hits >= 1) {
    return { decision: INCLUDE, reason: "sujet principal technique", evidence, version: CLASSIFIER_VERSION };
  }
  // Signal non technique franc et dominant : la parenthese technique ne sauve
  // pas le fil.
  if (nonTech.hits >= 3 && nonTech.hits > tech.hits) {
    return { decision: EXCLUDE_RELEVANCE, reason: "sujet principal hors technique", evidence, version: CLASSIFIER_VERSION };
  }
  if (tech.hits === 0 && nonTech.hits >= 1) {
    return { decision: EXCLUDE_RELEVANCE, reason: "aucun signal technique", evidence, version: CLASSIFIER_VERSION };
  }
  return { decision: QUARANTINE, reason: "sujet principal indetermine", evidence, version: CLASSIFIER_VERSION };
}
