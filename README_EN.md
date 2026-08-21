# DeepSeek Harness Voice Plugin

[中文说明](README.md)

An unofficial local voice plugin for the DeepSeek Harness Web UI.

- Faster Whisper speech-to-text for Chinese, English, and mixed speech.
- Provisional text that appears and is corrected while recording.
- A final full-audio transcription after recording stops.
- Edge TTS playback from the `🔊` button beside each assistant response.

The project is currently tested mainly on Windows 11 with Python 3.12 and CPU inference. DeepSeek Harness is evolving quickly, so future UI releases may require compatibility updates.

## Recommended DSH installation

Install the plugin package directly from GitHub:

```powershell
dsh plugin --profile web add github:neomakers/deepseek-harness-voice-plugin
```

This adds the package and its bundle patch to the `web` profile. Then prepare the local Python runtime and model once:

```powershell
$dshWorkspace = "D:\\dsh-workspace"
$venv = Join-Path $dshWorkspace "faster-whisper-venv"
$modelDir = Join-Path $dshWorkspace "faster-whisper-model"
$voicePackage = Join-Path $env:USERPROFILE ".dsh\\profiles\\web\\node_modules\\dsh-web-voice"

New-Item -ItemType Directory -Path $dshWorkspace -Force | Out-Null
py -3.12 -m venv $venv
$python = Join-Path $venv "Scripts\\python.exe"
& $python -m pip install --upgrade pip
& $python -m pip install -r (Join-Path $voicePackage "requirements.txt")
& (Join-Path $venv "Scripts\\hf.exe") download Systran/faster-whisper-base --local-dir $modelDir

$env:DSH_EDGE_TTS_PYTHON = $python
$env:DSH_FASTER_WHISPER_PYTHON = $python
$env:DSH_FASTER_WHISPER_MODEL = $modelDir
Set-Location $dshWorkspace
npx.cmd --yes @deepseek-ai/dsh web --port 3080
```

Open <http://127.0.0.1:3080/>. The first microphone click loads the local model; later dictation requests reuse the resident worker.

Edge TTS requires a network connection. Faster Whisper transcription runs locally. This plugin does not require or store a DeepSeek API key.

## Tests

```powershell
npm.cmd install
npm.cmd test
py -3.12 -m unittest discover -s tests -p "test_*.py"
```

This is an experimental community plugin and is not an official DeepSeek project.
