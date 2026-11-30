import fs from "node:fs";

// 1. CartItem gains the design's human name.
let t = fs.readFileSync("src/types/index.ts", "utf8");
if (!t.includes("design_name")) {
  const before = "  design_url?: string;";
  if (!t.includes(before)) { console.error("design_url field not found"); process.exit(1); }
  const after = [
    "  design_url?: string;",
    "  /** Human name of the chosen design, so the order note reads the design, not a URL. */",
    "  design_name?: string;",
  ].join("\n");
  t = t.replace(before, after);
  fs.writeFileSync("src/types/index.ts", t);
  console.log("types: design_name added");
}

// 2. Checkout note: name first, URL last (Square clips the note).
let c = fs.readFileSync("src/app/checkout/page.tsx", "utf8");
const oldStart = [
  '          item.design_url ? `Design: ${item.design_url}` : "",',
  '          item.design_text ? `Text: ${item.design_text}` : "",',
].join("\n");
if (!c.includes(oldStart)) { console.error("note start not found"); process.exit(1); }
const newStart = [
  "          // The design NAME leads. Square clips the line note and a storage URL at the",
  "          // front pushed the design, colour and placement off the end of it.",
  '          item.design_name ? `Design: ${item.design_name}` : "",',
  '          item.design_text ? `Text: ${item.design_text}` : "",',
].join("\n");
c = c.replace(oldStart, newStart);

// Put the file reference at the end of the note instead.
const anchor = '          `View: ${item.selected_view}`,';
if (!c.includes(anchor)) { console.error("view anchor not found"); process.exit(1); }
c = c.replace(anchor, anchor + "\n" + '          item.design_url ? `Design file: ${item.design_url}` : "",');

fs.writeFileSync("src/app/checkout/page.tsx", c);
console.log("checkout: design name leads, URL trails");
