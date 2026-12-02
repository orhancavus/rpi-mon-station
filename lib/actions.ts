import fs from "fs/promises";
import os from "os";
import path from "path";
import { exec } from "child_process";
import { promisify } from "util";

const execAsync = promisify(exec);

const SANITIZED_EXACT_ENV_KEYS = new Set([
  "APP_DIR",
  "PORT",
  "NODE_ENV",
  "ADMIN_PASSWORD",
  "ADMIN_PASSWORD_HASH",
  "NORMAL_PASSWORD",
  "NORMAL_PASSWORD_HASH",
  "USER_PASSWORD",
  "USER_PASSWORD_HASH",
  "AUTH_SECRET",
  "FORCE_SECURE_COOKIES",
  "ACTIONS_CONFIG",
  "HEALTH_CHECKS_CONFIG",
  "ALLOWED_DEV_ORIGINS",
  "ALLOWED_ORIGINS",
  "DOCKER_PROXY_URL",
  "REMOTE_SCAN_AGENT_TOKEN",
  "REMOTE_SCAN_AGENT_TOKEN_HASH",
  "REMOTE_SCANS_DIR",
  "REMOTE_SCANS_MAX_ITEMS",
  "NEXT_RUNTIME",
  "INIT_CWD",
]);

const SANITIZED_ENV_PREFIXES = ["NEXT_PRIVATE_", "__NEXT_", "npm_"];

function buildActionEnv(
  actionEnv?: Record<string, string>
): NodeJS.ProcessEnv {
  const sanitized: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SANITIZED_EXACT_ENV_KEYS.has(key)) continue;
    if (SANITIZED_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      continue;
    }
    sanitized[key] = value;
  }

  if (!sanitized.HOME) {
    sanitized.HOME = os.homedir();
  }

  if (actionEnv && typeof actionEnv === "object") {
    for (const [key, value] of Object.entries(actionEnv)) {
      if (typeof value === "string") {
        sanitized[key] = value;
      }
    }
  }

  return sanitized as NodeJS.ProcessEnv;
}

export type RpiActionVariant = "start" | "stop" | "restart" | "default";

export type RpiActionConfig = {
  id?: string;
  name: string;
  app?: string;
  description?: string;
  command: string;
  workingDir?: string;
  env?: Record<string, string>;
  variant?: RpiActionVariant;
  confirmPrompt?: string;
  timeoutMs?: number;
  enabled?: boolean;
  tags?: string[];
};

export type RpiActionsConfigFile = {
  defaultTimeoutMs?: number;
  actions: RpiActionConfig[];
};

export type RpiActionExecutionResult = {
  actionId: string;
  actionName: string;
  app: string;
  command: string;
  status: "success" | "error";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  executedAt: string;
  error?: string;
};

export type RpiActionItem = {
  id: string;
  name: string;
  app: string;
  description?: string;
  command: string;
  workingDir?: string;
  variant: RpiActionVariant;
  confirmPrompt?: string;
  timeoutMs: number;
  enabled: boolean;
  tags: string[];
  scriptExists: boolean;
  lastExecution: RpiActionExecutionResult | null;
};

export type ActionsSummary = {
  configPath: string;
  configLastModified: string | null;
  checkedAt: string;
  actions: RpiActionItem[];
  history: RpiActionExecutionResult[];
  configError?: string;
};

// Keep recent execution results in-memory across requests
const lastExecutionByAction = new Map<string, RpiActionExecutionResult>();
const executionHistory: RpiActionExecutionResult[] = [];
const MAX_HISTORY_ITEMS = 20;

function recordExecution(result: RpiActionExecutionResult) {
  lastExecutionByAction.set(result.actionId, result);
  executionHistory.unshift(result);
  if (executionHistory.length > MAX_HISTORY_ITEMS) {
    executionHistory.length = MAX_HISTORY_ITEMS;
  }
}

export function getActionsConfigPath(): string {
  const envPath = process.env.ACTIONS_CONFIG?.trim();
  if (envPath) {
    return path.isAbsolute(envPath)
      ? envPath
      : path.join(/*turbopackIgnore: true*/ process.cwd(), envPath);
  }
  return path.join(
    /*turbopackIgnore: true*/ process.cwd(),
    "config",
    "actions.json"
  );
}

export async function loadActionsConfig(): Promise<{
  config: RpiActionsConfigFile;
  configPath: string;
  lastModified: string | null;
  error?: string;
}> {
  const configPath = getActionsConfigPath();
  try {
    const [raw, stat] = await Promise.all([
      fs.readFile(/*turbopackIgnore: true*/ configPath, "utf8"),
      fs.stat(/*turbopackIgnore: true*/ configPath),
    ]);
    const parsed = JSON.parse(raw) as RpiActionsConfigFile;
    if (!parsed || !Array.isArray(parsed.actions)) {
      return {
        config: { defaultTimeoutMs: 30000, actions: [] },
        configPath,
        lastModified: stat.mtime.toISOString(),
        error: "Invalid configuration format: 'actions' array is required.",
      };
    }
    return {
      config: parsed,
      configPath,
      lastModified: stat.mtime.toISOString(),
    };
  } catch (err) {
    console.error("[actions] Failed to read actions config:", err);
    return {
      config: { defaultTimeoutMs: 30000, actions: [] },
      configPath,
      lastModified: null,
      error: "Failed to load actions configuration. Check server logs.",
    };
  }
}

function normalizeActionId(action: RpiActionConfig, index: number): string {
  return (
    action.id ||
    action.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/(^-|-$)/g, "") ||
    `action-${index + 1}`
  );
}

function extractPrimaryScriptPath(command: string): string | null {
  const trimmed = command.trim();
  const firstToken = trimmed.split(/\s+/)[0];
  if (firstToken && firstToken.startsWith("/")) {
    return firstToken;
  }
  return null;
}

export async function getActionsSummary(): Promise<ActionsSummary> {
  const { config, configPath, lastModified, error } = await loadActionsConfig();
  const defaultTimeoutMs = config.defaultTimeoutMs ?? 30000;

  const actions: RpiActionItem[] = config.actions.map((item, index) => {
    const id = normalizeActionId(item, index);
    const lastExec = lastExecutionByAction.get(id) ?? null;
    const scriptMissingFromLastRun =
      lastExec?.exitCode === 127 ||
      Boolean(lastExec?.stderr?.includes("No such file or directory"));
    return {
      id,
      name: item.name,
      app: item.app || "Raspberry Pi",
      description: item.description,
      command: item.command,
      workingDir: item.workingDir,
      variant: item.variant || "default",
      confirmPrompt: item.confirmPrompt,
      timeoutMs: item.timeoutMs ?? defaultTimeoutMs,
      enabled: item.enabled !== false,
      tags: Array.isArray(item.tags) ? item.tags : [],
      scriptExists: !scriptMissingFromLastRun,
      lastExecution: lastExec,
    };
  });

  return {
    configPath: path.basename(configPath),
    configLastModified: lastModified,
    checkedAt: new Date().toISOString(),
    actions,
    history: [...executionHistory],
    ...(error ? { configError: error } : {}),
  };
}

export async function executeActionById(
  actionId: string
): Promise<RpiActionExecutionResult> {
  const { config } = await loadActionsConfig();
  const defaultTimeoutMs = config.defaultTimeoutMs ?? 30000;
  const actionIndex = config.actions.findIndex(
    (item, index) => normalizeActionId(item, index) === actionId
  );
  const rawAction =
    actionIndex >= 0 ? config.actions[actionIndex] : undefined;

  if (!rawAction) {
    throw new Error(`Action '${actionId}' was not found in config/actions.json`);
  }

  if (rawAction.enabled === false) {
    throw new Error(`Action '${rawAction.name}' is currently disabled`);
  }

  const action = {
    id: normalizeActionId(rawAction, actionIndex),
    name: rawAction.name,
    app: rawAction.app || "Raspberry Pi",
    command: rawAction.command,
    workingDir: rawAction.workingDir,
    timeoutMs: rawAction.timeoutMs ?? defaultTimeoutMs,
  };

  const start = performance.now();
  const executedAt = new Date().toISOString();

  // Run .sh scripts via /bin/bash so they work even if not marked executable (+x),
  // without calling Node fs.* on external paths outside the Next.js workspace.
  let effectiveCommand = action.command.trim();
  const scriptPath = extractPrimaryScriptPath(effectiveCommand);
  if (scriptPath && scriptPath.endsWith(".sh")) {
    effectiveCommand = `/bin/bash ${effectiveCommand}`;
  }

  if (action.workingDir) {
    const escapedDir = action.workingDir.replace(/"/g, '\\"');
    effectiveCommand = `cd "${escapedDir}" 2>/dev/null || true; ${effectiveCommand}`;
  }

  try {
    const { stdout, stderr } = await execAsync(effectiveCommand, {
      cwd: process.cwd(),
      timeout: action.timeoutMs,
      shell: "/bin/bash",
      maxBuffer: 2 * 1024 * 1024,
      env: buildActionEnv(rawAction?.env),
    });

    const durationMs = Math.round(performance.now() - start);
    const result: RpiActionExecutionResult = {
      actionId: action.id,
      actionName: action.name,
      app: action.app,
      command: action.command,
      status: "success",
      exitCode: 0,
      stdout: (stdout || "").trim().slice(0, 4000),
      stderr: (stderr || "").trim().slice(0, 4000),
      durationMs,
      executedAt,
    };
    recordExecution(result);
    return result;
  } catch (err) {
    const durationMs = Math.round(performance.now() - start);
    const execErr = err as {
      code?: number | string;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
      message?: string;
    };

    const exitCode =
      typeof execErr.code === "number" ? execErr.code : null;
    const isTimeout = Boolean(execErr.killed);
    const errorMessage = isTimeout
      ? `Command timed out after ${action.timeoutMs}ms`
      : execErr.message || "Command execution failed";

    const result: RpiActionExecutionResult = {
      actionId: action.id,
      actionName: action.name,
      app: action.app,
      command: action.command,
      status: "error",
      exitCode,
      stdout: (execErr.stdout || "").trim().slice(0, 4000),
      stderr: (execErr.stderr || "").trim().slice(0, 4000),
      durationMs,
      executedAt,
      error: errorMessage,
    };
    recordExecution(result);
    return result;
  }
}
