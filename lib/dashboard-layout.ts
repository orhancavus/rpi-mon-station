import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import type { UserProfileRole } from "./auth";
import {
  createDefaultPortletLayout,
  normalizePortletLayout,
  type PortletLayoutPreference,
} from "./portlet-layout-shared";

interface DashboardLayoutFileSchema {
  version: 1;
  profiles: {
    normal: PortletLayoutPreference;
    admin: PortletLayoutPreference;
  };
}

const DEFAULT_LAYOUT_FILE_PATH = path.join(
  process.cwd(),
  "config",
  "dashboard-layout.json"
);
const MAX_LAYOUT_FILE_BYTES = 32 * 1024;

// Serialize file mutations per path to prevent concurrent read-modify-write races
const writeQueues = new Map<string, Promise<unknown>>();

function enqueueWrite<T>(filePath: string, task: () => Promise<T>): Promise<T> {
  const prev = writeQueues.get(filePath) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(task);
  const cleanup = next.finally(() => {
    if (writeQueues.get(filePath) === cleanup) {
      writeQueues.delete(filePath);
    }
  });
  writeQueues.set(filePath, cleanup);
  return next;
}

function createEmptyStore(): DashboardLayoutFileSchema {
  return {
    version: 1,
    profiles: {
      normal: createDefaultPortletLayout(),
      admin: createDefaultPortletLayout(),
    },
  };
}

async function readLayoutStore(
  filePath: string
): Promise<DashboardLayoutFileSchema> {
  try {
    const stat = await fs.stat(filePath);
    if (stat.size > MAX_LAYOUT_FILE_BYTES) {
      console.warn(
        `[dashboard-layout] Layout file exceeded ${MAX_LAYOUT_FILE_BYTES} bytes; falling back to defaults.`
      );
      return createEmptyStore();
    }

    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") {
      return createEmptyStore();
    }

    const profilesRecord =
      parsed.profiles && typeof parsed.profiles === "object"
        ? (parsed.profiles as Record<string, unknown>)
        : {};

    return {
      version: 1,
      profiles: {
        normal: normalizePortletLayout(profilesRecord.normal),
        admin: normalizePortletLayout(profilesRecord.admin),
      },
    };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      console.warn(
        "[dashboard-layout] Failed to read layout file; using defaults.",
        error instanceof Error ? error.message : String(error)
      );
    }
    return createEmptyStore();
  }
}

async function writeLayoutStoreAtomically(
  filePath: string,
  store: DashboardLayoutFileSchema
): Promise<void> {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });

  const suffix = crypto.randomBytes(6).toString("hex");
  const tempPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${suffix}.tmp`
  );
  const serialized = `${JSON.stringify(store, null, 2)}\n`;

  try {
    await fs.writeFile(tempPath, serialized, {
      encoding: "utf8",
      mode: 0o600,
    });
    await fs.rename(tempPath, filePath);
  } catch (error) {
    try {
      await fs.unlink(tempPath);
    } catch {
      // Ignore cleanup errors
    }
    throw error;
  }
}

export async function getDashboardLayout(
  role: UserProfileRole,
  filePath = DEFAULT_LAYOUT_FILE_PATH
): Promise<PortletLayoutPreference> {
  const store = await readLayoutStore(filePath);
  return normalizePortletLayout(store.profiles[role]);
}

export async function saveDashboardLayout(
  role: UserProfileRole,
  layout: PortletLayoutPreference,
  filePath = DEFAULT_LAYOUT_FILE_PATH
): Promise<PortletLayoutPreference> {
  return enqueueWrite(filePath, async () => {
    const store = await readLayoutStore(filePath);
    const normalized = normalizePortletLayout(
      {
        ...layout,
        updatedAt: new Date().toISOString(),
      },
      new Date().toISOString()
    );

    store.profiles[role] = normalized;
    await writeLayoutStoreAtomically(filePath, store);
    return normalized;
  });
}

export async function resetDashboardLayout(
  role: UserProfileRole,
  filePath = DEFAULT_LAYOUT_FILE_PATH
): Promise<PortletLayoutPreference> {
  return enqueueWrite(filePath, async () => {
    const store = await readLayoutStore(filePath);
    const resetValue = createDefaultPortletLayout();
    store.profiles[role] = resetValue;
    await writeLayoutStoreAtomically(filePath, store);
    return resetValue;
  });
}
