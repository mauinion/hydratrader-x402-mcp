import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { HydraTraderClient } from "../src/client.js";
import { resolveConfig } from "../src/config.js";
import { applyContextGuard } from "../src/context-guard.js";
import { SpendGuard, SpendLimitError } from "../src/ledger.js";
import { inspectPdf } from "../src/pdf.js";
import { initWallet } from "../src/wallet.js";

const SCANNED_PDF_PATH = "/workspace/x402-lium-benchmark/scanned.pdf";

/**
 * Generates a minimal valid single-page PDF with real selectable text.
 */
function buildDigitalPdfBytes(lines: string[]): Buffer {
  const escaped = lines.map((l) => l.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)"));
  const textOps = [
    "BT",
    "/F1 12 Tf",
    "72 740 Td",
    "16 TL",
    ...escaped.map((l, idx) => (idx === 0 ? `(${l}) Tj` : `T* (${l}) Tj`)),
    "ET",
  ].join("\n");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    `5 0 obj\n<< /Length ${Buffer.byteLength(textOps, "utf8")} >>\nstream\n${textOps}\nendstream\nendobj\n`,
  ];

  let out = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(out, "utf8"));
    out += obj;
  }
  const xrefOffset = Buffer.byteLength(out, "utf8");
  out += `xref\n0 ${objects.length + 1}\n`;
  out += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i += 1) {
    out += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return Buffer.from(out, "utf8");
}

function make402Header(amountUnits: string): string {
  const payload = {
    x402Version: 2,
    accepts: [
      {
        scheme: "exact",
        network: "eip155:8453",
        amount: amountUnits,
        asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        payTo: "0x55d06e282a699710e03088c218a9e79d2b1616fc",
        maxTimeoutSeconds: 300,
        extra: { name: "USD Coin", version: "2" },
      },
    ],
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

function makePaymentResponseHeader(txHash: string): string {
  const payload = {
    success: true,
    transaction: txHash,
    network: "eip155:8453",
    payer: "0x1111111111111111111111111111111111111111",
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

describe("hydratrader-x402-mcp comprehensive suite", () => {
  let tmpDir: string;
  let digitalPdfPath: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  const mockCounts = {
    ocrPaidCalls: 0,
    ocrPollCalls: 0,
    transcribePaidCalls: 0,
    transcribePollCalls: 0,
    docExtractPaidCalls: 0,
    summarizePaidCalls: 0,
  };

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "hydratrader-mcp-test-"));
    digitalPdfPath = path.join(tmpDir, "digital-invoice.pdf");
    const pdfBytes = buildDigitalPdfBytes([
      "Invoice INV-2026-9001 - Digital Clean PDF Document",
      "Bill To: Pacific Robotics Inc., 100 Harbor Blvd, San Francisco, CA 94107",
      "Item 1: GPU Compute Cluster Hours - Quantity 100 - Unit Price $0.45 - Total $45.00",
      "Item 2: High-Speed Object Storage - Quantity 20 - Unit Price $5.00 - Total $100.00",
      "Subtotal: $145.00 | Tax: $11.60 | Total Due: $156.60 | Payment Terms: Net 30 Days",
    ]);
    fs.writeFileSync(digitalPdfPath, pdfBytes);

    // Local mock x402 v2 server (zero real USDC spent)
    mockServer = http.createServer(async (req, res) => {
      const url = req.url || "/";
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const bodyStr = Buffer.concat(chunks).toString("utf8");
      const hasPayment = Boolean(req.headers["payment-signature"] || req.headers["x-payment"]);

      if (url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, service: "mock-x402" }));
        return;
      }

      if (url === "/v1/ocr-pdf-extract" && req.method === "POST") {
        if (!hasPayment) {
          res.writeHead(402, {
            "content-type": "application/json",
            "payment-required": make402Header("750000"),
          });
          res.end(JSON.stringify({ error: "Payment Required" }));
          return;
        }
        mockCounts.ocrPaidCalls += 1;
        res.writeHead(202, {
          "content-type": "application/json",
          "payment-response": makePaymentResponseHeader("0xmockocrtx0001"),
        });
        res.end(
          JSON.stringify({
            ok: true,
            job_id: "job-ocr-001",
            status: "queued",
            poll_url: "/v1/jobs/job-ocr-001",
          })
        );
        return;
      }

      if (url === "/v1/jobs/job-ocr-001" && req.method === "GET") {
        mockCounts.ocrPollCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        if (mockCounts.ocrPollCalls === 1) {
          res.end(JSON.stringify({ ok: true, job_id: "job-ocr-001", status: "running", progress_stage: "ocr_inference" }));
        } else {
          res.end(
            JSON.stringify({
              ok: true,
              job_id: "job-ocr-001",
              status: "completed",
              progress_stage: "completed",
              compute_seconds: 18.2,
              result: {
                page_count: 4,
                markdown: "## Invoice INV-2026-1042\nTotal due: $961.20\nBill to: Harbor Research LLC",
                tables: [{ page: 1, rows: [["GPU-4090", "120", "$48.00"]] }],
              },
            })
          );
        }
        return;
      }

      if (url === "/v1/transcribe-diarize" && req.method === "POST") {
        if (!hasPayment) {
          res.writeHead(402, {
            "content-type": "application/json",
            "payment-required": make402Header("500000"),
          });
          res.end(JSON.stringify({ error: "Payment Required" }));
          return;
        }
        mockCounts.transcribePaidCalls += 1;
        res.writeHead(202, {
          "content-type": "application/json",
          "payment-response": makePaymentResponseHeader("0xmockaudiotx0001"),
        });
        res.end(
          JSON.stringify({
            ok: true,
            job_id: "job-audio-001",
            status: "queued",
            poll_url: "/v1/jobs/job-audio-001",
          })
        );
        return;
      }

      if (url === "/v1/jobs/job-audio-001" && req.method === "GET") {
        mockCounts.transcribePollCalls += 1;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ok: true,
            job_id: "job-audio-001",
            status: "completed",
            progress_stage: "completed",
            compute_seconds: 12.4,
            result: {
              language: "en",
              duration_seconds: 42.5,
              speakers: ["SPEAKER_00", "SPEAKER_01"],
              text: "We agreed to ship the MCP server on Monday. Alice will update the README and Bob will review the tests.",
              segments: [
                {
                  start: 0.0,
                  end: 14.0,
                  speaker: "SPEAKER_00",
                  text: "We agreed to ship the MCP server on Monday.",
                },
                {
                  start: 14.5,
                  end: 30.0,
                  speaker: "SPEAKER_01",
                  text: "Alice will update the README and Bob will review the tests.",
                },
              ],
            },
          })
        );
        return;
      }

      if (url === "/v1/document-extract" && req.method === "POST") {
        if (!hasPayment) {
          res.writeHead(402, {
            "content-type": "application/json",
            "payment-required": make402Header("300000"),
          });
          res.end(JSON.stringify({ error: "Payment Required" }));
          return;
        }
        mockCounts.docExtractPaidCalls += 1;
        const parsed = JSON.parse(bodyStr || "{}") as { source?: { text?: string } };
        const txt = parsed.source?.text ?? "";
        res.writeHead(200, {
          "content-type": "application/json",
          "payment-response": makePaymentResponseHeader("0xmockdoctr0001"),
        });
        res.end(
          JSON.stringify({
            ok: true,
            fields: {
              invoice_number: {
                value: txt.includes("INV-2026-9001") ? "INV-2026-9001" : "INV-2026-1042",
                quote: txt.includes("INV-2026-9001") ? "Invoice INV-2026-9001" : "Invoice INV-2026-1042",
                page: 1,
              },
            },
          })
        );
        return;
      }

      if (url === "/v1/summarize" && req.method === "POST") {
        if (!hasPayment) {
          res.writeHead(402, {
            "content-type": "application/json",
            "payment-required": make402Header("10000"),
          });
          res.end(JSON.stringify({ error: "Payment Required" }));
          return;
        }
        mockCounts.summarizePaidCalls += 1;
        res.writeHead(200, {
          "content-type": "application/json",
          "payment-response": makePaymentResponseHeader("0xmocksumtx0001"),
        });
        res.end(
          JSON.stringify({
            ok: true,
            summary: "Team agreed to ship the MCP server on Monday; Alice updates README, Bob reviews tests.",
          })
        );
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = mockServer.address();
    assert.ok(addr && typeof addr === "object");
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inspect_pdf classifies digital PDF vs real scanned.pdf accurately", async () => {
    const digital = await inspectPdf(digitalPdfPath);
    assert.equal(digital.classification, "digital");
    assert.equal(digital.recommendedRoute, "free_local_text");
    assert.equal(digital.potentialSavingsUsd, 0.75);
    assert.ok(digital.totalChars > 150);

    assert.ok(fs.existsSync(SCANNED_PDF_PATH), "Expected real scanned.pdf benchmark file to exist");
    const scanned = await inspectPdf(SCANNED_PDF_PATH);
    assert.equal(scanned.classification, "scanned");
    assert.equal(scanned.recommendedRoute, "ocr-pdf-extract");
    assert.equal(scanned.pageCount, 4);
    assert.equal(scanned.recommendedCostUsd, 0.75);
  });

  it("initWallet creates 0600 wallet and refuses to overwrite without --force", () => {
    const cfgDir = path.join(tmpDir, "wallet-init-test");
    const first = initWallet(cfgDir);
    assert.equal(first.created, true);
    assert.equal(first.alreadyExisted, false);
    assert.match(first.address, /^0x[0-9a-fA-F]{40}$/);

    const stat = fs.statSync(first.walletPath);
    assert.equal(stat.mode & 0o777, 0o600);

    const second = initWallet(cfgDir);
    assert.equal(second.created, false);
    assert.equal(second.alreadyExisted, true);
    assert.equal(second.address, first.address);

    const forced = initWallet(cfgDir, { force: true });
    assert.equal(forced.created, true);
    assert.notEqual(forced.address, first.address);
  });

  it("SpendGuard enforces --max-per-call and persistent UTC --daily-cap before signing", () => {
    const cfgDir = path.join(tmpDir, "spend-guard-test");
    const guard = new SpendGuard({ configDir: cfgDir, maxPerCallUsd: 1.0, dailyCapUsd: 1.2 });

    // Exceeds maxPerCallUsd
    assert.throws(
      () => guard.assertCanSpend(1.05, "scanned_pdf_to_json"),
      (err: unknown) => err instanceof SpendLimitError && err.code === "EXCEEDS_MAX_PER_CALL"
    );

    // Record $0.75 spend, then verify $0.50 exceeds $1.20 daily cap
    guard.recordSpend({ route: "ocr-pdf-extract", amountUsd: 0.75 });
    assert.equal(guard.getTodaySpendUsd(), 0.75);
    assert.equal(guard.getRemainingDailyUsd(), 0.45);

    // New instance reads persisted UTC ledger
    const guardReloaded = new SpendGuard({ configDir: cfgDir, maxPerCallUsd: 1.0, dailyCapUsd: 1.2 });
    assert.equal(guardReloaded.getTodaySpendUsd(), 0.75);
    assert.throws(
      () => guardReloaded.assertCanSpend(0.50, "transcribe-diarize"),
      (err: unknown) => err instanceof SpendLimitError && err.code === "EXCEEDS_DAILY_CAP"
    );
  });

  it("applyContextGuard auto-saves .md + .json and returns compact summary when exceeding maxInlineChars", () => {
    const outDir = path.join(tmpDir, "context-guard-out");
    const bigMarkdown = "# Huge Transcript\n" + "Line of speaker text. ".repeat(400);
    const result = applyContextGuard({
      markdown: bigMarkdown,
      jsonData: { pages: 50, text: bigMarkdown },
      summary: { page_count: 50, speakers: ["SPEAKER_00"] },
      maxInlineChars: 1000,
      outputDir: outDir,
      jobLabel: "big-job-123",
    });

    assert.equal(result.truncated_for_context, true);
    assert.ok(result.saved_files);
    assert.ok(fs.existsSync(result.saved_files.markdown_path));
    assert.ok(fs.existsSync(result.saved_files.json_path));
    assert.equal(fs.readFileSync(result.saved_files.markdown_path, "utf8"), bigMarkdown);
    assert.ok(result.preview && result.preview.includes("truncated"));
    assert.equal(result.content, undefined);
  });

  it("smart pre-flight routing skips paid OCR on digital PDF and invokes paid x402 + async polling + idempotency on scanned PDF", async () => {
    const cfgDir = path.join(tmpDir, "routing-test");
    initWallet(cfgDir);
    const config = resolveConfig({
      baseUrl: mockBaseUrl,
      configDir: cfgDir,
      maxPerCallUsd: 1.5,
      dailyCapUsd: 5.0,
      pollIntervalMs: 5,
    });
    const client = new HydraTraderClient({ config, sleepImpl: async () => {} });

    // 1. Digital PDF bypasses paid OCR completely
    const digitalOut = await client.ocrPdfExtract({ pdf_path: digitalPdfPath });
    assert.equal(digitalOut.mode, "local_digital_bypass");
    assert.equal(digitalOut.cost_usd, 0);
    assert.equal(digitalOut.saved_usd, 0.75);
    assert.equal(mockCounts.ocrPaidCalls, 0);
    assert.ok(digitalOut.markdown.includes("INV-2026-9001"));

    // 2. Scanned PDF signs x402 v2 payment, gets 202, polls running -> completed
    const progressEvents: string[] = [];
    const scannedOut = await client.ocrPdfExtract(
      { pdf_path: SCANNED_PDF_PATH, max_pages: 4 },
      (p) => { progressEvents.push(p.stage); }
    );
    assert.equal(scannedOut.mode, "gpu_ocr");
    assert.equal(scannedOut.cost_usd, 0.75);
    assert.equal(mockCounts.ocrPaidCalls, 1);
    assert.equal(mockCounts.ocrPollCalls, 2);
    assert.ok(progressEvents.includes("completed"));
    assert.ok(scannedOut.markdown.includes("INV-2026-1042"));

    // 3. Re-running identical scanned PDF hits idempotency cache (never double-pays!)
    const retryOut = await client.ocrPdfExtract({ pdf_path: SCANNED_PDF_PATH, max_pages: 4 });
    assert.equal(retryOut.mode, "cached_idempotent_result");
    assert.equal(retryOut.cost_usd, 0);
    assert.equal(mockCounts.ocrPaidCalls, 1);
  });

  it("composite workflows scanned_pdf_to_json and recording_to_action_items enforce up-front cost caps and chain cleanly", async () => {
    const cfgDir = path.join(tmpDir, "composite-test");
    initWallet(cfgDir);

    // 1. With maxPerCallUsd = 1.00, scanned_pdf_to_json on a SCANNED PDF ($1.05) is refused UP FRONT
    const tightClient = new HydraTraderClient({
      config: resolveConfig({
        baseUrl: mockBaseUrl,
        configDir: cfgDir,
        maxPerCallUsd: 1.0,
        dailyCapUsd: 5.0,
        pollIntervalMs: 5,
      }),
      sleepImpl: async () => {},
    });
    await assert.rejects(
      () =>
        tightClient.scannedPdfToJson({
          pdf_path: SCANNED_PDF_PATH,
          schema: { type: "object", properties: { invoice_number: { type: "string" } } },
        }),
      (err: unknown) => err instanceof SpendLimitError && err.code === "EXCEEDS_MAX_PER_CALL"
    );

    // 2. Same $1.00 cap ALLOWS scanned_pdf_to_json on a DIGITAL PDF because smart routing drops cost to $0.30!
    const digitalComposite = await tightClient.scannedPdfToJson({
      pdf_path: digitalPdfPath,
      schema: { type: "object", properties: { invoice_number: { type: "string" } } },
    });
    assert.equal(digitalComposite.ocr_mode, "local_digital_bypass");
    assert.equal(digitalComposite.cost_breakdown.total_usd, 0.30);
    assert.equal(digitalComposite.cost_breakdown.saved_usd, 0.75);

    // 3. recording_to_action_items ($0.51 total) chains transcribe-diarize + summarize
    const recOut = await tightClient.recordingToActionItems({
      audio_url: "https://example.com/meeting.wav",
      language: "en",
    });
    assert.equal(recOut.cost_breakdown.total_usd, 0.51);
    assert.deepEqual(recOut.speakers, ["SPEAKER_00", "SPEAKER_01"]);
    assert.ok(recOut.decisions.length >= 1);
    assert.ok(recOut.action_items.length >= 1);
  });

  it("real MCP stdio client handshake lists all 8 tools and runs live read-only checks without a wallet", async () => {
    const emptyCfgDir = path.join(tmpDir, "no-wallet-mcp");
    const transport = new StdioClientTransport({
      command: "node",
      args: [
        path.resolve(process.cwd(), "dist/cli.js"),
        "--config-dir",
        emptyCfgDir,
        "--max-per-call",
        "1.00",
        "--daily-cap",
        "5.00",
      ],
      env: { ...process.env, X402_PRIVATE_KEY: "" },
    });

    const mcpClient = new Client({ name: "test-harness", version: "1.0.0" }, { capabilities: {} });
    await mcpClient.connect(transport);

    try {
      const { tools } = await mcpClient.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "document_extract",
        "estimate_cost_and_budget",
        "inspect_pdf",
        "ocr_pdf_extract",
        "recording_to_action_items",
        "scanned_pdf_to_json",
        "test_connection_and_demo",
        "transcribe_diarize",
      ]);

      // Live read-only test_connection_and_demo against https://x402.hydratrader.ai
      const demoRes = await mcpClient.callTool({ name: "test_connection_and_demo", arguments: {} });
      const demoText = (demoRes.content as Array<{ type: string; text: string }>)[0].text;
      const demoJson = JSON.parse(demoText);
      assert.equal(demoJson.ok, true);
      assert.equal(demoJson.wallet_configured, false);
      assert.equal(demoJson.live_checks.health.status, 200);
      assert.equal(demoJson.live_checks.ready.status, 200);
      assert.equal(demoJson.live_checks.x402_price_probes.length, 3);
      assert.equal(demoJson.live_checks.x402_price_probes[0].status, 402);

      // inspect_pdf on real scanned.pdf
      const inspectRes = await mcpClient.callTool({
        name: "inspect_pdf",
        arguments: { pdf_path: SCANNED_PDF_PATH },
      });
      const inspectJson = JSON.parse((inspectRes.content as Array<{ type: string; text: string }>)[0].text);
      assert.equal(inspectJson.ok, true);
      assert.equal(inspectJson.classification, "scanned");
      assert.equal(inspectJson.pageCount, 4);

      // estimate_cost_and_budget without wallet
      const budgetRes = await mcpClient.callTool({ name: "estimate_cost_and_budget", arguments: {} });
      const budgetJson = JSON.parse((budgetRes.content as Array<{ type: string; text: string }>)[0].text);
      assert.equal(budgetJson.ok, true);
      assert.equal(budgetJson.wallet_configured, false);
      assert.equal(budgetJson.budget_guardrails.maxPerCallUsd, 1.0);
      assert.equal(budgetJson.budget_guardrails.dailyCapUsd, 5.0);
    } finally {
      await mcpClient.close();
    }
  });
});
