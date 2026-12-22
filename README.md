# Mutant Slayer 🧬⚔️

> **Deterministic AST mutation testing and autonomous test-hardening developer tool**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Vitest](https://img.shields.io/badge/Vitest-5.1-yellow.svg)](https://vitest.dev/)
[![SonarQube Cloud](https://img.shields.io/badge/SonarQube_Cloud-Quality_Gate-success.svg)](https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## What It Does

Mutant Slayer is an open-source AST mutation testing and automated test-hardening tool. It introduces precise, deterministic code mutations across your codebase (`TypeScript`, `JavaScript`, `HTML`, `CSS`, `Python`), executes your test suite against each variant, and automatically repairs surviving mutants or writes new hardening test cases.

### The 4-Stage Pipeline (`Scout -> Runner -> Slayer -> Reporter`)

1. **Scout:** Parses abstract syntax trees (AST) to discover robust mutation points across supported languages.
2. **Runner:** Executes your test suite (Vitest / Pytest) in an isolated sandbox against each mutant, tracking outcomes (`killed`, `survived`, `slayed`, `pending`, `skipped`) with atomic crash-safe JSON checkpoints.
3. **Slayer (Tirion):** Automatically analyzes surviving mutants and generates comprehensive new test assertions to kill them.
4. **Reporter:** Generates Markdown & HTML reports and exports professional PDFs directly into your `Downloads` folder.

---

## Quickstart (4 Easy Steps)

### 1. Prerequisites
- **Node.js** 22+ & npm
- **Tirion CLI** installed and configured
- *(Optional)* **Python + pytest** for Python mutation targets

### 2. Clone & Install
```bash
git clone https://github.com/MDTumbi/Mutant-Slayer.git
cd Mutant-Slayer
npm install
npm link
```

### 3. Configure Environment
Copy `.env.example` to `.env` and set up your environment variables (such as `TIRION_BIN`, `TIRION_HOME`, and API keys if applicable):
```bash
cp .env.example .env
```

### 4. Run
- **Interactive Guided CLI:**
  ```bash
  mutant-slayer
  ```
- **Unattended Run:**
  ```bash
  mutant-slayer run --target <path|github-url> --min-hours 6
  ```

---

## CLI Commands & Outputs

| Command | Description |
| :--- | :--- |
| `mutant-slayer` | Launch the interactive guided CLI / AGI REPL shell |
| `mutant-slayer run` | Execute the mutation & slayer pipeline on a target path or GitHub URL |
| `mutant-slayer scout` | Scan and list mutation points in target source files |
| `mutant-slayer status` | Inspect current run progress, checkpoint stats, and mutation scores |
| `mutant-slayer sonar` | Check SonarQube Cloud Quality Gate status |

### Where Outputs Go
- **Checkpoints & State:** `.omega/mutant-state.json` (enables crash recovery and resume)
- **Logs & Runs:** `logs/` and `runs/`
- **Reports:** `reports/` (Markdown / HTML) and PDF exported to `Downloads/`

---

## AI Tool Disclosure & License

- **AI Tool Disclosure:** **Tirion (by Sonar)** was used as the primary coding and review agent, and **Antigravity** assisted with planning, debugging, and workflow guidance.
- **License:** [MIT License](LICENSE)
