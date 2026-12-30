# Maqi 1

A desktop AI coding assistant for Windows. Chat with a model, or connect a project folder (or a GitHub repository) and tell the agent what to change: it reads the files, makes the edits, and you choose whether to keep, undo or commit them.

![Maqi 1 start screen](docs/screenshot.png)

Models can run **on your own PC** (free, offline, no graphics card needed, fine on 8 GB RAM) or **online** with your own API key (Claude, GPT, Gemini and others).

## Install

Download `Maqi-1-Setup-<version>.exe` from the [Releases page](https://github.com/Iqam101/Maqi-1/releases) and run it. It installs the app with Start Menu and desktop shortcuts and an uninstaller. If you would rather not install anything, download `Maqi-1-Portable-<version>.exe` from the same page and run it directly; the portable copy does not update itself, so get new versions from the Releases page.

Windows may show a "Windows protected your PC" notice because the installer is not code-signed. Choose **More info > Run anyway**.

## What it does

| Area | Details |
|---|---|
| **Run locally** | One click installs the llama.cpp engine (about 27 MB). Pick a model by purpose (coding, chat and writing, reasoning, fastest); the app shows which ones fit your PC, downloads them with progress, pause and resume, and runs them on the CPU. |
| **More local sources** | Search Hugging Face for any GGUF model, paste a direct link, add a `.gguf` file you already have, or use models from a running Ollama (and pull new ones by name). |
| **Run online** | Anthropic (Claude), OpenAI, Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, LM Studio, Ollama, or any OpenAI-compatible server. Keys are encrypted with Windows and never leave the PC except to that provider. |
| **Agent** | Connect a folder; the agent lists, reads, searches, edits, creates and deletes files inside it and can run commands (asking first by default). It can never touch anything outside the connected folder. It is told which languages and frameworks the project uses and which tools are installed on the PC, changes only the part you asked about, and refuses to save a file with "rest of the code" in place of real lines. |
| **Interrupt and steer** | You do not have to wait for the agent to finish. Type the next step and press Enter while it is working: it stops what it is doing, keeps what it has already done (with its own "files changed" card), and moves on to your new message. With an empty box the send button is a Stop button. |
| **Edited files** | Files Maqi has changed are highlighted in the project tree with an **Edited** or **New** label, and folders that hold them get a dot, while the agent is still working and until you keep, undo or commit the change. |
| **Run the project** | Press **Run the project** under the message box, or type it your own way: "run", "ok run the system", "start my website", "run it in the browser", or the project's name. The app starts the project itself and opens it on the Preview screen, so it works without a model and with small local models that say they cannot run code; the button becomes **Stop the project** ("stop it" works too). Inside a longer request ("fix the header, then run it") the agent starts the project, is told whether the page answered and what the project printed, and can fix an error and run it again; if the model does not do it, the app does. |
| **Any language** | The app works out how a project starts: npm, pnpm, yarn or bun scripts, Python (Django, Flask, FastAPI, Streamlit, or a plain script), PHP and Laravel, Ruby and Rails, .NET, Go, Rust, Java (Maven, Gradle, Spring Boot), Deno, Flutter, Docker Compose, a `start.bat` of your own, or plain HTML. A page and the API it talks to (`dev` + `dev:api`, or `frontend/` + `backend/`) are started together and stopped together. A script that just runs and ends has its output shown in the chat. If the language's tools are not installed, the app says which one is missing. |
| **Change this part** | On the Files screen, select lines (drag in the code, or on the line numbers), type what should change and press **Change**. The model rewrites only those lines, you see the difference, and **Apply** saves it. This needs no tool calling, so it works well with small local models. |
| **Review, undo, commit** | Every edit is recorded. Review the diff, undo everything with one click, keep it, or commit it with git. |
| **Restore points** | Every change by Maqi and every file you save on the Files screen is a point you can go back to. **Restore points** (Files screen, or on a "files changed" card in the chat) lists them; **Go back to before this** puts the project's files as they were just before that change, and going back can itself be undone. |
| **Preview** | Run the project on your PC and see its pages inside the app, or press **Browser** to open them in your browser. Plain HTML sites are served straight from the folder and reload when a file changes; other projects start with their own command (`npm run dev`, `php -S`, Django, or one you type). The page is only reachable from your own PC. |
| **GitHub** | The **GitHub** button in the sidebar clones a repository from a link or from your own list and opens it. Edit it, then pull and push from the Files screen. Connect your account in Settings with a personal access token to use private repositories and push. |
| **Files** | Browse the project, read files with syntax colouring, edit and save. |
| **Themes** | Matrix (default), Ocean, Amethyst, Ember and Slate, each in dark and light, plus text size. |
| **Updates** | Settings > Updates > Check for updates downloads the newest release from this repository and installs it. |

## Which model should I pick?

On the **Models** screen, choose what you need it for. Rough guide:

| Your RAM | Good choice |
|---|---|
| 8 GB | Qwen2.5 Coder 3B (coding), Llama 3.2 3B (chat), Qwen3 4B (reasoning) |
| 16 GB | Qwen2.5 Coder 7B, Llama 3.1 8B, DeepSeek R1 8B |
| 4 GB or a very old PC | Qwen2.5 Coder 1.5B, Gemma 3 1B, Llama 3.2 1B |

Small local models are slower and less capable than Claude or GPT. They work best with clear, specific requests ("in `index.html`, change the heading to ..."), and best of all with **Change this part** on the Files screen, where they only have to rewrite the lines you selected. For big jobs, use an online model and switch to a local one to keep going offline.

## For developers

Requirements: [Node.js](https://nodejs.org) 20 or newer, Windows 10 or 11.

```powershell
npm install        # once
npm start          # run the app from source
npm test           # static check + backend tests (no network, no model needed)
npm run dist       # build dist/Maqi-1-Setup-<version>.exe and the portable exe
```

Other scripts: `npm run dev` (F12 opens dev tools), `npm run icon` (redraw the icon), `npm run verify-catalog` (check every model download link still works).

### Project layout

```
src/
  main/                    Electron main process (Node.js)
    main.js                app start, window, custom maqi:// protocol
    preload.js             the only bridge to the window
    ipc.js                 every call the window may make
    store.js  paths.js     settings, encrypted keys, data folders
    selftest.js            screenshot walk-through used for testing
    services/
      catalog.js           the built-in model list (purpose, size, RAM)
      localModels.js       downloads, Hugging Face search, installed models
      llamaRuntime.js      installs and runs the llama.cpp engine
      ollama.js            talks to a running Ollama
      downloader.js        resumable downloads with progress
      providers/           Anthropic (official SDK) and OpenAI-compatible APIs
      agent/               tools, prompts, the agent loop, "change this part" (quickEdit.js)
      project.js           the project's languages, frameworks and installed tools
      checkpoints.js       records edits for review, undo and restore points
      preview.js           runs the project locally (file server or its start command)
      git.js  github.js    git commands, GitHub account and repositories
      updater.js           checks GitHub releases and runs the installer
      workspace.js diff.js hardware.js chats.js
  renderer/                the window (plain HTML, CSS and JavaScript modules)
    index.html
    styles/                themes, base controls, layout, chat, other views
    js/                    app shell, shared helpers, and one file per screen in js/views/
scripts/                   tests, icon generator, catalog link checker
build/                     icon used by the installer
```

No framework and no bundler: the window is plain DOM code, which keeps the app light on low-end PCs.

### Publishing an update

1. Change `"version"` in `package.json` (for example `1.0.1`).
2. Run `npm run dist`.
3. On GitHub, create a release with the tag `v1.0.1` and attach `dist/Maqi-1-Setup-1.0.1.exe` (and the portable exe if you like).

Installed copies find it through **Settings > Updates > Check for updates**. The repository it looks at is `Iqam101/Maqi-1`; it can be changed in the same place.

### Notes on the Claude integration

Claude models are called through the official `@anthropic-ai/sdk` with streaming, adaptive thinking and tool use. The agent loop runs inside the app (not on Anthropic's hosted agents) because its tools act on files on your PC and need your approval. If Claude declines a request, the app asks Anthropic to retry it on a fallback model.

### Where data is stored

`%APPDATA%\Maqi 1` holds settings, chats, undo checkpoints, the local engine and downloaded models (the models folder can be moved in Settings). API keys and the GitHub token are in `secrets.json`, encrypted with Windows DPAPI for your user account.

## Licence

MIT. See [LICENSE](LICENSE). The local engine is [llama.cpp](https://github.com/ggml-org/llama.cpp) (MIT), downloaded from its official releases. Models are downloaded from their publishers on Hugging Face and each has its own licence.
