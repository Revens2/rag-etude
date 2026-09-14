"""Publisher ConvIA : copie Drive -> RAG (remote `convia-rag:ConvIA`).

Responsabilite UNIQUE, decouplee de convia-sanitize.service (commit 2026-09-07,
mission 4) : le sanitizer finit des que la sanitization est terminee ; la
publication vers le RAG est declenchee separement par
`convia-publish.service` (OnSuccess= du sanitizer) et ne le bloque jamais.

Copies realisees (jamais `sync`, aucune suppression distante automatique) :

  1. racine `convia:` (fichiers assainis) -> `convia-rag:ConvIA`, hors
     `.raw/`, `Trait*/`, `traiter/` ; `--fast-list` mesure 2x plus rapide sur
     cet arbre a exclusions profondes (benchmark 2026-09-07 : dry-run 15.5 s ->
     7.2 s). Les autres copies gardent le comportement de reference.
  2. `convia:Traité` -> `convia-rag:ConvIA` (conversations deplacees par le
     moteur d'analyse) ; `--fast-list` n'apporte pas de gain mesure sur cet
     arbre plat (44 s vs 35 s) -> non applique.

Les ECRITURES rclone ne sont pas rejouees au niveau applicatif (une copie
partielle rejouee peut dupliquer ; rclone gere ses propres retries internes) :
un echec fait echouer l'unite -> OnFailure notifie Telegram.

EXCEPTION unique (2026-09-08, incident "corrupted on transfer") : si la source
a mute PENDANT la copie (conflit d'ecrivain actif, rclone a deja epuise ses
retries internes), rejouer immediatement ne sert a rien. La copie fautive est
alors marquee `status=deferred` : on NE rejoue PAS l'ecriture dans ce run, on
poursuit les autres copies, on consomme le snapshot (les copies sont full-tree :
la passe suivante converge le fichier mute sans rien perdre) et l'unite sort
en 0. Echouer bruyamment pour une course auto-resolue ne produirait que de la
fatigue d'alerte ; le journal garde la trace complete (grep "deferred").

Journalisation : une ligne compacte par copie + une ligne de synthese. Pas de
contenu de conversation, pas de token, pas de chemins inutiles.
"""

from __future__ import annotations

import argparse
import os
import re
import subprocess
import sys
import time
from pathlib import Path

try:  # meme repertoire que redact.py en production (/opt/convia-sanitize)
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from redact import SECRET_PATTERNS, marker as _redact_marker  # noqa: E402
except Exception:  # pragma: no cover - import standalone improbable
    SECRET_PATTERNS = []
    _redact_marker = lambda fam: "[REDACTED:%s]" % fam

REMOTE = os.environ.get("CONVIA_REMOTE", "convia:")
DEST = os.environ.get("CONVIA_RAG_REMOTE", "convia-rag:ConvIA")
# Demandes durables posees par le sanitizer (mission 5) : publier seulement
# quand une mutation a eu lieu, jamais sur un no-op. Lue a CHAQUE appel (pas a
# l'import) : les tests surchargent via l'environnement.
SPOOL_DEFAULT = "/var/lib/convia/publish-requests"


def _publish_spool() -> Path:
    return Path(os.environ.get("CONVIA_PUBLISH_SPOOL", SPOOL_DEFAULT))


def snapshot_requests() -> list[Path]:
    """Demandes presentes au DEMARRAGE de ce publish (ordre stable)."""
    try:
        return sorted(p for p in _publish_spool().iterdir() if p.is_file())
    except FileNotFoundError:
        return []


def _drop_requests(requests: list[Path]) -> int:
    """Supprime EXACTEMENT les demandes du snapshot. Une demande creee pendant
    le publish (nouvelle mutation) reste pour la passe suivante."""
    removed = 0
    for req in requests:
        try:
            req.unlink()
            removed += 1
        except FileNotFoundError:
            pass
    return removed
ROOT_EXCLUDES = [
    "--exclude", ".raw/**",
    "--exclude", "Trait*/**",
    "--exclude", "traiter/**",
]
_TRANSFERS = ["--transfers", "4", "--checkers", "8"]
# Stats capturees (pipe -> journal une ligne), pas de flot dans journald.
# L'analyse de ces lignes est best-effort : si rclone ne les emet pas (sortie
# non-interactive), la synthese ne porte que la duree mesuree par Python.
_STATS = ["--stats", "2s"]
_MAX_ERR = 300
# Code de retour interne (jamais un exit code rclone : mappe vers exit 0 dans
# main) : la copie a rencontre un conflit d'ecrivain transitoire, voir
# docstring. Valeur hors plage des exit codes rclone documentes (0/1).
RC_DEFERRED = 10
# Signature rclone d'un fichier source modifie pendant le transfert.
_DEFERRED_MATCH = re.compile(r"corrupted on transfer", re.IGNORECASE)

# Copie 1 : racine assainie -> RAG. --fast-list mesure 2x plus rapide (arbre a
# exclusions profondes) : listing source recursive en ~7 s au lieu de ~15 s.
ROOT_COPY = ["copy", REMOTE, DEST, "--fast-list", *ROOT_EXCLUDES]
# Copie 2 : Traité -> RAG (convergence analyse). Reference, sans --fast-list.
TRAITE_COPY = ["copy", REMOTE + "Trait\u00e9", DEST]


def rclone_base() -> list[str]:
    cfg = os.environ.get("RCLONE_CONFIG", "")
    return ["rclone", "--config", cfg] if cfg else ["rclone"]


def _scrub(text: str) -> str:
    for family, rx in SECRET_PATTERNS:
        text = rx.sub(_redact_marker(family), text)
    return text


def parse_stats(stderr: str) -> dict:
    """Extrait du flux de stats rclone : fichiers transferes, octets, duree.

    Best-effort : rclone n'emettra un bloc a 100%% que si un tick tombe
    exactement a la fin (sinon `files=0` sur les runs longs, cf. runs contraints
    du 2026-09-07). On retient donc le MEILLEUR couple done/total observe au
    lieu de n'accepter que les blocs a 100%%. `files` = done max, `total` = le
    total du meme bloc. Le flux `--stats 2s` va sur stderr (PIPE) : jamais dans
    journald, seule la synthese Python d'une ligne y parvient.
    """
    out = {"files": 0, "total": 0, "bytes_raw": "", "elapsed": 0.0}
    if not stderr:
        return out
    done_max = total_max = 0
    for m in re.finditer(
            r"^Transferred:\s+(\d+) / (\d+), \d+%", stderr, re.MULTILINE):
        done, total = int(m.group(1)), int(m.group(2))
        if done > done_max:
            done_max, total_max = done, total
    trans_size = re.findall(
        r"^Transferred:\s+([0-9.]+ [A-Za-z]+) / [0-9.]+ [A-Za-z]+, \d+%",
        stderr, re.MULTILINE)
    elapsed = re.findall(r"^Elapsed time:\s+([0-9.]+)s$", stderr, re.MULTILINE)
    if done_max:
        out["files"], out["total"] = done_max, total_max
    if trans_size:
        out["bytes_raw"] = trans_size[-1]
    if elapsed:
        out["elapsed"] = float(elapsed[-1])
    return out


def _log(copy_name: str, kind: str, exc=None, stats=None, duration=None):
    if kind == "failed":
        err = ""
        if exc is not None:
            err = _scrub(exc.stderr or str(exc))
            err = re.sub(r"\s+", " ", err).strip()[:_MAX_ERR]
        print("publish copy=%s status=failed rc=%d err=%s" % (
            copy_name, exc.returncode if exc is not None else "?",
            err), flush=True)
        return
    dur = "%.1fs" % (duration or 0.0)
    files = stats.get("files", 0) if stats else 0
    total = stats.get("total", 0) if stats else 0
    label = "%d/%d" % (files, total) if total else str(files)
    print("publish copy=%s status=ok files=%s duration=%s" % (
        copy_name, label, dur), flush=True)


def run_copy(name: str, args: list[str], dry_run: bool) -> int:
    cmd = rclone_base() + list(args)
    if dry_run:
        cmd.append("--dry-run")
    cmd += _TRANSFERS + _STATS
    t0 = time.monotonic()
    try:
        res = subprocess.run(
            cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            stdin=subprocess.DEVNULL)
    except OSError as exc:  # rclone introuvable : panne franche
        print("publish copy=%s status=failed rc=127 err=%s" % (
            name, str(exc)[:_MAX_ERR]), flush=True)
        return 1
    duration = time.monotonic() - t0
    if res.returncode != 0:
        err = _scrub(res.stderr or "")
        err = re.sub(r"\s+", " ", err).strip()[:_MAX_ERR]
        if not dry_run and _DEFERRED_MATCH.search(res.stderr or ""):
            # Conflit d'ecrivain : pas de replay (regle ecritures), on differe.
            print("publish copy=%s status=deferred rc=%d err=%s" % (
                name, res.returncode, err), flush=True)
            return RC_DEFERRED
        print("publish copy=%s status=failed rc=%d err=%s" % (
            name, res.returncode, err), flush=True)
        return res.returncode
    stats = parse_stats(res.stderr)
    _log(name, "ok", stats=stats, duration=duration)
    return 0


def main() -> int:
    ap = argparse.ArgumentParser(description="Publication ConvIA vers le RAG")
    ap.add_argument("--dry-run", action="store_true",
                    help="aucune copie (validation/benchmark)")
    args = ap.parse_args()
    t0 = time.monotonic()
    requests = snapshot_requests()
    if not requests:
        # Gate mission 5 : sans demande durable, AUCUN appel rclone Drive. Ce
        # chemin couvre aussi un demarrage manuel ou un declenchement .path
        # parasite : no-op propre, unite success, pas d'alerte.
        print("publish requests=0 status=noop duration=0.0s", flush=True)
        return 0
    # Copie 1 puis copie 2. Un echec REEL arrete tout (alerte utile, pas de
    # demi-publication silencieuse). Un `deferred` (conflit d'ecrivain) laisse
    # passer la copie suivante : la passe ulterieure converge le fichier mute.
    rc = run_copy("root", ROOT_COPY, args.dry_run)
    deferred = (rc == RC_DEFERRED)
    if rc == 0 or deferred:
        rc2 = run_copy("traite", TRAITE_COPY, args.dry_run)
        if rc2 == RC_DEFERRED:
            deferred = True
        elif rc2 != 0:
            rc = rc2
            deferred = False
    removed = 0
    if (rc == 0 or deferred) and not args.dry_run:
        # SUCCESS ou DEFERRED : consommer uniquement les demandes du snapshot
        # (le dry-run ne copie rien et ne consomme rien). Sur deferred, la
        # prochaine demande declenchera une passe full-tree qui convergera le
        # fichier mute : aucune perte, aucun backlog bloque.
        removed = _drop_requests(requests)
    remaining = len(snapshot_requests())
    if rc == 0:
        status = "success"
    elif deferred:
        status = "deferred"
    else:
        status = "failed"
    print("publish requests=%d status=%s duration=%.1fs removed=%d remaining=%d"
          % (len(requests), status,
             time.monotonic() - t0, removed, remaining), flush=True)
    return 0 if (rc == 0 or deferred) else rc


if __name__ == "__main__":
    sys.exit(main())
