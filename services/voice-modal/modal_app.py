"""
Voix clonée de Dréa sur Modal (GPU T4 à la demande) : 1re voix essayée, disponible PC éteint.
Le serveur lui-même est dans serveur.py.

Coût : compte sans carte (1 $ de crédit par mois). D'où :
  - construction de l'image SANS GPU (nvcc n'en a pas besoin ; la bibliothèque du pilote est liée
    contre son « stub » du CUDA toolkit) et pour la seule architecture du T4 (sm_75) ;
  - une seule machine, éteinte 30 s après le dernier vocal.
Crédit épuisé : Modal refuse, Dréa passe au PC, puis à la voix générique.

Déploiement : voir README.md (python -I preparer.py, puis modal deploy modal_app.py).
"""

from __future__ import annotations

import os
from pathlib import Path

import modal

from serveur import GGUF_BASE, GGUF_CODEC, GGUF_REVISION, OMNIVOICE_CPP_COMMIT

ICI = Path(__file__).parent
DREA = Path(os.environ.get("DREA_DIR", Path.home() / ".drea"))


def _requirements() -> list[str]:
    lignes = [l.strip() for l in (ICI / "requirements-postprod.txt").read_text(encoding="utf-8").splitlines()
              if l.strip() and not l.startswith("#")]
    # torch et torchaudio viennent de l'index CPU (voir l'image) : la version GPU de PyPI pèse plusieurs Go.
    return [l for l in lignes if not l.startswith(("torch==", "torchaudio=="))]


image = (
    modal.Image.from_registry("nvidia/cuda:12.8.1-devel-ubuntu24.04", add_python="3.11")
    .apt_install("git", "cmake", "build-essential")
    .run_commands(
        "git clone https://github.com/ServeurpersoCom/omnivoice.cpp /opt/omnivoice.cpp",
        f"cd /opt/omnivoice.cpp && git checkout {OMNIVOICE_CPP_COMMIT} && git submodule update --init --recursive",
        # Même compilation que buildcuda.sh, limitée au T4 (sm_75).
        # Sans GPU, libcuda.so.1 (pilote) n'existe pas : on lie contre le stub du toolkit, au nom attendu ;
        # sur la machine GPU, c'est le vrai pilote fourni par Modal qui est chargé (pas de rpath vers le stub).
        "ln -sf /usr/local/cuda/lib64/stubs/libcuda.so /usr/local/cuda/lib64/stubs/libcuda.so.1",
        "cd /opt/omnivoice.cpp && cmake -B build -DGGML_CUDA=ON -DCMAKE_BUILD_TYPE=Release "
        # Sans les noyaux FlashAttention (des centaines d'instances : la construction dépassait le temps
        # accordé) ; le moteur tourne alors avec --no-fa (MOTEUR_OPTIONS), même calcul d'attention.
        "-DCMAKE_CUDA_COMPILER=/usr/local/cuda/bin/nvcc -DCMAKE_CUDA_ARCHITECTURES=75 -DGGML_CUDA_FA=OFF "
        "'-DCMAKE_EXE_LINKER_FLAGS=-L/usr/local/cuda/lib64/stubs -Wl,-rpath-link,/usr/local/cuda/lib64/stubs' "
        "&& cmake --build build --config Release -j $(nproc)",
        "rm /usr/local/cuda/lib64/stubs/libcuda.so.1",
        "test -x /opt/omnivoice.cpp/build/tts-server",
    )
    .pip_install("torch==2.10.0", "torchaudio==2.10.0", index_url="https://download.pytorch.org/whl/cpu")
    .pip_install("huggingface_hub==0.36.0", "fastapi[standard]==0.115.12", *_requirements())
    # Même ffmpeg que VoiceStudio (imageio-ffmpeg 0.6.0, ffmpeg 7.1) pour un MP3 identique.
    .run_commands("ln -s \"$(python -c 'import imageio_ffmpeg as f; print(f.get_ffmpeg_exe())')\" /usr/local/bin/ffmpeg-vs")
    .run_commands(
        f"python -c \"from huggingface_hub import hf_hub_download as d; "
        f"[d('Serveurperso/OmniVoice-GGUF', f, revision='{GGUF_REVISION}', local_dir='/modeles') "
        f"for f in ('{GGUF_BASE}', '{GGUF_CODEC}')]\""
    )
    # Filigrane AudioSeal coupé : sur le PC, son modèle en cache est corrompu, donc la voix validée par
    # Ludel sort sans filigrane. On reproduit exactement cette sortie (vérifié au bit près, 2026-11-30).
    .env({"VS_DIR": "/vs", "VOIX_DIR": "/voix", "MODELES_DIR": "/modeles", "PYTHONPATH": "/app", "MOTEUR_OPTIONS": "--no-fa",
          "FFMPEG_PATH": "/usr/local/bin/ffmpeg-vs", "POSTPROD_FILIGRANE": "0"})
    .add_local_file(ICI / "postprod.py", "/app/postprod.py")
    .add_local_file(ICI / "serveur.py", "/app/serveur.py")
    .add_local_dir(DREA / "voicestudio-post", "/vs")
    .add_local_dir(DREA / "voix-cloud", "/voix")
)

app = modal.App("drea-voix")


@app.cls(image=image, gpu="T4", secrets=[modal.Secret.from_name("drea-voix")],
         scaledown_window=30, max_containers=1, timeout=600)
@modal.concurrent(max_inputs=4)
class Voix:
    @modal.enter()
    def demarrer(self) -> None:
        import serveur

        self.moteur = serveur.Moteur()

    @modal.exit()
    def arreter(self) -> None:
        self.moteur.arreter()

    @modal.asgi_app()
    def web(self):
        import serveur

        return serveur.creer_api(lambda: self.moteur)
