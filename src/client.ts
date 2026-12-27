import fs from "node:fs";
import path from "node:path";
import { privateKeyToAccount } from "viem/accounts";
import { decodePaymentResponseHeader, wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { AppConfig, MAX_OCR_PDF_BYTES, ROUTE_PRICES_USD } from "./config.js";
import { computeIdempotencyKey, SpendGuard } from "./ledger.js";
import { extractLocalPdfText, inspectPdf, PdfInspectionResult } from "./pdf.js";
import { getBaseUsdcBalance, LoadedWallet, loadWallet, UsdcBalanceResult } from "./wallet.js";

export type ProgressCallback = (info: {
  progress: number;
  total: number;
  stage: string;
  message: string;
}) => void | Promise<void>;

export interface OcrPdfParams {
  pdf_path?: string;
  pdf_url?: string;
  max_pages?: number;
  extract_tables?: boolean;
  force_ocr?: boolean;
  client_ref?: string;
}

export interface TranscribeDiarizeParams {
  audio_url?: string;
  audio_path?: string;
  language?: string;
  num_speakers?: number;
  include_word_timestamps?: boolean;
  client_ref?: string;
}

export interface DocumentExtractParams {
  text?: string;
  url?: string;
  pdf_path?: string;
  schema: Record<string, unknown>;
  instructions?: string;
  pages?: string;
  client_ref?: string;
}

export interface ScannedPdfToJsonParams {
  pdf_path?: string;
  pdf_url?: string;
  schema: Record<string, unknown>;
  instructions?: string;
  max_pages?: number;
  extract_tables?: boolean;
  force_ocr?: boolean;
  client_ref?: string;
}

export interface RecordingToActionItemsParams {
  audio_url?: string;
  audio_path?: string;
  language?: string;
  num_speakers?: number;
  include_word_timestamps?: boolean;
  client_ref?: string;
}

export interface Route402Probe {
  route: string;
  path: string;
  status: number;
  price_usdc?: string;
  network?: string;
  asset?: string;
  pay_to?: string;
}

export interface HydraTraderClientOptions {
  config: AppConfig;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function extractTxHash(res: Response): string | undefined {
  const header = res.headers.get("payment-response") || res.headers.get("x-payment-response");
  if (!header) return undefined;
  try {
    const decoded = decodePaymentResponseHeader(header) as { transaction?: string } | null;
    if (decoded?.transaction) return decoded.transaction;
  } catch {
    // Fallback manual base64 decode
    try {
      const parsed = JSON.parse(Buffer.from(header, "base64").toString("utf8")) as { transaction?: string };
      return parsed.transaction;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function decode402Header(res: Response): Record<string, unknown> | null {
  const header = res.headers.get("payment-required") || res.headers.get("x-payment-required");
  if (!header) return null;
  try {
    return JSON.parse(Buffer.from(header, "base64").toString("utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export class HydraTraderClient {
  readonly config: AppConfig;
  readonly spendGuard: SpendGuard;
  private readonly rawFetch: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(options: HydraTraderClientOptions) {
    this.config = options.config;
    this.spendGuard = new SpendGuard({
      configDir: options.config.configDir,
      maxPerCallUsd: options.config.maxPerCallUsd,
      dailyCapUsd: options.config.dailyCapUsd,
    });
    this.rawFetch = options.fetchImpl ?? globalThis.fetch;
    this.sleep = options.sleepImpl ?? defaultSleep;
  }

  getWallet(): LoadedWallet | null {
    return loadWallet(this.config);
  }

  private getPaidFetch(): (input: RequestInfo | URL, init?: RequestInit) => Promise<Response> {
    const wallet = this.getWallet();
    if (!wallet) {
      throw new Error(
        "No Base USDC wallet configured for paid x402 calls. " +
          "Run `npx github:mauinion/hydratrader-x402-mcp init` to create a dedicated local wallet (or set X402_PRIVATE_KEY), " +
          "fund it with a few dollars of USDC on Base, and retry."
      );
    }
    const account = privateKeyToAccount(wallet.privateKey);
    const client = new x402Client();
    registerExactEvmScheme(client, { signer: account });
    return wrapFetchWithPayment(this.rawFetch, client);
  }

  async getHealth(): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await this.rawFetch(`${this.config.baseUrl}/health`, {
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data };
  }

  async getReady(): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await this.rawFetch(`${this.config.baseUrl}/ready`, {
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data };
  }

  async getWellKnown(): Promise<{ status: number; data: Record<string, unknown> }> {
    const res = await this.rawFetch(`${this.config.baseUrl}/.well-known/x402`, {
      signal: AbortSignal.timeout(15_000),
    });
    const data = (await res.json()) as Record<string, unknown>;
    return { status: res.status, data };
  }

  async probe402Prices(
    routes: Array<{ route: string; path: string; sampleBody: Record<string, unknown> }> = [
      { route: "ocr-pdf-extract", path: "/v1/ocr-pdf-extract", sampleBody: { pdf_url: "https://example.com/sample.pdf" } },
      { route: "transcribe-diarize", path: "/v1/transcribe-diarize", sampleBody: { audio_url: "https://example.com/sample.mp3" } },
      { route: "document-extract", path: "/v1/document-extract", sampleBody: { source: { type: "text", text: "probe" }, schema: { type: "object", properties: { title: { type: "string" } } } } },
    ]
  ): Promise<Route402Probe[]> {
    const results = await Promise.all(
      routes.map(async (r): Promise<Route402Probe> => {
        try {
          const res = await this.rawFetch(`${this.config.baseUrl}${r.path}`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(r.sampleBody),
            signal: AbortSignal.timeout(15_000),
          });
          const decoded = decode402Header(res);
          const accepts = Array.isArray(decoded?.accepts)
            ? (decoded.accepts[0] as Record<string, unknown> | undefined)
            : undefined;
          const amountRaw = accepts?.amount ?? accepts?.maxAmountRequired;
          const priceUsdc =
            typeof amountRaw === "string" && /^\d+$/.test(amountRaw)
              ? (Number(amountRaw) / 1_000_000).toFixed(2)
              : undefined;
          return {
            route: r.route,
            path: r.path,
            status: res.status,
            ...(priceUsdc ? { price_usdc: priceUsdc } : {}),
            ...(typeof accepts?.network === "string" ? { network: accepts.network } : {}),
            ...(typeof accepts?.asset === "string" ? { asset: accepts.asset } : {}),
            ...(typeof accepts?.payTo === "string" ? { pay_to: accepts.payTo } : {}),
          };
        } catch {
          return { route: r.route, path: r.path, status: 0 };
        }
      })
    );
    return results;
  }

  async getWalletBalance(): Promise<UsdcBalanceResult | null> {
    const wallet = this.getWallet();
    if (!wallet) return null;
    return getBaseUsdcBalance(wallet.address, this.rawFetch);
  }

  async pollJob(
    jobId: string,
    pollUrl?: string,
    onProgress?: ProgressCallback
  ): Promise<Record<string, unknown>> {
    const url = pollUrl
      ? pollUrl.startsWith("http")
        ? pollUrl
        : `${this.config.baseUrl}${pollUrl.startsWith("/") ? "" : "/"}${pollUrl}`
      : `${this.config.baseUrl}/v1/jobs/${jobId}`;

    const startedAt = Date.now();
    let attempt = 0;

    while (Date.now() - startedAt < this.config.pollTimeoutMs) {
      attempt += 1;
      const res = await this.rawFetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Job poll HTTP ${res.status} for ${jobId}: ${errText.slice(0, 400)}`);
      }
      const data = (await res.json()) as Record<string, unknown>;
      const status = String(data.status ?? "unknown");
      const stage = String(data.progress_stage ?? status);

      if (onProgress) {
        const progressVal =
          status === "completed" ? 100 : Math.min(95, 10 + attempt * 8);
        await onProgress({
          progress: progressVal,
          total: 100,
          stage,
          message: `Job ${jobId} status=${status} stage=${stage} (poll #${attempt})`,
        });
      }

      if (status === "completed") {
        return data;
      }
      if (status === "failed" || status === "error") {
        throw new Error(`Async GPU job ${jobId} failed: ${JSON.stringify(data.error ?? data)}`);
      }

      await this.sleep(this.config.pollIntervalMs);
    }

    throw new Error(
      `Timed out polling job ${jobId} after ${Math.round(this.config.pollTimeoutMs / 1000)}s. ` +
        `The job was already paid and is cached locally; re-run with the same input to resume polling without paying again.`
    );
  }

  async ocrPdfExtract(params: OcrPdfParams, onProgress?: ProgressCallback) {
    if (!params.pdf_path && !params.pdf_url) {
      throw new Error("Provide either pdf_path (local file) or pdf_url (public HTTPS URL).");
    }

    let inspection: PdfInspectionResult | undefined;
    let payload: Record<string, unknown>;

    if (params.pdf_path) {
      const resolved = path.resolve(params.pdf_path);
      inspection = await inspectPdf(resolved);

      if (inspection.exceedsOcrSizeLimit) {
        throw new Error(
          `Local PDF is ${inspection.fileSizeMb} MB, which exceeds the 50 MB limit for /v1/ocr-pdf-extract.`
        );
      }

      // Smart pre-flight routing: save $0.75 on clean digital PDFs unless force_ocr is true
      if (inspection.classification === "digital" && !params.force_ocr) {
        const local = await extractLocalPdfText(resolved);
        return {
          mode: "local_digital_bypass" as const,
          cost_usd: 0,
          saved_usd: ROUTE_PRICES_USD["ocr-pdf-extract"],
          inspection,
          page_count: local.pageCount,
          tables: [] as unknown[],
          markdown: local.markdown,
          pages: local.pages,
          hint:
            "Smart pre-flight detected a clean digital PDF with selectable text and extracted it locally for $0.00 (saving $0.75). " +
            "Pass force_ocr: true to force GPU OCR, or call document_extract ($0.30) for schema-verified JSON.",
        };
      }

      const pdfBase64 = fs.readFileSync(resolved).toString("base64");
      payload = {
        pdf_base64: pdfBase64,
        max_pages: params.max_pages ?? 50,
        extract_tables: params.extract_tables ?? true,
        ...(params.client_ref ? { client_ref: params.client_ref } : {}),
      };
    } else {
      payload = {
        pdf_url: params.pdf_url,
        max_pages: params.max_pages ?? 50,
        extract_tables: params.extract_tables ?? true,
        ...(params.client_ref ? { client_ref: params.client_ref } : {}),
      };
    }

    const price = ROUTE_PRICES_USD["ocr-pdf-extract"];
    const idempotencyKey = computeIdempotencyKey("ocr-pdf-extract", {
      pdf_url: params.pdf_url,
      pdf_path: params.pdf_path ? path.resolve(params.pdf_path) : undefined,
      fileSizeBytes: inspection?.fileSizeBytes,
      max_pages: payload.max_pages,
      extract_tables: payload.extract_tables,
    });

    const cached = this.spendGuard.getCachedJob(idempotencyKey);
    if (cached) {
      if (cached.status === "completed" && cached.result) {
        const cachedRes = cached.result as Record<string, unknown>;
        const resultObj = (cachedRes.result ?? cachedRes) as Record<string, unknown>;
        return {
          mode: "cached_idempotent_result" as const,
          cost_usd: 0,
          saved_usd: price,
          job_id: cached.jobId,
          inspection,
          page_count: Number(resultObj.page_count ?? (Array.isArray(resultObj.pages) ? resultObj.pages.length : 0)),
          tables: Array.isArray(resultObj.tables) ? resultObj.tables : [],
          markdown: String(resultObj.markdown ?? ""),
          raw: cachedRes,
        };
      }
      // Resume polling existing paid job without re-paying!
      const polled = await this.pollJob(cached.jobId, cached.pollUrl, onProgress);
      this.spendGuard.saveCachedJob({
        ...cached,
        status: "completed",
        updatedAt: new Date().toISOString(),
        result: polled,
      });
      const resultObj = (polled.result ?? polled) as Record<string, unknown>;
      return {
        mode: "resumed_paid_job" as const,
        cost_usd: 0,
        saved_usd: price,
        job_id: cached.jobId,
        inspection,
        page_count: Number(resultObj.page_count ?? (Array.isArray(resultObj.pages) ? resultObj.pages.length : 0)),
        tables: Array.isArray(resultObj.tables) ? resultObj.tables : [],
        markdown: String(resultObj.markdown ?? ""),
        raw: polled,
      };
    }

    this.spendGuard.assertCanSpend(price, "POST /v1/ocr-pdf-extract");
    const fetchWithPay = this.getPaidFetch();

    if (onProgress) {
      await onProgress({
        progress: 5,
        total: 100,
        stage: "submitting",
        message: "Submitting paid x402 request to /v1/ocr-pdf-extract ($0.75 USDC on Base)...",
      });
    }

    const res = await fetchWithPay(`${this.config.baseUrl}/v1/ocr-pdf-extract`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok && res.status !== 202) {
      const text = await res.text();
      throw new Error(`/v1/ocr-pdf-extract failed with HTTP ${res.status}: ${text.slice(0, 600)}`);
    }

    const txHash = extractTxHash(res);
    const body = (await res.json()) as Record<string, unknown>;
    const jobId = String(body.job_id ?? "");
    const pollUrl = typeof body.poll_url === "string" ? body.poll_url : undefined;

    this.spendGuard.recordSpend({
      route: "ocr-pdf-extract",
      amountUsd: price,
      jobId: jobId || undefined,
      txHash,
      clientRef: params.client_ref,
    });

    let finalData = body;
    if (res.status === 202 && jobId) {
      const nowIso = new Date().toISOString();
      this.spendGuard.saveCachedJob({
        idempotencyKey,
        route: "ocr-pdf-extract",
        jobId,
        pollUrl,
        status: "running",
        amountUsd: price,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      finalData = await this.pollJob(jobId, pollUrl, onProgress);

      this.spendGuard.saveCachedJob({
        idempotencyKey,
        route: "ocr-pdf-extract",
        jobId,
        pollUrl,
        status: "completed",
        amountUsd: price,
        createdAt: nowIso,
        updatedAt: new Date().toISOString(),
        result: finalData,
      });
    }

    const resultObj = (finalData.result ?? finalData) as Record<string, unknown>;
    return {
      mode: "gpu_ocr" as const,
      cost_usd: price,
      saved_usd: 0,
      job_id: jobId || undefined,
      tx_hash: txHash,
      inspection,
      compute_seconds: finalData.compute_seconds,
      page_count: Number(resultObj.page_count ?? (Array.isArray(resultObj.pages) ? resultObj.pages.length : 0)),
      tables: Array.isArray(resultObj.tables) ? resultObj.tables : [],
      markdown: String(resultObj.markdown ?? ""),
      raw: finalData,
    };
  }

  async transcribeDiarize(params: TranscribeDiarizeParams, onProgress?: ProgressCallback) {
    if (!params.audio_url && !params.audio_path) {
      throw new Error("Provide audio_url (public http(s) URL to audio/video, max 60 min / 250 MB).");
    }

    let resolvedUrl = params.audio_url;
    if (!resolvedUrl && params.audio_path) {
      const absPath = path.resolve(params.audio_path);
      if (!fs.existsSync(absPath)) {
        throw new Error(`Local audio file not found: ${absPath}`);
      }
      const stat = fs.statSync(absPath);
      const sizeMb = (stat.size / (1024 * 1024)).toFixed(2);
      throw new Error(
        `Local audio file detected (${path.basename(absPath)}, ${sizeMb} MB), but https://x402.hydratrader.ai/v1/transcribe-diarize ` +
          `currently requires a public http(s) audio_url (up to 60 min / 250 MB) and does not yet accept base64 audio payloads. ` +
          `Upload the file to any public HTTPS URL (e.g. Cloudflare R2, S3 presigned URL, GitHub release asset, or temporary host) and pass audio_url.`
      );
    }

    const payload: Record<string, unknown> = {
      audio_url: resolvedUrl,
      ...(params.language ? { language: params.language } : {}),
      ...(params.num_speakers !== undefined ? { num_speakers: params.num_speakers } : {}),
      include_word_timestamps: params.include_word_timestamps ?? false,
      ...(params.client_ref ? { client_ref: params.client_ref } : {}),
    };

    const price = ROUTE_PRICES_USD["transcribe-diarize"];
    const idempotencyKey = computeIdempotencyKey("transcribe-diarize", {
      audio_url: resolvedUrl,
      language: params.language,
      num_speakers: params.num_speakers,
      include_word_timestamps: payload.include_word_timestamps,
    });

    const cached = this.spendGuard.getCachedJob(idempotencyKey);
    if (cached) {
      if (cached.status === "completed" && cached.result) {
        const cachedRes = cached.result as Record<string, unknown>;
        return formatAudioResponse(cachedRes, { mode: "cached_idempotent_result", costUsd: 0, savedUsd: price, jobId: cached.jobId });
      }
      const polled = await this.pollJob(cached.jobId, cached.pollUrl, onProgress);
      this.spendGuard.saveCachedJob({
        ...cached,
        status: "completed",
        updatedAt: new Date().toISOString(),
        result: polled,
      });
      return formatAudioResponse(polled, { mode: "resumed_paid_job", costUsd: 0, savedUsd: price, jobId: cached.jobId });
    }

    this.spendGuard.assertCanSpend(price, "POST /v1/transcribe-diarize");
    const fetchWithPay = this.getPaidFetch();

    if (onProgress) {
      await onProgress({
        progress: 5,
        total: 100,
        stage: "submitting",
        message: "Submitting paid x402 request to /v1/transcribe-diarize ($0.50 USDC on Base)...",
      });
    }

    const res = await fetchWithPay(`${this.config.baseUrl}/v1/transcribe-diarize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok && res.status !== 202) {
      const text = await res.text();
      throw new Error(`/v1/transcribe-diarize failed with HTTP ${res.status}: ${text.slice(0, 600)}`);
    }

    const txHash = extractTxHash(res);
    const body = (await res.json()) as Record<string, unknown>;
    const jobId = String(body.job_id ?? "");
    const pollUrl = typeof body.poll_url === "string" ? body.poll_url : undefined;

    this.spendGuard.recordSpend({
      route: "transcribe-diarize",
      amountUsd: price,
      jobId: jobId || undefined,
      txHash,
      clientRef: params.client_ref,
    });

    let finalData = body;
    if (res.status === 202 && jobId) {
      const nowIso = new Date().toISOString();
      this.spendGuard.saveCachedJob({
        idempotencyKey,
        route: "transcribe-diarize",
        jobId,
        pollUrl,
        status: "running",
        amountUsd: price,
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      finalData = await this.pollJob(jobId, pollUrl, onProgress);

      this.spendGuard.saveCachedJob({
        idempotencyKey,
        route: "transcribe-diarize",
        jobId,
        pollUrl,
        status: "completed",
        amountUsd: price,
        createdAt: nowIso,
        updatedAt: new Date().toISOString(),
        result: finalData,
      });
    }

    return formatAudioResponse(finalData, {
      mode: "gpu_transcribe",
      costUsd: price,
      savedUsd: 0,
      jobId: jobId || undefined,
      txHash,
    });
  }

  async documentExtract(params: DocumentExtractParams) {
    if (!params.text && !params.url && !params.pdf_path) {
      throw new Error("Provide text, url (public PDF/HTML URL), or pdf_path (local digital PDF).");
    }

    let source: { type: "text"; text: string } | { type: "public_url"; url: string };
    let localInspection: PdfInspectionResult | undefined;

    if (params.pdf_path) {
      localInspection = await inspectPdf(params.pdf_path);
      if (localInspection.classification === "scanned") {
        throw new Error(
          `Local PDF "${localInspection.fileName}" appears to be scanned (${localInspection.avgCharsPerPage} chars/page). ` +
            `Use scanned_pdf_to_json instead to run GPU OCR + schema-verified extraction in one step.`
        );
      }
      const extracted = await extractLocalPdfText(params.pdf_path);
      source = { type: "text", text: extracted.fullText.slice(0, 160_000) };
    } else if (params.url) {
      source = { type: "public_url", url: params.url };
    } else {
      source = { type: "text", text: String(params.text).slice(0, 160_000) };
    }

    const price = ROUTE_PRICES_USD["document-extract"];
    this.spendGuard.assertCanSpend(price, "POST /v1/document-extract");
    const fetchWithPay = this.getPaidFetch();

    const payload: Record<string, unknown> = {
      source,
      schema: params.schema,
      ...(params.instructions ? { instructions: params.instructions } : {}),
      ...(params.pages ? { pages: params.pages } : {}),
      ...(params.client_ref ? { client_ref: params.client_ref } : {}),
    };

    const res = await fetchWithPay(`${this.config.baseUrl}/v1/document-extract`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`/v1/document-extract failed with HTTP ${res.status}: ${text.slice(0, 600)}`);
    }

    const txHash = extractTxHash(res);
    const data = (await res.json()) as Record<string, unknown>;
    this.spendGuard.recordSpend({
      route: "document-extract",
      amountUsd: price,
      txHash,
      clientRef: params.client_ref,
    });

    return {
      cost_usd: price,
      tx_hash: txHash,
      inspection: localInspection,
      data,
    };
  }

  async summarize(input: string, options?: Record<string, unknown>, clientRef?: string) {
    const price = ROUTE_PRICES_USD.summarize;
    this.spendGuard.assertCanSpend(price, "POST /v1/summarize");
    const fetchWithPay = this.getPaidFetch();

    const res = await fetchWithPay(`${this.config.baseUrl}/v1/summarize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        task: "summarize",
        input: input.slice(0, 8000),
        ...(options ? { options } : {}),
        ...(clientRef ? { client_ref: clientRef } : {}),
      }),
    });

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`/v1/summarize failed with HTTP ${res.status}: ${text.slice(0, 600)}`);
    }

    const txHash = extractTxHash(res);
    const data = (await res.json()) as Record<string, unknown>;
    this.spendGuard.recordSpend({
      route: "summarize",
      amountUsd: price,
      txHash,
      clientRef,
    });

    return {
      cost_usd: price,
      tx_hash: txHash,
      data,
    };
  }

  /**
   * Composite workflow #1: scanned_pdf_to_json
   * Checks worst-case cost up front, runs smart pre-flight PDF check (skips $0.75 OCR if digital),
   * and feeds Markdown into $0.30 /v1/document-extract for schema-verified JSON with quotes.
   */
  async scannedPdfToJson(params: ScannedPdfToJsonParams, onProgress?: ProgressCallback) {
    if (!params.pdf_path && !params.pdf_url) {
      throw new Error("Provide either pdf_path (local file) or pdf_url (public HTTPS URL).");
    }

    let inspection: PdfInspectionResult | undefined;
    let needsGpuOcr = true;
    if (params.pdf_path) {
      inspection = await inspectPdf(params.pdf_path);
      if (inspection.exceedsOcrSizeLimit) {
        throw new Error(
          `Local PDF is ${inspection.fileSizeMb} MB, which exceeds the 50 MB limit.`
        );
      }
      if (inspection.classification === "digital" && !params.force_ocr) {
        needsGpuOcr = false;
      }
    }

    const ocrPrice = ROUTE_PRICES_USD["ocr-pdf-extract"];
    const extractPrice = ROUTE_PRICES_USD["document-extract"];
    const worstCaseCost = needsGpuOcr ? ocrPrice + extractPrice : extractPrice;

    // Enforce total worst-case workflow cost UP FRONT before signing anything
    this.spendGuard.assertCanSpend(worstCaseCost, "scanned_pdf_to_json composite workflow");

    const ocrOut = await this.ocrPdfExtract(
      {
        pdf_path: params.pdf_path,
        pdf_url: params.pdf_url,
        max_pages: params.max_pages,
        extract_tables: params.extract_tables,
        force_ocr: params.force_ocr,
        client_ref: params.client_ref ? `${params.client_ref}:ocr` : undefined,
      },
      onProgress
    );

    if (onProgress) {
      await onProgress({
        progress: 96,
        total: 100,
        stage: "extracting_schema",
        message: "Running schema-verified extraction via /v1/document-extract ($0.30)...",
      });
    }

    const docOut = await this.documentExtract({
      text: ocrOut.markdown,
      schema: params.schema,
      instructions: params.instructions,
      client_ref: params.client_ref ? `${params.client_ref}:extract` : undefined,
    });

    const totalCostUsd = Math.round((ocrOut.cost_usd + docOut.cost_usd) * 1_000_000) / 1_000_000;
    const savedUsd = ocrOut.saved_usd;

    return {
      ocr_mode: ocrOut.mode,
      inspection: ocrOut.inspection ?? inspection,
      extracted: docOut.data,
      markdown: ocrOut.markdown,
      page_count: ocrOut.page_count,
      tables: ocrOut.tables,
      cost_breakdown: {
        ocr_usd: ocrOut.cost_usd,
        document_extract_usd: docOut.cost_usd,
        total_usd: totalCostUsd,
        saved_usd: savedUsd,
      },
      tx_hashes: {
        ocr: "tx_hash" in ocrOut ? ocrOut.tx_hash : undefined,
        document_extract: docOut.tx_hash,
      },
    };
  }

  /**
   * Composite workflow #2: recording_to_action_items
   * Checks worst-case cost ($0.51) up front, runs $0.50 /v1/transcribe-diarize,
   * chains $0.01 /v1/summarize, and returns speaker-attributed summary, decisions, action items & transcript.
   */
  async recordingToActionItems(params: RecordingToActionItemsParams, onProgress?: ProgressCallback) {
    const transcribePrice = ROUTE_PRICES_USD["transcribe-diarize"];
    const summarizePrice = ROUTE_PRICES_USD.summarize;
    const worstCaseCost = Math.round((transcribePrice + summarizePrice) * 1_000_000) / 1_000_000;

    // Enforce total worst-case workflow cost UP FRONT before signing anything
    this.spendGuard.assertCanSpend(worstCaseCost, "recording_to_action_items composite workflow");

    const transcriptOut = await this.transcribeDiarize(
      {
        audio_url: params.audio_url,
        audio_path: params.audio_path,
        language: params.language,
        num_speakers: params.num_speakers,
        include_word_timestamps: params.include_word_timestamps,
        client_ref: params.client_ref ? `${params.client_ref}:transcribe` : undefined,
      },
      onProgress
    );

    if (onProgress) {
      await onProgress({
        progress: 96,
        total: 100,
        stage: "summarizing",
        message: "Generating speaker-attributed summary via /v1/summarize ($0.01)...",
      });
    }

    const summaryPromptInput = transcriptOut.markdown.slice(0, 8000);
    const summaryOut = await this.summarize(
      summaryPromptInput,
      { focus: "key_decisions_and_action_items" },
      params.client_ref ? `${params.client_ref}:summarize` : undefined
    );

    const actionItems = extractActionItemsFromSegments(transcriptOut.segments);
    const decisions = extractDecisionsFromSegments(transcriptOut.segments);
    const totalCostUsd = Math.round((transcriptOut.cost_usd + summaryOut.cost_usd) * 1_000_000) / 1_000_000;

    return {
      mode: transcriptOut.mode,
      language: transcriptOut.language,
      duration_seconds: transcriptOut.duration_seconds,
      speakers: transcriptOut.speakers,
      summary: summaryOut.data,
      decisions,
      action_items: actionItems,
      segments: transcriptOut.segments,
      markdown: transcriptOut.markdown,
      cost_breakdown: {
        transcribe_diarize_usd: transcriptOut.cost_usd,
        summarize_usd: summaryOut.cost_usd,
        total_usd: totalCostUsd,
        saved_usd: transcriptOut.saved_usd,
      },
      tx_hashes: {
        transcribe_diarize: transcriptOut.tx_hash,
        summarize: summaryOut.tx_hash,
      },
    };
  }
}

interface AudioSegment {
  start: number;
  end: number;
  speaker: string;
  text: string;
}

function formatAudioResponse(
  finalData: Record<string, unknown>,
  meta: {
    mode: "gpu_transcribe" | "cached_idempotent_result" | "resumed_paid_job";
    costUsd: number;
    savedUsd: number;
    jobId?: string;
    txHash?: string;
  }
) {
  const resultObj = (finalData.result ?? finalData) as Record<string, unknown>;
  const segments: AudioSegment[] = Array.isArray(resultObj.segments)
    ? (resultObj.segments as AudioSegment[])
    : [];
  const speakers: string[] = Array.isArray(resultObj.speakers)
    ? (resultObj.speakers as string[])
    : Array.from(new Set(segments.map((s) => s.speaker).filter(Boolean)));
  const language = typeof resultObj.language === "string" ? resultObj.language : "unknown";
  const durationSeconds = typeof resultObj.duration_seconds === "number" ? resultObj.duration_seconds : 0;
  const text = typeof resultObj.text === "string" ? resultObj.text : segments.map((s) => s.text).join(" ");

  const markdownLines = [
    `# Transcript (${language}, ${durationSeconds.toFixed(1)}s, ${speakers.length} speaker(s))`,
    "",
    ...segments.map(
      (seg) => `**[${formatTimestamp(seg.start)} - ${formatTimestamp(seg.end)}] ${seg.speaker}:** ${seg.text}`
    ),
  ];

  return {
    mode: meta.mode,
    cost_usd: meta.costUsd,
    saved_usd: meta.savedUsd,
    job_id: meta.jobId,
    tx_hash: meta.txHash,
    compute_seconds: finalData.compute_seconds,
    language,
    duration_seconds: durationSeconds,
    speakers,
    segments,
    text,
    markdown: segments.length > 0 ? markdownLines.join("\n") : text,
    raw: finalData,
  };
}

function formatTimestamp(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = (sec % 60).toFixed(1).padStart(4, "0");
  return `${String(m).padStart(2, "0")}:${s}`;
}

function extractActionItemsFromSegments(segments: AudioSegment[]) {
  const actionPattern = /\b(will|need to|needs to|action item|todo|follow up|send|ship|deploy|review|schedule|prepare|update|fix|create)\b/i;
  return segments
    .filter((s) => actionPattern.test(s.text))
    .map((s) => ({
      speaker: s.speaker,
      timestamp: formatTimestamp(s.start),
      text: s.text.trim(),
    }));
}

function extractDecisionsFromSegments(segments: AudioSegment[]) {
  const decisionPattern = /\b(decided|agreed|let's go with|approved|finalized|confirmed|ship it|we will use|plan is)\b/i;
  return segments
    .filter((s) => decisionPattern.test(s.text))
    .map((s) => ({
      speaker: s.speaker,
      timestamp: formatTimestamp(s.start),
      text: s.text.trim(),
    }));
}
