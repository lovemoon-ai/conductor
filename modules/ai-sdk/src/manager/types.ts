export type Tool = "codex" | "claude" | "kimi" | "copilot" | "dsh" | "agy";
export type QuotaSource = "fresh" | "cached" | "stale" | "unknown";

export interface InstallStatus {
  installed: boolean;
  path?: string;
  version?: string;
  error?: string;
}

export interface NetworkStatus {
  reachable: boolean;
  latencyMs?: number;
  httpStatus?: number;
  error?: string;
  endpoint: string;
}

export interface QuotaWindow {
  /** Percentage of the window already used, 0-100. */
  usedPercent: number;
  /** Percentage of the window remaining, 0-100. */
  remainingPercent: number;
  /** Seconds until the window resets. */
  resetAfterSeconds?: number;
  /** Unix timestamp (seconds) at which the window resets. */
  resetAt?: number;
  /** Calendar date when the provider only exposes day-level reset semantics. */
  resetOnDate?: string;
  /** Status label from the provider (allowed/warning/blocked), if any. */
  status?: string;
  /** Window length in minutes, if known (300 = 5h, 10080 = 7d). */
  windowMinutes?: number;
  /** Absolute counts when the provider exposes them (Kimi). */
  limit?: number;
  used?: number;
  remaining?: number;
}

export interface CodexQuota {
  tool: "codex";
  plan?: string;
  activeLimit?: string;
  weekly?: QuotaWindow;
  credits?: {
    hasCredits: boolean;
    balance?: string;
    unlimited: boolean;
  };
  fetchedAt: number;
  source: QuotaSource;
  email?: string;
  accountId?: string;
  raw?: Record<string, unknown>;
  error?: string;
}

export interface ClaudeQuota {
  tool: "claude";
  plan?: string;
  overallStatus?: string;
  fiveHour: QuotaWindow;
  weekly: QuotaWindow;
  weeklySonnet?: QuotaWindow;
  overage?: {
    status?: string;
    disabledReason?: string;
  };
  fetchedAt: number;
  source: QuotaSource;
  raw?: Record<string, string>;
  error?: string;
}

export interface KimiQuota {
  tool: "kimi";
  userId?: string;
  region?: string;
  membership?: string;
  fiveHour: QuotaWindow;
  weekly: QuotaWindow;
  parallelLimit?: number;
  fetchedAt: number;
  source: QuotaSource;
  raw?: Record<string, unknown>;
  error?: string;
}

export interface CopilotQuotaSnapshot {
  entitlementRequests: number;
  usedRequests: number;
  remainingPercentage: number;
  overage: number;
  overageAllowedWithExhaustedQuota: boolean;
  resetDate?: string;
  isUnlimitedEntitlement?: boolean;
  usageAllowedWithExhaustedQuota?: boolean;
}

export interface CopilotQuota {
  tool: "copilot";
  /** Best single quota window to show when callers do not care about quota type. */
  primary?: QuotaWindow;
  chat?: QuotaWindow;
  completions?: QuotaWindow;
  premiumInteractions?: QuotaWindow;
  login?: string;
  authType?: string;
  host?: string;
  loginSource?: "sdk" | "github_token";
  snapshots: Record<string, CopilotQuotaSnapshot>;
  fetchedAt: number;
  source: QuotaSource;
  raw?: Record<string, unknown>;
  error?: string;
}

/** One currency bucket of a DeepSeek account balance. */
export interface DshBalanceInfo {
  currency: string;
  totalBalance: number;
  grantedBalance: number;
  toppedUpBalance: number;
}

/**
 * DeepSeek Harness account state. DeepSeek bills per token with no rolling
 * usage window, so this carries a prepaid balance rather than a
 * {@link QuotaWindow}: there is no percentage to render.
 */
export interface DshQuota {
  tool: "dsh";
  /** Whether DeepSeek considers the account usable for inference. */
  isAvailable: boolean;
  /** The account's primary balance bucket (first entry, usually CNY). */
  primaryBalance?: DshBalanceInfo;
  /** Every currency bucket the API reported. */
  balances: DshBalanceInfo[];
  fetchedAt: number;
  source: QuotaSource;
  error?: string;
}

/** One model group reported by `agy usage --json` (e.g. Gemini Models, Claude and GPT models). */
export interface AgyQuotaGroup {
  name: string;
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
}

/** Google Antigravity CLI account quota reported by `agy usage --json`. */
export interface AgyQuota {
  tool: "agy";
  fiveHour?: QuotaWindow;
  weekly?: QuotaWindow;
  groups: AgyQuotaGroup[];
  fetchedAt: number;
  source: QuotaSource;
  raw?: Record<string, unknown>;
  error?: string;
}

export interface ExternalQuota {
  backend?: string;
  model: string;
  daily: QuotaWindow;
  fetchedAt: number;
  source: QuotaSource;
  username?: string;
  organization?: string;
  label?: string;
  limitSource?: string;
  quotaReleaseMode?: string;
  quotaResetTime?: string;
  raw?: Record<string, unknown>;
  error?: string;
}

export interface ExternalQuotaList {
  backend?: string;
  fetchedAt: number;
  source: QuotaSource;
  username?: string;
  organization?: string;
  label?: string;
  count: number;
  quotas: ExternalQuota[];
  quotaByModel: Record<string, ExternalQuota>;
  raw?: Record<string, unknown>;
  error?: string;
}

export interface CodexAccount {
  /** Short label derived from file name (strip `auth_` prefix and `.json` suffix). */
  name: string;
  /** Absolute path to the auth.json file. */
  path: string;
  email?: string;
  accountId?: string;
  planType?: string;
  lastRefresh?: string;
  isCurrent: boolean;
  /**
   * Last-known quota snapshot for this account read from the daemon's on-disk
   * cache. Populated by `list_accounts` so web clients can restore an
   * inactive account's bars across page refreshes without a network call.
   * Absent when the daemon has never successfully fetched quota for this
   * account.
   */
  cachedQuota?: CodexQuota;
}

export interface SwitchResult {
  previousName?: string;
  newName: string;
  backupPath: string;
}

export interface AiManagerConfig {
  codex: {
    authJson: string[];
  };
}
