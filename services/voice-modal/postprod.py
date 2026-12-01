"""Post-production de la voix de Dréa, identique à la route OpenAI de VoiceStudio.

VoiceStudio (``POST /v1/audio/speech``, moteur ``omnivoice-gguf``) ne renvoie
pas la sortie brute du moteur : il normalise le texte avant la synthèse, puis
traite le signal (rognage des silences de bord, mastering, normalisation de
crête, filigrane AudioSeal) et l'encode en MP3 avec ffmpeg. Pour que la voix
hébergée sur Modal sonne exactement pareil, ce module rejoue cette chaîne.

Licence : VoiceStudio est sous AGPL-3.0. Aucun code de VoiceStudio n'est
recopié ici : les modules originaux sont importés depuis ``VS_DIR`` (défaut
``/vs``), un dossier rempli au déploiement à partir de l'installation locale
(liste des fichiers : ``fichiers_voicestudio.txt``, chemins relatifs à
``backend/``). Seuls les modules applicatifs inutiles hors de l'appli
(préférences) sont remplacés par un petit stub qui renvoie leurs valeurs par
défaut.

API :
    preparer_texte(texte, langue=None) -> str   # = normalize_for_tts
    finaliser(wav_bytes) -> bytes               # WAV tts-server -> MP3 final
    traiter_signal(wav_bytes) -> (tensor, sr)   # étape avant encodage (tests)
"""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tempfile
import threading
import types
from typing import Any, Optional

VS_DIR = os.environ.get("VS_DIR", "/vs")

#: Fréquence native du moteur omnivoice-gguf (``_SAMPLE_RATE`` du backend) :
#: VoiceStudio l'utilise telle quelle, sans lire celle de l'en-tête WAV.
SAMPLE_RATE = 24_000

#: Paramètres d'encodage de la route OpenAI pour ``response_format="mp3"``
#: (``_FFMPEG_FORMATS["mp3"]`` et ``_encode_ffmpeg``). 24 kHz fait partie des
#: fréquences acceptées par libmp3lame : la sortie reste à 24 kHz.
_MP3_CODEC_ARGS = ["-c:a", "libmp3lame", "-b:a", "128k"]
_MP3_CONTAINER = "mp3"
_MP3_RATES = {8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000}
_FALLBACK_RATE = 24_000

_lock = threading.Lock()
_vs: Optional[types.SimpleNamespace] = None


def _stub_prefs() -> types.ModuleType:
    """``core.prefs`` sans fichier ni configuration d'appli.

    Le vrai module lit ``prefs.json`` via ``core.config`` (dossiers de données
    de l'appli). Ici, seule la règle de ``resolve`` est gardée — variable
    d'environnement d'abord, sinon la valeur par défaut — car aucune
    préférence qui touche ce traitement n'est définie côté poste
    (``watermark.invisible`` absent => défaut ``True``).

    Filigrane : VoiceStudio l'applique si AudioSeal est installé ET si son
    checkpoint se charge ; sinon l'audio passe inchangé. ``POSTPROD_FILIGRANE=0``
    permet de reproduire le cas « sans filigrane ».
    """
    mod = types.ModuleType("core.prefs")

    def get(key: str, default: Any = None) -> Any:
        # Seul écart possible au défaut : POSTPROD_FILIGRANE=0 coupe le
        # filigrane AudioSeal (préférence « watermark.invisible »).
        if key == "watermark.invisible":
            env = os.environ.get("POSTPROD_FILIGRANE", "").strip().lower()
            if env in ("0", "false", "no", "off"):
                return False
        return default

    def resolve(key: str, *, env: Optional[str] = None, default: Any = None) -> Any:
        if env:
            value = os.environ.get(env)
            if value:
                return value
        return get(key, default)

    mod.get = get
    mod.resolve = resolve
    return mod


def _charger() -> types.SimpleNamespace:
    """Importe une seule fois les modules de VoiceStudio depuis ``VS_DIR``."""
    global _vs
    with _lock:
        if _vs is not None:
            return _vs
        if not os.path.isdir(os.path.join(VS_DIR, "services")):
            raise RuntimeError(
                f"Modules VoiceStudio introuvables dans {VS_DIR!r} "
                "(voir fichiers_voicestudio.txt, variable VS_DIR)."
            )
        if VS_DIR not in sys.path:
            sys.path.insert(0, VS_DIR)

        import core  # paquet vide de VoiceStudio

        if "core.prefs" not in sys.modules:
            prefs = _stub_prefs()
            sys.modules["core.prefs"] = prefs
            core.prefs = prefs  # type: ignore[attr-defined]

        from services import audio_dsp, audio_io, text_normalization, watermark

        _vs = types.SimpleNamespace(
            audio_dsp=audio_dsp,
            audio_io=audio_io,
            text_normalization=text_normalization,
            watermark=watermark,
        )
        return _vs


# ── Texte ────────────────────────────────────────────────────────────────────


def preparer_texte(texte: str, langue: Optional[str] = None) -> str:
    """Texte envoyé au moteur, comme ``normalize_for_tts(req.input, req.language)``.

    Sans langue (cas de Dréa), seuls les filtres universels s'appliquent
    (caractères de contrôle, emphase Markdown) : les nombres restent en
    chiffres. Ne lève jamais d'exception (contrat de VoiceStudio).
    """
    return _charger().text_normalization.normalize_for_tts(texte, langue)


# ── Signal ───────────────────────────────────────────────────────────────────


def _lire_wav(wav_bytes: bytes):
    """Tenseur ``(1, n)`` float32, lu comme le backend omnivoice-gguf le fait."""
    import io

    import soundfile as sf
    import torch

    samples, _rate = sf.read(io.BytesIO(wav_bytes), dtype="float32")
    if samples.ndim > 1:
        samples = samples.mean(axis=1)
    return torch.from_numpy(samples.astype("float32", copy=False)).unsqueeze(0)


def traiter_signal(wav_bytes: bytes):
    """Chaîne de ``_run_tts`` : rognage → mastering → normalisation → filigrane.

    Renvoie ``(tenseur, fréquence)`` avant encodage.
    """
    import torch

    vs = _charger()
    dsp = vs.audio_dsp
    sr = SAMPLE_RATE
    wav = _lire_wav(wav_bytes)
    # Pas de ``duration`` demandée : le rognage s'applique toujours.
    if torch.is_tensor(wav):
        wav = dsp.trim_speech_padding(wav, sr)
    # omnivoice-gguf ne déclare pas ``applies_own_mastering``.
    wav = dsp.apply_mastering(wav, sample_rate=sr)
    wav = dsp.normalize_audio(wav, target_dBFS=-2.0)
    wav = vs.watermark.mark_synthetic(wav, sr, context="openai_compat.speech")
    return wav, sr


# ── Encodage ─────────────────────────────────────────────────────────────────


def _ffmpeg() -> str:
    exe = os.environ.get("FFMPEG_PATH") or shutil.which("ffmpeg")
    if not exe:
        raise RuntimeError("ffmpeg introuvable (PATH ou FFMPEG_PATH)")
    return exe


def _cpu_float(wav):
    import torch

    t = wav
    if t.device.type != "cpu":
        t = t.cpu()
    if t.dtype != torch.float32:
        t = t.to(torch.float32)
    return t


def encoder_mp3(wav, sample_rate: int) -> bytes:
    """Encodage MP3 de ``_encode_ffmpeg`` (WAV PCM 16 bits temporaire → ffmpeg)."""
    vs = _charger()
    out_rate = sample_rate if sample_rate in _MP3_RATES else _FALLBACK_RATE
    fd, src = tempfile.mkstemp(suffix=".wav")
    os.close(fd)
    try:
        vs.audio_io._safe_torchaudio_save(src, _cpu_float(wav), sample_rate, format="wav")
        cmd = [
            _ffmpeg(), "-hide_banner", "-loglevel", "error", "-nostdin",
            # Ajouté par run_ffmpeg (local_inputs_only) devant chaque -i.
            "-protocol_whitelist", "file,pipe",
            "-i", src,
            "-ar", str(out_rate), *_MP3_CODEC_ARGS, "-f", _MP3_CONTAINER, "pipe:1",
        ]
        proc = subprocess.run(cmd, capture_output=True, timeout=300, check=False)
    finally:
        try:
            os.unlink(src)
        except OSError:
            pass
    if proc.returncode != 0 or not proc.stdout:
        detail = proc.stderr.decode("utf-8", "replace").strip()[-300:]
        raise RuntimeError(f"encodage MP3 en échec ({detail or f'ffmpeg code {proc.returncode}'})")
    return proc.stdout


def finaliser(wav_bytes: bytes) -> bytes:
    """WAV renvoyé par tts-server (24 kHz mono) → MP3 identique à VoiceStudio."""
    wav, sr = traiter_signal(wav_bytes)
    return encoder_mp3(wav, sr)
