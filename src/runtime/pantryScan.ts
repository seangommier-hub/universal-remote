import { loadFamilyCommandCenterConfigSafely } from "../discovery/familyCommandCenterConfig";
import { fccFetch } from "../core/network/fccRequest";
import { logger } from "../core/logging/logger";

// Client for the Family Command Center's /api/integrations/hearth/pantry-scan route (adr/0375):
// scan a barcode on this phone, file it straight into Rat Pantry, no walk to the kiosk required.
// Same "load the saved config, never throw for not-configured" shape as fccCameraSync.ts's own
// Family Command Center caller.

const LOG_SCOPE = "pantryScan";
const REQUEST_TIMEOUT_MS = 10_000;

export type PantryLookupResult =
  | { status: "unknown" }
  | { status: "known"; product: { id: string; name: string; defaultUnit: string }; balance: number }
  | { status: "unreachable" };

export type PantryWriteResult =
  | { status: "created" | "adjusted"; product: { id: string; name: string; defaultUnit: string }; balance?: number }
  | { status: "unreachable" | "error"; message?: string };

async function callPantryScan(body: Record<string, unknown>): Promise<Response | null> {
  const config = await loadFamilyCommandCenterConfigSafely();
  if (!config) return null;
  try {
    return await fccFetch(config, "/api/integrations/hearth/pantry-scan", { method: "POST", body: JSON.stringify(body) }, REQUEST_TIMEOUT_MS);
  } catch (err) {
    logger.debug(LOG_SCOPE, "Could not reach Family Command Center for pantry scan", { message: err instanceof Error ? err.message : String(err) });
    return null;
  }
}

export async function lookupPantryBarcode(barcode: string): Promise<PantryLookupResult> {
  const response = await callPantryScan({ action: "lookup", barcode });
  if (!response) return { status: "unreachable" };
  if (!response.ok) return { status: "unreachable" };
  return (await response.json()) as PantryLookupResult;
}

export async function createPantryProductFromScan(input: {
  barcode: string;
  name: string;
  category?: string | null;
  defaultUnit?: string;
  initialQuantity?: number | null;
}): Promise<PantryWriteResult> {
  const response = await callPantryScan({ action: "create", ...input });
  if (!response) return { status: "unreachable" };
  const json = await response.json().catch(() => ({}));
  if (!response.ok) return { status: "error", message: typeof json.error === "string" ? json.error : undefined };
  return json as PantryWriteResult;
}

export async function adjustPantryQuantityFromScan(barcode: string, quantity: number): Promise<PantryWriteResult> {
  const response = await callPantryScan({ action: "adjust", barcode, quantity });
  if (!response) return { status: "unreachable" };
  const json = await response.json().catch(() => ({}));
  if (!response.ok) return { status: "error", message: typeof json.error === "string" ? json.error : undefined };
  return json as PantryWriteResult;
}
