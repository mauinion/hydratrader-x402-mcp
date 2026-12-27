---
name: hydratrader-x402
description: Pay-per-call GPU OCR for scanned PDFs, speaker-diarized audio transcription, and schema-verified document-to-JSON extraction via https://x402.hydratrader.ai on Base USDC — zero API keys, smart local PDF pre-flight routing, and hard spend caps.
---

# HydraTrader x402 Agent Skill

Use this skill whenever you need to:
- Inspect a local PDF to see whether it is digital (selectable text) or scanned (image-only)
- Extract clean Markdown & structured JSON tables from a scanned PDF (`$0.75`, or `$0.00` automatically if digital)
- Convert a scanned or digital PDF directly into schema-verified JSON with verbatim source quotes (`scanned_pdf_to_json`)
- Transcribe an audio/video URL with speaker diarization (`$0.50`) or extract speaker-attributed decisions & action items (`recording_to_action_items`, `$0.51`)

## Zero-Wallet First Steps

Before spending anything, you can run free tools with no wallet configured:
1. `test_connection_and_demo` (or `npx github:mauinion/hydratrader-x402-mcp demo`) — verifies live service health, HTTP 402 prices, and shows verified sample outputs.
2. `inspect_pdf` (or `npx github:mauinion/hydratrader-x402-mcp inspect ./file.pdf`) — classifies a local PDF in <100ms and tells you whether GPU OCR is actually needed.
3. `estimate_cost_and_budget` (or `npx github:mauinion/hydratrader-x402-mcp budget`) — shows route prices, live Base USDC balance, today's UTC spend, and remaining caps.

## One-Command Setup (MCP or CLI)

```bash
# Create a dedicated low-balance Base EOA wallet (~/.config/hydratrader-x402-mcp/wallet.json, 0600)
# and print ready-to-paste configs for Cursor, Claude Desktop, and Claude Code:
npx github:mauinion/hydratrader-x402-mcp init
```

## Recommended Tool Routing

| Task | Tool | Cost (Base USDC) | Notes |
|---|---|---:|---|
| Verify live API + inspect real outputs | `test_connection_and_demo` | `$0.00` | Works with no wallet |
| Check if a local PDF is digital vs scanned | `inspect_pdf` | `$0.00` | Runs locally in <100ms |
| Check wallet balance & daily cap | `estimate_cost_and_budget` | `$0.00` | Live Base mainnet RPC |
| OCR a local or remote PDF | `ocr_pdf_extract` | `$0.00` or `$0.75` | Auto-skips GPU OCR on clean digital PDFs unless `force_ocr: true` |
| Extract schema-verified JSON from text/URL/digital PDF | `document_extract` | `$0.30` | Every field carries a verbatim quote & page number |
| One-shot PDF -> verified JSON | `scanned_pdf_to_json` | `$0.30` or `$1.05` | Smart pre-flight skips OCR on digital PDFs (saving `$0.75`) |
| Transcribe + diarize public audio URL | `transcribe_diarize` | `$0.50` | Whisper large-v3-turbo + ECAPA-TDNN, auto-polls async job |
| One-shot recording -> summary + action items | `recording_to_action_items` | `$0.51` | Chains `transcribe-diarize` + `summarize` |

## Guardrails & Large Outputs

- Always respect `--max-per-call` (default `$1.00`) and `--daily-cap` (default `$5.00`). Composite workflows check their total worst-case cost up front before signing any payment.
- Note: `scanned_pdf_to_json` on a scanned PDF costs `$1.05` (`$0.75 + $0.30`), so raise `--max-per-call 1.25` if running it on scanned files.
- Large outputs (>12,000 chars by default) are automatically saved as `.md` and `.json` files on disk and returned with a compact summary + file paths so your context window stays clean.
