"""Optional local ASR/TTS bridge for the RANA voice demonstration.

This process is deliberately separate from the Node safety API. It never places
calls and it does not receive phone numbers. Models are loaded lazily so the
default mock mode remains fast and dependency-free.
"""

from __future__ import annotations

import io
import os
import tempfile
import time
from pathlib import Path
from typing import Any

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from pydantic import BaseModel

app = FastAPI(title="RANA local voice bridge", version="1.0.0")

INDIC_ASR_MODEL: Any | None = None
INDIC_TTS_MODEL: Any | None = None
SILERO_TTS_MODEL: Any | None = None
SILERO_TTS_EXAMPLE: Any | None = None


def _language_code(language: str) -> str:
    if language == "hi-IN":
        return "hi"
    if language == "te-IN":
        return "te"
    raise HTTPException(422, "IndicConformer supports hi-IN and te-IN in this bridge")


def _load_indic_asr() -> Any:
    global INDIC_ASR_MODEL
    if INDIC_ASR_MODEL is None:
        try:
            from transformers import AutoModel

            INDIC_ASR_MODEL = AutoModel.from_pretrained(
                os.getenv("INDIC_ASR_MODEL", "ai4bharat/indic-conformer-600m-multilingual"),
                trust_remote_code=True,
            )
            INDIC_ASR_MODEL.eval()
        except Exception as exc:  # pragma: no cover - depends on optional local hardware
            raise HTTPException(503, f"IndicConformer is unavailable: {exc}") from exc
    return INDIC_ASR_MODEL


def _load_indic_tts() -> Any:
    global INDIC_TTS_MODEL
    if INDIC_TTS_MODEL is None:
        try:
            from transformers import AutoModel

            INDIC_TTS_MODEL = AutoModel.from_pretrained(
                os.getenv("INDIC_TTS_MODEL", "ai4bharat/IndicF5"),
                trust_remote_code=True,
            )
        except Exception as exc:  # pragma: no cover - depends on optional local hardware
            raise HTTPException(503, f"IndicF5 is unavailable: {exc}") from exc
    return INDIC_TTS_MODEL


def _wav_to_mono_16k(audio: bytes) -> Any:
    try:
        import torch
        import torchaudio

        samples, sample_rate = torchaudio.load(io.BytesIO(audio))
        samples = samples.mean(dim=0, keepdim=True)
        if sample_rate != 16000:
            samples = torchaudio.functional.resample(samples, sample_rate, 16000)
        return samples
    except Exception as exc:  # pragma: no cover - depends on optional local audio stack
        raise HTTPException(422, f"Audio must be a readable WAV/PCM file: {exc}") from exc


def _transcribe_indic(audio: bytes, language: str) -> str:
    model = _load_indic_asr()
    samples = _wav_to_mono_16k(audio)
    try:
        text = model(samples, _language_code(language), "ctc")
    except Exception as exc:  # pragma: no cover - model implementation is external
        raise HTTPException(503, f"IndicConformer transcription failed: {exc}") from exc
    return str(text).strip()


def _transcribe_english(audio: bytes) -> str:
    model_name = os.getenv("VOICE_ENGLISH_ASR_MODEL", "small.en")
    try:
        from faster_whisper import WhisperModel
    except ImportError as exc:
        raise HTTPException(
            503,
            "en-IN ASR is optional; install faster-whisper and set VOICE_ENGLISH_ASR_MODEL",
        ) from exc
    try:
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as handle:
            handle.write(audio)
            path = handle.name
        model = WhisperModel(model_name, device=os.getenv("WHISPER_DEVICE", "cpu"), compute_type=os.getenv("WHISPER_COMPUTE_TYPE", "int8"))
        segments, _ = model.transcribe(path, language="en", beam_size=1)
        return " ".join(segment.text.strip() for segment in segments).strip()
    except Exception as exc:  # pragma: no cover - optional dependency/hardware
        raise HTTPException(503, f"English ASR failed: {exc}") from exc
    finally:
        if "path" in locals():
            Path(path).unlink(missing_ok=True)


def _load_silero() -> Any:
    global SILERO_TTS_MODEL, SILERO_TTS_EXAMPLE
    if os.getenv("SILERO_TTS_ENABLED", "false").lower() != "true":
        raise HTTPException(503, "Silero TTS is disabled; review its CC-BY-NC-SA licence before enabling it")
    if SILERO_TTS_MODEL is None:
        try:
            import torch

            SILERO_TTS_MODEL, SILERO_TTS_EXAMPLE, _ = torch.hub.load(
                repo_or_dir="snakers4/silero-models",
                model="silero_tts",
                language="en",
                speaker="v3_en",
            )
        except Exception as exc:  # pragma: no cover - optional dependency/model download
            raise HTTPException(503, f"Silero TTS is unavailable: {exc}") from exc
    return SILERO_TTS_MODEL


def _synthesize_indic(text: str, language: str) -> bytes:
    reference_audio = os.getenv("INDICF5_REF_AUDIO_PATH")
    reference_text = os.getenv("INDICF5_REF_TEXT")
    if not reference_audio or not reference_text:
        raise HTTPException(
            503,
            "IndicF5 requires INDICF5_REF_AUDIO_PATH and INDICF5_REF_TEXT for a reference prompt",
        )
    model = _load_indic_tts()
    try:
        reference_wave, sample_rate = sf.read(reference_audio)
        audio = model(text, reference_wave, reference_text)
        output = io.BytesIO()
        sf.write(output, np.asarray(audio), 24000 if sample_rate else 24000, format="WAV")
        return output.getvalue()
    except Exception as exc:  # pragma: no cover - model implementation is external
        raise HTTPException(503, f"IndicF5 synthesis failed: {exc}") from exc


def _synthesize_english(text: str) -> bytes:
    model = _load_silero()
    try:
        audio = model.apply_tts(text=text, speaker="en_0", sample_rate=48000)
        output = io.BytesIO()
        sf.write(output, audio.numpy(), 48000, format="WAV")
        return output.getvalue()
    except Exception as exc:  # pragma: no cover - optional dependency/model download
        raise HTTPException(503, f"English TTS synthesis failed: {exc}") from exc


class TtsRequest(BaseModel):
    text: str
    language: str


@app.get("/health")
def health() -> dict[str, str | bool]:
    return {
        "ready": True,
        "asr": "indicconformer:hi,te; faster-whisper:optional-en",
        "tts": "indicf5:hi,te; silero:optional-en",
    }


@app.post("/asr")
async def asr(audio: UploadFile = File(...), language: str = Form(...)) -> dict[str, str | int]:
    if language not in {"en-IN", "hi-IN", "te-IN"}:
        raise HTTPException(422, "Only en-IN, hi-IN and te-IN are supported by local voice")
    started = time.perf_counter()
    text = _transcribe_english(await audio.read()) if language == "en-IN" else _transcribe_indic(await audio.read(), language)
    return {"text": text, "latencyMs": round((time.perf_counter() - started) * 1000)}


@app.post("/tts")
def tts(request: TtsRequest) -> Response:
    if request.language not in {"en-IN", "hi-IN", "te-IN"}:
        raise HTTPException(422, "Only en-IN, hi-IN and te-IN are supported by local voice")
    if not request.text.strip() or len(request.text) > 1_000:
        raise HTTPException(422, "TTS text must contain 1-1000 characters")
    started = time.perf_counter()
    audio = _synthesize_english(request.text) if request.language == "en-IN" else _synthesize_indic(request.text, request.language)
    response = Response(content=audio, media_type="audio/wav")
    response.headers["X-Voice-Latency-Ms"] = str(round((time.perf_counter() - started) * 1000))
    return response
