# Optional local voice bridge

This is an optional, local-only ASR/TTS process. The Node API remains in mock
mode by default, and falls back to mock events if Groq or this bridge is not
available. It receives audio and text only; it never receives a phone number and
never places a call.

## Setup

Use Python 3.10-3.12 for the smoothest PyTorch support; Python 3.14 was only
syntax-checked in this environment. Install a PyTorch build appropriate for the machine
(CPU or CUDA) first, then install the bridge dependencies:

```powershell
cd voice-local
python -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
pip install torch torchaudio
pip install -r requirements.txt
python -m uvicorn server:app --host 127.0.0.1 --port 8765
```

The first Hindi/Telugu request downloads the 600M-parameter IndicConformer ASR
model and the first IndicF5 request downloads its TTS model. Expect several GB
of model/cache storage and materially better latency with a CUDA GPU. CPU-only
execution is supported as a demonstration, but no latency target is promised.

IndicConformer is used for Hindi and Telugu ASR. English ASR is an optional
`faster-whisper` path because IndicConformer is an Indian-language model. Install
it only for English microphone input:

```powershell
pip install faster-whisper
$env:VOICE_ENGLISH_ASR_MODEL='small.en'
```

IndicF5 supports Hindi and Telugu, but requires a short reference WAV and the
exact text spoken in that reference:

```powershell
$env:INDICF5_REF_AUDIO_PATH='C:\path\to\fictional-demo-reference.wav'
$env:INDICF5_REF_TEXT='नमस्ते, यह एक डेमो आवाज़ है।'
```

English TTS uses an optional Silero path. It is disabled by default until the
licence is reviewed for the intended use:

```powershell
$env:SILERO_TTS_ENABLED='true'
```

The bridge exposes `GET /health`, `POST /asr` (multipart `audio` and `language`)
and `POST /tts` (JSON `text` and `language`). TTS is returned as a WAV after
full synthesis; this is a first-audio measurement point, not token-level audio
streaming. Groq response text is streamed separately as SSE chunks by the Node
adapter.

The model cards and upstream repositories should be reviewed before a
commercial deployment. IndicConformer and IndicF5 are MIT-licensed. Silero's
model repository uses CC-BY-NC-SA, so enabling it is not a blanket commercial
permission. The demo makes no claim of human-quality speech: listen to the
generated WAV and record actual latency before making quality claims.
