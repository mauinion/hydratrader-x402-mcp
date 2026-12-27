import os from "node:os";
import path from "node:path";

export const DEFAULT_BASE_URL = "https://x402.hydratrader.ai";
export const DEFAULT_MAX_PER_CALL_USD = 1.0;
export const DEFAULT_DAILY_CAP_USD = 5.0;
export const DEFAULT_POLL_INTERVAL_MS = 3000;
export const DEFAULT_POLL_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_INLINE_CHARS = 12_000;
export const MAX_OCR_PDF_BYTES = 50 * 1024 * 1024; // 50 MB

export const ROUTE_PRICES_USD = {
  "cheap-errand": 0.01,
  summarize: 0.01,
  sentiment: 0.01,
  rewrite: 0.01,
  keywords: 0.01,
  translate: 0.01,
  "structured-extract": 0.03,
  "research-brief": 0.15,
  "document-extract": 0.30,
  "transcribe-diarize": 0.50,
  "ocr-pdf-extract": 0.75,
} as const;

export type RouteName = keyof typeof ROUTE_PRICES_USD;

export interface AppConfig {
  baseUrl: string;
  configDir: string;
  maxPerCallUsd: number;
  dailyCapUsd: number;
  privateKey?: `0x${string}`;
  pollIntervalMs: number;
  pollTimeoutMs: number;
  maxInlineChars: number;
  outputDir: string;
}

export interface ConfigOverrides {
  baseUrl?: string;
  configDir?: string;
  maxPerCallUsd?: number;
  dailyCapUsd?: number;
  privateKey?: string;
  pollIntervalMs?: number;
  pollTimeoutMs?: number;
  maxInlineChars?: number;
  outputDir?: string;
}

function parsePositiveNumber(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${name}: expected a non-negative number, got "${raw}"`);
  }
  return n;
}

export function normalizePrivateKey(raw?: string): `0x${string}` | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const prefixed = trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(prefixed)) {
    throw new Error("Invalid private key format: expected 32-byte hex string (0x + 64 hex chars).");
  }
  return prefixed as `0x${string}`;
}

export function defaultConfigDir(): string {
  return path.join(os.homedir(), ".config", "hydratrader-x402-mcp");
}

export function resolveConfig(overrides: ConfigOverrides = {}): AppConfig {
  const baseUrl = (overrides.baseUrl || process.env.X402_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, "");
  const configDir = overrides.configDir || process.env.X402_CONFIG_DIR || defaultConfigDir();
  const maxPerCallUsd =
    overrides.maxPerCallUsd ??
    parsePositiveNumber(process.env.X402_MAX_PER_CALL_USD, DEFAULT_MAX_PER_CALL_USD, "X402_MAX_PER_CALL_USD");
  const dailyCapUsd =
    overrides.dailyCapUsd ??
    parsePositiveNumber(process.env.X402_DAILY_CAP_USD, DEFAULT_DAILY_CAP_USD, "X402_DAILY_CAP_USD");
  const pollIntervalMs =
    overrides.pollIntervalMs ??
    parsePositiveNumber(process.env.X402_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS, "X402_POLL_INTERVAL_MS");
  const pollTimeoutMs =
    overrides.pollTimeoutMs ??
    parsePositiveNumber(process.env.X402_POLL_TIMEOUT_MS, DEFAULT_POLL_TIMEOUT_MS, "X402_POLL_TIMEOUT_MS");
  const maxInlineChars =
    overrides.maxInlineChars ??
    parsePositiveNumber(process.env.X402_MAX_INLINE_CHARS, DEFAULT_MAX_INLINE_CHARS, "X402_MAX_INLINE_CHARS");
  const outputDir = overrides.outputDir || process.env.X402_OUTPUT_DIR || path.resolve(process.cwd(), "hydratrader-outputs");
  const privateKey = normalizePrivateKey(overrides.privateKey ?? process.env.X402_PRIVATE_KEY);

  return {
    baseUrl,
    configDir,
    maxPerCallUsd,
    dailyCapUsd,
    privateKey,
    pollIntervalMs,
    pollTimeoutMs,
    maxInlineChars,
    outputDir,
  };
}
