import fs from "node:fs";
import path from "node:path";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { AppConfig, normalizePrivateKey } from "./config.js";

export const BASE_USDC_ADDRESS = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
export const BASE_PUBLIC_RPCS = [
  "https://mainnet.base.org",
  "https://base-rpc.publicnode.com",
  "https://base.llamarpc.com",
];

export interface LoadedWallet {
  address: `0x${string}`;
  privateKey: `0x${string}`;
  source: "env" | "file";
  walletPath?: string;
}

export interface WalletFileData {
  version: 1;
  network: "eip155:8453";
  address: `0x${string}`;
  privateKey: `0x${string}`;
  createdAt: string;
}

export function getWalletPath(configDir: string): string {
  return path.join(configDir, "wallet.json");
}

export function loadWallet(config: Pick<AppConfig, "configDir" | "privateKey">): LoadedWallet | null {
  if (config.privateKey) {
    const account = privateKeyToAccount(config.privateKey);
    return {
      address: account.address,
      privateKey: config.privateKey,
      source: "env",
    };
  }
  const walletPath = getWalletPath(config.configDir);
  if (!fs.existsSync(walletPath)) return null;
  const raw = fs.readFileSync(walletPath, "utf8");
  const parsed = JSON.parse(raw) as Partial<WalletFileData>;
  const pk = normalizePrivateKey(parsed.privateKey);
  if (!pk) {
    throw new Error(`Wallet file at ${walletPath} is missing a valid privateKey.`);
  }
  const account = privateKeyToAccount(pk);
  return {
    address: account.address,
    privateKey: pk,
    source: "file",
    walletPath,
  };
}

export interface InitWalletResult {
  created: boolean;
  address: `0x${string}`;
  walletPath: string;
  alreadyExisted: boolean;
}

export function initWallet(configDir: string, options: { force?: boolean } = {}): InitWalletResult {
  const walletPath = getWalletPath(configDir);
  if (fs.existsSync(walletPath) && !options.force) {
    const existing = loadWallet({ configDir });
    if (existing) {
      return {
        created: false,
        address: existing.address,
        walletPath,
        alreadyExisted: true,
      };
    }
  }

  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const privateKey = generatePrivateKey();
  const account = privateKeyToAccount(privateKey);
  const data: WalletFileData = {
    version: 1,
    network: "eip155:8453",
    address: account.address,
    privateKey,
    createdAt: new Date().toISOString(),
  };

  fs.writeFileSync(walletPath, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
  try {
    fs.chmodSync(walletPath, 0o600);
  } catch {
    // Ignore on platforms that do not support POSIX chmod
  }

  return {
    created: true,
    address: account.address,
    walletPath,
    alreadyExisted: false,
  };
}

export interface UsdcBalanceResult {
  address: string;
  balanceUsdc: number;
  rawUnits: string;
  rpc: string;
  network: "eip155:8453";
}

export async function getBaseUsdcBalance(
  address: string,
  fetchImpl: typeof fetch = fetch,
  rpcs: string[] = BASE_PUBLIC_RPCS
): Promise<UsdcBalanceResult> {
  const cleanAddr = address.toLowerCase().replace(/^0x/, "").padStart(64, "0");
  const callData = `0x70a08231${cleanAddr}`;
  let lastError: unknown;

  for (const rpc of rpcs) {
    try {
      const res = await fetchImpl(rpc, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_call",
          params: [{ to: BASE_USDC_ADDRESS, data: callData }, "latest"],
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) {
        throw new Error(`RPC HTTP ${res.status}`);
      }
      const json = (await res.json()) as { result?: string; error?: unknown };
      if (json.error || !json.result) {
        throw new Error(`RPC error: ${JSON.stringify(json.error ?? json)}`);
      }
      const raw = BigInt(json.result);
      const balanceUsdc = Number(raw) / 1_000_000;
      return {
        address,
        balanceUsdc,
        rawUnits: raw.toString(),
        rpc,
        network: "eip155:8453",
      };
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(`Failed to query Base USDC balance across public RPCs: ${String(lastError)}`);
}

export function renderClientConfigs(configDir: string): {
  cursor: string;
  claudeDesktop: string;
  claudeCode: string;
} {
  const mcpObj = {
    mcpServers: {
      "hydratrader-x402": {
        command: "npx",
        args: [
          "-y",
          "github:mauinion/hydratrader-x402-mcp",
          "--max-per-call",
          "1.00",
          "--daily-cap",
          "5.00",
          "--config-dir",
          configDir,
        ],
      },
    },
  };

  const jsonStr = JSON.stringify(mcpObj, null, 2);
  const claudeCode = `claude mcp add hydratrader-x402 -- npx -y github:mauinion/hydratrader-x402-mcp --max-per-call 1.00 --daily-cap 5.00 --config-dir "${configDir}"`;

  return {
    cursor: jsonStr,
    claudeDesktop: jsonStr,
    claudeCode,
  };
}
