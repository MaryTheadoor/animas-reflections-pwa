import fs from "node:fs";
const NL = "\n";
const P = "src/app/customizer/page.tsx";
let s = fs.readFileSync(P, "utf8");

if (s.includes("designName")) { console.log("already applied"); process.exit(0); }

const a = "  const [designUrl, setDesignUrl] = useState<string>();";
if (!s.includes(a)) { console.error("designUrl state not found"); process.exit(1); }
s = s.replace(a, a + NL + "  /** Human name of the chosen design, carried to the order note. */" + NL + "  const [designName, setDesignName] = useState<string>();");

const b = "  const handleSelectDesign = (asset: DesignAsset) => {" + NL + "    setDesignUrl(asset.image_url);";
if (!s.includes(b)) { console.error("handleSelectDesign not found"); process.exit(1); }
s = s.replace(b, b + NL + "    setDesignName(asset.description?.trim() || asset.name);");

const c = "    setDesignUrl(url);";
if (s.includes(c)) {
  s = s.replace(c, c + NL + "    setDesignName(decodeURIComponent(url).split(\"/\").pop()?.split(\"?\")[0]);");
}

s = s.split("    setDesignUrl(undefined);").join("    setDesignUrl(undefined);" + NL + "    setDesignName(undefined);");
s = s.split("                    setDesignUrl(undefined);").join("                    setDesignUrl(undefined);" + NL + "                    setDesignName(undefined);");

const oldGuess = [
  "      // What the shop should read on the order: the design's name when it came from the",
  "      // library, otherwise the uploaded file's own name.",
  "      design_name:",
  "        chosenDesignAsset?.description ||",
  "        chosenDesignAsset?.name ||",
  "        (designUrl ? decodeURIComponent(designUrl).split(\"/\").pop()?.split(\"?\")[0] : undefined),",
].join("\n");
if (!s.includes(oldGuess)) { console.error("guess block not found"); process.exit(1); }
s = s.replace(oldGuess, "      design_name: designName,");

fs.writeFileSync(P, s);
console.log("customizer: designName wired");
