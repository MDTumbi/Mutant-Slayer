# Mutant Slayer 🧬⚔️

> **Deterministic AST mutation testing and autonomous test-hardening agent for Omega**

[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-blue.svg)](https://www.typescriptlang.org/)
[![Vitest](https://img.shields.io/badge/Vitest-5.1-yellow.svg)](https://vitest.dev/)
[![SonarQube Cloud](https://img.shields.io/badge/SonarQube_Cloud-Quality_Gate-success.svg)](https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

---

## 🚀 What is Mutant Slayer?

Mutant Slayer is an elite autonomous test-hardening and AST mutation testing agent built for Omega. It systematically discovers fragility in your test suites by introducing precise, deterministic code mutations across your codebase, challenging your test runner, and autonomously repairing surviving mutants or writing new hardening test cases.

### The 4-Stage Pipeline (`Scout -> Runner -> Slayer -> Reporter`)

1. **Scout:** Parses abstract syntax trees (AST) to discover robust mutation points across supported languages (TypeScript, JavaScript, HTML, CSS, Python).
2. **Runner:** Executes your test suite (Vitest) in an isolated sandbox against each mutant, tracking outcomes (`killed`, `survived`, `slayed`, `pending`, `skipped`) with atomic crash-safe JSON checkpoints.
3. **Slayer:** Automatically patches surviving mutants or generates comprehensive new test assertions.
4. **Reporter:** Generates gorgeous Markdown & HTML morning reports.

---

## 🏛️ Architecture

```mermaid
flowchart LR
    subgraph Target Code
        T[Source Files .ts/.js]
    end
    
    subgraph Mutant Slayer Engine
        S[Scout AST Parser] --> R[Runner Sandbox]
        R -->|Survived Mutant| SL[Slayer AI Fixer]
        SL -->|New Test Case| T
    end
    
    subgraph Observability
        R -->|mutant-state.json| RP[reports/]
        RP --> SQ[SonarQube Cloud Quality Gate]
    end
```

---

## ⚡ Setup & Quickstart

### 1. Install Dependencies
```bash
npm install
```

### 2. Configure Environment
Copy `.env.example` (if present) or configure your environment variables:
```bash
cp .env.example .env
```

## ⚡ Setup & CLI Quickstart

### 1. Install Dependencies & Link CLI
```bash
npm install
npm link
```

### 2. Launch Interactive REPL Shell
Run `mutant-slayer` with no arguments to launch the interactive CLI:
```bash
mutant-slayer
```

### 3. CLI Subcommands
- **Run Mutation & Slayer Pipeline:**
  ```bash
  mutant-slayer run -t targets/billing-core
  ```
  *(Can also pass a public GitHub URL, e.g. `mutant-slayer run -t https://github.com/expressjs/express`)*
- **Check Checkpoint & Mutation Score Status:**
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

### 4. Validate Omega Specification
```bash
npm run omega:validate
```

---

## 🛡️ Pull-the-Plug Crash Recovery & 6+ Hour Unattended Run

Mutant Slayer features an **atomic crash-safe checkpoint architecture** (`.omega/mutant-state.json`). 
- Every mutant execution status (`pending`, `killed`, `survived`, `slayed`, `skipped`) is atomically persisted with checksums and temp file swaps.
- If your system loses power, encounters an unhandled exception, or you pull the plug during a 6+ hour unattended night shift run, simply restart `npm run nightshift`. Mutant Slayer will instantly resume exactly where it left off without repeating completed mutant evaluations.

---

## ☁️ SonarQube Cloud Integration

- **Project Overview:** [SonarQube Cloud Dashboard](https://sonarcloud.io/project/overview?id=MDTumbi_Mutant-Slayer)
- **Quality Gate:** Real-time synchronization via `fetchSonarStatus('MDTumbi_Mutant-Slayer')` with graceful fallbacks and 60s caching.

---

## 🤖 AI Tool Disclosure

Built primarily with **Tirion (by Sonar)**; **Antigravity** was used for architecture planning, debugging, and hackathon workflow guidance.
