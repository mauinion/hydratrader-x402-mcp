# hydratrader-x402-mcp

**Free $0 local digital PDF extractor for Cursor and Claude — only pays $0.75 for GPU OCR when a PDF is actually scanned.** Hard **`--max-per-call`** and **`--daily-cap`** spend guardrails stop payments before they exceed your limits.

Also includes pay-per-call speaker-diarized audio transcription and schema-verified document extraction for AI agents — zero API keys, zero monthly subscriptions.

Ships from one repo as an **MCP Server**, a **standalone CLI**, and a drop-in **`SKILL.md`** powered by [`https://x402.hydratrader.ai`](https://x402.hydratrader.ai) on **Base USDC (x402 v2)**.

![Terminal demo showing live HTTP 402 prices, benchmark receipts, and a free local PDF check](assets/demo.gif)

Try it without a wallet: `npx -y github:mauinion/hydratrader-x402-mcp demo`

---

## Verified Benchmark Receipts

Measured on live Base mainnet x402 settlements against `x402.hydratrader.ai`:

| Capability | Route | Price (Base USDC) | Verified Production Receipts |
|---|---|---:|---|
| **Audio Transcription + Diarization** | `POST /v1/transcribe-diarize` | **$0.50** | **0.85% WER** (Whisper `large-v3-turbo` + ECAPA-TDNN), **4.1s–18.4s** GPU inference, up to 60 min / 250 MB |
| **Scanned PDF OCR + Tables** | `POST /v1/ocr-pdf-extract` | **$0.75** | **100% exact numeric table preservation** on 4-page scanned invoice & SLA PDFs (Docling + RapidOCR), **22.5s–23.3s** GPU inference, up to 50 pages / 50 MB |
| **Schema-Verified JSON Extraction** | `POST /v1/document-extract` | **$0.30** | Every returned field carries a **verbatim source quote & page number**; unverified guesses are dropped |
| **Local PDF Pre-Flight Inspection** | `inspect_pdf` (local) | **$0.00** | Runs locally in **<100ms**, classifies `digital` vs `scanned` vs `mixed`, and automatically saves you **$0.75** on digital PDFs |

---

## Why Developers & Agents Prefer This MCP Server

1. **Zero-Wallet Instant Preview** — Run `test_connection_and_demo` or `inspect_pdf` immediately with no wallet configured to verify live endpoints, live HTTP 402 prices, and real sample outputs in 5 seconds.
2. **Smart Pre-Flight PDF Routing (Saves $0.75 Automatically)** — Before paying `$0.75` for GPU OCR on a local PDF, the server inspects selectable text density in <100ms. Clean digital PDFs are extracted locally for **$0.00** (unless you pass `force_ocr: true`).
3. **Hard Spend Guardrails & Idempotency** — `--max-per-call` (default `$1.00`) and `--daily-cap` (default `$5.00`) are enforced **before** signing any x402 payment, backed by a persistent UTC daily ledger (`spend-ledger.json`) and async job cache (`jobs-cache.json`) so timeouts or retries never double-charge.
4. **One-Shot Composite Workflows** — `scanned_pdf_to_json` and `recording_to_action_items` chain our stack behind the scenes and check worst-case workflow cost up front.
5. **Context-Window Protection** — Long transcripts or multi-page OCR outputs exceeding `max_inline_chars` (default `12,000`) are automatically saved to `.md` and `.json` files on disk, returning a clean summary, speaker/page metadata, preview, and exact file paths.
6. **Triple-Format Distribution** — Use it as an **MCP stdio server**, a **CLI** (`npx github:mauinion/hydratrader-x402-mcp ...`), or a drop-in **`SKILL.md`**.

---

## 10-Second Quickstart

### 1. Try it right now (no wallet required)
```bash
npx -y github:mauinion/hydratrader-x402-mcp demo
npx -y github:mauinion/hydratrader-x402-mcp inspect ./your-file.pdf
```

### 2. One-command wallet & MCP client setup
```bash
npx -y github:mauinion/hydratrader-x402-mcp init
```
This creates a dedicated low-balance Base EOA wallet at `~/.config/hydratrader-x402-mcp/wallet.json` (`chmod 600`), prints your Base address to top up with `$2–$10` USDC (zero ETH gas required for x402 EIP-3009 signatures), and prints copy-paste configs for **Cursor**, **Claude Desktop**, and **Claude Code**.

### 3. Add to Cursor / Claude Desktop / Claude Code

**Cursor (`~/.cursor/mcp.json`) / Claude Desktop (`claude_desktop_config.json`):**
```json
{
  "mcpServers": {
    "hydratrader-x402": {
      "command": "npx",
      "args": [
        "-y",
        "github:mauinion/hydratrader-x402-mcp",
        "--max-per-call",
        "1.25",
        "--daily-cap",
        "5.00"
      ]
    }
  }
}
```

**Claude Code:**
```bash
claude mcp add hydratrader-x402 -- npx -y github:mauinion/hydratrader-x402-mcp --max-per-call 1.25 --daily-cap 5.00
```

---

## Architecture

```
┌──────────────────────────────┐
│  Cursor / Claude / CLI Agent │
└──────────────┬───────────────┘
               │ stdio MCP / CLI
               ▼
┌──────────────────────────────────────────────────────────┐
│                 hydratrader-x402-mcp                     │
│  ┌─────────────────┐  ┌───────────────────────────────┐  │
│  │ Smart PDF Check │  │ SpendGuard + Idempotency Cache│  │
│  │ (<100ms local)  │  │ --max-per-call / --daily-cap  │  │
│  └────────┬────────┘  └───────────────┬───────────────┘  │
│           │ digital? ($0.00)          │ scanned/paid     │
│           ▼                           ▼                  │
│  ┌─────────────────┐  ┌───────────────────────────────┐  │
│  │ Local Text Out  │  │ @x402/fetch + @x402/evm (v2)  │  │
│  └─────────────────┘  │ Auto Async Poll + Progress    │  │
│                       └───────────────┬───────────────┘  │
│                                       │ Context Guard    │
│                                       │ (.md + .json)    │
└───────────────────────────────────────┼──────────────────┘
                                        │ HTTP 402 (Base USDC)
                                        ▼
                      https://x402.hydratrader.ai
                  (GPU Docling/RapidOCR, Whisper, Extract)
```

---

## MCP Tools Reference

| Tool | Cost | Wallet Required? | Description |
|---|---:|:---:|---|
| `test_connection_and_demo` | `$0.00` | No | Checks live `/health`, `/ready`, and HTTP 402 prices; returns verified OCR & audio sample outputs. |
| `inspect_pdf` | `$0.00` | No | Inspects a local PDF in <100ms (`digital` / `scanned` / `mixed`) and recommends the cheapest route. |
| `estimate_cost_and_budget` | `$0.00` | No | Shows route prices, live Base USDC balance (if wallet configured), today's UTC spend, and remaining caps. |
| `ocr_pdf_extract` | `$0.00` / `$0.75` | Only if scanned | Local `pdf_path` (auto-base64, ≤50 MB) or `pdf_url`. Auto-bypasses GPU OCR on clean digital PDFs unless `force_ocr: true`. |
| `transcribe_diarize` | `$0.50` | Yes | GPU Whisper `large-v3-turbo` + ECAPA-TDNN diarization from public `audio_url` with automatic async polling & progress notifications. |
| `document_extract` | `$0.30` | Yes | Extracts schema-verified JSON with verbatim quotes from `text`, `url`, or local digital `pdf_path`. |
| `scanned_pdf_to_json` | `$0.30` / `$1.05` | Yes | **Composite workflow:** smart PDF pre-flight → GPU OCR only if scanned → `document_extract` into your JSON schema. |
| `recording_to_action_items` | `$0.51` | Yes | **Composite workflow:** `transcribe_diarize` → `summarize` → speaker-attributed summary, key decisions, and action items. |

---

## Standalone CLI Reference

```bash
hydratrader-x402-mcp [serve]          # Start stdio MCP server (default)
hydratrader-x402-mcp init [--force]   # Generate dedicated Base wallet (0600) & print client configs
hydratrader-x402-mcp demo             # Free live connectivity check + verified sample outputs
hydratrader-x402-mcp inspect <pdf>    # Free local PDF digital/scanned classifier
hydratrader-x402-mcp budget           # Wallet address, live Base USDC balance, and daily spend
hydratrader-x402-mcp ocr <path|url> [--force-ocr] [--max-pages N] [--out <dir>]
hydratrader-x402-mcp transcribe <url> [--lang en] [--speakers N] [--out <dir>]
```

### Configuration Flags & Environment Variables

| CLI Flag | Environment Variable | Default |
|---|---|---|
| `--max-per-call <usd>` | `X402_MAX_PER_CALL_USD` | `1.00` |
| `--daily-cap <usd>` | `X402_DAILY_CAP_USD` | `5.00` |
| `--config-dir <dir>` | `X402_CONFIG_DIR` | `~/.config/hydratrader-x402-mcp` |
| `--base-url <url>` | `X402_BASE_URL` | `https://x402.hydratrader.ai` |
| `--max-inline-chars <n>` | `X402_MAX_INLINE_CHARS` | `12000` |
| `--out <dir>` | `X402_OUTPUT_DIR` | `./hydratrader-outputs` |
| *(env only)* | `X402_PRIVATE_KEY` | *(loads `wallet.json` if unset)* |

---

## Development & Testing

```bash
npm install
npm run typecheck
npm run build
npm test
```

All paid x402 and async-polling tests run against a local mock HTTP server — **zero real USDC is spent during `npm test`**.

## License

MIT — see [LICENSE](./LICENSE).
