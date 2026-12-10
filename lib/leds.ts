import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const LEDS_BASE = "/sys/class/leds";
const HELPER_PATH = "/usr/local/sbin/rpi-leds-ctl";
const CONF_FILE = "/etc/rpi-leds.conf";
const SERVICE_FILE = "/etc/systemd/system/rpi-leds.service";

export const VALID_ONBOARD_LED_IDS = ["ACT", "PWR"] as const;
export type OnboardLedId = (typeof VALID_ONBOARD_LED_IDS)[number];

export interface OnboardLedStatus {
  id: OnboardLedId;
  label: string;
  color: "green" | "red";
  available: boolean;
  enabled: boolean;
  brightness: number;
  maxBrightness: number;
  activeTrigger: string;
  persistedEnabled: boolean | null;
}

export interface OnboardLedsState {
  available: boolean;
  helperInstalled: boolean;
  serviceInstalled: boolean;
  persistedUpdatedAt: string | null;
  leds: {
    ACT: OnboardLedStatus;
    PWR: OnboardLedStatus;
  };
  checkedAt: string;
}

export class OnboardLedValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OnboardLedValidationError";
  }
}

export class OnboardLedUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OnboardLedUnavailableError";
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

async function pathExists(
  filePath: string,
  mode = fsConstants.F_OK
): Promise<boolean> {
  try {
    await fs.access(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function parseActiveTrigger(rawTrigger: string): string {
  const match = rawTrigger.match(/\[([^\]]+)\]/);
  if (match && match[1]) {
    return match[1].trim();
  }
  return "none";
}

function parseNonNegativeInt(raw: string, fallback: number): number {
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return parsed;
}

interface PersistedLedsConfig {
  ACT: boolean | null;
  PWR: boolean | null;
  updatedAt: string | null;
}

async function readPersistedLedsConfig(): Promise<PersistedLedsConfig> {
  const result: PersistedLedsConfig = {
    ACT: null,
    PWR: null,
    updatedAt: null,
  };

  try {
    const content = await fs.readFile(CONF_FILE, "utf8");
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const value = line.slice(idx + 1).trim();
      if (key === "ACT" && (value === "on" || value === "off")) {
        result.ACT = value === "on";
      } else if (key === "PWR" && (value === "on" || value === "off")) {
        result.PWR = value === "on";
      } else if (key === "UPDATED_AT" && value.length > 0) {
        result.updatedAt = value;
      }
    }
  } catch {
    // Config file has not been written yet or is unreadable
  }

  return result;
}

async function readSingleLedStatus(
  id: OnboardLedId,
  persistedEnabled: boolean | null
): Promise<OnboardLedStatus> {
  const label = id === "ACT" ? "Activity LED (ACT)" : "Power LED (PWR)";
  const color = id === "ACT" ? "green" : "red";
  const dir = `${LEDS_BASE}/${id}`;

  const exists = await pathExists(dir, fsConstants.F_OK);
  if (!exists) {
    return {
      id,
      label,
      color,
      available: false,
      enabled: false,
      brightness: 0,
      maxBrightness: 1,
      activeTrigger: "none",
      persistedEnabled,
    };
  }

  const [rawTrigger, rawBrightness, rawMaxBrightness] = await Promise.all([
    fs.readFile(`${dir}/trigger`, "utf8").catch(() => ""),
    fs.readFile(`${dir}/brightness`, "utf8").catch(() => "0"),
    fs.readFile(`${dir}/max_brightness`, "utf8").catch(() => "1"),
  ]);

  const activeTrigger = parseActiveTrigger(rawTrigger);
  const brightness = parseNonNegativeInt(rawBrightness, 0);
  const maxBrightness = Math.max(1, parseNonNegativeInt(rawMaxBrightness, 1));
  const enabled = activeTrigger !== "none" || brightness > 0;

  return {
    id,
    label,
    color,
    available: true,
    enabled,
    brightness,
    maxBrightness,
    activeTrigger,
    persistedEnabled,
  };
}

export async function getOnboardLedsState(): Promise<OnboardLedsState> {
  const [persisted, helperInstalled, serviceInstalled] = await Promise.all([
    readPersistedLedsConfig(),
    pathExists(HELPER_PATH, fsConstants.X_OK),
    pathExists(SERVICE_FILE, fsConstants.F_OK),
  ]);

  const [actStatus, pwrStatus] = await Promise.all([
    readSingleLedStatus("ACT", persisted.ACT),
    readSingleLedStatus("PWR", persisted.PWR),
  ]);

  return {
    available: actStatus.available || pwrStatus.available,
    helperInstalled,
    serviceInstalled,
    persistedUpdatedAt: persisted.updatedAt,
    leds: {
      ACT: actStatus,
      PWR: pwrStatus,
    },
    checkedAt: new Date().toISOString(),
  };
}

export function validateOnboardLedToggleInput(
  rawLed: unknown,
  rawEnabled: unknown
): { led: OnboardLedId; enabled: boolean } {
  if (rawLed !== "ACT" && rawLed !== "PWR") {
    throw new OnboardLedValidationError(
      "Invalid LED target. Expected 'ACT' or 'PWR'."
    );
  }
  if (typeof rawEnabled !== "boolean") {
    throw new OnboardLedValidationError(
      "Invalid LED state. Expected a boolean 'enabled' field."
    );
  }
  return { led: rawLed, enabled: rawEnabled };
}

export async function setOnboardLedState(
  rawLed: unknown,
  rawEnabled: unknown
): Promise<OnboardLedsState> {
  const { led, enabled } = validateOnboardLedToggleInput(rawLed, rawEnabled);

  const ledAvailable = await pathExists(`${LEDS_BASE}/${led}`, fsConstants.F_OK);
  if (!ledAvailable) {
    throw new OnboardLedUnavailableError(
      `Onboard ${led} LED hardware is not available on this host.`
    );
  }

  const helperExists = await pathExists(HELPER_PATH, fsConstants.X_OK);
  if (!helperExists) {
    throw new OnboardLedUnavailableError(
      "Onboard LED system helper is not installed on this host."
    );
  }

  try {
    await execFileAsync(
      "sudo",
      ["-n", HELPER_PATH, "set", led, enabled ? "on" : "off"],
      {
        env: buildCleanEnv(),
        timeout: 10000,
      }
    );
  } catch (error) {
    const err = error as { stderr?: string; message?: string };
    const stderr = typeof err?.stderr === "string" ? err.stderr : "";
    if (/password|sudoers|not allowed|permission denied/i.test(stderr)) {
      throw new OnboardLedUnavailableError(
        "Onboard LED helper lacks non-interactive sudoers permission on this host."
      );
    }
    throw error;
  }

  return getOnboardLedsState();
}
