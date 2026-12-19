export type PortletId =
  | "soc-temp"
  | "cooler-fan"
  | "cpu-usage"
  | "memory-usage"
  | "cpu-cores"
  | "system-info"
  | "onboard-leds"
  | "storage-disks"
  | "swap-cache"
  | "network-traffic"
  | "wifi-radio"
  | "ip-addresses"
  | "top-processes"
  | "active-tunnels"
  | "docker-containers"
  | "systemd-services";

export const DEFAULT_PORTLET_ORDER: readonly PortletId[] = [
  "soc-temp",
  "cooler-fan",
  "cpu-usage",
  "memory-usage",
  "cpu-cores",
  "system-info",
  "onboard-leds",
  "storage-disks",
  "swap-cache",
  "network-traffic",
  "wifi-radio",
  "ip-addresses",
  "top-processes",
  "active-tunnels",
  "docker-containers",
  "systemd-services",
] as const;

const PORTLET_ID_SET = new Set<string>(DEFAULT_PORTLET_ORDER);

export type PortletSpanCategory = "kpi" | "wide" | "standard";

export const PORTLET_SPAN_CATEGORY: Record<PortletId, PortletSpanCategory> = {
  "soc-temp": "kpi",
  "cooler-fan": "kpi",
  "cpu-usage": "kpi",
  "memory-usage": "kpi",
  "cpu-cores": "wide",
  "system-info": "standard",
  "onboard-leds": "standard",
  "storage-disks": "wide",
  "swap-cache": "standard",
  "network-traffic": "standard",
  "wifi-radio": "standard",
  "ip-addresses": "standard",
  "top-processes": "standard",
  "active-tunnels": "standard",
  "docker-containers": "standard",
  "systemd-services": "standard",
};

export interface PortletLayoutPreference {
  version: 1;
  order: PortletId[];
  pinned: PortletId[];
  shrunk: PortletId[];
  updatedAt: string | null;
}

export function createDefaultPortletLayout(): PortletLayoutPreference {
  return {
    version: 1,
    order: [...DEFAULT_PORTLET_ORDER],
    pinned: [],
    shrunk: [],
    updatedAt: null,
  };
}

export function isValidPortletId(value: unknown): value is PortletId {
  return typeof value === "string" && PORTLET_ID_SET.has(value);
}

function dedupeValidIds(list: unknown): PortletId[] {
  if (!Array.isArray(list)) return [];
  const seen = new Set<PortletId>();
  const result: PortletId[] = [];
  for (const item of list) {
    if (isValidPortletId(item) && !seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

export function normalizePortletOrder(order: unknown): PortletId[] {
  const valid = dedupeValidIds(order);
  const seen = new Set<PortletId>(valid);
  for (const id of DEFAULT_PORTLET_ORDER) {
    if (!seen.has(id)) {
      valid.push(id);
    }
  }
  return valid;
}

export function normalizePortletLayout(
  input: unknown,
  fallbackUpdatedAt: string | null = null
): PortletLayoutPreference {
  if (!input || typeof input !== "object") {
    return createDefaultPortletLayout();
  }

  const record = input as Record<string, unknown>;
  const order = normalizePortletOrder(record.order);
  const pinnedSet = new Set<PortletId>(dedupeValidIds(record.pinned));
  const shrunkSet = new Set<PortletId>(dedupeValidIds(record.shrunk));

  // Keep pinned and shrunk aligned to canonical order for predictable display
  const pinned = order.filter((id) => pinnedSet.has(id));
  const shrunk = order.filter((id) => shrunkSet.has(id));

  const updatedAt =
    typeof record.updatedAt === "string" && record.updatedAt.trim().length > 0
      ? record.updatedAt.trim()
      : fallbackUpdatedAt;

  return {
    version: 1,
    order,
    pinned,
    shrunk,
    updatedAt,
  };
}

export type LayoutValidationResult =
  | { ok: true; data: PortletLayoutPreference }
  | { ok: false; error: string };

function validateIdArrayField(
  value: unknown,
  fieldName: string
): { ok: true; ids: PortletId[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) {
    return { ok: false, error: `Field '${fieldName}' must be an array.` };
  }
  if (value.length > DEFAULT_PORTLET_ORDER.length * 2) {
    return { ok: false, error: `Field '${fieldName}' exceeds maximum length.` };
  }
  const seen = new Set<PortletId>();
  const ids: PortletId[] = [];
  for (const entry of value) {
    if (!isValidPortletId(entry)) {
      return {
        ok: false,
        error: `Field '${fieldName}' contains an invalid portlet ID.`,
      };
    }
    if (!seen.has(entry)) {
      seen.add(entry);
      ids.push(entry);
    }
  }
  return { ok: true, ids };
}

export function validatePortletLayoutInput(
  input: unknown
): LayoutValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Request body must be a JSON object." };
  }

  const record = input as Record<string, unknown>;

  const orderCheck =
    record.order === undefined
      ? { ok: true as const, ids: [...DEFAULT_PORTLET_ORDER] }
      : validateIdArrayField(record.order, "order");
  if (!orderCheck.ok) return { ok: false, error: orderCheck.error };

  const pinnedCheck =
    record.pinned === undefined
      ? { ok: true as const, ids: [] as PortletId[] }
      : validateIdArrayField(record.pinned, "pinned");
  if (!pinnedCheck.ok) return { ok: false, error: pinnedCheck.error };

  const shrunkCheck =
    record.shrunk === undefined
      ? { ok: true as const, ids: [] as PortletId[] }
      : validateIdArrayField(record.shrunk, "shrunk");
  if (!shrunkCheck.ok) return { ok: false, error: shrunkCheck.error };

  const order = normalizePortletOrder(orderCheck.ids);
  const pinnedSet = new Set<PortletId>(pinnedCheck.ids);
  const shrunkSet = new Set<PortletId>(shrunkCheck.ids);

  return {
    ok: true,
    data: {
      version: 1,
      order,
      pinned: order.filter((id) => pinnedSet.has(id)),
      shrunk: order.filter((id) => shrunkSet.has(id)),
      updatedAt: new Date().toISOString(),
    },
  };
}

export function isDefaultPortletLayout(
  layout: PortletLayoutPreference
): boolean {
  if (layout.pinned.length > 0 || layout.shrunk.length > 0) {
    return false;
  }
  if (layout.order.length !== DEFAULT_PORTLET_ORDER.length) {
    return false;
  }
  for (let i = 0; i < DEFAULT_PORTLET_ORDER.length; i += 1) {
    if (layout.order[i] !== DEFAULT_PORTLET_ORDER[i]) {
      return false;
    }
  }
  return true;
}

export function arePortletLayoutsEqual(
  a: PortletLayoutPreference,
  b: PortletLayoutPreference
): boolean {
  if (
    a.order.length !== b.order.length ||
    a.pinned.length !== b.pinned.length ||
    a.shrunk.length !== b.shrunk.length
  ) {
    return false;
  }
  for (let i = 0; i < a.order.length; i += 1) {
    if (a.order[i] !== b.order[i]) return false;
  }
  for (let i = 0; i < a.pinned.length; i += 1) {
    if (a.pinned[i] !== b.pinned[i]) return false;
  }
  for (let i = 0; i < a.shrunk.length; i += 1) {
    if (a.shrunk[i] !== b.shrunk[i]) return false;
  }
  return true;
}

export function movePortlet(
  order: readonly PortletId[],
  id: PortletId,
  direction: "up" | "down" | "top" | "bottom"
): PortletId[] {
  const idx = order.indexOf(id);
  if (idx === -1) return [...order];

  const next = [...order];
  if (direction === "up") {
    if (idx === 0) return next;
    [next[idx - 1], next[idx]] = [next[idx], next[idx - 1]];
    return next;
  }
  if (direction === "down") {
    if (idx === next.length - 1) return next;
    [next[idx], next[idx + 1]] = [next[idx + 1], next[idx]];
    return next;
  }
  if (direction === "top") {
    if (idx === 0) return next;
    next.splice(idx, 1);
    next.unshift(id);
    return next;
  }
  if (idx === next.length - 1) return next;
  next.splice(idx, 1);
  next.push(id);
  return next;
}

export function movePortletWithinSubset(
  order: readonly PortletId[],
  subsetIds: readonly PortletId[],
  id: PortletId,
  direction: "up" | "down"
): PortletId[] {
  const subsetIndex = subsetIds.indexOf(id);
  if (subsetIndex === -1) return [...order];

  const neighborSubsetIndex =
    direction === "up" ? subsetIndex - 1 : subsetIndex + 1;
  if (neighborSubsetIndex < 0 || neighborSubsetIndex >= subsetIds.length) {
    return [...order];
  }

  const neighborId = subsetIds[neighborSubsetIndex];
  const idxA = order.indexOf(id);
  const idxB = order.indexOf(neighborId);
  if (idxA === -1 || idxB === -1) return [...order];

  const next = [...order];
  [next[idxA], next[idxB]] = [next[idxB], next[idxA]];
  return next;
}

export function reorderPortlet(
  order: readonly PortletId[],
  fromId: PortletId,
  toId: PortletId
): PortletId[] {
  if (fromId === toId) return [...order];
  const fromIdx = order.indexOf(fromId);
  const toIdx = order.indexOf(toId);
  if (fromIdx === -1 || toIdx === -1) return [...order];

  const next = [...order];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

export function getPortletGridSpanClass(
  id: PortletId,
  options: {
    isShrunk?: boolean;
    uniformShrunk?: boolean;
    inPinnedSection?: boolean;
  } = {}
): string {
  const { isShrunk = false, uniformShrunk = false, inPinnedSection = false } =
    options;
  const category = PORTLET_SPAN_CATEGORY[id];

  if (uniformShrunk) {
    return "col-span-1 sm:col-span-3 lg:col-span-4";
  }

  if (isShrunk) {
    if (category === "kpi" && !inPinnedSection) {
      return "col-span-1 sm:col-span-3 lg:col-span-3";
    }
    return "col-span-1 sm:col-span-3 lg:col-span-4";
  }

  if (category === "wide") {
    return "col-span-1 sm:col-span-6 lg:col-span-8";
  }

  if (category === "kpi" && !inPinnedSection) {
    return "col-span-1 sm:col-span-3 lg:col-span-3";
  }

  return "col-span-1 sm:col-span-6 lg:col-span-4";
}
