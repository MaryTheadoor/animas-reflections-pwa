import { describe, it, expect } from "@jest/globals";
import { sameConfiguredItem } from "@/lib/cart-lines";
import type { CartItem } from "@/types";

const line = (over: Partial<CartItem> = {}): CartItem =>
  ({
    id: "l1",
    product_id: "p1",
    variant_id: "v1",
    name: "Coffee Cup 15 oz",
    variant_name: "Regular",
    base_price: 20,
    productType: "other",
    quantity: 1,
    selected_view: "front",
    addons: [],
    ...over,
  }) as CartItem;

describe("sameConfiguredItem", () => {
  it("treats two identical configured lines as one purchase", () => {
    expect(sameConfiguredItem(line(), line({ id: "l2" }))).toBe(true);
  });

  it("separates the same product with different artwork", () => {
    expect(sameConfiguredItem(line(), line({ design_url: "https://x/y.png" }))).toBe(false);
  });

  it("separates the same product in a different colour", () => {
    expect(sameConfiguredItem(line(), line({ selected_color: "Red" }))).toBe(false);
  });

  it("separates different variants and different products", () => {
    expect(sameConfiguredItem(line(), line({ variant_id: "v2" }))).toBe(false);
    expect(sameConfiguredItem(line(), line({ product_id: "p2" }))).toBe(false);
  });

  it("separates different chosen add-ons, ignoring their order", () => {
    const a = line({ addons: [{ type: "print", label: "Back Print", price: 5, addon_id: "back" }] as never });
    const b = line({ addons: [{ type: "print", label: "Sleeve Print", price: 5, addon_id: "sleeve" }] as never });
    expect(sameConfiguredItem(a, b)).toBe(false);
    expect(sameConfiguredItem(a, line({ addons: [...(a.addons ?? [])] }))).toBe(true);
  });

  it("separates different typed values, and ignores empty ones", () => {
    const sam = line({ modifierInputs: [{ modifierId: "m", modifierName: "Name", value: "SAM" }] });
    const alex = line({ modifierInputs: [{ modifierId: "m", modifierName: "Name", value: "ALEX" }] });
    const blank = line({ modifierInputs: [{ modifierId: "m", modifierName: "Name", value: "  " }] });
    expect(sameConfiguredItem(sam, alex)).toBe(false);
    expect(sameConfiguredItem(blank, line())).toBe(true);
  });
});
