# Mutant Slayer 🧬⚔️

> **Deterministic AST mutation testing and autonomous test-hardening agent for Omega**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Vitest](https://img.shields.io/badge/Vitest-5.1-yellow.svg)](https://vitest.dev/)
[![SonarQube Cloud](https://img.shields.io/badge/SonarQube_Cloud-Quality_Gate-success.svg)](https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## 🚀 What is Mutant Slayer?

Mutant Slayer is an elite autonomous test-hardening and AST mutation testing agent built for Omega and powered by Tirion (by Sonar). It systematically discovers fragility in your test suites by introducing precise, deterministic code mutations across your codebase (`TypeScript`, `JavaScript`, `HTML`, `CSS`, `Python`), challenging your test runner, and autonomously repairing surviving mutants or writing new hardening test cases.

### The 4-Stage Pipeline (`Scout -> Runner -> Slayer -> Reporter`)

1. **Scout:** Parses abstract syntax trees (AST) to discover robust mutation points across supported languages.
2. **Runner:** Executes your test suite (Vitest / Pytest) in an isolated sandbox against each mutant, tracking outcomes (`killed`, `survived`, `slayed`, `pending`, `skipped`) with atomic crash-safe JSON checkpoints.
3. **Slayer (Tirion):** Automatically analyzes surviving mutants and generates comprehensive new test assertions to kill them.
4. **Reporter:** Generates gorgeous Markdown & HTML Morning Reports and exports professional PDFs directly into your `Downloads` folder.

---

## 🏛️ Architecture

```mermaid
flowchart LR
    subgraph Target Code
        T[Source Files .ts/.js/.py]
    end
    
    subgraph Mutant Slayer Engine
        S[Scout AST Parser] --> R[Runner Sandbox]
        R -->|Survived Mutant| SL[Slayer Tirion AI Fixer]
        SL -->|New Test Case| T
    end
    
    subgraph Observability
        R -->|mutant-state.json| RP[reports/]
        RP -->|PDF Export| DL[Downloads/]
        RP --> SQ[SonarQube Cloud Quality Gate]
    end
```

---

## ⚡ Setup & Configuration

### 1. Install Dependencies & Link CLI
```bash
npm install
npm link
```

### 2. Configure Environment
Copy `.env.example` to `.env` and configure your API keys / Tirion settings:
```bash
cp .env.example .env
```

---

## 🖥️ Standalone CLI Usage (`mutant-slayer`)

### Interactive AGI REPL Shell
Launch the interactive CLI by running `mutant-slayer` with no arguments:
```bash
mutant-slayer
```
*Features an animated Linux-style startup sequence, Braille spinners, and guided prompts for target selection, Tirion max slay limits, and unattended run hours.*

### Direct Subcommands
- **Run Mutation & Slayer Pipeline:**
  ```bash
  mutant-slayer run -t targets/billing-core --min-hours 6
  ```
  *(Supports local folder paths or public GitHub repo URLs, e.g. `mutant-slayer run -t https://github.com/expressjs/express`)*
- **Check Checkpoint Progress & Mutation Score:**
  ```bash
  mutant-slayer status -t targets/billing-core
  ```
- **Check SonarQube Cloud Quality Gate:**
  ```bash
  mutant-slayer sonar
  ```
- **Scan Target for Mutants (Scout):**
  ```bash
  mutant-slayer scout -t targets/billing-core
  ```

---

## 🛡️ Pull-the-Plug Crash Recovery & 6+ Hour Unattended Run

Mutant Slayer features an **atomic crash-safe checkpoint architecture** (`.omega/mutant-state.json`). 
- Every mutant execution status is atomically persisted with checksums and temp file swaps.
- If your system loses power, encounters an unhandled exception, or you pull the plug during a 6+ hour unattended night shift run, simply restart `mutant-slayer run`. Mutant Slayer resumes exactly where it left off without repeating completed mutant evaluations.
- Automatically exports a styled Morning Report PDF to `~/Downloads/mutant-slayer-report-<runId>.pdf`.

---

## ☁️ SonarQube Cloud Integration

- **Project Overview:** [SonarQube Cloud Dashboard](https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer)
- **Quality Gate:** Real-time synchronization via `fetchSonarStatus('MDTumbi_Mutant-Slayer')` with graceful fallbacks and 60s caching.

---

## 🤖 AI Tool Disclosure

Built primarily with **Tirion (by Sonar)** as the primary coding and review agent; **Antigravity** was used for architecture planning, debugging, and hackathon workflow guidance.
