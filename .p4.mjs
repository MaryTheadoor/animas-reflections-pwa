import fs from "node:fs";
const NL = "\r\n";
const P = "src/app/customizer/page.tsx";
let s = fs.readFileSync(P, "utf8");

// 1. State for the human name.
const a = "  const [designUrl, setDesignUrl] = useState<string>();";
if (!s.includes(a)) { console.error("designUrl state not found"); process.exit(1); }
if (!s.includes("designName")) {
  s = s.replace(a, a + NL + "  /** Human name of the chosen design, carried to the order note. */" + NL + "  const [designName, setDesignName] = useState<string>();");
}

// 2. Library pick sets the name.
const b = "  const handleSelectDesign = (asset: DesignAsset) => {" + NL + "    setDesignUrl(asset.image_url);";
if (!s.includes(b)) { console.error("handleSelectDesign not found"); process.exit(1); }
s = s.replace(b, b + NL + "    setDesignName(asset.description?.trim() || asset.name);");

// 3. An upload sets the name from the filename.
const c = "    setDesignUrl(url);";
if (s.includes(c)) {
  s = s.replace(c, c + NL + "    setDesignName(decodeURIComponent(url).split(\"/\").pop()?.split(\"?\")[0]);");
}

// 4. Clearing the design clears the name with it.
s = s.split("    setDesignUrl(undefined);").join("    setDesignUrl(undefined);" + NL + "    setDesignName(undefined);");
s = s.split("                    setDesignUrl(undefined);").join("                    setDesignUrl(undefined);" + NL + "                    setDesignName(undefined);");

// 5. Use it, replacing the guess I put in earlier.
const oldGuess = [
  "      // What the shop should read on the order: the design's name when it came from the",
  "      // library, otherwise the uploaded file's own name.",
  "      design_name:",
  "        chosenDesignAsset?.description ||",
  "        chosenDesignAsset?.name ||",
  "        (designUrl ? decodeURIComponent(designUrl).split(\"/\").pop()?.split(\"?\")[0] : undefined),",
].join(NL);
if (!s.includes(oldGuess)) { console.error("guess block not found"); process.exit(1); }
s = s.replace(oldGuess, "      design_name: designName,");

fs.writeFileSync(P, s);
console.log("customizer: designName wired");
