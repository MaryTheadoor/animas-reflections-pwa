import type { CartItem } from "@/types";

/**
 * Two cart lines are the same purchase when everything that affects the price or what
 * gets made is identical: product, variant, colour, artwork, text, view, chosen options,
 * and any typed modifier values.
 *
 * Adding an identical item then increments the existing line rather than appending a
 * duplicate. Two identical rows reads like a bug to a customer, and it makes the cart
 * harder to scan than a quantity.
 *
 * Lives here, away from the context, so it is testable without pulling Firebase in.
 */
export function sameConfiguredItem(a: CartItem, b: CartItem): boolean {
  if (a.product_id !== b.product_id) return false;
  if (a.variant_id !== b.variant_id) return false;
  if ((a.selected_color ?? "") !== (b.selected_color ?? "")) return false;
  if ((a.design_url ?? "") !== (b.design_url ?? "")) return false;
  if ((a.design_text ?? "") !== (b.design_text ?? "")) return false;
  if (a.selected_view !== b.selected_view) return false;

  // An add-on is identified by its managed id, falling back to type+label for legacy lines.
  const addonKey = (x: CartItem) =>
    (x.addons ?? [])
      .map((ad) => ad.addon_id ?? `${ad.type}:${ad.label}`)
      .sort()
      .join(",");
  if (addonKey(a) !== addonKey(b)) return false;

  // Only filled-in modifier values count: an untouched text box must not stop two
  // otherwise identical lines from merging.
  const inputKey = (x: CartItem) =>
    JSON.stringify(
      (x.modifierInputs ?? [])
        .filter((m) => (m.value ?? "").trim() !== "")
        .map((m) => [m.modifierId, m.value])
        .sort(([p], [q]) => String(p).localeCompare(String(q))),
    );
  return inputKey(a) === inputKey(b);
}
