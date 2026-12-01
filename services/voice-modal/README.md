# Dréa's cloned voice on Modal (GPU)

Optional speech backend for FreeLLM: Dréa's cloned voice (VoiceStudio profile "Dréa B" and its moods),
served on a Modal T4 GPU that scales to zero. FreeLLM drives it as a **speech persona**
(Models → Audio → Voices): Dréa, or any client, calls FreeLLM's `POST /v1/audio/speech` with
`{"model": "drea", "voice": "<mood>", "input": "…"}` and FreeLLM handles the mood → profile mapping,
chunking, the cold-start timeout and the fallback to a generic voice.

Moved here from the Dréa repository (`services/voix-cloud`, commit `63e4cc9`) so that the whole voice
stack lives with FreeLLM. The Modal app and secret keep their names (`drea-voix`), so redeploying from
here replaces the running service at the same URL. Code comments are in French, as in the original.

| File | Role |
|---|---|
| `serveur.py` | HTTP server (FastAPI): starts `tts-server` (omnivoice.cpp), registers the profiles, checks the key |
| `postprod.py` | Same processing as VoiceStudio's `/v1/audio/speech` route (text, silences, mastering, −2 dBFS, MP3 128 kb/s) |
| `modal_app.py` | Modal image and function (T4 GPU, one machine, stops 30 s after the last request) |
| `preparer.py` | Copies the allowed profiles' recordings and VoiceStudio's modules into `~/.drea` (run on the PC) |
| `voix-autorisees.txt` | Allowed VoiceStudio profile ids (default voice, then one per mood). Keep identical to Dréa's `services/relais-voix/voix-autorisees.txt`, which the PC relay uses |
| `fichiers_voicestudio.txt` | VoiceStudio modules imported by `postprod.py` (AGPL-3.0: **never committed here**) |
| `requirements-postprod.txt` | Package versions, taken from VoiceStudio's venv |

## Contract

`POST /v1/audio/speech` with `Authorization: Bearer <key>` and
`{"model": "omnivoice" | "omnivoice-gguf", "voice": "<allowed profile id>", "input": "≤ 4096 chars",
"response_format": "mp3" (or absent), "language": "fr" | "en" | "es" | "de" | "it" | "pt" (optional)}`
→ `audio/mpeg`. Anything else is refused with 400. `GET /health` → `{"status": "ok"}`.

## Deploy or update

```powershell
python -I services/voice-modal/preparer.py
cd services/voice-modal; modal deploy modal_app.py
```

- Prerequisites: `modal` (`uv tool install modal --python 3.11 --with python-dotenv`), a `modal token new` session,
  and VoiceStudio installed on the PC (the profiles are read from its database, read-only).
- Modal secret `drea-voix`: `DREA_VOIX_CLE`, the key kept in `~/.drea/voix-cloud.cle` (never printed).
- New mood: add it in VoiceStudio and to `voix-autorisees.txt` (and Dréa's relay list), rerun both commands,
  then map it in FreeLLM (Models → Audio → Voices → *Moods → profiles*).

## Wire it into FreeLLM

1. **Keys → Add key → Custom provider**, type **Audio**: base URL `https://<workspace>--drea-voix-voix-web.modal.run/v1`
   (the URL printed by `modal deploy`, plus `/v1`), model `omnivoice`, API key = the `drea-voix` key.
2. **Models → Audio → Voices**: add a voice `drea` with model `omnivoice`, default voice = the default profile id,
   one `mood = profile id` line per mood, language `fr`, forced format `mp3`, 1500 characters per call,
   timeout 300 s (the first call pays the GPU start, one to two minutes), fallback `auto`.
3. Point Dréa's generic voice at FreeLLM: `TTS_URL=https://<freellm host>/v1`, `TTS_MODELE=drea`,
   the FreeLLM unified key as the TTS secret.

Modal answers a request that runs over 150 s with a redirect, which FreeLLM refuses; keep pieces short
(1500 characters take a few seconds on the T4) so a cold start plus one piece stays well under that.

## Fidelity

- `omnivoice.cpp` at `040c8b34` and `Serveurperso/OmniVoice-GGUF` Q4_K_M weights at `36160938`: VoiceStudio 0.5.8's.
- Same reference recordings and transcripts (read from VoiceStudio's database).
- Post-processing checked bit for bit against VoiceStudio (2026-11-30), AudioSeal watermark included: it is off,
  because it currently fails on the PC (corrupted cached model), so the validated voice ships without it.
- Known difference: on GPU, without the FlashAttention kernels (`--no-fa`), to fit the image build time.

## Cost

Modal account without a card: $1 of credit a month, roughly 30 to 40 voice messages (2 to 3 cents each, mostly the
machine start). Once the credit runs out Modal refuses, and FreeLLM answers with the persona's fallback model.
No billing is possible without a card.
