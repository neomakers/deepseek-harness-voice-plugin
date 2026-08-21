# DeepSeek Harness 语音插件

[English](README_EN.md)

这是一个面向 DeepSeek Harness Web UI 的非官方本地语音插件：

- Faster Whisper：中文、英文及中英混合语音输入。
- 实时暂定文字：录音过程中在输入框持续出现并修正。
- 最终转写：停止录音后用完整音频生成最终文字。
- Edge TTS：在每条回答的操作栏中点击 `🔊` 朗读。

项目目前主要在 Windows 11、Python 3.12 和 CPU 推理环境下测试。DeepSeek Harness 仍在快速变化，宿主界面升级后可能需要同步适配。

## 推荐安装：DSH 插件命令

当前可以直接从 GitHub 安装插件本体：

```powershell
dsh plugin --profile web add github:neomakers/deepseek-harness-voice-plugin
```

该命令会把插件加入 `web` profile，并自动加载 `cordis.patch.yml`，不再需要手动复制 `src`。安装后仍需按下一节准备一次本地 Python 环境和 Faster Whisper 模型，然后重启 Harness。

## 本地语音环境

### 1. 确定插件目录

```powershell
$voicePackage = Join-Path $env:USERPROFILE ".dsh\\profiles\\web\\node_modules\\dsh-web-voice"
Test-Path $voicePackage
```

输出 `True` 表示插件本体安装成功。

### 2. 准备本地 Python 环境和模型

把 `$dshWorkspace` 改成你平时启动 Harness 的工作目录：

```powershell
$dshWorkspace = "D:\\dsh-workspace"
$venv = Join-Path $dshWorkspace "faster-whisper-venv"
$modelDir = Join-Path $dshWorkspace "faster-whisper-model"

New-Item -ItemType Directory -Path $dshWorkspace -Force | Out-Null
py -3.12 -m venv $venv
$python = Join-Path $venv "Scripts\\python.exe"
& $python -m pip install --upgrade pip
& $python -m pip install -r (Join-Path $voicePackage "requirements.txt")
& (Join-Path $venv "Scripts\\hf.exe") download Systran/faster-whisper-base --local-dir $modelDir
```

模型不会提交到 GitHub。`faster-whisper-base` 体积和 CPU 压力适中；低配置电脑也可以改用 `Systran/faster-whisper-tiny`，但准确率通常较低。

### 3. 启动 Harness

在同一个 PowerShell 窗口设置运行路径，然后启动：

```powershell
$env:DSH_EDGE_TTS_PYTHON = $python
$env:DSH_FASTER_WHISPER_PYTHON = $python
$env:DSH_FASTER_WHISPER_MODEL = $modelDir

Set-Location $dshWorkspace
npx.cmd --yes @deepseek-ai/dsh web --port 3080
```

浏览器打开 <http://127.0.0.1:3080/>。首次点击麦克风需要加载本地模型，后续会复用常驻进程。

## 使用方式

- 输入框旁的 `🎤`：开始或停止本地语音输入。
- 输入框中的灰色临时文字：实时识别结果，可能持续修正。
- 回答操作栏中的 `🔊`：使用 Edge TTS 朗读当前回答。
- 独立测试页：<http://127.0.0.1:3080/plugins/dsh-web-voice/whisper-test>。

Edge TTS 需要网络；Faster Whisper 转写在本机完成。插件本身不需要 DeepSeek API Key，也不会把 API Key 写入仓库。

## 开发与测试

```powershell
npm.cmd install
npm.cmd test
py -3.12 -m unittest discover -s tests -p "test_*.py"
```

当前自动化测试覆盖 UI 注入、实时转写状态、滚动音频窗口、手动编辑保护、工作进程协议、HTTP 路由和 Edge TTS 桥接。真实麦克风和扬声器仍需在 Harness 页面中人工验收。

## 说明

本项目是社区实验性插件，并非 DeepSeek 官方项目。请勿提交 API Key、模型文件、录音、日志或包含个人路径的配置。
