import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface SpendRecord {
  id: string;
  utcDay: string;
  timestamp: string;
  route: string;
  amountUsd: number;
  jobId?: string;
  txHash?: string;
  clientRef?: string;
}

export interface SpendLedgerFile {
  version: 1;
  records: SpendRecord[];
}

export interface CachedJobRecord {
  idempotencyKey: string;
  route: string;
  jobId: string;
  pollUrl?: string;
  status: "pending" | "running" | "completed" | "failed";
  amountUsd: number;
  createdAt: string;
  updatedAt: string;
  result?: unknown;
}

export interface JobsCacheFile {
  version: 1;
  jobs: Record<string, CachedJobRecord>;
}

export class SpendLimitError extends Error {
  readonly code: "EXCEEDS_MAX_PER_CALL" | "EXCEEDS_DAILY_CAP";
  readonly requestedUsd: number;
  readonly limitUsd: number;
  readonly todaySpendUsd: number;
  readonly remainingDailyUsd: number;

  constructor(params: {
    code: "EXCEEDS_MAX_PER_CALL" | "EXCEEDS_DAILY_CAP";
    message: string;
    requestedUsd: number;
    limitUsd: number;
    todaySpendUsd: number;
    remainingDailyUsd: number;
  }) {
    super(params.message);
    this.name = "SpendLimitError";
    this.code = params.code;
    this.requestedUsd = params.requestedUsd;
    this.limitUsd = params.limitUsd;
    this.todaySpendUsd = params.todaySpendUsd;
    this.remainingDailyUsd = params.remainingDailyUsd;
  }
}

function roundUsd(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

export function getUtcDay(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function computeIdempotencyKey(route: string, payload: unknown): string {
  const hash = crypto
    .createHash("sha256")
    .update(route)
    .update(":")
    .update(JSON.stringify(payload))
    .digest("hex");
  return hash.slice(0, 32);
}

function atomicWriteJson(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmpPath, filePath);
}

export class SpendGuard {
  readonly configDir: string;
  readonly maxPerCallUsd: number;
  readonly dailyCapUsd: number;
  readonly ledgerPath: string;
  readonly jobsCachePath: string;

  constructor(options: { configDir: string; maxPerCallUsd: number; dailyCapUsd: number }) {
    this.configDir = options.configDir;
    this.maxPerCallUsd = options.maxPerCallUsd;
    this.dailyCapUsd = options.dailyCapUsd;
    this.ledgerPath = path.join(options.configDir, "spend-ledger.json");
    this.jobsCachePath = path.join(options.configDir, "jobs-cache.json");
  }

  readLedger(): SpendLedgerFile {
    if (!fs.existsSync(this.ledgerPath)) {
      return { version: 1, records: [] };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.ledgerPath, "utf8")) as Partial<SpendLedgerFile>;
      if (Array.isArray(parsed.records)) {
        return { version: 1, records: parsed.records };
      }
    } catch {
      // Fall back to empty ledger if file is corrupted
    }
    return { version: 1, records: [] };
  }

  getTodaySpendUsd(now: Date = new Date()): number {
    const day = getUtcDay(now);
    const ledger = this.readLedger();
    const total = ledger.records
      .filter((r) => r.utcDay === day)
      .reduce((sum, r) => sum + (Number.isFinite(r.amountUsd) ? r.amountUsd : 0), 0);
    return roundUsd(total);
  }

  getTodayRecords(now: Date = new Date()): SpendRecord[] {
    const day = getUtcDay(now);
    return this.readLedger().records.filter((r) => r.utcDay === day);
  }

  getRemainingDailyUsd(now: Date = new Date()): number {
    return roundUsd(Math.max(0, this.dailyCapUsd - this.getTodaySpendUsd(now)));
  }

  getBudgetSnapshot(now: Date = new Date()) {
    const utcDay = getUtcDay(now);
    const todaySpendUsd = this.getTodaySpendUsd(now);
    const remainingDailyUsd = roundUsd(Math.max(0, this.dailyCapUsd - todaySpendUsd));
    return {
      utcDay,
      maxPerCallUsd: this.maxPerCallUsd,
      dailyCapUsd: this.dailyCapUsd,
      todaySpendUsd,
      remainingDailyUsd,
      todayCalls: this.getTodayRecords(now).length,
      ledgerPath: this.ledgerPath,
    };
  }

  assertCanSpend(amountUsd: number, label: string, now: Date = new Date()): void {
    const requested = roundUsd(amountUsd);
    const todaySpend = this.getTodaySpendUsd(now);
    const remaining = roundUsd(Math.max(0, this.dailyCapUsd - todaySpend));

    if (requested > this.maxPerCallUsd + 1e-9) {
      throw new SpendLimitError({
        code: "EXCEEDS_MAX_PER_CALL",
        message:
          `Refused before signing payment: ${label} requires $${requested.toFixed(2)} USDC, ` +
          `which exceeds --max-per-call ($${this.maxPerCallUsd.toFixed(2)}). ` +
          `Raise --max-per-call or X402_MAX_PER_CALL_USD if you want to allow this call.`,
        requestedUsd: requested,
        limitUsd: this.maxPerCallUsd,
        todaySpendUsd: todaySpend,
        remainingDailyUsd: remaining,
      });
    }

    if (roundUsd(todaySpend + requested) > this.dailyCapUsd + 1e-9) {
      throw new SpendLimitError({
        code: "EXCEEDS_DAILY_CAP",
        message:
          `Refused before signing payment: ${label} requires $${requested.toFixed(2)} USDC, ` +
          `but only $${remaining.toFixed(2)} remains in today's UTC daily cap ` +
          `($${todaySpend.toFixed(2)} / $${this.dailyCapUsd.toFixed(2)} spent). ` +
          `Raise --daily-cap or X402_DAILY_CAP_USD, or wait for the next UTC day.`,
        requestedUsd: requested,
        limitUsd: this.dailyCapUsd,
        todaySpendUsd: todaySpend,
        remainingDailyUsd: remaining,
      });
    }
  }

  recordSpend(entry: Omit<SpendRecord, "id" | "utcDay" | "timestamp"> & { timestamp?: Date }): SpendRecord {
    const ts = entry.timestamp ?? new Date();
    const record: SpendRecord = {
      id: crypto.randomUUID(),
      utcDay: getUtcDay(ts),
      timestamp: ts.toISOString(),
      route: entry.route,
      amountUsd: roundUsd(entry.amountUsd),
      ...(entry.jobId ? { jobId: entry.jobId } : {}),
      ...(entry.txHash ? { txHash: entry.txHash } : {}),
      ...(entry.clientRef ? { clientRef: entry.clientRef } : {}),
    };
    const ledger = this.readLedger();
    ledger.records.push(record);
    atomicWriteJson(this.ledgerPath, ledger);
    return record;
  }

  readJobsCache(): JobsCacheFile {
    if (!fs.existsSync(this.jobsCachePath)) {
      return { version: 1, jobs: {} };
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.jobsCachePath, "utf8")) as Partial<JobsCacheFile>;
      if (parsed.jobs && typeof parsed.jobs === "object") {
        return { version: 1, jobs: parsed.jobs };
      }
    } catch {
      // Fall back to empty cache
    }
    return { version: 1, jobs: {} };
  }

  getCachedJob(idempotencyKey: string, maxAgeMs: number = 24 * 60 * 60 * 1000): CachedJobRecord | null {
    const cache = this.readJobsCache();
    const entry = cache.jobs[idempotencyKey];
    if (!entry) return null;
    const age = Date.now() - Date.parse(entry.createdAt);
    if (Number.isFinite(age) && age > maxAgeMs) {
      return null;
    }
    if (entry.status === "failed") {
      return null;
    }
    return entry;
  }

  saveCachedJob(record: CachedJobRecord): void {
    const cache = this.readJobsCache();
    cache.jobs[record.idempotencyKey] = record;
    atomicWriteJson(this.jobsCachePath, cache);
  }
}
