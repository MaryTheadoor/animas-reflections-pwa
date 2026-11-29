import fs from "node:fs";
import path from "node:path";
const env = {};
for (const l of fs.readFileSync(path.join(process.cwd(), "functions", ".env"), "utf8").split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
  if (m) env[m[1]] = m[2].replace(/^["']|["']$/g, "").trim();
}
const H = { Authorization: "Bearer " + (env.SQUARE_ACCESS_TOKEN || env.SQUARE_TOKEN), "Square-Version": "2024-12-18" };
const id = process.argv[2] || "CcqwDlYLezruck9p9oltCNWcMeDZY";
const b = await (await fetch("https://connect.squareup.com/v2/payments/" + id, { headers: H })).json();
const p = b.payment || {};
console.log("PRODUCTION receipt:", p.receipt_url || "(none)");
console.log("amount:", (Number(p.amount_money?.amount || 0) / 100).toFixed(2), p.status);
console.log("card:", p.card_details?.card?.card_brand, "****" + p.card_details?.card?.last_4,
  "| entry:", p.card_details?.entry_method, "| auth:", p.card_details?.auth_result_code || "-");
if (p.receipt_number) console.log("receipt_number:", p.receipt_number);
if (p.receipt_url) {
  const r = await fetch(p.receipt_url, { headers: { "user-agent": "Mozilla/5.0" } });
  const html = await r.text();
  console.log("receipt page http:", r.status, "bytes:", html.length);
  const text = html.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, "\n").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
    .split("\n").map((s) => s.trim()).filter(Boolean);
  console.log("--- what the customer sees ---");
  console.log(text.slice(0, 70).join(" | ").slice(0, 1100));
}
