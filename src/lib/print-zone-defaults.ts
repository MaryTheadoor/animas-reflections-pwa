"use client";

/**
 * Shop-wide default print zones.
 *
 * Cindy: *"I thought i could set printable areas from this section so it saves a preset for all."*
 * Print zones were per product, per view — so setting the printable area once meant setting it again
 * for every product she built.
 *
 * Stored in its own document rather than inside `config/site`: it is one small map, it is read on
 * demand by the product editor, and it does not belong in the payload every storefront page loads.
 * `config/{docId}` is already admin-write/public-read in the rules, which is exactly the access this
 * needs.
 */
import { doc, getDoc, setDoc } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { stripUndefined } from "@/lib/firestore-utils";
import type { PrintZone } from "@/types";

export type PrintZoneDefaults = Partial<Record<"front" | "back" | "sleeve" | "sideL" | "sideR", PrintZone>>;

const REF = () => doc(db, "config", "print_zones");

/** The saved defaults, or an empty map when none have been saved yet. */
export async function loadPrintZoneDefaults(): Promise<PrintZoneDefaults> {
  try {
    const snap = await getDoc(REF());
    return (snap.data()?.zones ?? {}) as PrintZoneDefaults;
  } catch {
    // A read failure just means "no preset to offer" — the editor works without one.
    return {};
  }
}

/** Save a whole set of zones as the shop default. */
export async function savePrintZoneDefaults(zones: PrintZoneDefaults): Promise<void> {
  await setDoc(REF(), stripUndefined({ zones, updatedAt: new Date().toISOString() }), { merge: true });
}
