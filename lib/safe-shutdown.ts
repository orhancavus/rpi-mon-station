import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const HELPER_PATH = "/usr/local/sbin/rpi-safe-shutdown";
const DEFAULT_DELAY_SECONDS = 5;

export type SafeShutdownMode = "shutdown" | "reboot";
export type SafeShutdownAction = "shutdown" | "reboot" | "cancel";

export interface SafeShutdownPendingJob {
  active: boolean;
  running: boolean;
  mode: SafeShutdownMode | null;
  scheduledAt: string | null;
  delaySeconds: number;
}

export interface SafeShutdownPreflight {
  helperInstalled: boolean;
  sudoReady: boolean;
  activeSystemdTunnels: string[];
  dockerTunnelContainers: string[];
  activeAppServices: string[];
  otherDockerContainers: string[];
  rtcWakealarmArmed: boolean;
  rtcWakealarmEpoch: number | null;
  rtcWakealarmIso: string | null;
  pendingJob: SafeShutdownPendingJob;
  checkedAt: string;
}

export interface SafeShutdownScheduleResult {
  scheduled: boolean;
  mode: SafeShutdownMode;
  delaySeconds: number;
  unit: string;
  scheduledAt: string;
}

export interface SafeShutdownCancelResult {
  cancelled: boolean;
  alreadyRunning: boolean;
  message: string;
}

export class SafeShutdownValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeShutdownValidationError";
  }
}

export class SafeShutdownUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafeShutdownUnavailableError";
  }
}

function buildCleanEnv(): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: "C",
    LC_ALL: "C",
  };
  return env as NodeJS.ProcessEnv;
}

async function helperExists(): Promise<boolean> {
  try {
    await fs.access(HELPER_PATH, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

type AllowedFlag =
  | "--preflight"
  | "--schedule-shutdown"
  | "--schedule-reboot"
  | "--cancel-scheduled";

async function runSafeShutdownHelper(flag: AllowedFlag): Promise<string> {
  const exists = await helperExists();
  if (!exists) {
    throw new SafeShutdownUnavailableError(
      "Safe Shutdown helper is not installed at /usr/local/sbin/rpi-safe-shutdown."
    );
  }

  try {
    const { stdout } = await execFileAsync("sudo", ["-n", HELPER_PATH, flag], {
      env: buildCleanEnv(),
      timeout: 10_000,
      maxBuffer: 256 * 1024,
    });
    return stdout.trim();
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err
        ? String((err as { stderr?: unknown }).stderr ?? "")
        : "";
    if (
      stderr.toLowerCase().includes("password is required") ||
      stderr.toLowerCase().includes("not allowed to execute")
    ) {
      throw new SafeShutdownUnavailableError(
        "Passwordless sudo rule for /usr/local/sbin/rpi-safe-shutdown is not configured."
      );
    }
    throw err;
  }
}

function parseStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .slice(0, 100);
}

export async function getSafeShutdownPreflight(): Promise<SafeShutdownPreflight> {
  const checkedAt = new Date().toISOString();
  const exists = await helperExists();
  if (!exists) {
    return {
      helperInstalled: false,
      sudoReady: false,
      activeSystemdTunnels: [],
      dockerTunnelContainers: [],
      activeAppServices: [],
      otherDockerContainers: [],
      rtcWakealarmArmed: false,
      rtcWakealarmEpoch: null,
      rtcWakealarmIso: null,
      pendingJob: {
        active: false,
        running: false,
        mode: null,
        scheduledAt: null,
        delaySeconds: DEFAULT_DELAY_SECONDS,
      },
      checkedAt,
    };
  }

  try {
    const rawOut = await runSafeShutdownHelper("--preflight");
    const parsed = JSON.parse(rawOut) as Record<string, unknown>;
    const rawPending =
      parsed.pendingJob && typeof parsed.pendingJob === "object"
        ? (parsed.pendingJob as Record<string, unknown>)
        : {};

    const wakeEpoch =
      typeof parsed.rtcWakealarmEpoch === "number" &&
      Number.isFinite(parsed.rtcWakealarmEpoch) &&
      parsed.rtcWakealarmEpoch > 0
        ? Math.round(parsed.rtcWakealarmEpoch)
        : null;

    const pendingMode: SafeShutdownMode | null =
      rawPending.mode === "shutdown" || rawPending.mode === "reboot"
        ? rawPending.mode
        : null;

    return {
      helperInstalled: true,
      sudoReady: true,
      activeSystemdTunnels: parseStringArray(parsed.activeSystemdTunnels),
      dockerTunnelContainers: parseStringArray(parsed.dockerTunnelContainers),
      activeAppServices: parseStringArray(parsed.activeAppServices),
      otherDockerContainers: parseStringArray(parsed.otherDockerContainers),
      rtcWakealarmArmed: Boolean(parsed.rtcWakealarmArmed && wakeEpoch !== null),
      rtcWakealarmEpoch: wakeEpoch,
      rtcWakealarmIso:
        wakeEpoch !== null ? new Date(wakeEpoch * 1000).toISOString() : null,
      pendingJob: {
        active: Boolean(rawPending.active),
        running: Boolean(rawPending.running),
        mode: pendingMode,
        scheduledAt:
          typeof rawPending.scheduledAt === "string"
            ? rawPending.scheduledAt
            : null,
        delaySeconds:
          typeof rawPending.delaySeconds === "number" &&
          Number.isFinite(rawPending.delaySeconds) &&
          rawPending.delaySeconds > 0
            ? Math.round(rawPending.delaySeconds)
            : DEFAULT_DELAY_SECONDS,
      },
      checkedAt,
    };
  } catch (err) {
    if (err instanceof SafeShutdownUnavailableError) {
      return {
        helperInstalled: true,
        sudoReady: false,
        activeSystemdTunnels: [],
        dockerTunnelContainers: [],
        activeAppServices: [],
        otherDockerContainers: [],
        rtcWakealarmArmed: false,
        rtcWakealarmEpoch: null,
        rtcWakealarmIso: null,
        pendingJob: {
          active: false,
          running: false,
          mode: null,
          scheduledAt: null,
          delaySeconds: DEFAULT_DELAY_SECONDS,
        },
        checkedAt,
      };
    }
    throw err;
  }
}

export async function scheduleSafeShutdown(
  mode: SafeShutdownMode
): Promise<SafeShutdownScheduleResult> {
  const flag: AllowedFlag =
    mode === "reboot" ? "--schedule-reboot" : "--schedule-shutdown";
  const rawOut = await runSafeShutdownHelper(flag);
  const parsed = JSON.parse(rawOut) as Record<string, unknown>;
  return {
    scheduled: Boolean(parsed.scheduled),
    mode: parsed.mode === "reboot" ? "reboot" : "shutdown",
    delaySeconds:
      typeof parsed.delaySeconds === "number" &&
      Number.isFinite(parsed.delaySeconds)
        ? Math.round(parsed.delaySeconds)
        : DEFAULT_DELAY_SECONDS,
    unit:
      typeof parsed.unit === "string"
        ? parsed.unit
        : "rpi-safe-shutdown-job.timer",
    scheduledAt:
      typeof parsed.scheduledAt === "string"
        ? parsed.scheduledAt
        : new Date().toISOString(),
  };
}

export async function cancelScheduledSafeShutdown(): Promise<SafeShutdownCancelResult> {
  const rawOut = await runSafeShutdownHelper("--cancel-scheduled");
  const parsed = JSON.parse(rawOut) as Record<string, unknown>;
  return {
    cancelled: Boolean(parsed.cancelled),
    alreadyRunning: Boolean(parsed.alreadyRunning),
    message:
      typeof parsed.message === "string"
        ? parsed.message
        : "Shutdown cancellation processed.",
  };
}

export function parseSafeShutdownAction(raw: unknown): SafeShutdownAction {
  if (!raw || typeof raw !== "object") {
    throw new SafeShutdownValidationError(
      "Request body must be a JSON object with an 'action' field."
    );
  }
  const action = (raw as Record<string, unknown>).action;
  if (action === "shutdown" || action === "reboot" || action === "cancel") {
    return action;
  }
  throw new SafeShutdownValidationError(
    "Invalid action. Expected 'shutdown', 'reboot', or 'cancel'."
  );
}
