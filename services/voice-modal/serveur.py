"""
Serveur de la voix clonée de Dréa hébergée hors du PC (Modal, modal_app.py), indépendant de l'hébergeur.

Fidélité à la voix validée par Ludel (profil « Dréa B » et ses humeurs) :
  - moteur omnivoice.cpp `tts-server`, à la révision embarquée par VoiceStudio 0.5.8 ;
  - poids Serveurperso/OmniVoice-GGUF Q4_K_M, à la révision épinglée par VoiceStudio ;
  - mêmes enregistrements de référence et mêmes transcriptions (profils VoiceStudio, preparer.py) ;
  - même traitement autour du moteur que la route /v1/audio/speech de VoiceStudio (postprod.py).

Contrat (identique au relais du PC, services/relais-voix) :
  GET  /health            → 200 {"ok": true}
  POST /v1/audio/speech   → « Authorization: Bearer <clé> » ;
                            {model, voice, input, response_format?, language?} → audio/mpeg.
                            `voice` = identifiant du profil VoiceStudio (ex. e0eb9292).

Variables : DREA_VOIX_CLE (clé, ≥ 32 caractères), MOTEUR_BIN, MOTEUR_OPTIONS (ex. --no-fa), MODELES_DIR,
VOIX_DIR, VS_DIR, FFMPEG_PATH.
"""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

#: Révision d'omnivoice.cpp dont VoiceStudio 0.5.8 tire ses binaires (quant_map.json, `runtime_commit_sha`).
OMNIVOICE_CPP_COMMIT = "040c8b344d8c670ce1475194751d119b5ef82c78"
#: Révision des poids GGUF épinglée par VoiceStudio (`source_commit_sha`).
GGUF_REVISION = "361609388ae572a820d085185bbbe2a2aac4b30e"
GGUF_BASE = "omnivoice-base-Q4_K_M.gguf"
GGUF_CODEC = "omnivoice-tokenizer-Q4_K_M.gguf"

PORT_MOTEUR = 8080
TEXTE_MAX = 4096
CORPS_MAX = 16 * 1024
MODELES = {"omnivoice-gguf", "omnivoice"}
#: Langues ISO → étiquette du moteur (comme `_iso_to_omnivoice_lang` de VoiceStudio). Sans langue, le moteur
#: devine, exactement comme VoiceStudio quand Dréa n'en envoie pas.
LANGUES = {"fr": "French", "en": "English", "es": "Spanish", "de": "German", "it": "Italian", "pt": "Portuguese"}


class Moteur:
    """tts-server lancé en local, avec les profils de Dréa enregistrés une fois."""

    def __init__(self) -> None:
        binaire = os.environ.get("MOTEUR_BIN", "/opt/omnivoice.cpp/build/tts-server")
        modeles = Path(os.environ.get("MODELES_DIR", "/modeles"))
        self.processus = subprocess.Popen(
            [binaire, "--model", str(modeles / GGUF_BASE), "--codec", str(modeles / GGUF_CODEC),
             "--host", "127.0.0.1", "--port", str(PORT_MOTEUR),
             *os.environ.get("MOTEUR_OPTIONS", "").split()],
        )
        echeance = time.monotonic() + 600
        while True:
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{PORT_MOTEUR}/v1/models", timeout=2).read()
                break
            except OSError:
                if self.processus.poll() is not None or time.monotonic() > echeance:
                    raise RuntimeError("tts-server n'a pas démarré")
                time.sleep(0.5)

        dossier = Path(os.environ.get("VOIX_DIR", "/voix"))
        self.voix: set[str] = set()
        for p in json.loads((dossier / "profils.json").read_text(encoding="utf-8")):
            wav = (dossier / p["fichier"]).read_bytes()
            self._post("/v1/audio/voices", {"name": p["id"], "ref_text": p["ref_text"],
                                            "wav_b64": base64.b64encode(wav).decode("ascii")}, 300)
            self.voix.add(p["id"])

    def _post(self, chemin: str, corps: dict, delai: float) -> bytes:
        requete = urllib.request.Request(f"http://127.0.0.1:{PORT_MOTEUR}{chemin}", method="POST",
                                         data=json.dumps(corps).encode("utf-8"),
                                         headers={"Content-Type": "application/json"})
        with urllib.request.urlopen(requete, timeout=delai) as reponse:
            return reponse.read()

    def synthetiser(self, texte: str, voix: str, langue: str | None) -> bytes:
        demande: dict = {"input": texte.rstrip("\r\n"), "response_format": "wav", "voice": voix}
        if langue:
            demande["language"] = langue
        wav = self._post("/v1/audio/speech", demande, 1800)
        if not wav.startswith(b"RIFF"):
            raise RuntimeError("le moteur n'a pas renvoyé de WAV")
        return wav

    def arreter(self) -> None:
        self.processus.terminate()


def creer_api(moteur_pret):
    """`moteur_pret` : fonction qui renvoie le Moteur (attend son démarrage si besoin)."""
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse, Response

    import postprod

    cle = os.environ.get("DREA_VOIX_CLE", "").strip()
    if len(cle) < 32:
        raise RuntimeError("clé DREA_VOIX_CLE absente ou trop courte")
    empreinte_cle = hashlib.sha256(cle.encode("utf-8")).digest()

    def cle_valide(requete: Request) -> bool:
        m = re.fullmatch(r"Bearer (\S+)", requete.headers.get("authorization", ""))
        # Comparaison à temps constant (empreintes de même longueur).
        return m is not None and hmac.compare_digest(
            hashlib.sha256(m.group(1).encode("utf-8")).digest(), empreinte_cle)

    def refus(statut: int, erreur: str) -> JSONResponse:
        return JSONResponse({"erreur": erreur}, status_code=statut, headers={"Cache-Control": "no-store"})

    api = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    verrou = asyncio.Lock()  # une synthèse à la fois : le moteur n'a qu'un contexte de calcul

    @api.get("/health")
    def sante():
        return {"ok": True}

    @api.post("/v1/audio/speech")
    async def parole(requete: Request):
        if not cle_valide(requete):
            return refus(401, "clé invalide")
        brut = await requete.body()
        if len(brut) > CORPS_MAX:
            return refus(413, "requête trop grosse")
        try:
            d = json.loads(brut)
        except ValueError:
            return refus(400, "JSON invalide")
        if not isinstance(d, dict):
            return refus(400, "JSON invalide")
        texte = d.get("input")
        if not isinstance(texte, str) or not texte.strip() or len(texte) > TEXTE_MAX:
            return refus(400, "input invalide")
        if d.get("model", "omnivoice-gguf") not in MODELES:
            return refus(400, "modèle non autorisé")
        if d.get("response_format", "mp3") != "mp3":
            return refus(400, "format non autorisé")
        moteur = await asyncio.to_thread(moteur_pret)
        if d.get("voice") not in moteur.voix:
            return refus(400, "voix non autorisée")
        iso = d.get("language")
        langue = LANGUES.get(iso) if isinstance(iso, str) else None

        texte = postprod.preparer_texte(texte, iso if langue else None)
        async with verrou:
            debut = time.monotonic()
            wav = await asyncio.to_thread(moteur.synthetiser, texte, d["voice"], langue)
        mp3 = await asyncio.to_thread(postprod.finaliser, wav)
        print(f"synthèse — {len(texte)} car. en {time.monotonic() - debut:.1f} s", flush=True)
        return Response(mp3, media_type="audio/mpeg", headers={"Cache-Control": "no-store"})

    return api
