"""
Prépare, hors du dépôt, ce que le déploiement Modal embarque (lancé sur le PC de Ludel, avant `modal deploy`) :

  ~/.drea/voix-cloud/        profils.json + le WAV de référence de chaque profil autorisé
                             (voix-autorisees.txt, à côté de ce script), lus dans la base de VoiceStudio ;
  ~/.drea/voicestudio-post/  les modules de post-traitement de VoiceStudio (fichiers_voicestudio.txt),
                             copiés tels quels : ils restent sous leur licence et hors du dépôt.

La base de VoiceStudio est ouverte en lecture seule ; rien n'est modifié côté VoiceStudio.
Usage : python -I services/voice-modal/preparer.py
"""

from __future__ import annotations

import json
import os
import shutil
import sqlite3
from pathlib import Path

ICI = Path(__file__).resolve().parent
APPDATA = Path(os.environ["APPDATA"])
OMNIVOICE = APPDATA / "OmniVoice"
VOICESTUDIO_BACKEND = APPDATA / "VoiceStudio" / "runtime" / "project" / "backend"
DREA = Path(os.environ.get("DREA_DIR", Path.home() / ".drea"))


def autorisees() -> list[str]:
    # Liste versionnée à côté du service (copie de services/relais-voix/voix-autorisees.txt du dépôt de Dréa,
    # qui reste la liste du relais du PC : garder les deux identiques).
    fichier = ICI / "voix-autorisees.txt"
    lignes = (l.split("#")[0].strip() for l in fichier.read_text(encoding="utf-8").splitlines())
    return [l for l in lignes if l]


def preparer_voix() -> None:
    cible = DREA / "voix-cloud"
    if cible.exists():
        shutil.rmtree(cible)
    cible.mkdir(parents=True)
    base = sqlite3.connect(f"file:{OMNIVOICE / 'omnivoice.db'}?mode=ro", uri=True)
    profils = []
    for ident in autorisees():
        ligne = base.execute(
            "SELECT id, ref_audio_path, ref_text, is_locked, locked_audio_path FROM voice_profiles WHERE id = ?",
            (ident,),
        ).fetchone()
        if ligne is None:
            raise SystemExit(f"profil {ident} introuvable dans VoiceStudio")
        _, ref, texte, verrouille, ref_verrouillee = ligne
        source = OMNIVOICE / "voices" / (ref_verrouillee if verrouille and ref_verrouillee else ref)
        if source.parent != OMNIVOICE / "voices" or not source.is_file():
            raise SystemExit(f"enregistrement du profil {ident} introuvable")
        if not texte:
            raise SystemExit(f"profil {ident} sans transcription : le clonage serait différent")
        shutil.copyfile(source, cible / f"{ident}.wav")
        profils.append({"id": ident, "fichier": f"{ident}.wav", "ref_text": texte})
    (cible / "profils.json").write_text(json.dumps(profils, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"{len(profils)} profils préparés dans {cible}")


def preparer_voicestudio() -> None:
    cible = DREA / "voicestudio-post"
    if cible.exists():
        shutil.rmtree(cible)
    liste = ICI / "fichiers_voicestudio.txt"
    fichiers = [l.strip() for l in liste.read_text(encoding="utf-8").splitlines() if l.strip() and not l.startswith("#")]
    for relatif in fichiers:
        source = (VOICESTUDIO_BACKEND / relatif).resolve()
        if VOICESTUDIO_BACKEND.resolve() not in source.parents or not source.is_file():
            raise SystemExit(f"fichier VoiceStudio introuvable : {relatif}")
        destination = cible / relatif
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(source, destination)
    print(f"{len(fichiers)} fichiers de VoiceStudio copiés dans {cible}")


if __name__ == "__main__":
    preparer_voix()
    preparer_voicestudio()
