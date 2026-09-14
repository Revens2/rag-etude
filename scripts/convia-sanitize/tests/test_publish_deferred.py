# -*- coding: utf-8 -*-
"""Tests du statut `deferred` de publish.py (conflit d'ecrivain transitoire).

Incident du 2026-09-08 08:49:50Z : `rclone copy` a echoue avec
"corrupted on transfer: sizes differ" (conversation reecrite pendant la
copie), declenchant une alerte Telegram alors que la passe suivante
convergeait toute seule.

Regle rappelee (cf. test_rclone_retry.py) : les ECRITURES ne sont jamais
rejouees au niveau applicatif. Le `deferred` ne rejoue RIEN : il poursuit les
autres copies, consomme le snapshot (les copies sont full-tree, la passe
suivante converge le fichier mute) et sort en 0 pour ne pas alerter sur une
course auto-resolue. Un echec REEL garde le chemin historique : arret, pas de
consommation, exit != 0 -> OnFailure notifie.

Aucun appel reseau : `subprocess.run` est remplace par un double.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

import publish  # noqa: E402

CORRUPTED_ERR = (
    "<3>ERROR : Claude-Desktop/2026-09-08_verif_9e743751.md: corrupted on "
    "transfer: sizes differ 20515 vs 11652 "
    "<3>ERROR : Attempt 1/3 failed with 1 errors and: corrupted on transfer"
)
REAL_ERR = "googleapi: Error 403: rateLimitExceeded, quota exceeded"


class _Res:
    def __init__(self, rc, stderr=""):
        self.returncode = rc
        self.stdout = ""
        self.stderr = stderr


def _install(monkeypatch, script):
    """Double de subprocess.run rejouant `script` (liste de _Res)."""
    calls = []

    def fake_run(cmd, **kwargs):
        calls.append(list(cmd))
        if script:
            return script.pop(0)
        return _Res(0)

    monkeypatch.setattr(publish.subprocess, "run", fake_run)
    return calls


def _spool(monkeypatch, tmp_path, n=1):
    spool = tmp_path / "publish-requests"
    spool.mkdir()
    for i in range(n):
        (spool / ("req-%d" % i)).write_text("x")
    monkeypatch.setenv("CONVIA_PUBLISH_SPOOL", str(spool))
    monkeypatch.setenv("RCLONE_CONFIG", "/nonexistent/rclone.conf")
    return spool


# --- conflit d'ecrivain : on continue, on consomme, exit 0, pas de replay ---
def test_corrupted_on_transfer_defere_sans_rejouer(monkeypatch, tmp_path,
                                                   capsys):
    spool = _spool(monkeypatch, tmp_path)
    calls = _install(monkeypatch, [_Res(1, CORRUPTED_ERR), _Res(0)])
    monkeypatch.setattr(sys, "argv", ["publish.py"])
    assert publish.main() == 0
    # root joue UNE fois (jamais rejouee), traite poursuit derriere.
    # (cmd = [rclone, --config, cfg, copy, SRC, DEST, ...] : la copie root est
    # la seule dont la source vaut exactement publish.REMOTE.)
    roots = [c for c in calls if "copy" in c and publish.REMOTE in c]
    assert len(roots) == 1, "l'ecriture echouee ne doit pas etre rejouee"
    assert len(calls) == 2
    # snapshot consomme : la prochaine passe full-tree convergera le fichier
    assert list(spool.iterdir()) == []
    out = capsys.readouterr().out
    assert "status=deferred" in out
    assert "status=failed" not in out


# --- echec reel : arret, pas de consommation, exit != 0 (alerte conservee) ---
def test_erreur_reelle_echoue_toujours(monkeypatch, tmp_path, capsys):
    spool = _spool(monkeypatch, tmp_path)
    _install(monkeypatch, [_Res(1, REAL_ERR), _Res(0)])
    monkeypatch.setattr(sys, "argv", ["publish.py"])
    assert publish.main() == 1
    assert len(list(spool.iterdir())) == 1, "le snapshot ne doit pas etre perdu"
    out = capsys.readouterr().out
    assert "status=failed" in out


# --- deferred puis echec reel sur traite : l'echec reel gagne ---------------
def test_deferred_puis_echec_reel_sort_en_echec(monkeypatch, tmp_path,
                                                capsys):
    spool = _spool(monkeypatch, tmp_path)
    _install(monkeypatch, [_Res(1, CORRUPTED_ERR), _Res(1, REAL_ERR)])
    monkeypatch.setattr(sys, "argv", ["publish.py"])
    assert publish.main() == 1
    assert len(list(spool.iterdir())) == 1
    out = capsys.readouterr().out
    assert "status=failed" in out


# --- dry-run : pas de masquage en mode validation ---------------------------
def test_dry_run_ne_differe_pas(monkeypatch, tmp_path):
    _spool(monkeypatch, tmp_path)
    _install(monkeypatch, [_Res(1, CORRUPTED_ERR)])
    monkeypatch.setattr(sys, "argv", ["publish.py", "--dry-run"])
    assert publish.main() == 1
