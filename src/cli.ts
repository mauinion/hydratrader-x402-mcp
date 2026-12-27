#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { ConfigOverrides, resolveConfig, ROUTE_PRICES_USD } from "./config.js";
import { HydraTraderClient } from "./client.js";
import { applyContextGuard } from "./context-guard.js";
import { inspectPdf } from "./pdf.js";
import {
  VERIFIED_AUDIO_SAMPLE,
  VERIFIED_BENCHMARK_RECEIPTS,
  VERIFIED_OCR_SAMPLE,
} from "./samples.js";
import { runMcpServer, SERVER_NAME, SERVER_VERSION } from "./server.js";
import { initWallet, renderClientConfigs } from "./wallet.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgv(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq !== -1) {
        flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith("-")) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else if (arg === "-h") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else {
      positionals.push(arg);
    }
  }

  const knownCommands = new Set(["serve", "init", "inspect", "ocr", "transcribe", "budget", "demo"]);
  const first = positionals[0];
  if (first && knownCommands.has(first)) {
    return { command: first, positionals: positionals.slice(1), flags };
  }
  return { command: "serve", positionals, flags };
}

function buildConfigOverrides(flags: Record<string, string | boolean>): ConfigOverrides {
  const overrides: ConfigOverrides = {};
  if (typeof flags["base-url"] === "string") overrides.baseUrl = flags["base-url"];
  if (typeof flags["config-dir"] === "string") overrides.configDir = flags["config-dir"];
  if (typeof flags["max-per-call"] === "string") overrides.maxPerCallUsd = Number(flags["max-per-call"]);
  if (typeof flags["daily-cap"] === "string") overrides.dailyCapUsd = Number(flags["daily-cap"]);
  if (typeof flags["max-inline-chars"] === "string") overrides.maxInlineChars = Number(flags["max-inline-chars"]);
  if (typeof flags["out"] === "string") overrides.outputDir = flags["out"];
  return overrides;
}

function printHelp(): void {
  console.log(`${SERVER_NAME} v${SERVER_VERSION}
MCP server, CLI, and agent skill for HydraTrader x402 (https://x402.hydratrader.ai)
Pay-per-call GPU OCR, audio transcription/diarization, and schema-verified document extraction on Base USDC.

USAGE:
  hydratrader-x402-mcp [serve] [options]            Run stdio MCP server (default)
  hydratrader-x402-mcp init [--force]               Create dedicated local Base wallet & print client configs
  hydratrader-x402-mcp demo                         Free live health/402 check + verified sample outputs
  hydratrader-x402-mcp inspect <file.pdf>           Free local PDF digital/scanned classifier & cost estimate
  hydratrader-x402-mcp budget                       Show wallet address, live Base USDC balance & daily spend
  hydratrader-x402-mcp ocr <file-or-url> [opts]     OCR PDF (auto-skips $0.75 GPU OCR on clean digital PDFs)
  hydratrader-x402-mcp transcribe <url> [opts]      Transcribe & diarize public audio URL ($0.50 USDC)

GLOBAL OPTIONS:
  --max-per-call <usd>     Hard per-call spend cap in USD (default: 1.00, env: X402_MAX_PER_CALL_USD)
  --daily-cap <usd>        Hard UTC daily spend cap in USD (default: 5.00, env: X402_DAILY_CAP_USD)
  --config-dir <dir>       Wallet & spend ledger directory (default: ~/.config/hydratrader-x402-mcp)
  --base-url <url>         Override x402 seller URL (default: https://x402.hydratrader.ai)
  --out <dir>              Directory to save .md + .json outputs
  -h, --help               Show help
  -v, --version            Show version

OCR OPTIONS:
  --force-ocr              Force $0.75 GPU OCR even on clean digital PDFs
  --max-pages <n>          Maximum pages to OCR (1–50)

TRANSCRIBE OPTIONS:
  --lang <code>            ISO-639 language code (e.g. en)
  --speakers <n>           Expected number of speakers (1–20)
`);
}

async function main(): Promise<void> {
  const parsed = parseArgv(process.argv.slice(2));

  if (parsed.flags.version) {
    console.log(SERVER_VERSION);
    return;
  }
  if (parsed.flags.help) {
    printHelp();
    return;
  }

  const config = resolveConfig(buildConfigOverrides(parsed.flags));

  if (parsed.command === "serve") {
    await runMcpServer(config);
    return;
  }

  if (parsed.command === "init") {
    const force = Boolean(parsed.flags.force);
    const result = initWallet(config.configDir, { force });
    const configs = renderClientConfigs(config.configDir);

    if (result.alreadyExisted) {
      console.log(`Wallet already exists at ${result.walletPath} (pass --force to overwrite).`);
    } else {
      console.log(`Created dedicated Base EOA wallet at ${result.walletPath} (permissions: 0600).`);
    }
    console.log(`\nBase Address (eip155:8453): ${result.address}`);
    console.log("Funding: Send $2–$10 of USDC on Base mainnet to this address (zero gas ETH needed for x402 EIP-3009 signatures).");
    console.log("\n--- Cursor (~/.cursor/mcp.json) ---");
    console.log(configs.cursor);
    console.log("\n--- Claude Desktop (claude_desktop_config.json) ---");
    console.log(configs.claudeDesktop);
    console.log("\n--- Claude Code (CLI) ---");
    console.log(configs.claudeCode);
    return;
  }

  const client = new HydraTraderClient({ config });

  if (parsed.command === "demo") {
    const [health, ready, probes] = await Promise.all([
      client.getHealth(),
      client.getReady(),
      client.probe402Prices(),
    ]);
    console.log(
      JSON.stringify(
        {
          ok: true,
          base_url: config.baseUrl,
          health,
          ready,
          live_402_probes: probes,
          benchmark_receipts: VERIFIED_BENCHMARK_RECEIPTS,
          sample_ocr: VERIFIED_OCR_SAMPLE,
          sample_audio: VERIFIED_AUDIO_SAMPLE,
        },
        null,
        2
      )
    );
    return;
  }

  if (parsed.command === "inspect") {
    const file = parsed.positionals[0];
    if (!file) {
      throw new Error("Usage: hydratrader-x402-mcp inspect <file.pdf>");
    }
    const result = await inspectPdf(file);
    console.log(JSON.stringify(result, null, 2));
    return;
  }

  if (parsed.command === "budget") {
    const wallet = client.getWallet();
    const budget = client.spendGuard.getBudgetSnapshot();
    let balance: unknown = null;
    if (wallet) {
      try {
        balance = await client.getWalletBalance();
      } catch (err) {
        balance = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    console.log(
      JSON.stringify(
        {
          wallet_configured: Boolean(wallet),
          wallet_address: wallet?.address ?? null,
          wallet_source: wallet?.source ?? null,
          base_usdc_balance: balance,
          budget_guardrails: budget,
          route_prices_usd: ROUTE_PRICES_USD,
        },
        null,
        2
      )
    );
    return;
  }

  if (parsed.command === "ocr") {
    const target = parsed.positionals[0];
    if (!target) {
      throw new Error("Usage: hydratrader-x402-mcp ocr <file.pdf | https://...> [--force-ocr] [--out <dir>]");
    }
    const isUrl = /^https?:\/\//i.test(target);
    const maxPages = typeof parsed.flags["max-pages"] === "string" ? Number(parsed.flags["max-pages"]) : undefined;
    const outDir = typeof parsed.flags.out === "string" ? parsed.flags.out : undefined;

    const result = await client.ocrPdfExtract(
      {
        ...(isUrl ? { pdf_url: target } : { pdf_path: target }),
        force_ocr: Boolean(parsed.flags["force-ocr"]),
        max_pages: maxPages,
      },
      ({ message }) => console.error(`[ocr] ${message}`)
    );

    const guarded = applyContextGuard({
      markdown: result.markdown,
      jsonData: result,
      summary: {
        mode: result.mode,
        cost_usd: result.cost_usd,
        saved_usd: result.saved_usd,
        page_count: result.page_count,
        table_count: result.tables.length,
      },
      maxInlineChars: config.maxInlineChars,
      saveToPath: outDir,
      outputDir: config.outputDir,
      jobLabel: isUrl ? `ocr-${Date.now()}` : `ocr-${path.basename(target, path.extname(target))}`,
    });

    console.log(JSON.stringify(guarded, null, 2));
    return;
  }

  if (parsed.command === "transcribe") {
    const target = parsed.positionals[0];
    if (!target) {
      throw new Error("Usage: hydratrader-x402-mcp transcribe <https://audio-url> [--lang en] [--speakers N] [--out <dir>]");
    }
    const isUrl = /^https?:\/\//i.test(target);
    const lang = typeof parsed.flags.lang === "string" ? parsed.flags.lang : undefined;
    const speakers = typeof parsed.flags.speakers === "string" ? Number(parsed.flags.speakers) : undefined;
    const outDir = typeof parsed.flags.out === "string" ? parsed.flags.out : undefined;

    const result = await client.transcribeDiarize(
      {
        ...(isUrl ? { audio_url: target } : { audio_path: target }),
        language: lang,
        num_speakers: speakers,
      },
      ({ message }) => console.error(`[transcribe] ${message}`)
    );

    const guarded = applyContextGuard({
      markdown: result.markdown,
      jsonData: result,
      summary: {
        mode: result.mode,
        cost_usd: result.cost_usd,
        language: result.language,
        duration_seconds: result.duration_seconds,
        speakers: result.speakers,
        segment_count: result.segments.length,
      },
      maxInlineChars: config.maxInlineChars,
      saveToPath: outDir,
      outputDir: config.outputDir,
      jobLabel: result.job_id ? `transcript-${result.job_id}` : `transcript-${Date.now()}`,
    });

    console.log(JSON.stringify(guarded, null, 2));
    return;
  }

  throw new Error(`Unknown command: ${parsed.command}`);
}

// Keep fs referenced only if needed by future extensions
void fs;

main().catch((err) => {
  console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
