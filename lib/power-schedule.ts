import fs from "fs/promises";
import { constants as fsConstants } from "fs";
import { execFile } from "child_process";
import { promisify } from "util";

const execFileAsync = promisify(execFile);

const CONF_FILE = "/etc/rpi-power-schedule.conf";
const HELPER_PATH = "/usr/local/sbin/rpi-power-schedule-ctl";
const RTC_DIR = "/sys/class/rtc/rtc0";
const WAKEALARM_FILE = "/sys/class/rtc/rtc0/wakealarm";
const TIMER_UNIT = "rpi-power-schedule.timer";

const TIME_REGEX = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;
const TIMEZONE_REGEX = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+){0,2}$/;

export const VALID_POWER_SCHEDULE_DAYS = [
  "Mon",
  "Tue",
  "Wed",
  "Thu",
  "Fri",
  "Sat",
  "Sun",
] as const;

export type PowerScheduleDay = (typeof VALID_POWER_SCHEDULE_DAYS)[number];

export interface PowerScheduleConfig {
  enabled: boolean;
  shutdownTime: string;
  wakeTime: string;
  timezone: string;
  days: "daily" | PowerScheduleDay[];
  updatedAt: string | null;
}

export interface PowerScheduleTimerStatus {
  unitInstalled: boolean;
  enabled: boolean;
  active: boolean;
  nextShutdownIso: string | null;
  lastTriggeredIso: string | null;
}

export interface PowerScheduleHardwareInfo {
  rtcAvailable: boolean;
  wakealarmSupported: boolean;
  activeWakealarmEpoch: number | null;
  activeWakealarmIso: string | null;
  systemTimezone: string;
  systemTimeIso: string;
  helperInstalled: boolean;
}

export interface PowerScheduleLogEntry {
  timestamp: string;
  message: string;
}

export interface PowerScheduleState {
  config: PowerScheduleConfig;
  timer: PowerScheduleTimerStatus;
  hardware: PowerScheduleHardwareInfo;
  nextEstimatedWakeIso: string | null;
  recentLogs: PowerScheduleLogEntry[];
  checkedAt: string;
}

export interface UpdatePowerScheduleInput {
  enabled: boolean;
  shutdownTime: string;
  wakeTime: string;
  timezone: string;
  days: "daily" | PowerScheduleDay[];
}

export class PowerScheduleValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PowerScheduleValidationError";
  }
}

export class PowerScheduleUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PowerScheduleUnavailableError";
  }
}

function buildCleanEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const env: Record<string, string> = {
    PATH: "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
    LANG: "C",
    LC_ALL: "C",
    ...(extra ?? {}),
  };
  return env as NodeJS.ProcessEnv;
}

async function pathExists(filePath: string, mode = fsConstants.F_OK): Promise<boolean> {
  try {
    await fs.access(filePath, mode);
    return true;
  } catch {
    return false;
  }
}

function parseDaysField(raw: string): "daily" | PowerScheduleDay[] {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "daily") {
    return "daily";
  }
  const parts = trimmed.split(",").map((p) => p.trim());
  const validSet = new Set<string>(VALID_POWER_SCHEDULE_DAYS);
  const filtered: PowerScheduleDay[] = [];
  for (const part of parts) {
    if (validSet.has(part) && !filtered.includes(part as PowerScheduleDay)) {
      filtered.push(part as PowerScheduleDay);
    }
  }
  if (filtered.length === 0 || filtered.length === VALID_POWER_SCHEDULE_DAYS.length) {
    return "daily";
  }
  return filtered;
}

async function readScheduleConfig(): Promise<PowerScheduleConfig> {
  const defaults: PowerScheduleConfig = {
    enabled: false,
    shutdownTime: "23:30",
    wakeTime: "07:00",
    timezone: "Europe/Istanbul",
    days: "daily",
    updatedAt: null,
  };

  try {
    const content = await fs.readFile(CONF_FILE, "utf8");
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const key = line.slice(0, idx).trim();
      const val = line.slice(idx + 1).trim();
      switch (key) {
        case "ENABLED":
          defaults.enabled = val === "true";
          break;
        case "SHUTDOWN_TIME":
          if (TIME_REGEX.test(val)) defaults.shutdownTime = val;
          break;
        case "WAKE_TIME":
          if (TIME_REGEX.test(val)) defaults.wakeTime = val;
          break;
        case "TIMEZONE":
          if (TIMEZONE_REGEX.test(val) && !val.includes("..")) {
            defaults.timezone = val;
          }
          break;
        case "DAYS":
          defaults.days = parseDaysField(val);
          break;
        case "UPDATED_AT":
          defaults.updatedAt = val || null;
          break;
      }
    }
  } catch {
    // Config not created yet; return defaults
  }

  return defaults;
}

function parseSystemdUtcTimestamp(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "n/a" || trimmed === "0") {
    return null;
  }
  const parsed = new Date(trimmed);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }
  return parsed.toISOString();
}

async function readTimerStatus(): Promise<PowerScheduleTimerStatus> {
  const fallback: PowerScheduleTimerStatus = {
    unitInstalled: false,
    enabled: false,
    active: false,
    nextShutdownIso: null,
    lastTriggeredIso: null,
  };

  try {
    const { stdout } = await execFileAsync(
      "systemctl",
      [
        "show",
        TIMER_UNIT,
        "--timestamp=utc",
        "-p",
        "LoadState",
        "-p",
        "UnitFileState",
        "-p",
        "ActiveState",
        "-p",
        "NextElapseUSecRealtime",
        "-p",
        "LastTriggerUSec",
      ],
      { env: buildCleanEnv(), timeout: 4000 }
    );

    const map = new Map<string, string>();
    for (const line of stdout.split(/\r?\n/)) {
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
    }

    const loadState = map.get("LoadState") ?? "";
    const unitFileState = map.get("UnitFileState") ?? "";
    const activeState = map.get("ActiveState") ?? "";

    return {
      unitInstalled: loadState === "loaded",
      enabled: unitFileState === "enabled",
      active: activeState === "active",
      nextShutdownIso: parseSystemdUtcTimestamp(
        map.get("NextElapseUSecRealtime") ?? ""
      ),
      lastTriggeredIso: parseSystemdUtcTimestamp(
        map.get("LastTriggerUSec") ?? ""
      ),
    };
  } catch {
    return fallback;
  }
}

async function readSystemTimezone(): Promise<string> {
  try {
    const tz = (await fs.readFile("/etc/timezone", "utf8")).trim();
    if (tz && TIMEZONE_REGEX.test(tz)) {
      return tz;
    }
  } catch {
    // Fallback to Intl
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

async function readHardwareInfo(): Promise<PowerScheduleHardwareInfo> {
  const [rtcAvailable, wakealarmSupported, helperInstalled, systemTimezone] =
    await Promise.all([
      pathExists(RTC_DIR),
      pathExists(WAKEALARM_FILE),
      pathExists(HELPER_PATH, fsConstants.X_OK),
      readSystemTimezone(),
    ]);

  let activeWakealarmEpoch: number | null = null;
  let activeWakealarmIso: string | null = null;

  if (wakealarmSupported) {
    try {
      const raw = (await fs.readFile(WAKEALARM_FILE, "utf8")).trim();
      if (raw && /^\d+$/.test(raw)) {
        const epoch = Number.parseInt(raw, 10);
        if (Number.isFinite(epoch) && epoch > 0) {
          activeWakealarmEpoch = epoch;
          activeWakealarmIso = new Date(epoch * 1000).toISOString();
        }
      }
    } catch {
      // Ignore unreadable wakealarm
    }
  }

  return {
    rtcAvailable,
    wakealarmSupported,
    activeWakealarmEpoch,
    activeWakealarmIso,
    systemTimezone,
    systemTimeIso: new Date().toISOString(),
    helperInstalled,
  };
}

async function computeEstimatedWakeAfterShutdown(
  nextShutdownIso: string | null,
  wakeTime: string,
  timezone: string
): Promise<string | null> {
  if (!nextShutdownIso || !TIME_REGEX.test(wakeTime)) {
    return null;
  }

  const shutdownDate = new Date(nextShutdownIso);
  if (Number.isNaN(shutdownDate.getTime())) {
    return null;
  }

  try {
    // Determine the calendar date of the shutdown in the target timezone
    const { stdout: shutdownLocalDate } = await execFileAsync(
      "date",
      ["-d", `@${Math.floor(shutdownDate.getTime() / 1000)}`, "+%Y-%m-%d"],
      { env: buildCleanEnv({ TZ: timezone }), timeout: 3000 }
    );
    const dateStr = shutdownLocalDate.trim();

    const { stdout: sameDayEpochRaw } = await execFileAsync(
      "date",
      ["-d", `${dateStr} ${wakeTime}`, "+%s"],
      { env: buildCleanEnv({ TZ: timezone }), timeout: 3000 }
    );
    let wakeEpoch = Number.parseInt(sameDayEpochRaw.trim(), 10);
    const shutdownEpoch = Math.floor(shutdownDate.getTime() / 1000);

    if (!Number.isFinite(wakeEpoch)) {
      return null;
    }

    if (wakeEpoch <= shutdownEpoch + 90) {
      const { stdout: nextDayEpochRaw } = await execFileAsync(
        "date",
        ["-d", `${dateStr} + 1 day ${wakeTime}`, "+%s"],
        { env: buildCleanEnv({ TZ: timezone }), timeout: 3000 }
      );
      wakeEpoch = Number.parseInt(nextDayEpochRaw.trim(), 10);
    }

    if (!Number.isFinite(wakeEpoch)) {
      return null;
    }
    return new Date(wakeEpoch * 1000).toISOString();
  } catch {
    return null;
  }
}

async function readRecentLogs(): Promise<PowerScheduleLogEntry[]> {
  try {
    const { stdout } = await execFileAsync(
      "journalctl",
      [
        "-t",
        "rpi-power-schedule",
        "-n",
        "10",
        "--no-pager",
        "--output=short-iso",
      ],
      { env: buildCleanEnv(), timeout: 4000 }
    );

    const entries: PowerScheduleLogEntry[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("-- ")) continue;
      // Format: 2026-12-03T01:52:51+0300 raspberrypi rpi-power-schedule[1234]: message
      const match = /^(\S+)\s+\S+\s+rpi-power-schedule(?:\[\d+\])?:\s*(.*)$/.exec(
        trimmed
      );
      if (match) {
        entries.push({
          timestamp: match[1],
          message: match[2],
        });
      }
    }
    return entries.reverse();
  } catch {
    return [];
  }
}

export async function getPowerScheduleState(): Promise<PowerScheduleState> {
  const [config, timer, hardware, recentLogs] = await Promise.all([
    readScheduleConfig(),
    readTimerStatus(),
    readHardwareInfo(),
    readRecentLogs(),
  ]);

  const nextEstimatedWakeIso =
    timer.active && timer.nextShutdownIso
      ? await computeEstimatedWakeAfterShutdown(
          timer.nextShutdownIso,
          config.wakeTime,
          config.timezone
        )
      : null;

  return {
    config,
    timer,
    hardware,
    nextEstimatedWakeIso,
    recentLogs,
    checkedAt: new Date().toISOString(),
  };
}

export async function validateScheduleInput(
  raw: unknown
): Promise<UpdatePowerScheduleInput> {
  if (!raw || typeof raw !== "object") {
    throw new PowerScheduleValidationError("Invalid schedule payload.");
  }

  const obj = raw as Record<string, unknown>;
  const enabled = obj.enabled === true;
  const shutdownTime =
    typeof obj.shutdownTime === "string" ? obj.shutdownTime.trim() : "";
  const wakeTime =
    typeof obj.wakeTime === "string" ? obj.wakeTime.trim() : "";
  const timezone =
    typeof obj.timezone === "string" ? obj.timezone.trim() : "Europe/Istanbul";

  if (!TIME_REGEX.test(shutdownTime)) {
    throw new PowerScheduleValidationError(
      "Shutdown time must be in 24-hour HH:MM format (00:00–23:59)."
    );
  }
  if (!TIME_REGEX.test(wakeTime)) {
    throw new PowerScheduleValidationError(
      "Wake time must be in 24-hour HH:MM format (00:00–23:59)."
    );
  }
  if (shutdownTime === wakeTime) {
    throw new PowerScheduleValidationError(
      "Shutdown time and wake time must be different."
    );
  }
  if (!TIMEZONE_REGEX.test(timezone) || timezone.includes("..")) {
    throw new PowerScheduleValidationError("Invalid IANA timezone format.");
  }
  const tzExists = await pathExists(`/usr/share/zoneinfo/${timezone}`);
  if (!tzExists) {
    throw new PowerScheduleValidationError(
      `Timezone '${timezone}' is not installed on this system.`
    );
  }

  let days: "daily" | PowerScheduleDay[] = "daily";
  if (obj.days === "daily" || obj.days === undefined) {
    days = "daily";
  } else if (Array.isArray(obj.days)) {
    const validSet = new Set<string>(VALID_POWER_SCHEDULE_DAYS);
    const chosen: PowerScheduleDay[] = [];
    for (const item of obj.days) {
      if (typeof item !== "string" || !validSet.has(item)) {
        throw new PowerScheduleValidationError(
          "Days must be 'daily' or an array of Mon..Sun abbreviations."
        );
      }
      if (!chosen.includes(item as PowerScheduleDay)) {
        chosen.push(item as PowerScheduleDay);
      }
    }
    if (chosen.length === 0) {
      throw new PowerScheduleValidationError(
        "Select at least one day of the week."
      );
    }
    days =
      chosen.length === VALID_POWER_SCHEDULE_DAYS.length ? "daily" : chosen;
  } else {
    throw new PowerScheduleValidationError("Invalid days selection.");
  }

  return {
    enabled,
    shutdownTime,
    wakeTime,
    timezone,
    days,
  };
}

async function runPrivilegedHelper(args: string[]): Promise<string> {
  const helperExists = await pathExists(HELPER_PATH, fsConstants.X_OK);
  if (!helperExists) {
    throw new PowerScheduleUnavailableError(
      "Power schedule system helper is not installed on this host."
    );
  }

  const { stdout } = await execFileAsync(
    "sudo",
    ["-n", HELPER_PATH, ...args],
    {
      env: buildCleanEnv(),
      timeout: 15000,
    }
  );
  return stdout.trim();
}

export async function updatePowerSchedule(
  rawInput: unknown
): Promise<PowerScheduleState> {
  const input = await validateScheduleInput(rawInput);
  const daysArg =
    input.days === "daily" ? "daily" : input.days.join(",");

  await runPrivilegedHelper([
    "apply",
    input.enabled ? "true" : "false",
    input.shutdownTime,
    input.wakeTime,
    input.timezone,
    daysArg,
  ]);

  return getPowerScheduleState();
}

export async function clearRtcWakealarm(): Promise<PowerScheduleState> {
  await runPrivilegedHelper(["clear-alarm"]);
  return getPowerScheduleState();
}

export async function triggerSleepNow(): Promise<{
  wakeEpoch: number;
  wakeIso: string;
}> {
  const out = await runPrivilegedHelper(["sleep-now"]);
  const epoch = Number.parseInt(out, 10);
  if (!Number.isFinite(epoch) || epoch <= 0) {
    throw new Error("Unexpected response from sleep-now helper.");
  }
  return {
    wakeEpoch: epoch,
    wakeIso: new Date(epoch * 1000).toISOString(),
  };
}
