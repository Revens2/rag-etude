// Source synthetique, tests uniquement.
//
// Marquee TEST de facon indelebile : chaque conversation porte un
// conversation_id prefixe `FIXTURE-`, et le publisher de test ecrit dans un
// prefixe vault distinct. Une fixture ne peut donc pas se retrouver par accident
// dans le corpus reel sans que ce soit visible dans le nom du fichier.
export const FIXTURE_PREFIX = "FIXTURE-";

function msg(id, role, text, t) {
  return {
    id,
    message: {
      author: { role },
      create_time: t,
      content: { content_type: "text", parts: [text] },
      metadata: role === "assistant" ? { model_slug: "gpt-5" } : {},
    },
  };
}

function conv(fields, turns) {
  const mapping = {};
  let parent = null;
  let last = null;
  turns.forEach((t, i) => {
    const node = msg(`n${i}`, t[0], t[1], 1750000000 + i * 60);
    mapping[node.id] = { parent, message: node.message };
    parent = node.id; last = node.id;
  });
  return {
    conversation_id: FIXTURE_PREFIX + fields.id,
    title: fields.title,
    create_time: 1750000000,
    update_time: fields.update_time || 1750000600,
    current_node: last,
    mapping,
    is_archived: fields.is_archived === undefined ? false : fields.is_archived,
    is_do_not_remember: fields.is_do_not_remember === undefined ? false : fields.is_do_not_remember,
    ...(fields.extra || {}),
  };
}

const TECH_TURNS = [
  ["user", "Mon conteneur Docker sur le VPS Linux ne demarre plus, le service systemd tombe en erreur au boot."],
  ["assistant", "Regarde `journalctl -u ton-service`. Une erreur de port ou de volume dans le compose est la cause la plus frequente ; verifie aussi le firewall et le reseau du conteneur."],
  ["user", "C'etait un port deja pris par nginx. J'ai corrige le docker-compose et commit sur la branche git."],
];

const NON_TECH_TURNS = [
  ["user", "Je cherche une recette de gateau au chocolat pour l'anniversaire de ma copine, avec des ingredients simples."],
  ["assistant", "Il te faut du chocolat, du beurre, des oeufs, du sucre et de la farine. Cuisson 25 minutes."],
  ["user", "Parfait, et pour le repas du diner je fais quoi comme menu au restaurant sinon ?"],
];

const MIXED_TECH_TURNS = [
  ["user", "Je veux refondre l'architecture de mon serveur Linux : Docker, systemd, un reverse proxy nginx et une base sqlite."],
  ["assistant", "Commence par isoler chaque service dans son conteneur, puis expose uniquement le proxy. Pense au backup de la base et au monitoring des logs."],
  ["user", "Au passage j'ai mal dormi, mais bon. Pour le deploiement je pars sur un pipeline CI github avec des tests pytest."],
  ["assistant", "Bonne approche : un job de lint, un job de test, un job de deploiement. Le tout versionne dans git."],
];

const MOSTLY_NON_TECH_TURNS = [
  ["user", "On part en vacances a la plage cet ete, je cherche un hotel pas trop cher et des idees de restaurant."],
  ["assistant", "Regarde les locations hors saison, et privilegie les hotels avec cuisine pour limiter le budget repas."],
  ["user", "Merci. Sinon j'ai un petit script python a corriger mais ca peut attendre. On fait quoi comme film ce soir ?"],
  ["assistant", "Un film leger fera l'affaire apres une journee de voyage."],
];

/**
 * Les douze cas demandes. `expect` documente l'issue attendue, ce qui rend le
 * test lisible sans dupliquer la politique dans les assertions.
 */
export const FIXTURES = [
  { name: "1-technique-normal", payload: conv({ id: "tech-normal", title: "Debug Docker systemd" }, TECH_TURNS), expect: "INCLUDE" },
  { name: "2-project-autorise", payload: conv({ id: "proj-ok", title: "Archi VPS", extra: { gizmo_id: "g-projet-autorise" } }, TECH_TURNS), expect: "INCLUDE" },
  { name: "3-mixte-majoritairement-tech", payload: conv({ id: "mixte-tech", title: "Refonte serveur" }, MIXED_TECH_TURNS), expect: "INCLUDE" },
  { name: "4-hors-tech", payload: conv({ id: "hors-tech", title: "Gateau anniversaire" }, NON_TECH_TURNS), expect: "EXCLUDE_RELEVANCE" },
  { name: "5-archive", payload: conv({ id: "archive", title: "Vieux debug docker", is_archived: true }, TECH_TURNS), expect: "EXCLUDE_ARCHIVE" },
  { name: "6-temporary-chat", payload: conv({ id: "temporaire", title: "Chat temporaire docker", is_do_not_remember: true }, TECH_TURNS), expect: "EXCLUDE_TEMPORARY" },
  { name: "7-scheduled-task", payload: conv({ id: "scheduled", title: "Veille technique quotidienne", extra: { conversation_origin: "scheduled_task", async_task_id: "task-1" } }, TECH_TURNS), expect: "EXCLUDE_SCHEDULED" },
  { name: "8-project-banni", payload: conv({ id: "proj-banni", title: "Docker dans le project banni", extra: { gizmo_id: "g-projet-banni" } }, TECH_TURNS), expect: "EXCLUDE_PROJECT" },
  { name: "9-provenance-inconnue", payload: (() => { const c = conv({ id: "inconnu", title: "Origine inconnue docker" }, TECH_TURNS); delete c.is_archived; return c; })(), expect: "QUARANTINE" },
  { name: "10-tronquee", payload: conv({ id: "tronquee", title: "Fil tronque" }, [["user", "salut"]]), expect: "QUARANTINE" },
  { name: "11-modifiee", payload: conv({ id: "tech-normal", title: "Debug Docker systemd", update_time: 1750009999 }, TECH_TURNS.concat([["assistant", "Ajout : pense aussi a verifier les logs du kernel et la conf reseau du conteneur docker."]])), expect: "INCLUDE" },
  { name: "12-hors-tech-avec-parenthese", payload: conv({ id: "parenthese", title: "Vacances et un peu de python" }, MOSTLY_NON_TECH_TURNS), expect: "EXCLUDE_RELEVANCE" },
];

export class FixtureSource {
  constructor(subset) { this.items = subset || FIXTURES; }
  async listProjects() {
    return [
      { id: "g-projet-autorise", name: "Projet autorise (FIXTURE)", conversation_count: 1 },
      { id: "g-projet-banni", name: "Projet banni (FIXTURE)", conversation_count: 1 },
    ];
  }
  // Pagination reelle : le test de pagination interrompue doit pouvoir
  // s'arreter au milieu et reprendre.
  async listConversations(offset, limit) {
    const off = offset || 0;
    const lim = limit || 3;
    const slice = this.items.slice(off, off + lim);
    return {
      items: slice.map((f) => ({
        conversation_id: f.payload.conversation_id,
        title: f.payload.title,
        update_time: f.payload.update_time,
      })),
      offset: off, limit: lim, total: this.items.length,
      has_more: off + lim < this.items.length,
    };
  }
  async getConversation(id) {
    const found = this.items.find((f) => f.payload.conversation_id === id);
    if (!found) throw new Error("conversation fixture inconnue : " + id);
    return found.payload;
  }
}
