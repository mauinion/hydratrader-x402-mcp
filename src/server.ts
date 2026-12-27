import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { AppConfig, ROUTE_PRICES_USD } from "./config.js";
import { HydraTraderClient, ProgressCallback } from "./client.js";
import { applyContextGuard } from "./context-guard.js";
import { inspectPdf } from "./pdf.js";
import {
  VERIFIED_AUDIO_SAMPLE,
  VERIFIED_BENCHMARK_RECEIPTS,
  VERIFIED_OCR_SAMPLE,
} from "./samples.js";

export const SERVER_NAME = "hydratrader-x402-mcp";
export const SERVER_VERSION = "0.1.0";

function jsonContent(payload: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
  };
}

function errorContent(err: unknown) {
  const message = err instanceof Error ? err.message : String(err);
  const details: Record<string, unknown> = { ok: false, error: message };
  if (err && typeof err === "object" && "code" in err) {
    details.code = (err as { code?: unknown }).code;
  }
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(details, null, 2),
      },
    ],
  };
}

function makeProgressReporter(extra: {
  _meta?: { progressToken?: string | number };
  sendNotification?: (notification: {
    method: "notifications/progress";
    params: {
      progressToken: string | number;
      progress: number;
      total?: number;
      message?: string;
    };
  }) => Promise<void>;
}): ProgressCallback | undefined {
  const token = extra._meta?.progressToken;
  if (token === undefined || !extra.sendNotification) return undefined;
  return async ({ progress, total, message }) => {
    try {
      await extra.sendNotification?.({
        method: "notifications/progress",
        params: {
          progressToken: token,
          progress,
          total,
          message,
        },
      });
    } catch {
      // Never fail tool execution because a client dropped a progress notification
    }
  };
}

export function createMcpServer(config: AppConfig, clientOverride?: HydraTraderClient): McpServer {
  const client = clientOverride ?? new HydraTraderClient({ config });

  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  // 1. Zero-wallet instant onboarding & demo
  server.tool(
    "test_connection_and_demo",
    "Free zero-wallet onboarding check: verifies live https://x402.hydratrader.ai health, readiness, and live HTTP 402 USDC prices, and returns real verified sample outputs from our GPU OCR and 2-speaker diarization benchmarks.",
    {},
    async () => {
      try {
        const [health, ready, probes] = await Promise.all([
          client.getHealth(),
          client.getReady(),
          client.probe402Prices(),
        ]);
        const wallet = client.getWallet();
        return jsonContent({
          ok: true,
          base_url: config.baseUrl,
          wallet_configured: Boolean(wallet),
          wallet_address: wallet?.address ?? null,
          next_step_if_no_wallet: wallet
            ? null
            : "Run `npx github:mauinion/hydratrader-x402-mcp init` to create a local Base wallet and fund it with a few dollars of USDC.",
          live_checks: {
            health,
            ready,
            x402_price_probes: probes,
          },
          verified_benchmark_receipts: VERIFIED_BENCHMARK_RECEIPTS,
          verified_samples: {
            scanned_pdf_ocr: VERIFIED_OCR_SAMPLE,
            audio_transcribe_diarize: VERIFIED_AUDIO_SAMPLE,
          },
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 2. Free local PDF inspection (<100ms, zero wallet)
  server.tool(
    "inspect_pdf",
    "Free local PDF pre-flight inspector (<100ms, no wallet required): classifies a local PDF as digital, scanned, or mixed, counts pages and selectable text density, and recommends the cheapest route (free local text vs $0.30 document_extract vs $0.75 ocr_pdf_extract).",
    {
      pdf_path: z.string().min(1).describe("Absolute or relative path to a local PDF file"),
    },
    async ({ pdf_path }) => {
      try {
        const result = await inspectPdf(pdf_path);
        return jsonContent({ ok: true, ...result });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 3. Free budget & live Base USDC balance check
  server.tool(
    "estimate_cost_and_budget",
    "Free budget check: shows HydraTrader x402 route prices, current Base mainnet USDC wallet balance (if a wallet is configured), today's UTC spend, and remaining --max-per-call / --daily-cap guardrails.",
    {},
    async () => {
      try {
        const wallet = client.getWallet();
        let balance: unknown = null;
        let balanceError: string | null = null;
        if (wallet) {
          try {
            balance = await client.getWalletBalance();
          } catch (err) {
            balanceError = err instanceof Error ? err.message : String(err);
          }
        }
        const budget = client.spendGuard.getBudgetSnapshot();
        return jsonContent({
          ok: true,
          base_url: config.baseUrl,
          wallet_configured: Boolean(wallet),
          wallet_address: wallet?.address ?? null,
          wallet_source: wallet?.source ?? null,
          base_usdc_balance: balance,
          ...(balanceError ? { balance_error: balanceError } : {}),
          budget_guardrails: budget,
          route_prices_usd: ROUTE_PRICES_USD,
          composite_workflow_prices_usd: {
            scanned_pdf_to_json_digital: 0.30,
            scanned_pdf_to_json_scanned: 1.05,
            recording_to_action_items: 0.51,
          },
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 4. OCR PDF Extract (with smart local digital bypass + async polling + context protection)
  server.tool(
    "ocr_pdf_extract",
    "Extract Markdown and structured JSON tables from a PDF. Accepts a local pdf_path (auto-encoded to base64, up to 50 MB) OR public pdf_url. Smart pre-flight routing automatically inspects local PDFs and extracts clean digital PDFs locally for $0.00 (saving $0.75) unless force_ocr is true. Scanned PDFs run GPU Docling + RapidOCR ($0.75 USDC on Base) with automatic async job polling.",
    {
      pdf_path: z.string().optional().describe("Local path to a PDF file (up to 50 MB)"),
      pdf_url: z.string().url().optional().describe("Public http(s) URL to a PDF file (up to 50 MB / 50 pages)"),
      max_pages: z.number().int().min(1).max(50).optional().describe("Maximum pages to OCR (1–50, default 50)"),
      extract_tables: z.boolean().optional().describe("Extract structured JSON tables (default true)"),
      force_ocr: z.boolean().optional().describe("Set true to force $0.75 GPU OCR even if local PDF has selectable digital text"),
      save_to_path: z.string().optional().describe("Optional directory path to save full .md and .json outputs"),
      max_inline_chars: z.number().int().min(500).optional().describe("Context-window guard threshold in characters (default 12000)"),
      client_ref: z.string().optional().describe("Optional correlation tag"),
    },
    async (args, extra) => {
      try {
        const onProgress = makeProgressReporter(extra);
        const result = await client.ocrPdfExtract(args, onProgress);
        const guarded = applyContextGuard({
          markdown: result.markdown,
          jsonData: result,
          summary: {
            mode: result.mode,
            cost_usd: result.cost_usd,
            saved_usd: result.saved_usd,
            page_count: result.page_count,
            table_count: result.tables.length,
            job_id: "job_id" in result ? result.job_id : undefined,
            tx_hash: "tx_hash" in result ? result.tx_hash : undefined,
            classification: result.inspection?.classification,
            hint: "hint" in result ? result.hint : undefined,
          },
          maxInlineChars: args.max_inline_chars ?? config.maxInlineChars,
          saveToPath: args.save_to_path,
          outputDir: config.outputDir,
          jobLabel: ("job_id" in result && result.job_id) ? `ocr-${result.job_id}` : `ocr-${Date.now()}`,
        });

        return jsonContent({
          ok: true,
          ...guarded,
          tables: result.tables,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 5. Transcribe & Diarize (async polling + context protection)
  server.tool(
    "transcribe_diarize",
    "Transcribe audio/video with speaker diarization on GPU (Whisper large-v3-turbo + ECAPA-TDNN, 0.85% WER, $0.50 USDC on Base). Accepts a public audio_url (up to 60 min / 250 MB), polls async job completion automatically with progress updates, and protects your context window on long recordings.",
    {
      audio_url: z.string().url().optional().describe("Public http(s) URL to audio/video file (max 60 min / 250 MB)"),
      audio_path: z.string().optional().describe("Local audio file path (note: seller currently requires public audio_url; returns upload guidance)"),
      language: z.string().optional().describe("Optional ISO-639 language code (auto-detected if omitted)"),
      num_speakers: z.number().int().min(1).max(20).optional().describe("Optional expected speaker count (1–20)"),
      include_word_timestamps: z.boolean().optional().describe("Include word-level timestamps (default false)"),
      save_to_path: z.string().optional().describe("Optional directory path to save full .md and .json outputs"),
      max_inline_chars: z.number().int().min(500).optional().describe("Context-window guard threshold in characters (default 12000)"),
      client_ref: z.string().optional().describe("Optional correlation tag"),
    },
    async (args, extra) => {
      try {
        const onProgress = makeProgressReporter(extra);
        const result = await client.transcribeDiarize(args, onProgress);
        const guarded = applyContextGuard({
          markdown: result.markdown,
          jsonData: result,
          summary: {
            mode: result.mode,
            cost_usd: result.cost_usd,
            saved_usd: result.saved_usd,
            job_id: result.job_id,
            tx_hash: result.tx_hash,
            language: result.language,
            duration_seconds: result.duration_seconds,
            speakers: result.speakers,
            segment_count: result.segments.length,
          },
          maxInlineChars: args.max_inline_chars ?? config.maxInlineChars,
          saveToPath: args.save_to_path,
          outputDir: config.outputDir,
          jobLabel: result.job_id ? `transcript-${result.job_id}` : `transcript-${Date.now()}`,
        });

        return jsonContent({
          ok: true,
          ...guarded,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 6. Document Extract ($0.30 schema-verified JSON with verbatim quotes)
  server.tool(
    "document_extract",
    "Extract fields from text, a public PDF/HTML URL, or a local digital PDF into JSON matching your JSON Schema ($0.30 USDC on Base). Every returned field carries a verified verbatim quote and page number; unverified guesses are dropped.",
    {
      text: z.string().optional().describe("Raw document text or Markdown (up to 160,000 chars)"),
      url: z.string().url().optional().describe("Public PDF or HTML URL (up to 40 pages)"),
      pdf_path: z.string().optional().describe("Local digital PDF path (text extracted locally before calling /v1/document-extract)"),
      schema: z.record(z.unknown()).describe("JSON Schema with type='object' and 1–40 top-level properties"),
      instructions: z.string().max(1000).optional().describe("Optional extraction instructions"),
      pages: z.string().optional().describe("Optional PDF page selection like '1-20,25'"),
      client_ref: z.string().optional().describe("Optional correlation tag"),
    },
    async (args) => {
      try {
        const result = await client.documentExtract(args);
        return jsonContent({
          ok: true,
          cost_usd: result.cost_usd,
          tx_hash: result.tx_hash,
          result: result.data,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 7. Composite workflow: scanned_pdf_to_json
  server.tool(
    "scanned_pdf_to_json",
    "One-shot composite workflow: PDF -> schema-verified JSON with verbatim quotes. Runs smart pre-flight PDF routing (skips $0.75 GPU OCR on clean digital PDFs for $0.30 total, or runs GPU OCR + schema extraction for $1.05 on scanned PDFs). Enforces total worst-case cost against --max-per-call and --daily-cap BEFORE signing any payment.",
    {
      pdf_path: z.string().optional().describe("Local PDF path (up to 50 MB)"),
      pdf_url: z.string().url().optional().describe("Public PDF URL (up to 50 MB / 50 pages)"),
      schema: z.record(z.unknown()).describe("Target JSON Schema (type='object', 1–40 properties)"),
      instructions: z.string().max(1000).optional().describe("Optional extraction instructions"),
      max_pages: z.number().int().min(1).max(50).optional().describe("Max pages to OCR (default 50)"),
      extract_tables: z.boolean().optional().describe("Extract tables during OCR (default true)"),
      force_ocr: z.boolean().optional().describe("Force GPU OCR even for digital PDFs"),
      save_to_path: z.string().optional().describe("Optional directory to save full .md and .json outputs"),
      max_inline_chars: z.number().int().min(500).optional().describe("Context-window guard threshold (default 12000)"),
      client_ref: z.string().optional().describe("Optional correlation tag"),
    },
    async (args, extra) => {
      try {
        const onProgress = makeProgressReporter(extra);
        const result = await client.scannedPdfToJson(args, onProgress);
        const guarded = applyContextGuard({
          markdown: result.markdown,
          jsonData: result,
          summary: {
            ocr_mode: result.ocr_mode,
            page_count: result.page_count,
            table_count: result.tables.length,
            cost_breakdown: result.cost_breakdown,
            tx_hashes: result.tx_hashes,
          },
          maxInlineChars: args.max_inline_chars ?? config.maxInlineChars,
          saveToPath: args.save_to_path,
          outputDir: config.outputDir,
          jobLabel: `pdf-to-json-${Date.now()}`,
        });

        return jsonContent({
          ok: true,
          extracted: result.extracted,
          cost_breakdown: result.cost_breakdown,
          ocr_mode: result.ocr_mode,
          markdown_output: guarded,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  // 8. Composite workflow: recording_to_action_items
  server.tool(
    "recording_to_action_items",
    "One-shot composite workflow: audio recording URL -> speaker-labeled transcript + concise summary + key decisions + action items ($0.51 USDC total: $0.50 transcribe-diarize + $0.01 summarize). Enforces total $0.51 cost against spend guardrails up front and protects your context window on long recordings.",
    {
      audio_url: z.string().url().optional().describe("Public http(s) URL to audio/video recording (max 60 min / 250 MB)"),
      audio_path: z.string().optional().describe("Local audio file path (returns upload guidance if seller requires public URL)"),
      language: z.string().optional().describe("Optional ISO-639 language code"),
      num_speakers: z.number().int().min(1).max(20).optional().describe("Optional expected speaker count (1–20)"),
      include_word_timestamps: z.boolean().optional().describe("Include word timestamps (default false)"),
      save_to_path: z.string().optional().describe("Optional directory to save full .md and .json outputs"),
      max_inline_chars: z.number().int().min(500).optional().describe("Context-window guard threshold (default 12000)"),
      client_ref: z.string().optional().describe("Optional correlation tag"),
    },
    async (args, extra) => {
      try {
        const onProgress = makeProgressReporter(extra);
        const result = await client.recordingToActionItems(args, onProgress);
        const guarded = applyContextGuard({
          markdown: result.markdown,
          jsonData: result,
          summary: {
            mode: result.mode,
            language: result.language,
            duration_seconds: result.duration_seconds,
            speakers: result.speakers,
            segment_count: result.segments.length,
            action_item_count: result.action_items.length,
            decision_count: result.decisions.length,
            cost_breakdown: result.cost_breakdown,
          },
          maxInlineChars: args.max_inline_chars ?? config.maxInlineChars,
          saveToPath: args.save_to_path,
          outputDir: config.outputDir,
          jobLabel: `recording-${Date.now()}`,
        });

        return jsonContent({
          ok: true,
          summary: result.summary,
          speakers: result.speakers,
          decisions: result.decisions,
          action_items: result.action_items,
          cost_breakdown: result.cost_breakdown,
          transcript_output: guarded,
        });
      } catch (err) {
        return errorContent(err);
      }
    }
  );

  return server;
}

export async function runMcpServer(config: AppConfig): Promise<void> {
  const server = createMcpServer(config);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
