"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import {
  collection,
  getDocs,
  getDoc,
  getDocFromServer,
  getDocsFromServer,
  doc,
  setDoc,
  deleteDoc,
  deleteField,
} from "firebase/firestore";
import { ref, uploadBytes, uploadBytesResumable, getDownloadURL, deleteObject } from "firebase/storage";
import { httpsCallable } from "firebase/functions";
import Image from "next/image";
import VariantMatrixEditor from "./variant-matrix-editor";
import ReadinessPanel from "./readiness-panel";
import { loadPrintZoneDefaults, savePrintZoneDefaults } from "@/lib/print-zone-defaults";
import PrintZoneEditor from "./print-zone-editor";
import { db, storage, functions } from "@/lib/firebase";
import { stripUndefined } from "@/lib/firestore-utils";
import { productSaveIssueMessage, saveConfirmedByServer } from "@/lib/product-save";
import { useSiteConfig, useSiteConfigRefresh } from "@/hooks/useSiteConfig";
import { ADDON_PRICE, DEFAULT_COLOR_TINTS } from "@/lib/constants";
import type { ManagedProduct, ManagedCategory, ProductType, DesignAsset, ProductAddon } from "@/types";
import { PRODUCT_TYPE_LABELS } from "@/types";
import AdminTooltip from "@/components/ui/admin-tooltip";
import { importCatalogCsv, type ImportReport } from "@/lib/catalog-import";
import { findDuplicateGroups, mergeGroup, type DuplicateGroup } from "@/lib/duplicate-products";
import { buildModifiersForProduct, type SquareModifierList } from "@/lib/square-addons";
import { useProductPhotos } from "@/hooks/useProductPhotos";
import {
  applySetPatch,
  baseViews,
  blankPhotoSets,
  coveredViews,
  filterPhotos,
  missingViews,
  type BlankPhotoSet,
} from "@/lib/product-photos";
import { PRODUCT_PHOTO_VIEWS, PRODUCT_PHOTO_VIEW_LABELS, type ProductPhotoView } from "@/types";
import { designAssetLabel } from "@/lib/design-assets";
import { assessProduct } from "@/lib/product-readiness";
import { designMatchesCategory } from "@/lib/design-category";
import {
  describeBlankPlan,
  planBlankApply,
  planPriceApply,
  selectTargets,
  summarizeBlankPlans,
  summarizePricePlans,
  type BlankApplyPlan,
  type PriceApplyPlan,
} from "@/lib/bulk-apply";
import {
  DESIGN_PIN_LIMIT,
  autoFillDesignsForCategory,
  designsForCategory,
  refreshPinnedDesigns,
} from "@/lib/design-category";

const EMPTY_PRODUCT: ManagedProduct = {
  id: "",
  name: "",
  description: "",
  categoryId: "",
  productType: "other",
  colors: [],
  tags: [],
  images: [],
  variants: [],
  active: true,
  featured: false,
  createdAt: "",
  updatedAt: "",
  designAssets: [],
};

interface Props {
  categories: ManagedCategory[];
}

export default function ProductManager({ categories }: Props) {
  const [products, setProducts] = useState<ManagedProduct[]>([]);
  const [productSort, setProductSort] = useState<"name-asc" | "name-desc" | "newest" | "oldest">("name-asc");
  // Narrows the list to what is being worked on. "Needs work" uses the same
  // readiness rule as the Launch readiness panel, so the two agree.
  const [statusFilter, setStatusFilter] = useState<"all" | "live" | "unlisted" | "needs-work">("all");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [typeFilter, setTypeFilter] = useState<string>("all");

  /** The Products list, sorted for browsing — selection and bulk ops are unaffected. */
  const sortedProducts = useMemo(() => {
    const copy = [...products];
    const byName = (x: ManagedProduct, y: ManagedProduct) => (x.name ?? "").localeCompare(y.name ?? "");
    if (productSort === "name-asc") copy.sort(byName);
    else if (productSort === "name-desc") copy.sort((x, y) => byName(y, x));
    else if (productSort === "newest") copy.sort((x, y) => (y.createdAt ?? "").localeCompare(x.createdAt ?? ""));
    else copy.sort((x, y) => (x.createdAt ?? "").localeCompare(y.createdAt ?? ""));
    return copy;
  }, [products, productSort]);

  const filteredProducts = useMemo(
    () =>
      sortedProducts.filter((p) => {
        if (statusFilter === "live" && p.active === false) return false;
        if (statusFilter === "unlisted" && p.active !== false) return false;
        if (statusFilter === "needs-work") {
          if (p.active === false) return false;
          if (assessProduct(p).blockers.length === 0) return false;
        }
        if (categoryFilter !== "all" && p.categoryId !== categoryFilter) return false;
        if (typeFilter !== "all" && (p.productType ?? "") !== typeFilter) return false;
        return true;
      }),
    [sortedProducts, statusFilter, categoryFilter, typeFilter],
  );
  const filtersActive = statusFilter !== "all" || categoryFilter !== "all" || typeFilter !== "all";
  const [allDesigns, setAllDesigns] = useState<DesignAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [editing, setEditing] = useState<ManagedProduct | null>(null);
  const [form, setForm] = useState<ManagedProduct>(EMPTY_PRODUCT);
  const [saving, setSaving] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  // Set only after the SERVER confirms the write — the operator's proof that the
  // change exists outside this tab.
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [newTag, setNewTag] = useState("");
  const [newColor, setNewColor] = useState("");
  const [newHex, setNewHex] = useState("#1E4D4F");
  const [colorPickerImage, setColorPickerImage] = useState<string | null>(null);
  const [colorPickerCanvas, setColorPickerCanvas] = useState<HTMLCanvasElement | null>(null);
  const [newVariant, setNewVariant] = useState({ name: "", price: "", sku: "" });

  // Inline category creation
  const [localCategories, setLocalCategories] = useState<ManagedCategory[]>([]);
  const [newCategoryName, setNewCategoryName] = useState("");
  const [addingCategory, setAddingCategory] = useState(false);

  /* The category dropdowns merge the dashboard's list with inline-created ones.
     An inline creation lands in BOTH — the dashboard reloads it into
     `categories` — so dedupe by id: a duplicate would render the same option
     (and the same React key) twice. */
  const categoryOptions = useMemo(() => {
    const known = new Set(categories.map((c) => c.id));
    return [...categories, ...localCategories.filter((c) => !known.has(c.id))];
  }, [categories, localCategories]);

  /** Slugs must be unique — routing and SEO depend on them. Same rule as the
   *  one CategoryManager applies to its own create form. */
  const uniqueCategorySlug = (base: string): string => {
    const taken = new Set(categoryOptions.map((c) => c.slug));
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(`${base}-${i}`)) i++;
    return `${base}-${i}`;
  };

  // Square push state (optional POS linkage — Square is payment-only otherwise)
  const [pushingToSquare, setPushingToSquare] = useState<string | null>(null); // productId being pushed
  const [pushError, setPushError] = useState<string | null>(null);

  // Matrix editor toggle
  const [useMatrixEditor, setUseMatrixEditor] = useState(false);
  const descRef = useRef<HTMLDivElement>(null);
  // Tracks whether the contentEditable has focus so we don't clobber the user's
  // cursor position when form.description syncs (e.g. loading a different product).
  const descFocused = useRef(false);

  // Bulk selection
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Which view the visual print-zone editor is showing.
  const [zoneView, setZoneView] = useState<"front" | "back" | "sleeve" | "sideL" | "sideR">("front");
  // Shop-wide print-zone preset, so the same printable area is not set again for every product.
  const [zonePresetBusy, setZonePresetBusy] = useState<null | "save" | "apply">(null);
  const [zonePresetNote, setZonePresetNote] = useState<string | null>(null);

  const saveZonePreset = async () => {
    const zones = form.printZones ?? {};
    if (Object.keys(zones).length === 0) {
      setZonePresetNote("Set at least one zone first.");
      return;
    }
    setZonePresetBusy("save");
    setZonePresetNote(null);
    try {
      await savePrintZoneDefaults(zones);
      setZonePresetNote("Saved as the shop default.");
    } catch (err) {
      setZonePresetNote("Could not save: " + (err instanceof Error ? err.message : "unknown error"));
    } finally {
      setZonePresetBusy(null);
    }
  };

  const applyZonePreset = async () => {
    setZonePresetBusy("apply");
    setZonePresetNote(null);
    try {
      const zones = await loadPrintZoneDefaults();
      const count = Object.keys(zones).length;
      if (count === 0) {
        setZonePresetNote("No shop default saved yet.");
        return;
      }
      updateField("printZones", { ...(form.printZones ?? {}), ...zones });
      setZonePresetNote(`Filled ${count} view${count === 1 ? "" : "s"} from the shop default.`);
    } finally {
      setZonePresetBusy(null);
    }
  };

  // CSV catalog import — manual pipeline: the operator exports a data sheet from the
  // source platform, prepares it, and uploads the file here. See docs/CATALOG_IMPORT.md.
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvResult, setCsvResult] = useState<ImportReport | null>(null);
  const [createCategories, setCreateCategories] = useState(false);
  const [autoApplyMockups, setAutoApplyMockups] = useState(false);
  // Declared up here because the CSV import uses it: a sheet can name a blank from the
  // library instead of carrying image files, so the import needs the library in scope.
  const { photos: libraryPhotos } = useProductPhotos();
  const csvInputRef = useRef<HTMLInputElement | null>(null);

  // Square add-ons. The item export records WHICH modifier sets an item uses; the choices
  // and prices live only in the Square Catalog API, so this fetches them and attaches them.
  const [addonBusy, setAddonBusy] = useState(false);
  const [addonResult, setAddonResult] = useState<{
    environment: string;
    lists: number;
    updated: number;
    missing: string[];
    ambiguous: string[];
    selectOne: number;
  } | null>(null);

  const handleImportSquareAddons = async () => {
    const candidates = products.filter((p) => (p.squareModifierRefs ?? []).length > 0);
    if (candidates.length === 0) {
      alert(
        "No products carry Square modifier-set information yet. Import the Square CSV first — it records which sets each item uses — then run this to pull the choices.",
      );
      return;
    }
    if (
      !confirm(
        `Fetch add-on sets from Square and attach them to ${candidates.length} product${candidates.length === 1 ? "" : "s"}?\n\nExisting add-ons on those products are replaced.`,
      )
    ) {
      return;
    }
    setAddonBusy(true);
    setAddonResult(null);
    try {
      const callable = httpsCallable<Record<string, never>, { environment: string; lists: SquareModifierList[] }>(
        functions,
        "fetchSquareModifiers",
      );
      const { data } = await callable({});

      let updated = 0;
      let selectOne = 0;
      const missing = new Set<string>();
      const ambiguous = new Set<string>();
      for (const p of candidates) {
        const built = buildModifiersForProduct(p.squareModifierRefs ?? [], data.lists);
        for (const m of built.missingSets) missing.add(m);
        for (const a of built.ambiguousSets) ambiguous.add(a);
        if (built.hasSelectOne) selectOne++;
        if (built.modifiers.length === 0) continue;
        await setDoc(
          doc(db, "products", p.id),
          // Removing the ref list records that this product has been resolved, and also
          // clears the earlier name-only field so it does not linger. A re-import
          // re-populates it from the sheet, so nothing is lost.
          {
            modifiers: built.modifiers,
            squareModifierRefs: deleteField(),
            squareModifierSets: deleteField(),
          },
          { merge: true },
        );
        updated++;
      }
      setAddonResult({
        environment: data.environment,
        lists: data.lists.length,
        updated,
        missing: [...missing],
        ambiguous: [...ambiguous],
        selectOne,
      });
      await loadProducts();
    } catch (err) {
      alert("Square add-on import failed: " + (err instanceof Error ? err.message : "Unknown error"));
    } finally {
      setAddonBusy(false);
    }
  };

  // Duplicate products — semantic comparison (same name + same variants). Merging keeps the
  // richest copy, unions what the others held, and deletes the redundancy. Merges can be run
  // per group, for a hand-picked batch, or for everything found.
  const [dupGroups, setDupGroups] = useState<DuplicateGroup[] | null>(null);
  const [dupSelected, setDupSelected] = useState<Set<string>>(new Set());
  const [dupBusy, setDupBusy] = useState(false);

  const handleScanDuplicates = () => {
    setDupGroups(findDuplicateGroups(products));
    setDupSelected(new Set());
  };

  const toggleDupSelected = (fingerprint: string) => {
    setDupSelected((prev) => {
      const next = new Set(prev);
      if (next.has(fingerprint)) next.delete(fingerprint);
      else next.add(fingerprint);
      return next;
    });
  };

  /** Merge any number of groups: each survivor is written, then the copies are removed. */
  const handleMergeMany = async (groups: DuplicateGroup[]) => {
    if (groups.length === 0) return;
    const extra = groups.reduce((n, g) => n + g.members.length - 1, 0);
    const inventoryWarning = groups.some((g) => !g.inventoryConsistent)
      ? "\n\nNote: some copies disagree about inventory; the highest count per variant is kept."
      : "";
    if (
      !confirm(
        `Merge ${groups.length} duplicate group${groups.length === 1 ? "" : "s"} and delete ${extra} redundant product${extra === 1 ? "" : "s"}?${inventoryWarning}`,
      )
    ) {
      return;
    }
    setDupBusy(true);
    try {
      for (const group of groups) {
        const merged = mergeGroup(group);
        await setDoc(doc(db, "products", merged.id), stripUndefined(merged as unknown as Record<string, unknown>), { merge: true });
        // The survivor now references the union of images, so only delete storage the
        // survivor does not use — otherwise the merge would delete its own photos.
        const keepUrls = collectProductUrls(merged);
        for (const r of group.members.filter((m) => m.id !== merged.id)) {
          for (const url of collectProductUrls(r)) {
            if (keepUrls.includes(url)) continue;
            try {
              const urlPath = decodeURIComponent(url.split("/o/")[1]?.split("?")[0] ?? "");
              if (urlPath) await deleteObject(ref(storage, urlPath));
            } catch { /* already deleted or an external URL — ignore */ }
          }
          await deleteDoc(doc(db, "products", r.id));
        }
      }
      await loadProducts();
      // The scan is stale once products are gone — ask for a fresh one rather than showing
      // groups whose members no longer exist.
      setDupGroups(null);
      setDupSelected(new Set());
    } catch (err) {
      alert("Merge failed: " + (err instanceof Error ? err.message : "Unknown error"));
    } finally {
      setDupBusy(false);
    }
  };

  const handleCsvFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setCsvBusy(true);
    setCsvResult(null);
    try {
      const text = await file.text();
      // Categories let sheet category names resolve to real ids; existing products let a
      // row that names something we already have UPDATE it instead of creating a duplicate.
      const res = await importCatalogCsv(
        text,
        categories,
        products.map((p) => ({ id: p.id, name: p.name })),
        createCategories,
        libraryPhotos,
        autoApplyMockups,
      );
      setCsvResult(res);
      loadProducts();
    } catch (err) {
      setCsvResult({
        created: 0,
        updated: 0,
        matchedExisting: 0,
        errors: [err instanceof Error ? err.message : "Import failed"],
        warnings: [],
        unmappedColumns: [],
      });
    } finally {
      setCsvBusy(false);
      if (csvInputRef.current) csvInputRef.current.value = "";
    }
  };

  const downloadCsvTemplate = () => {
    const template = [
      "name,variant,price,sku,inventory,colors,category,productType,description,active,featured,image,mockup",
      "Tee,L,20.00,TEE-L,5,Black;White,Apparel,apparel,Classic tee,true,false,https://example.com/tee-front.png,",
      "Tee,M,20.00,TEE-M,3,Black;White,Apparel,apparel,Classic tee,true,false,https://example.com/tee-front.png,",
      "Hat,One Size,15.00,HAT-1,0,Red,Accessory,accessory,Adjustable hat,true,true,,Gildan 18500 Hoodie",
    ].join("\n");
    const blob = new Blob([template], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "product-catalog-template.csv";
    a.click();
    URL.revokeObjectURL(url);
  };

  // ── Add-on editor ────────────────────────────────────────────────────────
  const siteConfig = useSiteConfig();
  const refreshSiteConfig = useSiteConfigRefresh();

  // Promotes an inline "custom color" to the site-wide Color Library (config/site
  // catalog_options.colors) so it becomes selectable on every product. Requires
  // the caller to be an admin (saveSiteConfig is admin-gated).
  const saveColorToLibrary = async (colorName: string) => {
    const colors = siteConfig.catalog_options?.colors ?? [];
    if (colors.some((c) => c.name.toLowerCase() === colorName.toLowerCase())) {
      alert(`${colorName} is already in the site color library`);
      return;
    }
    const hex = form.colorTints?.[colorName] ?? "#000000";
    try {
      const callable = httpsCallable(functions, "saveSiteConfig");
      await callable({
        ...siteConfig,
        catalog_options: {
          ...siteConfig.catalog_options,
          colors: [...colors, { name: colorName, hex }],
        },
      } as unknown as Record<string, unknown>);
      refreshSiteConfig();
      alert(`Saved "${colorName}" to the site color library. It's now available on every product.`);
    } catch (err) {
      alert("Failed to save to color library: " + (err instanceof Error ? err.message : "Unknown error"));
    }
  };

  const defaultAddonPrice = siteConfig.addon_price ?? ADDON_PRICE;

  /* ── Product photo library ────────────────────────────────────────────────
     Filling a product's mockups by hand means five uploads for one blank
     garment. A saved blank already knows its views, so applying one fills them
     all — and it reports the views it could NOT fill rather than leaving that to
     be discovered in the customizer later.
     ──────────────────────────────────────────────────────────────────────── */
  const [showAllBlanks, setShowAllBlanks] = useState(false);
  const [blankNote, setBlankNote] = useState<string | null>(null);
  const [galleryPickerOpen, setGalleryPickerOpen] = useState(false);
  const [galleryPicked, setGalleryPicked] = useState<string[]>([]);
  const [galleryQuery, setGalleryQuery] = useState("");
  // Per-view "choose from the library" panel: which mockup slot is picking, and
  // the search inside it. The gallery had a picker; the five mockup slots only
  // had Upload, so reusing a saved photo meant typing a URL by hand.
  const [mockupLibraryView, setMockupLibraryView] = useState<ProductPhotoView | null>(null);
  const [mockupLibraryQuery, setMockupLibraryQuery] = useState("");

  const photoSets = useMemo(() => blankPhotoSets(libraryPhotos), [libraryPhotos]);

  // Default to the blanks that suit THIS product; an operator can widen it.
  const matchingSets = useMemo(() => {
    if (showAllBlanks) return photoSets;
    return photoSets.filter((set) => {
      if (set.productType && set.productType !== form.productType) return false;
      if (set.categoryIds.length > 0 && !set.categoryIds.includes(form.categoryId)) return false;
      return true;
    });
  }, [photoSets, showAllBlanks, form.productType, form.categoryId]);

  const galleryCandidates = useMemo(
    () =>
      filterPhotos(libraryPhotos, {
        query: galleryQuery,
        productType: form.productType,
        categoryId: form.categoryId || undefined,
      }),
    [libraryPhotos, galleryQuery, form.productType, form.categoryId],
  );

  // Photos that can fill the mockup slot currently picking, filtered by the
  // view the slot needs. A photo with a colour also fills that colour's slot.
  const mockupLibraryPhotos = useMemo(() => {
    if (!mockupLibraryView) return [];
    const q = mockupLibraryQuery.trim().toLowerCase();
    return libraryPhotos
      .filter((p) => p.view === mockupLibraryView && p.image_url)
      .filter(
        (p) =>
          !q ||
          [p.name, p.color, p.modifier, ...(p.tags ?? [])]
            .filter(Boolean)
            .some((text) => (text as string).toLowerCase().includes(q)),
      );
  }, [libraryPhotos, mockupLibraryView, mockupLibraryQuery]);

  const libraryCountFor = (view: ProductPhotoView) =>
    libraryPhotos.filter((p) => p.view === view && p.image_url).length;

  /** Merge a blank's photos into the form. Only the views it has are touched. */
  const applyBlank = (set: BlankPhotoSet) => {
    const patch = applySetPatch(set);
    if (patch.mockupImages) {
      updateField("mockupImages", { ...(form.mockupImages ?? {}), ...patch.mockupImages });
    }
    if (patch.mockupImagesByColor) {
      const merged = { ...(form.mockupImagesByColor ?? {}) };
      for (const [color, views] of Object.entries(patch.mockupImagesByColor)) {
        merged[color] = { ...(merged[color] ?? {}), ...views };
      }
      updateField("mockupImagesByColor", merged);
      // A colour the blank has a photo for must also be a colour the product offers,
      // or the storefront never shows the picker and the photos are unreachable.
      const missingColors = patch.appliedColors.filter(
        (c) => !(form.colors ?? []).some((existing) => existing.toLowerCase() === c.toLowerCase()),
      );
      if (missingColors.length > 0) {
        updateField("colors", [...(form.colors ?? []), ...missingColors]);
      }
    }
    if (patch.mockupImagesByModifier) {
      const merged = { ...(form.mockupImagesByModifier ?? {}) };
      for (const [modifier, views] of Object.entries(patch.mockupImagesByModifier)) {
        merged[modifier] = { ...(merged[modifier] ?? {}), ...views };
      }
      updateField("mockupImagesByModifier", merged);
    }
    const filled = patch.appliedViews.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ");
    const short = patch.missingViews.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ");
    const modifierNames = Object.keys(patch.mockupImagesByModifier ?? {});
    setBlankNote(
      patch.appliedViews.length === 0
        ? `“${set.name}” has no view set yet — give its photos a view in the Product Photos tab.`
        : `Filled ${filled} from “${set.name}”${short ? `. No photo saved yet for: ${short}` : ""}${modifierNames.length ? `. Modifier backgrounds: ${modifierNames.join(", ")}` : ""}.`,
    );
  };

  const addGalleryPicks = () => {
    if (galleryPicked.length === 0) return;
    const next = [...form.images];
    for (const url of galleryPicked) if (!next.includes(url)) next.push(url);
    updateField("images", next);
    setGalleryPicked([]);
    setGalleryPickerOpen(false);
  };

  /* ── Designs pinned automatically by category ─────────────────────────────
     A design that belongs to a category is pinned onto a NEW product in that
     category without being picked. The rule that keeps this unsurprising: the
     automatic pass only ever touches the designs THAT IT ADDED (autoDesignIds),
     so a hand-picked design is never removed and a hand-deselected one is never
     resurrected. Once a product exists, nothing is automatic — the operator asks
     for it with a button.
     ──────────────────────────────────────────────────────────────────────── */
  const [autoDesignIds, setAutoDesignIds] = useState<Set<string>>(new Set());
  const [designNote, setDesignNote] = useState<string | null>(null);
  /** The pin limit is a SITE SETTING (default 25), not a hardcoded number. */
  const pinLimit = siteConfig.design_pin_limit ?? DESIGN_PIN_LIMIT;

  const [designSort, setDesignSort] = useState<"name-asc" | "name-desc" | "newest" | "oldest">("name-asc");

  /** The design grid, sorted for browsing — the pinning rules are unaffected. */
  const sortedDesigns = useMemo(() => {
    const copy = [...allDesigns];
    if (designSort === "name-asc") copy.sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
    else if (designSort === "name-desc") copy.sort((a, b) => (b.name ?? "").localeCompare(a.name ?? ""));
    else if (designSort === "newest") copy.sort((a, b) => (b.created_at ?? "").localeCompare(a.created_at ?? ""));
    else copy.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
    return copy;
  }, [allDesigns, designSort]);

  const autoPinForCategory = (categoryId: string) => {
    const category = categoryOptions.find((c) => c.id === categoryId);
    if (!category) return;
    const matching = designsForCategory(allDesigns, category);
    const result = autoFillDesignsForCategory({
      pinned: form.designAssets ?? [],
      matching,
      autoIds: autoDesignIds,
      limit: pinLimit,
    });
    const removed = new Set(result.removedIds);
    setAutoDesignIds(
      new Set([...autoDesignIds].filter((id) => !removed.has(id)).concat(result.addedIds)),
    );
    updateField("designAssets", result.designAssets);
    if (result.addedIds.length === 0 && result.removedIds.length === 0 && result.overflow === 0) {
      setDesignNote(`No designs are tagged to “${category.name}” yet.`);
      return;
    }
    const parts: string[] = [];
    if (result.addedIds.length > 0) parts.push(`pinned ${result.addedIds.length} from “${category.name}”`);
    if (result.removedIds.length > 0) parts.push(`unpinned ${result.removedIds.length} that no longer match`);
    if (result.overflow > 0) parts.push(`${result.overflow} more match but the limit is ${pinLimit}`);
    setDesignNote(parts.join("; ") + ".");
  };

  /** Turn a just-toggled design into a deliberate manual choice. */
  const pinDesignManually = (design: DesignAsset) => {
    const current = form.designAssets ?? [];
    const selected = current.some((a) => a.id === design.id);
    if (selected) {
      updateField("designAssets", current.filter((a) => a.id !== design.id));
    } else if (current.length < pinLimit) {
      updateField("designAssets", [...current, design]);
    } else {
      setDesignNote(`The limit is ${pinLimit} designs — remove one first.`);
      return;
    }
    // Either way the admin has spoken about this one, so stop auto-managing it.
    if (autoDesignIds.has(design.id)) {
      const next = new Set(autoDesignIds);
      next.delete(design.id);
      setAutoDesignIds(next);
    }
  };

  /** Re-resolve pinned snapshots against the library, so renames/images land. */
  const refreshPinned = () => {
    const { designAssets, updatedIds } = refreshPinnedDesigns(form.designAssets ?? [], allDesigns);
    if (updatedIds.length === 0) {
      setDesignNote("Pinned designs are already up to date.");
      return;
    }
    updateField("designAssets", designAssets);
    setDesignNote(`Refreshed ${updatedIds.length} pinned design${updatedIds.length === 1 ? "" : "s"} from the library.`);
  };

  const categoryForAutoPin = categoryOptions.find((c) => c.id === form.categoryId);

  /* ── Cindy's product-page epic (2026-10-16) ──────────────────────────────
     Three requests, all about doing less by hand:

       1. Modifiers: the Group field is a free-text box, so the same set gets
          spelled several ways. The set names that already exist across the
          catalogue become a dropdown, and a set can be applied to this product
          in one action instead of rebuilt row by row.
       2. Designs: the library is a grid of up to 50 thumbnails. Group selection
          becomes a dropdown (the categories, which is what she named: Little
          Stranger, Jordan Branch, Women In Aviation). The grid stays for
          individual exceptions — hiding it would lose the only way to see what
          is being pinned.
       3. "Design Your Own" products take customer artwork, so the printable-
          design controls are replaced by a design upload.

     The dropdown options are DERIVED from live data, not a hardcoded list, so a
     new set or category appears the moment it exists.
     ──────────────────────────────────────────────────────────────────────── */

  /** Set names already used anywhere in the catalogue, with their choices. */
  const knownModifierSets = useMemo(() => {
    const sets = new Map<string, Map<string, ProductAddon>>();
    for (const product of products) {
      for (const mod of product.modifiers ?? []) {
        const group = (mod.group ?? "").trim();
        if (!group) continue;
        const choices = sets.get(group) ?? new Map<string, ProductAddon>();
        // First sighting wins, so a set's choices stay stable across products.
        if (mod.name && !choices.has(mod.name)) choices.set(mod.name, mod);
        sets.set(group, choices);
      }
    }
    return [...sets.entries()]
      .map(([name, choices]) => ({ name, choices: [...choices.values()] }))
      .sort((a, b) => b.choices.length - a.choices.length || a.name.localeCompare(b.name));
  }, [products]);

  /** Apply a whole set to this product, skipping choices already present. */
  const applyModifierSet = (setName: string) => {
    const set = knownModifierSets.find((s) => s.name === setName);
    if (!set) return;
    const current = form.modifiers ?? [];
    const existing = new Set(current.map((m) => m.name.trim().toLowerCase()));
    const additions = set.choices
      .filter((choice) => !existing.has(choice.name.trim().toLowerCase()))
      .map((choice) => ({ ...choice, id: crypto.randomUUID() }));
    if (additions.length === 0) {
      setDesignNote(`Every choice in “${setName}” is already on this product.`);
      return;
    }
    updateField("modifiers", [...current, ...additions]);
    setDesignNote(`Added ${additions.length} choice${additions.length === 1 ? "" : "s"} from “${setName}”.`);
  };

  /**
   * Design groups for the dropdown: the real categories first — she named two
   * that have no designs yet, and the option still belongs there — then any
   * design label no category covers, so nothing in the library is unreachable.
   */
  const designGroups = useMemo(() => {
    const allCategories = categoryOptions;
    const groups = allCategories.map((cat) => ({
      label: cat.name,
      category: cat as ManagedCategory,
      count: allDesigns.filter((design) => designMatchesCategory(design, cat)).length,
    }));
    const covered = new Set(allCategories.map((c) => c.name.trim().toLowerCase()));
    const loose = new Map<string, number>();
    for (const design of allDesigns) {
      const label = (design.category ?? "").trim();
      if (!label || covered.has(label.toLowerCase())) continue;
      loose.set(label, (loose.get(label) ?? 0) + 1);
    }
    for (const [label, count] of loose) {
      // A label with no category document pins by name, which the matcher supports.
      groups.push({ label, category: { id: "", name: label, slug: label } as ManagedCategory, count });
    }
    return groups.sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [allDesigns, categoryOptions]);

  /** The selection one group would produce, applied through the tested rules. */
  const applyDesignGroup = (label: string) => {
    const group = designGroups.find((g) => g.label === label);
    if (!group) return;
    const matching = designsForCategory(allDesigns, group.category);
    const result = autoFillDesignsForCategory({
      pinned: form.designAssets ?? [],
      matching,
      autoIds: autoDesignIds,
      limit: pinLimit,
    });
    const removed = new Set(result.removedIds);
    setAutoDesignIds(new Set([...autoDesignIds].filter((id) => !removed.has(id)).concat(result.addedIds)));
    updateField("designAssets", result.designAssets);
    if (result.addedIds.length === 0 && result.removedIds.length === 0) {
      setDesignNote(`No designs are filed under “${label}” yet.`);
      return;
    }
    const parts: string[] = [];
    if (result.addedIds.length > 0) parts.push(`pinned ${result.addedIds.length} from “${label}”`);
    if (result.removedIds.length > 0) parts.push(`unpinned ${result.removedIds.length} that no longer match`);
    if (result.overflow > 0) parts.push(`${result.overflow} more match but the limit is ${pinLimit}`);
    setDesignNote(parts.join("; ") + ".");
  };

  /** "Design Your Own" products take customer artwork, not library designs. */
  const designYourOwnCategory = useMemo(
    () =>
      categoryOptions.find(
        (category) => category.name.trim().toLowerCase() === "design your own",
      ),
    [categoryOptions],
  );
  const takesCustomerArtwork = Boolean(
    designYourOwnCategory && form.categoryId === designYourOwnCategory.id,
  );
  const [ownDesignUploading, setOwnDesignUploading] = useState(false);

  /**
   * Upload the artwork for a "Design Your Own" product: stored under designs/ and
   * recorded as a design attached to THIS product (DesignAsset.productId), which
   * is what the customizer already reads for a product's designs.
   */
  const handleOwnDesignUpload = async (file: File) => {
    setOwnDesignUploading(true);
    setDesignNote(null);
    try {
      const id = crypto.randomUUID();
      const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
      const objectRef = ref(storage, `designs/${id}_${safeName}`);
      await uploadBytes(objectRef, file);
      const image_url = await getDownloadURL(objectRef);
      const asset: DesignAsset = {
        id,
        name: `${form.name.trim() || "Product"} — customer artwork`,
        category: designYourOwnCategory?.name ?? "Design Your Own",
        image_url,
        tags: [],
        created_at: new Date().toISOString(),
        productId: form.id || undefined,
      };
      await setDoc(doc(db, "designs", id), stripUndefined(asset), { merge: true });
      setAllDesigns((prev) => [asset, ...prev]);
      updateField("designAssets", [...(form.designAssets ?? []), asset]);
      setDesignNote("Artwork uploaded and attached to this product.");
    } catch (err) {
      setDesignNote("Upload failed: " + (err instanceof Error ? err.message : "unknown error"));
    } finally {
      setOwnDesignUploading(false);
    }
  };


  const matchingDesignCount = categoryForAutoPin
    ? designsForCategory(allDesigns, categoryForAutoPin).length
    : 0;

  /* ── Bulk updates across existing products ────────────────────────────────
     The library and the matrix make one product fast. This is the other half:
     forty products that need the same blank's photos, or a price change across a
     category. Every operation is PREVIEWED as a plan and then applied exactly as
     previewed, so a bulk write cannot reach further than the operator saw.
     ──────────────────────────────────────────────────────────────────────── */
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulkCategory, setBulkCategory] = useState("");
  const [bulkType, setBulkType] = useState<ProductType | "all">("all");
  const [bulkBlankName, setBulkBlankName] = useState("");
  const [bulkPrice, setBulkPrice] = useState("");
  const [blankPlan, setBlankPlan] = useState<BlankApplyPlan[] | null>(null);
  const [pricePlan, setPricePlan] = useState<PriceApplyPlan[] | null>(null);
  const [bulkNote, setBulkNote] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);

  const bulkFilters = { categoryId: bulkCategory || undefined, productType: bulkType };
  const bulkTargets = selectTargets(products, bulkFilters);

  const previewBlankApply = () => {
    const chosen = photoSets.find((set) => set.name === bulkBlankName);
    if (!chosen) {
      setBulkNote("Choose a saved blank first.");
      return;
    }
    setPricePlan(null);
    setBlankPlan(planBlankApply(products, chosen, bulkFilters));
    setBulkNote(null);
  };

  const previewPriceApply = () => {
    const price = parseFloat(bulkPrice);
    if (Number.isNaN(price) || price < 0) {
      setBulkNote("Enter a price of 0 or more.");
      return;
    }
    setBlankPlan(null);
    setPricePlan(planPriceApply(products, price, bulkFilters));
    setBulkNote(null);
  };

  const applyBlankPlanToProducts = async () => {
    if (!blankPlan || blankPlan.length === 0) return;
    if (!confirm(`Apply this blank to ${blankPlan.length} product${blankPlan.length === 1 ? "" : "s"}?`)) return;
    setBulkBusy(true);
    setBulkNote(null);
    let done = 0;
    const failures: string[] = [];
    try {
      for (const plan of blankPlan) {
        const target = products.find((p) => p.id === plan.productId);
        if (!target) continue;
        // Merge per view: the plan only carries the views that differ, so a
        // mockup the operator set by hand on another view survives.
        const mockupImages = { ...(target.mockupImages ?? {}), ...plan.fill };
        const merged = { ...(target.mockupImagesByColor ?? {}) };
        for (const [color, views] of Object.entries(plan.fillByColor)) {
          merged[color] = { ...(merged[color] ?? {}), ...views };
        }
        const mergedModifiers = { ...(target.mockupImagesByModifier ?? {}) };
        for (const [modifier, views] of Object.entries(plan.fillByModifier)) {
          mergedModifiers[modifier] = { ...(mergedModifiers[modifier] ?? {}), ...views };
        }
        const payload: Record<string, unknown> = {
          mockupImages,
          updatedAt: new Date().toISOString(),
        };
        if (Object.keys(merged).length > 0) payload.mockupImagesByColor = merged;
        if (Object.keys(mergedModifiers).length > 0) payload.mockupImagesByModifier = mergedModifiers;
        try {
          await setDoc(doc(db, "products", plan.productId), payload, { merge: true });
          done += 1;
        } catch (err) {
          failures.push(`${plan.productName}: ${err instanceof Error ? err.message : "failed"}`);
        }
      }
      setBulkNote(
        `Updated ${done} product${done === 1 ? "" : "s"}` +
          (failures.length > 0 ? `. ${failures.length} failed: ${failures.join("; ")}` : "."),
      );
      setBlankPlan(null);
      await loadProducts();
    } finally {
      setBulkBusy(false);
    }
  };

  const applyPricePlanToProducts = async () => {
    if (!pricePlan || pricePlan.length === 0) return;
    const total = summarizePricePlans(pricePlan).variants;
    if (!confirm(`Set ${total} variant price${total === 1 ? "" : "s"} across ${pricePlan.length} product${pricePlan.length === 1 ? "" : "s"}?`)) return;
    setBulkBusy(true);
    setBulkNote(null);
    let done = 0;
    const failures: string[] = [];
    try {
      for (const plan of pricePlan) {
        const target = products.find((p) => p.id === plan.productId);
        if (!target) continue;
        const ids = new Set(plan.changes.map((c) => c.variantId));
        const variants = target.variants.map((v) => (ids.has(v.id) ? { ...v, price: plan.to } : v));
        try {
          await setDoc(
            doc(db, "products", plan.productId),
            { variants, updatedAt: new Date().toISOString() },
            { merge: true },
          );
          done += 1;
        } catch (err) {
          failures.push(`${plan.productName}: ${err instanceof Error ? err.message : "failed"}`);
        }
      }
      setBulkNote(
        `Repriced ${done} product${done === 1 ? "" : "s"}` +
          (failures.length > 0 ? `. ${failures.length} failed: ${failures.join("; ")}` : "."),
      );
      setPricePlan(null);
      await loadProducts();
    } finally {
      setBulkBusy(false);
    }
  };
  // Working list = the product's configured add-ons, or the site-standard ones
  // (as a starting template) when the product hasn't been configured yet. Any edit
  // below materializes form.productAddons; leaving it untouched keeps it undefined
  // so the storefront keeps showing site defaults.
  const standardAddons = siteConfig.addon_defaults?.standardAddons ?? [];
  const workingAddons: ProductAddon[] =
    form.productAddons ?? standardAddons.map((a) => ({ id: a.id, name: a.name, price: a.price || defaultAddonPrice }));
  const standardIds = new Set<string>(standardAddons.map((a) => a.id));
  const customAddons = workingAddons.filter((a) => !standardIds.has(a.id));

  const setAddons = (next: ProductAddon[]) => updateField("productAddons", next);
  const toggleStandardAddon = (id: string, name: string) => {
    const exists = workingAddons.some((a) => a.id === id);
    const stdAddon = standardAddons.find((a) => a.id === id);
    const price = stdAddon?.price || defaultAddonPrice;
    setAddons(exists ? workingAddons.filter((a) => a.id !== id) : [...workingAddons, { id, name, price }]);
  };
  const updateAddon = (id: string, field: "name" | "price", value: string | number) =>
    setAddons(workingAddons.map((a) => (a.id === id ? { ...a, [field]: value } : a)));
  const addCustomAddon = () => setAddons([...workingAddons, { id: crypto.randomUUID(), name: "", price: 0 }]);
  const removeAddon = (id: string) => setAddons(workingAddons.filter((a) => a.id !== id));

  // ── Color tint helpers (for mockup color preview) ────────────────────────
  const setColorTint = (color: string, hex: string) =>
    updateField("colorTints", { ...(form.colorTints ?? {}), [color]: hex });
  const clearColorTint = (color: string) => {
    const tints = { ...(form.colorTints ?? {}) };
    delete tints[color];
    updateField("colorTints", Object.keys(tints).length > 0 ? tints : undefined);
  };

  // A color key is usually a name (e.g. "neon green") which is not a valid CSS
  // color. Render the configured tint — or the key itself when it is a valid
  // hex — so swatches are always visible.
  const colorSwatch = (color: string) =>
    form.colorTints?.[color] || (/^#[0-9a-f]{6}$/i.test(color) ? color : "#cccccc");

  const setPerColorImage = (color: string, view: "front" | "back" | "sleeve" | "sideL" | "sideR", url: string) =>
    updateField("mockupImagesByColor", {
      ...(form.mockupImagesByColor ?? {}),
      [color]: { ...(form.mockupImagesByColor?.[color] ?? {}), [view]: url },
    });

  const removePerColorImage = (color: string, view: "front" | "back" | "sleeve" | "sideL" | "sideR") => {
    const perColor = { ...(form.mockupImagesByColor ?? {}) };
    const views = { ...(perColor[color] ?? {}) };
    delete views[view];
    if (Object.keys(views).length > 0) perColor[color] = views; else delete perColor[color];
    updateField("mockupImagesByColor", Object.keys(perColor).length > 0 ? perColor : undefined);
  };

  /* ── Per-modifier background images ──────────────────────────────────────
     The same idea as Color Images, one axis over: for a modifier that changes
     what the item looks like (Back Print, a logo, "Please Select Design"), assign
     the background the customer should see when they pick it. Modifiers had no
     image control at all before this — the only route was tagging a photo in the
     Product Photos library, which is not discoverable from the product.
     ──────────────────────────────────────────────────────────────────────── */
  const setPerModifierImage = (modifier: string, view: ProductPhotoView, url: string) =>
    updateField("mockupImagesByModifier", {
      ...(form.mockupImagesByModifier ?? {}),
      [modifier]: { ...(form.mockupImagesByModifier?.[modifier] ?? {}), [view]: url },
    });

  const removePerModifierImage = (modifier: string, view: ProductPhotoView) => {
    const perModifier = { ...(form.mockupImagesByModifier ?? {}) };
    const views = { ...(perModifier[modifier] ?? {}) };
    delete views[view];
    if (Object.keys(views).length > 0) perModifier[modifier] = views; else delete perModifier[modifier];
    updateField("mockupImagesByModifier", Object.keys(perModifier).length > 0 ? perModifier : undefined);
  };

  const loadProducts = useCallback(async () => {
    try {
      // Read from the SERVER, not the local cache: a list served from cache can
      // show a save that never reached Firestore. Offline, fall back to cache so
      // the list still renders.
      const snap = await getDocsFromServer(collection(db, "products")).catch(() =>
        getDocs(collection(db, "products")),
      );
      const items: ManagedProduct[] = [];
      snap.forEach((d) => {
        const data = d.data() as ManagedProduct;
        if (!data.name || !data.id) return;
        const safe: ManagedProduct = {
          ...data,
          variants: Array.isArray(data.variants) ? data.variants : [],
          colors: Array.isArray(data.colors) ? data.colors : [],
          tags: Array.isArray(data.tags) ? data.tags : [],
          images: Array.isArray(data.images) ? data.images : [],
          categoryId: data.categoryId ?? "",
          description: data.description ?? "",
          active: data.active ?? true,
          featured: data.featured ?? false,
          createdAt: data.createdAt ?? "",
          updatedAt: data.updatedAt ?? "",
        };
        items.push(safe);
      });
      items.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
      setProducts(items);
    } catch (err) {
      console.error("Product load failed", err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadProducts();
    // Load all designs for product-design linking
    getDocs(collection(db, "designs")).then((snap) => {
      const designs: DesignAsset[] = [];
      snap.forEach((d) => { const data = d.data() as DesignAsset; if (data.name && data.image_url) designs.push(data); });
      setAllDesigns(designs);
    }).catch(() => {});
  }, [loadProducts]);

  /* ── Keep an open draft in step with the Images tab ──────────────────────
     The Images tab writes products/{id} directly, while this editor holds a
     snapshot loaded once — so saving a draft used to write the old image list
     back and silently drop a fresh upload. On the broadcast, re-read that one
     document and merge ONLY the image-owned fields, leaving the operator's
     other unsaved edits alone. */
  const editingIdRef = useRef<string | null>(null);
  useEffect(() => {
    const onProductsChanged = async (event: Event) => {
      const productId = (event as CustomEvent<{ productId?: string }>).detail?.productId;
      if (!productId || editingIdRef.current !== productId) return;
      try {
        const snap = await getDoc(doc(db, "products", productId));
        if (!snap.exists()) return;
        // The draft may have been closed while the read was in flight.
        if (editingIdRef.current !== productId) return;
        const saved = snap.data() as ManagedProduct;
        const imageFields = {
          images: Array.isArray(saved.images) ? saved.images : [],
          mockupImages: saved.mockupImages,
          mockupImagesByColor: saved.mockupImagesByColor,
          mockupImagesByModifier: saved.mockupImagesByModifier,
        };
        setForm((prev) => ({ ...prev, ...imageFields }));
        setEditing((prev) => (prev && prev.id === productId ? { ...prev, ...imageFields } : prev));
        setProducts((prev) => prev.map((p) => (p.id === productId ? { ...p, ...imageFields } : p)));
      } catch (err) {
        console.warn("Product image refresh failed", err);
      }
    };
    window.addEventListener("admin-products-changed", onProductsChanged);
    return () => window.removeEventListener("admin-products-changed", onProductsChanged);
  }, []);

  // Sync contentEditable div ← form.description only when the user isn't
  // actively editing (preserves cursor position). ContentEditable grows
  // naturally — no explicit height management needed.
  useEffect(() => {
    const el = descRef.current;
    if (!el || descFocused.current) return;
    if (el.innerHTML !== (form.description || "")) {
      el.innerHTML = form.description || "";
    }
  }, [form.description]);

  const resetForm = () => {
    editingIdRef.current = null;
    setForm(EMPTY_PRODUCT);
    setEditing(null);
    setNewTag("");
    setNewVariant({ name: "", price: "", sku: "" });
    setNewCategoryName("");
    setAddingCategory(false);
    setSaveError(null);
  };

  const startEdit = (p: ManagedProduct) => {
    editingIdRef.current = p.id;
    setForm({ ...p });
    setEditing(p);
    setLastSavedAt(null);
    setSaveError(null);
  };

  const updateField = (field: keyof ManagedProduct, value: unknown) => {
    setForm((prev) => ({ ...prev, [field]: value }));
  };

  const addTag = () => {
    const tag = newTag.trim().toLowerCase();
    if (tag && !form.tags.includes(tag)) {
      setForm((prev) => ({ ...prev, tags: [...prev.tags, tag] }));
    }
    setNewTag("");
  };

  const addCustomColor = () => {
    const name = newColor.trim().toLowerCase();
    const hex = newHex.toLowerCase();
    const value = name || hex;
    if (!value || form.colors.includes(value)) return;
    setForm((prev) => ({
      ...prev,
      colors: [...prev.colors, value],
      // One-step setup: link the picked hex as this color's tint immediately so
      // the customizer preview reflects the color without a separate trip to the
      // Color Tints section.
      colorTints: { ...(prev.colorTints ?? {}), [value]: hex },
    }));
    setNewColor("");
    setNewHex("#1E4D4F");
  };

  const handleColorPickerImageUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => {
      setColorPickerImage(event.target?.result as string);
    };
    reader.readAsDataURL(file);
  };

  const handleImageColorPick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!colorPickerCanvas) return;
    const canvas = colorPickerCanvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const rect = canvas.getBoundingClientRect();
    const x = Math.floor((e.clientX - rect.left) * (canvas.width / rect.width));
    const y = Math.floor((e.clientY - rect.top) * (canvas.height / rect.height));

    const pixel = ctx.getImageData(x, y, 1, 1).data;
    const hex = `#${pixel[0].toString(16).padStart(2, "0")}${pixel[1].toString(16).padStart(2, "0")}${pixel[2].toString(16).padStart(2, "0")}`;
    setNewHex(hex);
  };

  const loadCanvasImage = (canvas: HTMLCanvasElement | null) => {
    if (!canvas || !colorPickerImage) return;
    setColorPickerCanvas(canvas);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const img = new window.Image();
    img.onload = () => {
      canvas.width = img.width;
      canvas.height = img.height;
      ctx.drawImage(img, 0, 0);
    };
    img.src = colorPickerImage;
  };

  const removeTag = (tag: string) => {
    setForm((prev) => ({ ...prev, tags: prev.tags.filter((t) => t !== tag) }));
  };

  /** Delete a colour from the product entirely, including its tint and
   *  per-colour photos — unlike the chip toggle, which keeps the settings so a
   *  re-add restores them. */
  const removeColor = (color: string) => {
    setForm((prev) => {
      const colorTints = { ...(prev.colorTints ?? {}) };
      delete colorTints[color];
      const mockupImagesByColor = { ...(prev.mockupImagesByColor ?? {}) };
      delete mockupImagesByColor[color];
      return {
        ...prev,
        colors: prev.colors.filter((c) => c !== color),
        colorTints,
        mockupImagesByColor,
      };
    });
  };

  const toggleColor = (color: string) => {
    setForm((prev) => {
      const isOn = !prev.colors.includes(color);
      const colors = isOn ? [...prev.colors, color] : prev.colors.filter((c) => c !== color);
      // Toggling a standard color on pre-fills its default tint so the mockup
      // preview works immediately; admin can still override below. Tints are
      // kept on toggle-off so re-adding a color doesn't lose the setting.
      const colorTints = { ...(prev.colorTints ?? {}) };
      if (isOn && !colorTints[color]) {
        const def = DEFAULT_COLOR_TINTS[color];
        if (def) colorTints[color] = def;
      }
      return { ...prev, colors, colorTints };
    });
  };

  const addVariant = () => {
    const name = newVariant.name.trim();
    const price = parseFloat(newVariant.price);
    if (!name || isNaN(price) || price < 0) return;
    setForm((prev) => ({
      ...prev,
      variants: [
        ...prev.variants,
        { id: crypto.randomUUID(), name, price, sku: newVariant.sku.trim() },
      ],
    }));
    setNewVariant({ name: "", price: "", sku: "" });
  };

  const removeVariant = (id: string) => {
    setForm((prev) => ({
      ...prev,
      variants: prev.variants.filter((v) => v.id !== id),
    }));
  };

  const updateVariant = (id: string, field: string, value: unknown) => {
    setForm((prev) => ({
      ...prev,
      variants: prev.variants.map((v) =>
        v.id === id ? { ...v, [field]: value } : v
      ),
    }));
  };

  const handleImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setUploadProgress(0);
    setUploadError(null);

    const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
    const path = editing?.id
      ? `products/${editing.id}/${Date.now()}_${safeName}`
      : `products/temp/${Date.now()}_${safeName}`;
    const fileRef = ref(storage, path);
    const task = uploadBytesResumable(fileRef, file);
    task.on(
      "state_changed",
      (snap) => setUploadProgress((snap.bytesTransferred / snap.totalBytes) * 100),
      (err) => {
        setUploading(false);
        setUploadError(err.message || "Upload failed");
      },
      async () => {
        const url = await getDownloadURL(task.snapshot.ref);
        setForm((prev) => ({ ...prev, images: [...prev.images, url] }));
        setUploading(false);
        setUploadProgress(0);
      }
    );
  };

  const removeImage = async (url: string) => {
    setForm((prev) => ({ ...prev, images: prev.images.filter((u) => u !== url) }));
    try {
      const urlPath = decodeURIComponent(url.split("/o/")[1]?.split("?")[0] ?? "");
      if (urlPath) await deleteObject(ref(storage, urlPath));
    } catch {}
  };

  const handleSave = async () => {
    // Explain a refusal instead of returning silently: a missing category used
    // to disable the button, leaving 120 active products uneditable with no
    // message, and a missing name/variant did nothing at all.
    const issue = productSaveIssueMessage(form);
    if (issue) {
      setSaveError(issue);
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      const now = new Date().toISOString();
      const docId = editing?.id || crypto.randomUUID();
      // Products hold design SNAPSHOTS, so a rename or a replaced image in the
      // library would never reach a product that pinned it. Re-resolve them from
      // the library as part of the save; a design deleted from the library keeps
      // its stored snapshot so the product still renders.
      const pinned = refreshPinnedDesigns(form.designAssets ?? [], allDesigns);
      const product: ManagedProduct = {
        ...form,
        designAssets: pinned.designAssets,
        id: docId,
        name: form.name.trim(),
        description: form.description.trim(),
        // SEO copy is typed raw (a space must be typable) and trimmed once, here.
        seoTitle: form.seoTitle?.trim() || undefined,
        seoDescription: form.seoDescription?.trim() || undefined,
        // For a brand-new product editing.createdAt is "" (empty string, not
        // null), so use || rather than ?? to fall back to the current timestamp.
        createdAt: editing?.createdAt || now,
        updatedAt: now,
      };
      // Firestore writes can hang silently on bad network conditions.
      // Promise.race with a 15s timeout ensures the UI doesn't get stuck permanently.
      await Promise.race([
        // stripUndefined drops optional fields the form leaves undefined —
        // without it the SDK rejects the whole write ("Unsupported field value:
        // undefined"), which was the root cause of failed product saves.
        setDoc(doc(db, "products", docId), stripUndefined(product)),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("Save timed out. Check your connection and try again.")), 15000)),
      ]);
      // A write RESOLVES FROM THE LOCAL CACHE when the SDK believes it is
      // offline, queueing it for a later flush — or never. That is the "saved in
      // this tab, missing in a new session" bug: the editor shows the change
      // while the server still holds the old document. Confirm against the
      // server before claiming success, and keep the form open if it did not land.
      const confirmed = await getDocFromServer(doc(db, "products", docId));
      if (!confirmed.exists() || !saveConfirmedByServer(confirmed.data()?.updatedAt, now)) {
        throw new Error(
          "The server has not confirmed this save. Check your connection, then save again — nothing has changed online yet.",
        );
      }
      setSaving(false);
      setSaveError(null);
      setLastSavedAt(new Date());
      resetForm();
      // The Images tab holds a snapshot of this product; let it reload.
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("admin-products-changed", { detail: { productId: docId } }));
      }
      loadProducts();
    } catch (err) {
      setSaving(false);
      setSaveError(err instanceof Error ? err.message : "Failed to save product");
    }
  };

  const handleAddCategory = async () => {
    const name = newCategoryName.trim();
    if (!name) return;
    setAddingCategory(true);
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    // The slug must be unique or the new category collides in routing.
    const slug = uniqueCategorySlug(name.toLowerCase().replace(/[^a-z0-9]+/g, "-"));
    const newCat: ManagedCategory = { id, name, slug, order: categoryOptions.length, createdAt: now, updatedAt: now };
    await setDoc(doc(db, "categories", id), newCat);
    // Kept locally so the select shows it before the dashboard's reload lands —
    // categoryOptions drops it again once the reload delivers the same id.
    setLocalCategories((prev) => [...prev, newCat]);
    setForm((prev) => ({ ...prev, categoryId: id }));
    setNewCategoryName("");
    setAddingCategory(false);
    // Let CategoryManager and the dashboard pick up the inline-created category.
    if (typeof window !== "undefined") {
      window.dispatchEvent(new Event("admin-categories-changed"));
    }
  };

  // Collect every Storage URL a product references (gallery, mockups,
  // per-color photos, per-modifier photos) for cleanup/ownership checks.
  const collectProductUrls = (p: ManagedProduct): string[] => {
    const urls = [...(p.images ?? [])];
    if (p.mockupImages) {
      urls.push(...(Object.values(p.mockupImages).filter(Boolean) as string[]));
    }
    if (p.mockupImagesByColor) {
      for (const views of Object.values(p.mockupImagesByColor)) {
        if (views) urls.push(...(Object.values(views).filter(Boolean) as string[]));
      }
    }
    // Per-modifier images are written by the product editor's modifier controls;
    // omitting them here let cleanup orphan or wrongly delete those files.
    if (p.mockupImagesByModifier) {
      for (const views of Object.values(p.mockupImagesByModifier)) {
        if (views) urls.push(...(Object.values(views).filter(Boolean) as string[]));
      }
    }
    return urls;
  };

  // True when any OTHER product references the same URL. Duplicated products
  // share files — deleting one must not delete the other's images.
  const urlReferencedElsewhere = (url: string, excludeId: string): boolean =>
    products.some((p) => p.id !== excludeId && collectProductUrls(p).includes(url));

  const deleteProductStorage = async (p: ManagedProduct) => {
    for (const url of collectProductUrls(p)) {
      if (urlReferencedElsewhere(url, p.id)) continue;
      try {
        const urlPath = decodeURIComponent(url.split("/o/")[1]?.split("?")[0] ?? "");
        if (urlPath) await deleteObject(ref(storage, urlPath));
      } catch { /* already deleted or external URL — ignore */ }
    }
  };

  const handleDelete = async (id: string) => {
    if (!confirm("Delete this product?")) return;
    // Clean up product images from Storage before removing the doc — prevents
    // orphaned files, while skipping files still used by another product.
    const product = products.find((p) => p.id === id);
    if (product) {
      await deleteProductStorage(product);
    }
    await deleteDoc(doc(db, "products", id));
    loadProducts();
  };

  const handlePushToSquare = async (productId: string) => {
    setPushingToSquare(productId);
    setPushError(null);
    try {
      const callable = httpsCallable<{ productId: string }, { success: boolean; squareItemId: string }>(
        functions,
        "createSquareProduct"
      );
      await callable({ productId });
      await loadProducts();
    } catch (err) {
      setPushError(err instanceof Error ? err.message : "Failed to push to Square");
    } finally {
      setPushingToSquare(null);
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAll = () => {
    if (selectedIds.size === products.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(products.map((p) => p.id)));
    }
  };

  const bulkSetActive = async (active: boolean) => {
    const label = active ? "Activate" : "Deactivate";
    if (!confirm(label + " " + selectedIds.size + " product(s)?")) return;
    const now = new Date().toISOString();
    for (const id of selectedIds) {
      await setDoc(doc(db, "products", id), { active, updatedAt: now }, { merge: true });
    }
    setSelectedIds(new Set());
    loadProducts();
  };

  const bulkDelete = async () => {
    if (!confirm("Permanently delete " + selectedIds.size + " product(s)? This cannot be undone.")) return;
    let deleted = 0;
    let failed = 0;
    for (const id of selectedIds) {
      try {
        const product = products.find((p) => p.id === id);
        if (product) await deleteProductStorage(product);
        await deleteDoc(doc(db, "products", id));
        deleted++;
      } catch (err) {
        failed++;
        console.error("Bulk delete failed for product", id, err);
      }
    }
    setSelectedIds(new Set());
    loadProducts();
    if (failed > 0) {
      alert(`Deleted ${deleted} product(s); ${failed} failed. Check the console for details.`);
    }
  };

  const handleDuplicate = async (product: ManagedProduct) => {
    const newId = crypto.randomUUID();
    const duplicated: ManagedProduct = {
      ...product,
      id: newId,
      name: product.name + " (Copy)",
      squareItemIds: undefined,
      variants: product.variants.map((v) => ({
        ...v,
        id: crypto.randomUUID(),
        squareItemId: undefined,
        squareVariationId: undefined,
        inventory: undefined,
        inventoryUpdatedAt: undefined,
      })),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    // duplicated carries explicit undefineds (squareItemIds, variation IDs,
    // inventory) cleared for the copy — strip them or the SDK rejects the write.
    await setDoc(doc(db, "products", newId), stripUndefined(duplicated));
    loadProducts();
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-12">
        <div className="flex gap-3">
          <div className="w-3 h-3 bg-gold rounded-full animate-bounce" />
          <div className="w-3 h-3 bg-gold rounded-full animate-bounce [animation-delay:130ms]" />
          <div className="w-3 h-3 bg-gold rounded-full animate-bounce [animation-delay:260ms]" />
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* ── Actions ──
          Everything you reach for lives above the list, so you are never scrolling past
          hundreds of products to hit "new" or "import". */}
      <div className="flex items-start justify-between gap-4 flex-wrap">
        <div>
          <h3 className="font-bold font-display text-lg">{products.length} Products</h3>
          <label className="inline-flex items-center gap-1 text-[11px] text-foreground/70 mt-1">
            sort
            <select
              value={productSort}
              onChange={(e) => setProductSort(e.target.value as typeof productSort)}
              className="px-1.5 py-0.5 rounded border border-primary/20 bg-white text-[11px] text-foreground"
            >
              <option value="name-asc">A to Z</option>
              <option value="name-desc">Z to A</option>
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
            </select>
          </label>
          <p className="text-xs text-foreground/80">
            Firestore is the master catalog — Square is payment-only
          </p>
          <div className="flex flex-wrap items-center gap-2 mt-2 text-[11px] text-foreground/70">
            <label className="inline-flex items-center gap-1">
              show
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as typeof statusFilter)}
                className="px-1.5 py-0.5 rounded border border-primary/20 bg-white text-[11px] text-foreground"
              >
                <option value="all">All products</option>
                <option value="live">Live only</option>
                <option value="unlisted">Unlisted only</option>
                <option value="needs-work">Needs work</option>
              </select>
            </label>
            <label className="inline-flex items-center gap-1">
              category
              <select
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value)}
                className="px-1.5 py-0.5 rounded border border-primary/20 bg-white text-[11px] text-foreground max-w-[180px]"
              >
                <option value="all">Any category</option>
                {categoryOptions.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </label>
            <label className="inline-flex items-center gap-1">
              type
              <select
                value={typeFilter}
                onChange={(e) => setTypeFilter(e.target.value)}
                className="px-1.5 py-0.5 rounded border border-primary/20 bg-white text-[11px] text-foreground"
              >
                <option value="all">Any type</option>
                {(siteConfig.catalog_options?.productTypes ?? []).map((t) => (
                  <option key={t.value} value={t.value}>{t.label}</option>
                ))}
              </select>
            </label>
            <span>
              showing <strong>{filteredProducts.length}</strong> of {products.length}
            </span>
            {filtersActive && (
              <button
                type="button"
                onClick={() => { setStatusFilter("all"); setCategoryFilter("all"); setTypeFilter("all"); }}
                className="text-gold-deep hover:underline"
              >
                Clear filters
              </button>
            )}
          </div>
        </div>
        <div className="flex gap-2 flex-wrap items-center">
          <button
            onClick={() => startEdit(EMPTY_PRODUCT)}
            className="px-4 py-2 bg-gold text-on-gold rounded-xl text-sm font-semibold hover:bg-gold-light transition-colors"
          >
            + New Product
          </button>
          <input ref={csvInputRef} type="file" accept=".csv,text/csv" className="hidden" onChange={handleCsvFile} />
          <AdminTooltip
            content="One row per variant; rows sharing a product name are grouped into one product. Square's own item-export columns are accepted as-is, and a product that already exists is updated in place rather than duplicated."
            dismissKey="csv-import"
            side="bottom"
          >
            <button
              onClick={() => csvInputRef.current?.click()}
              disabled={csvBusy}
              className="px-3 py-2 text-xs font-medium text-primary border border-primary/20 rounded-lg hover:border-primary/40 transition-colors disabled:opacity-50"
            >
              {csvBusy ? "Importing…" : "Import CSV"}
            </button>
          </AdminTooltip>
          <button
            onClick={downloadCsvTemplate}
            className="px-3 py-2 text-xs font-medium text-primary border border-primary/20 rounded-lg hover:border-primary/40 transition-colors"
          >
            Download template
          </button>
          <label className="flex items-center gap-1.5 text-[11px] text-foreground/80 cursor-pointer">
            <input
              type="checkbox"
              checked={createCategories}
              onChange={(e) => setCreateCategories(e.target.checked)}
              className="accent-gold"
            />
            Create missing categories
          </label>
          <AdminTooltip
            content="Fills any imported product that arrives without a picture from the best blank in the Product Photos library — same product type, and the set's category when it names one. A sheet can also name a blank itself in its 'mockup' column. Nothing is filled in when the library has no matching blank."
            dismissKey="csv-auto-mockups"
            side="bottom"
          >
            <label className="flex items-center gap-1.5 text-[11px] text-foreground/80 cursor-pointer">
              <input
                type="checkbox"
                checked={autoApplyMockups}
                onChange={(e) => setAutoApplyMockups(e.target.checked)}
                className="accent-gold"
              />
              Use library photos for products with none
            </label>
          </AdminTooltip>
          <AdminTooltip
            content="The Square item export says which modifier sets each item uses, but not what is inside them — Square keeps the choices and prices separately. This pulls those sets from the Square Catalog API and attaches them as grouped add-ons."
            dismissKey="square-addons"
            side="bottom"
          >
            <button
              onClick={handleImportSquareAddons}
              disabled={addonBusy}
              className="px-3 py-2 text-xs font-medium text-primary border border-primary/20 rounded-lg hover:border-primary/40 transition-colors disabled:opacity-50"
            >
              {addonBusy ? "Fetching…" : "Import Square add-ons"}
            </button>
          </AdminTooltip>
          <AdminTooltip
            content="Two products count as duplicates when the name and every variant (name, price, SKU) match — variant order does not matter. Merging keeps the most complete copy, combines what the others held, and deletes the rest."
            dismissKey="duplicates"
            side="bottom"
          >
            <button
              onClick={handleScanDuplicates}
              disabled={dupBusy}
              className="px-3 py-2 text-xs font-medium text-primary border border-primary/20 rounded-lg hover:border-primary/40 transition-colors disabled:opacity-50"
            >
              Find duplicates
            </button>
          </AdminTooltip>
        </div>
      </div>

      {/* ── Bulk updates across existing products ── */}
      <div className="mb-4 rounded-xl border border-primary/20 bg-warm-sand/20 p-3">
        <div className="flex items-center justify-between gap-3 flex-wrap">
          <button
            type="button"
            onClick={() => setBulkOpen((v) => !v)}
            className="text-xs font-medium text-primary hover:text-gold-deep transition-colors"
          >
            {bulkOpen ? "Close bulk updates" : "Bulk update products…"}
          </button>
          <span className="text-[11px] text-foreground/70">
            Apply one blank&rsquo;s photos, or one price, across many products &mdash; previewed first
          </span>
        </div>

        {bulkOpen && (
          <div className="mt-3 space-y-4">
            <div className="flex flex-wrap items-end gap-3">
              <div>
                <label htmlFor="bulk-cat" className="text-[11px] font-medium text-primary block mb-1">Category</label>
                <select
                  id="bulk-cat"
                  value={bulkCategory}
                  onChange={(e) => { setBulkCategory(e.target.value); setBlankPlan(null); setPricePlan(null); }}
                  className="px-3 py-2 rounded-lg border border-primary/20 bg-white text-xs"
                >
                  <option value="">Any category</option>
                  {categoryOptions.map((c) => (
                    <option key={c.id} value={c.id}>{c.name}</option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="bulk-type" className="text-[11px] font-medium text-primary block mb-1">Product type</label>
                <select
                  id="bulk-type"
                  value={bulkType}
                  onChange={(e) => { setBulkType(e.target.value as ProductType | "all"); setBlankPlan(null); setPricePlan(null); }}
                  className="px-3 py-2 rounded-lg border border-primary/20 bg-white text-xs"
                >
                  <option value="all">Any type</option>
                  {(siteConfig.catalog_options?.productTypes ?? []).map((t) => (
                    <option key={t.value} value={t.value}>{t.label}</option>
                  ))}
                </select>
              </div>
              <span className="text-[11px] text-foreground/70 pb-2">
                {bulkTargets.length} product{bulkTargets.length === 1 ? "" : "s"} match
              </span>
            </div>

            {/* Blank mockups */}
            <div>
              <span className="text-[11px] font-medium text-primary block mb-1">
                Apply a saved blank&rsquo;s photos
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={bulkBlankName}
                  onChange={(e) => { setBulkBlankName(e.target.value); setBlankPlan(null); }}
                  aria-label="Choose a saved blank"
                  className="px-3 py-2 rounded-lg border border-primary/20 bg-white text-xs"
                >
                  <option value="">Choose a blank…</option>
                  {photoSets.map((set) => (
                    <option key={set.name} value={set.name}>
                      {set.name} ({coveredViews(set).length} of 5 views)
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  onClick={previewBlankApply}
                  disabled={!bulkBlankName || bulkBusy}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-primary/20 text-foreground hover:border-gold hover:text-gold-deep disabled:opacity-40 transition-colors"
                >
                  Preview
                </button>
                {blankPlan && blankPlan.length > 0 && (
                  <button
                    type="button"
                    onClick={applyBlankPlanToProducts}
                    disabled={bulkBusy}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gold text-on-gold hover:bg-gold-light disabled:opacity-50 transition-colors"
                  >
                    Apply to {summarizeBlankPlans(blankPlan).products} product
                    {summarizeBlankPlans(blankPlan).products === 1 ? "" : "s"}
                  </button>
                )}
              </div>
              {blankPlan && (
                <div className="mt-2 text-[11px] text-foreground/80 max-h-40 overflow-y-auto">
                  {blankPlan.length === 0 ? (
                    <p>Nothing to change &mdash; every matching product already has this blank&rsquo;s photos.</p>
                  ) : (
                    <>
                      <p className="text-foreground">
                        {summarizeBlankPlans(blankPlan).views} view
                        {summarizeBlankPlans(blankPlan).views === 1 ? "" : "s"} across{" "}
                        {blankPlan.length} product{blankPlan.length === 1 ? "" : "s"}:
                      </p>
                      {blankPlan.slice(0, 8).map((plan) => (
                        <div key={plan.productId}>
                          &bull; {plan.productName} &mdash; {describeBlankPlan(plan)}
                          {plan.unavailable.length > 0 && (
                            <span className="text-foreground/60">
                              {" "}(no photo for {plan.unavailable.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ")})
                            </span>
                          )}
                        </div>
                      ))}
                      {blankPlan.length > 8 && <div>&hellip;and {blankPlan.length - 8} more</div>}
                    </>
                  )}
                </div>
              )}
            </div>

            {/* Price */}
            <div>
              <span className="text-[11px] font-medium text-primary block mb-1">
                Set every variant price
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={bulkPrice}
                  onChange={(e) => { setBulkPrice(e.target.value); setPricePlan(null); }}
                  placeholder="24.99"
                  aria-label="New price"
                  className="w-28 px-3 py-2 rounded-lg border border-primary/20 bg-white text-xs"
                />
                <button
                  type="button"
                  onClick={previewPriceApply}
                  disabled={bulkBusy}
                  className="px-3 py-1.5 rounded-lg text-xs font-medium border border-primary/20 text-foreground hover:border-gold hover:text-gold-deep disabled:opacity-40 transition-colors"
                >
                  Preview
                </button>
                {pricePlan && pricePlan.length > 0 && (
                  <button
                    type="button"
                    onClick={applyPricePlanToProducts}
                    disabled={bulkBusy}
                    className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gold text-on-gold hover:bg-gold-light disabled:opacity-50 transition-colors"
                  >
                    Apply to {summarizePricePlans(pricePlan).variants} variant
                    {summarizePricePlans(pricePlan).variants === 1 ? "" : "s"}
                  </button>
                )}
              </div>
              {pricePlan && (
                <div className="mt-2 text-[11px] text-foreground/80 max-h-40 overflow-y-auto">
                  {pricePlan.length === 0 ? (
                    <p>Nothing to change &mdash; every matching variant is already at that price.</p>
                  ) : (
                    <>
                      <p className="text-foreground">
                        {summarizePricePlans(pricePlan).variants} variant
                        {summarizePricePlans(pricePlan).variants === 1 ? "" : "s"} across {pricePlan.length}{" "}
                        product{pricePlan.length === 1 ? "" : "s"}:
                      </p>
                      {pricePlan.slice(0, 8).map((plan) => (
                        <div key={plan.productId}>
                          &bull; {plan.productName} &mdash; {plan.changes.length} variant
                          {plan.changes.length === 1 ? "" : "s"} to ${plan.to.toFixed(2)} (e.g.{" "}
                          {plan.changes[0].variantName} ${plan.changes[0].from.toFixed(2)})
                        </div>
                      ))}
                      {pricePlan.length > 8 && <div>&hellip;and {pricePlan.length - 8} more</div>}
                    </>
                  )}
                </div>
              )}
            </div>

            {bulkNote && <p className="text-[11px] text-foreground">{bulkNote}</p>}
          </div>
        )}
      </div>

      {/* Import report — what the last upload actually did */}
      {csvResult && (
        <div className="text-[11px] text-foreground/80 p-3 bg-warm-sand/20 rounded-xl border border-warm-sand">
          <span className="text-green-700">
            ✓ {csvResult.created} created · {csvResult.updated} updated · {csvResult.matchedExisting} matched an existing product
          </span>
          {csvResult.warnings.length > 0 && (
            <div className="mt-1 max-h-40 overflow-y-auto">
              <span className="font-medium">Needs your attention:</span>
              {csvResult.warnings.slice(0, 30).map((w, i) => (
                <div key={i}>• {w}</div>
              ))}
            </div>
          )}
          {csvResult.errors.length > 0 && (
            <div className="mt-1 text-danger max-h-24 overflow-y-auto">
              {csvResult.errors.slice(0, 30).map((er, i) => (
                <div key={i}>• {er}</div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Square add-on import result */}
      {addonResult && (
        <div className="text-[11px] text-foreground/80 p-3 bg-warm-sand/20 rounded-xl border border-warm-sand">
          <span className="text-green-700">
            ✓ Attached Square add-ons to {addonResult.updated} product{addonResult.updated === 1 ? "" : "s"}
          </span>
          <span className="text-foreground/70">
            {" "}· {addonResult.lists} modifier set{addonResult.lists === 1 ? "" : "s"} read from Square · environment: {addonResult.environment}
          </span>
          {addonResult.selectOne > 0 && (
            <p className="mt-1 text-foreground/70">
              {addonResult.selectOne} product{addonResult.selectOne === 1 ? "" : "s"} used a single-choice Square list. Square forced one selection; our add-ons are independent toggles, so those arrive as a group you can tick in any combination.
            </p>
          )}
          {addonResult.missing.length > 0 && (
            <div className="mt-1">
              <span className="font-medium">Sets the sheet referenced but Square did not return:</span>
              <div>{addonResult.missing.slice(0, 20).join(", ")}{addonResult.missing.length > 20 ? ` (+${addonResult.missing.length - 20} more)` : ""}</div>
            </div>
          )}
          {addonResult.ambiguous.length > 0 && (
            <div className="mt-1 text-danger">
              <span className="font-medium">Skipped — more than one Square set shares this name and the sheet gave no id:</span>
              <div>{addonResult.ambiguous.slice(0, 20).join(", ")}{addonResult.ambiguous.length > 20 ? ` (+${addonResult.ambiguous.length - 20} more)` : ""}</div>
              <div className="text-foreground/70">Those add-ons were not attached, which is safer than attaching the wrong set. Rename the duplicates in Square, or set them by hand here.</div>
            </div>
          )}
        </div>
      )}

      {/* ── Duplicate products ── */}
      {dupGroups !== null && (
        <div className="p-3 bg-warm-sand/20 rounded-xl border border-warm-sand text-[11px]">
          {dupGroups.length === 0 ? (
            <span className="text-green-700">✓ No duplicates found.</span>
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">
                  {dupGroups.length} duplicate group{dupGroups.length === 1 ? "" : "s"} ·{" "}
                  {dupGroups.reduce((n, g) => n + g.members.length - 1, 0)} redundant copies
                </span>
                <button
                  onClick={() =>
                    setDupSelected(
                      dupSelected.size === dupGroups.length
                        ? new Set()
                        : new Set(dupGroups.map((g) => g.fingerprint)),
                    )
                  }
                  className="text-xs text-foreground hover:text-primary underline"
                >
                  {dupSelected.size === dupGroups.length ? "Deselect all" : "Select all"}
                </button>
                <div className="flex-1" />
                <button
                  onClick={() => handleMergeMany(dupGroups.filter((g) => dupSelected.has(g.fingerprint)))}
                  disabled={dupBusy || dupSelected.size === 0}
                  className="px-3 py-1 text-xs font-medium text-primary border border-primary/20 rounded-lg hover:border-primary/40 transition-colors disabled:opacity-40"
                >
                  Merge selected ({dupSelected.size})
                </button>
                <button
                  onClick={() => handleMergeMany(dupGroups)}
                  disabled={dupBusy}
                  className="px-3 py-1 text-xs font-medium bg-gold text-on-gold rounded-lg hover:bg-gold-light transition-colors disabled:opacity-50"
                >
                  Merge all
                </button>
              </div>

              <div className="mt-3 space-y-3">
                {dupGroups.map((g) => (
                  <div key={g.fingerprint} className="bg-white rounded-lg border border-warm-sand p-3">
                    <div className="flex items-center justify-between gap-3">
                      <label className="flex items-center gap-2 cursor-pointer min-w-0">
                        <input
                          type="checkbox"
                          checked={dupSelected.has(g.fingerprint)}
                          onChange={() => toggleDupSelected(g.fingerprint)}
                          className="accent-gold"
                        />
                        <span className="font-medium text-foreground truncate">
                          {g.name} <span className="text-foreground/70">· {g.members.length} copies</span>
                        </span>
                      </label>
                      <button
                        onClick={() => handleMergeMany([g])}
                        disabled={dupBusy}
                        className="px-3 py-1 text-xs font-medium bg-gold text-on-gold rounded-lg hover:bg-gold-light transition-colors disabled:opacity-50 shrink-0"
                      >
                        Merge this &amp; delete {g.members.length - 1}
                      </button>
                    </div>
                    <ul className="mt-2 space-y-0.5 text-foreground/80">
                      {g.members.map((m) => (
                        <li key={m.id}>
                          {m.id === g.keeperId ? "✓ keep" : "− remove"}{" "}
                          <span className="font-mono text-[10px]">{m.id}</span>
                          {m.variants.length > 0 && (
                            <span> · {m.variants.length} variant{m.variants.length === 1 ? "" : "s"}</span>
                          )}
                          {m.images.length > 0 && (
                            <span> · {m.images.length} image{m.images.length === 1 ? "" : "s"}</span>
                          )}
                          {m.categoryId && <span> · categorised</span>}
                        </li>
                      ))}
                    </ul>
                    {!g.inventoryConsistent && (
                      <p className="mt-1 text-danger">
                        These copies disagree about inventory. Merging keeps the highest count per variant.
                      </p>
                    )}
                    <p className="mt-1 text-foreground/70">
                      Keeper: the most complete copy. Its description, prices and category win; images, colours and tags are combined.
                    </p>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      )}

      {pushError && (
        <div className="bg-red-50 text-red-600 rounded-xl p-3 text-sm flex items-center justify-between">
          <span>{pushError}</span>
          <button onClick={() => setPushError(null)} className="text-danger hover:text-danger ml-2">&times;</button>
        </div>
      )}

      {/* Launch readiness — preview and unlist products that are not fully
          configured, using the shared rule in src/lib/product-readiness.ts. */}
      {!editing && (
        <ReadinessPanel
          products={products}
          onChanged={() => {
            void loadProducts();
          }}
        />
      )}

      {/* Bulk Action Bar */}
      {selectedIds.size > 0 && !editing && (
        <div className="flex items-center gap-3 bg-gold/10 border border-gold/20 rounded-xl px-4 py-3">
          <span className="text-sm font-medium text-gold-deep">{selectedIds.size} selected</span>
          <button onClick={selectAll} className="text-xs text-foreground hover:text-primary">
            {selectedIds.size === products.length ? "Deselect All" : "Select All"}
          </button>
          <div className="flex-1" />
          <button onClick={() => bulkSetActive(true)} className="px-3 py-1.5 text-xs bg-green-500 text-white rounded-lg hover:bg-green-600 transition-colors">
            Activate
          </button>
          <button onClick={() => bulkSetActive(false)} className="px-3 py-1.5 text-xs bg-yellow-500 text-white rounded-lg hover:bg-yellow-600 transition-colors">
            Deactivate
          </button>
          <button onClick={bulkDelete} className="px-3 py-1.5 text-xs bg-red-600 text-white rounded-lg hover:bg-red-600 transition-colors">
            Delete
          </button>
        </div>
      )}

      {lastSavedAt && !editing && (
        <p className="text-xs text-foreground/80">
          Saved and confirmed by the server at{" "}
          {lastSavedAt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })}.
        </p>
      )}

      {products.length > 0 && !editing && (
        <div className="space-y-1">
          {filteredProducts.map((p) => (
            <div
              key={p.id}
              className="flex items-center gap-3 bg-warm-sand/30 rounded-xl px-4 py-3"
            >
              <input
                type="checkbox"
                checked={selectedIds.has(p.id)}
                onChange={() => toggleSelect(p.id)}
                className="accent-gold w-4 h-4 shrink-0"
              />
              {p.images?.[0] ? (
                <Image
                  src={p.images[0]}
                  alt={p.name}
                  width={40}
                  height={40}
                  className="rounded-lg object-cover shrink-0"
                />
              ) : (
                <div className="w-10 h-10 bg-warm-sand rounded-lg shrink-0" />
              )}
              <div className="flex-1 min-w-0">
                <p className="font-medium text-sm truncate">
                  {p.name}
                  {!p.active && <span className="text-danger ml-1 text-xs">(hidden)</span>}
                </p>
                <p className="text-xs text-foreground/80">
                  {p.variants?.length ?? 0} variant{(p.variants?.length ?? 0) === 1 ? "" : "s"} · {categories.find((c) => c.id === p.categoryId)?.name ?? p.categoryId}
                  {" · "}
                  {(p.variants ?? []).reduce((sum, v) => sum + (v.inventory ?? 0), 0)} in stock
                  {p.variants?.some((v) => v.inventory !== undefined) && (
                    <span className="text-foreground/70">
                      {" · "}
                      {p.variants.filter((v) => v.inventory !== undefined).map((v) =>
                        `${v.name}:${v.inventory}`
                      ).join(", ")}
                    </span>
                  )}
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {p.squareItemIds?.length ? (
                  <span className="px-2 py-0.5 text-[10px] bg-blue-50 text-blue-600 rounded-full font-medium">Square</span>
                ) : (
                  <span className="px-2 py-0.5 text-[10px] bg-warm-sand text-foreground/80 rounded-full">Manual</span>
                )}
                <button
                  onClick={() => handleDuplicate(p)}
                  className="px-3 py-1 text-xs bg-teal-100 text-teal-700 rounded-lg hover:bg-teal-100 transition-colors"
                >
                  Duplicate
                </button>
                <button
                  onClick={() => startEdit(p)}
                  className="px-3 py-1 text-xs bg-primary/10 text-primary rounded-lg hover:bg-primary/20 transition-colors"
                >
                  Edit
                </button>
                <button
                  onClick={() => handleDelete(p.id)}
                  className="px-3 py-1 text-xs bg-red-50 text-danger rounded-lg hover:bg-red-100 transition-colors"
                >
                  Delete
                </button>
                {!p.squareItemIds?.length && (
                  <button
                    onClick={() => handlePushToSquare(p.id)}
                    disabled={pushingToSquare === p.id}
                    className="px-3 py-1 text-xs bg-gold/10 text-gold-ink rounded-lg hover:bg-gold/20 transition-colors disabled:opacity-50"
                  >
                    {pushingToSquare === p.id ? "Pushing..." : "Push → Square"}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {!editing && products.length === 0 && (
        <p className="text-sm text-foreground/80 text-center py-8">
          No products yet. Click &quot;+ New Product&quot; to create one.
        </p>
      )}


      {/* ── Edit Form ── */}
      {editing !== null && (
        <div className="bg-white border border-warm-sand rounded-2xl p-6 space-y-5">
          <div className="flex items-center justify-between">
            <h3 className="font-bold font-display">
              {editing?.id ? "Edit Product" : "New Product"}
            </h3>
            <button onClick={resetForm} className="text-sm text-foreground/80 hover:text-primary">
              Cancel
            </button>
          </div>

          {/* Name + Category */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block text-xs font-medium text-primary mb-1">Name *</label>
              <input
                type="text"
                value={form.name}
                onChange={(e) => updateField("name", e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-primary mb-1">Category</label>
              <select
                value={form.categoryId}
                onChange={(e) => {
                  const next = e.target.value;
                  updateField("categoryId", next);
                  // A NEW product gets the category's designs pinned for it; an
                  // existing product is never rewritten behind the operator's back.
                  if (!editing?.id && next) autoPinForCategory(next);
                }}
                className="w-full px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
              >
                <option value="">Uncategorised</option>
                {categoryOptions.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
              {form.categoryId && !categoryOptions.some((c) => c.id === form.categoryId) && (
                <p className="mt-1 text-xs text-danger">
                  This category no longer exists. Pick another, or set Uncategorised.
                </p>
              )}
              {!form.categoryId && (
                <p className="mt-1 text-xs text-foreground/70">
                  Optional — the product saves fine without one and shows under &ldquo;All&rdquo; in the shop.
                </p>
              )}
              {!addingCategory ? (
                <button
                  onClick={() => setAddingCategory(true)}
                  className="mt-1 text-xs text-gold-deep hover:text-gold-deep transition-colors"
                >
                  + New Category
                </button>
              ) : (
                <div className="flex gap-1 mt-1">
                  <input
                    type="text"
                    value={newCategoryName}
                    onChange={(e) => setNewCategoryName(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); handleAddCategory(); } }}
                    placeholder="Category name"
                    autoFocus
                    className="flex-1 px-2 py-1 rounded-lg border border-gold text-xs focus:ring-1 focus:ring-gold outline-none"
                  />
                  <button onClick={handleAddCategory} disabled={!newCategoryName.trim()}
                    className="px-2 py-1 bg-gold text-on-gold rounded-lg text-xs font-medium disabled:opacity-50"
                  >
                    Add
                  </button>
                  <button onClick={() => { setAddingCategory(false); setNewCategoryName(""); }}
                    className="px-2 py-1 text-xs text-foreground/80 hover:text-primary"
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Description — rich text with formatting toolbar */}
          <div>
            <label className="block text-xs font-medium text-primary mb-1">Description</label>
            {/* Formatting toolbar */}
            <div className="flex gap-1 mb-1">
              {/* preventDefault on mousedown keeps focus + selection inside the
                  contentEditable so execCommand formats the selected text. */}
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("bold"); }}
                className="px-2.5 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand font-bold transition-colors" title="Bold">B</button>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("italic"); }}
                className="px-2.5 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand italic transition-colors" title="Italic">I</button>
              <span className="w-px bg-primary/10 mx-0.5 self-stretch" />
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("insertUnorderedList"); }}
                className="px-2 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand transition-colors" title="Bullet list">• List</button>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("insertOrderedList"); }}
                className="px-2 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand transition-colors" title="Numbered list">1. List</button>
              <span className="w-px bg-primary/10 mx-0.5 self-stretch" />
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("formatBlock", false, "h2"); }}
                className="px-2 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand transition-colors font-semibold" title="Heading (large)">H2</button>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("formatBlock", false, "h3"); }}
                className="px-2 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand transition-colors font-semibold" title="Heading (small)">H3</button>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); const url = window.prompt("Link URL (https://…)"); if (url) document.execCommand("createLink", false, url); }}
                className="px-2 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand transition-colors underline" title="Insert link">Link</button>
              <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => { descRef.current?.focus(); document.execCommand("removeFormat"); }}
                className="px-2 py-0.5 text-xs rounded bg-warm-sand/50 hover:bg-warm-sand transition-colors" title="Clear formatting">Clear</button>
            </div>
            <div
              ref={descRef}
              contentEditable
              suppressContentEditableWarning
              onInput={(e) => updateField("description", e.currentTarget.innerHTML)}
              onFocus={() => { descFocused.current = true; }}
              onBlur={(e) => { descFocused.current = false; updateField("description", e.currentTarget.innerHTML); }}
              className="desc-editor w-full min-h-[6rem] px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm bg-white"
              style={{ whiteSpace: "pre-wrap" }}
            />
          </div>

          {/* Status toggles + Product Type */}
          <div className="flex gap-6 items-center flex-wrap">
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={form.customizable !== false}
                onChange={(e) => updateField("customizable", e.target.checked ? undefined : false)}
                className="accent-gold"
              />
              Customizable
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={form.active}
                onChange={(e) => updateField("active", e.target.checked)}
                className="accent-gold"
              />
              Active
            </label>
            <label className="flex items-center gap-2 text-sm cursor-pointer">
              <input
                type="checkbox"
                checked={form.featured}
                onChange={(e) => updateField("featured", e.target.checked)}
                className="accent-gold"
              />
              Featured on homepage
            </label>
            <div className="flex items-center gap-2">
              <label className="text-xs font-medium text-primary">Type:</label>
              <select
                value={form.productType}
                onChange={(e) => updateField("productType", e.target.value)}
                className="px-3 py-1.5 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
              >
                {(Object.entries(PRODUCT_TYPE_LABELS) as [ProductType, string][]).map(([value, label]) => (
                  <option key={value} value={value}>{label}</option>
                ))}
              </select>
            </div>
          </div>

          {/* Per-product shipping override (optional — falls back to global tier) */}
          <div className="flex items-center gap-3">
            <label className="text-xs font-medium text-primary">Shipping rate</label>
            <span className="text-foreground/80">$</span>
            <input
              type="number"
              step="0.01"
              min="0"
              value={form.shippingRate ?? ""}
              onChange={(e) => updateField("shippingRate", e.target.value === "" ? undefined : parseFloat(e.target.value) || 0)}
              placeholder="Site default"
              className="w-24 px-3 py-1.5 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
            />
            <span className="text-[10px] text-foreground/70">leave empty for site default</span>
          </div>

          {/* SEO + weight (optional) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="text-xs font-medium text-primary block mb-1">SEO Title</label>
              <input
                type="text"
                value={form.seoTitle ?? ""}
                onChange={(e) => updateField("seoTitle", e.target.value)}
                placeholder="Defaults to product name"
                className="w-full px-3 py-1.5 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-primary block mb-1">SEO Description</label>
              <input
                type="text"
                value={form.seoDescription ?? ""}
                onChange={(e) => updateField("seoDescription", e.target.value)}
                placeholder="Defaults to description"
                className="w-full px-3 py-1.5 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
              />
            </div>
            <div>
              <label className="text-xs font-medium text-primary block mb-1">Weight (oz)</label>
              <input
                type="number"
                step="0.1"
                min="0"
                value={form.weightOz ?? ""}
                onChange={(e) => updateField("weightOz", e.target.value === "" ? undefined : parseFloat(e.target.value) || 0)}
                placeholder="Optional"
                className="w-full px-3 py-1.5 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
              />
            </div>
          </div>

          {/* Mockup Images */}
          <div>
            <div className="flex items-center gap-1.5 mb-2">
              <label className="block text-xs font-medium text-primary">Mockup Images (blank product shots for customizer)</label>
              <AdminTooltip
                content="Three ways to fill these five views: upload a file per view; use the Library button to pick a saved photo for one view; or click a saved blank above to fill every view it has in one action. A blank whose photos carry a colour fills that colour's slots instead of the base views — leave colour blank on photos that are the garment's standard shots."
                dismissKey="mockup-images"
              >
                <span className="sr-only">Help with mockup images</span>
              </AdminTooltip>
            </div>

            {/* Apply a saved blank from the Product Photos library: fills every
                view the blank has, in one click, and says what is still missing. */}
            {(photoSets.length > 0 || showAllBlanks) && (
              <div className="mb-3 rounded-xl border border-primary/20 bg-warm-sand/20 p-3">
                <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                  <span className="text-[11px] font-medium text-primary">
                    Apply a saved blank product — fills every view it has
                    <AdminTooltip
                      content="A blank is the plain garment, for example a Gildan 18500 Hoodie. Photos sharing that blank name form one set; one click copies every view the set has into this product and leaves the rest untouched. The count says how many of the five views it can fill and how many colours or modifiers it carries. Nothing is saved until you press Update or Create Product."
                      dismissKey="apply-blank"
                      side="bottom"
                    >
                      <span className="sr-only">Help with applying a saved blank</span>
                    </AdminTooltip>
                  </span>
                  <button
                    type="button"
                    onClick={() => setShowAllBlanks((v) => !v)}
                    className="text-[10px] text-foreground/70 hover:text-gold-deep"
                  >
                    {showAllBlanks ? "Show matching blanks only" : "Show all blanks"}
                  </button>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {matchingSets.map((set) => {
                    // Colour-aware: a photo tied to a colour lands in byColorView, so
                    // counting only byView reported "0 of 5" for every colour set even
                    // though applying it does fill those colours.
                    const covered = coveredViews(set);
                    const base = baseViews(set);
                    const missing = missingViews(set);
                    const colours = Object.keys(set.byColorView).length;
                    const modifiers = Object.keys(set.byModifier).length;
                    const colourOnly = base.length === 0 && colours > 0;
                    return (
                      <button
                        key={set.name}
                        type="button"
                        onClick={() => applyBlank(set)}
                        title={
                          colourOnly
                            ? `Colour-specific photos only (${colours} colour${colours === 1 ? "" : "s"}): fills ${covered.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ")} for those colours, and leaves the base views untouched`
                            : covered.length === 0
                              ? "This blank has no photos assigned to a view yet"
                              : `Fills: ${base.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ")}${colourOnly ? "" : colours ? ` · plus ${colours} colour-specific` : ""}`
                        }
                        className="px-2.5 py-1.5 rounded-lg text-[10px] font-medium bg-white border border-primary/20 text-foreground hover:border-gold hover:text-gold-deep transition-colors text-left"
                      >
                        {set.name}
                        <span className="block text-foreground/70 font-normal">
                          {covered.length}
                          {" of 5 views"}
                          {missing.length > 0 && ` · missing ${missing.length}`}
                          {colours > 0 && ` · ${colours} colour${colours === 1 ? "" : "s"}`}
                          {modifiers > 0 && ` · ${modifiers} modifier${modifiers === 1 ? "" : "s"}`}
                        </span>
                      </button>
                    );
                  })}
                  {matchingSets.length === 0 && (
                    <span className="text-[11px] text-foreground/70">
                      No saved blanks match this product type.{" "}
                      <button type="button" onClick={() => setShowAllBlanks(true)} className="text-gold-deep hover:underline">
                        Show all
                      </button>
                    </span>
                  )}
                </div>
                {blankNote && <p className="text-[10px] text-foreground/80 mt-2">{blankNote}</p>}
              </div>
            )}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {(["front", "back", "sleeve", "sideL", "sideR"] as const).map((view) => (
                <div key={view}>
                  <label className="block text-[10px] font-medium text-foreground mb-1 capitalize">
                    {view === "sideL" ? "Left Side" : view === "sideR" ? "Right Side" : view}
                  </label>
                  <input
                    type="url"
                    value={(form.mockupImages?.[view]) ?? ""}
                    onChange={(e) => {
                      const current = form.mockupImages ?? {};
                      updateField("mockupImages", { ...current, [view]: e.target.value || undefined });
                    }}
                    placeholder="https://..."
                    className="w-full px-2 py-1.5 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-xs"
                  />
                  <label className="mt-1 inline-flex items-center gap-1 px-2 py-1 text-[10px] text-foreground/80 hover:text-gold-deep cursor-pointer border border-dashed border-primary/20 rounded-lg">
                    📷 Upload
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={async (e) => {
                        const file = e.target.files?.[0];
                        if (!file) return;
                        setUploading(true);
                        setUploadError(null);
                        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_");
                        const refId = form.id || crypto.randomUUID();
                        const path = `products/${refId}/mockup_${view}_${Date.now()}_${safeName}`;
                        const fileRef = ref(storage, path);
                        const task = uploadBytesResumable(fileRef, file);
                        task.on("state_changed",
                          () => {},
                          (err) => { setUploading(false); setUploadError(err.message || "Upload failed"); },
                          async () => {
                            const url = await getDownloadURL(task.snapshot.ref);
                            const current = form.mockupImages ?? {};
                            updateField("mockupImages", { ...current, [view]: url });
                            setUploading(false);
                          }
                        );
                      }}
                    />
                  </label>
                  <button
                    type="button"
                    onClick={() => {
                      setMockupLibraryView(view);
                      setMockupLibraryQuery("");
                    }}
                    title={`Pick a saved ${view === "sideL" ? "left side" : view === "sideR" ? "right side" : view} photo from the Product Photos library`}
                    aria-label={`Choose a saved ${view} photo from the library`}
                    className="mt-1 inline-flex items-center gap-1 px-2 py-1 text-[10px] text-foreground/80 hover:text-gold-deep border border-dashed border-primary/20 rounded-lg"
                  >
                    🖼 Library
                    {libraryCountFor(view) > 0 ? ` (${libraryCountFor(view)})` : ""}
                  </button>
                  {form.mockupImages?.[view] && (
                    <Image
                      src={form.mockupImages[view]!}
                      alt={`${view} mockup`}
                      width={60}
                      height={60}
                      className="mt-1 rounded-lg object-cover border border-warm-sand"
                    />
                  )}
                </div>
              ))}
            </div>

            {/* Library picker for the slot that asked for it */}
            {mockupLibraryView && (
              <div className="mt-3 rounded-xl border border-primary/20 bg-warm-sand/20 p-3">
                <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
                  <span className="text-[11px] font-medium text-primary">
                    Choose a {PRODUCT_PHOTO_VIEW_LABELS[mockupLibraryView]} photo from the library
                  </span>
                  <button
                    type="button"
                    onClick={() => setMockupLibraryView(null)}
                    className="text-[10px] text-foreground/70 hover:text-gold-deep"
                  >
                    Close the library
                  </button>
                </div>
                <input
                  type="text"
                  value={mockupLibraryQuery}
                  onChange={(e) => setMockupLibraryQuery(e.target.value)}
                  placeholder="Search blanks, colours, tags…"
                  className="w-full mb-2 px-2.5 py-1.5 rounded-lg border border-primary/20 text-xs"
                />
                <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 max-h-64 overflow-auto">
                  {mockupLibraryPhotos.map((photo) => (
                    <button
                      key={photo.id}
                      type="button"
                      onClick={() => {
                        const current = form.mockupImages ?? {};
                        updateField("mockupImages", { ...current, [mockupLibraryView]: photo.image_url });
                        // A photo that names a colour also fills that colour's slot,
                        // which is what the product page shows when the colour is picked.
                        if (photo.color) {
                          const byColor = { ...(form.mockupImagesByColor ?? {}) };
                          byColor[photo.color] = { ...(byColor[photo.color] ?? {}), [mockupLibraryView]: photo.image_url };
                          updateField("mockupImagesByColor", byColor);
                        }
                        setMockupLibraryView(null);
                      }}
                      className="text-left rounded-lg border border-transparent hover:border-gold bg-white p-1"
                    >
                      <Image
                        src={photo.image_url}
                        alt=""
                        width={120}
                        height={120}
                        className="w-full h-20 object-cover rounded"
                      />
                      <span className="block text-[9px] text-foreground/80 mt-0.5 truncate">{photo.name}</span>
                      {photo.color && <span className="block text-[9px] text-gold-deep truncate">{photo.color}</span>}
                    </button>
                  ))}
                </div>
                {mockupLibraryPhotos.length === 0 && (
                  <p className="text-[11px] text-foreground/70">
                    No library photos have this view yet. In <strong>Product Photos</strong>, give a photo the
                    &ldquo;{PRODUCT_PHOTO_VIEW_LABELS[mockupLibraryView]}&rdquo; view and it appears here.
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Print Zones — printable area coordinates per view (Phase 6) */}
          <div>
            <div className="flex items-center gap-1.5 mb-2">
              <label className="text-xs font-medium text-primary">
                Print Zones (as % of mockup)
              </label>
              <AdminTooltip
                content="The printable area per view (front/back/sleeve/sides). Drag the box to move it, drag the corner to resize. The customizer only lets customers place a design inside this area. Leave a view blank to use the default zone; upload a mockup image in Images to preview precisely."
                dismissKey="print-zones"
              >
                <span className="sr-only">Help</span>
              </AdminTooltip>
            </div>
            <p className="text-[10px] text-foreground/70 mb-2">
              Drag the box to move the print area, drag the corner to resize. Leave a view blank to use the default zone.
            </p>
            <div className="flex flex-wrap gap-1 mb-3">
              {(["front", "back", "sleeve", "sideL", "sideR"] as const).map((view) => {
                const hasZone = !!form.printZones?.[view];
                return (
                  <button
                    key={view}
                    onClick={() => setZoneView(view)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-medium transition-colors ${
                      zoneView === view ? "bg-primary text-white" : "border border-primary/15 text-foreground hover:bg-warm-sand/50"
                    } ${hasZone ? "" : " opacity-70"}`}
                  >
                    {view === "sideL" ? "Left" : view === "sideR" ? "Right" : view}
                    {hasZone ? "" : " (default)"}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <button
                type="button"
                onClick={() => void saveZonePreset()}
                disabled={zonePresetBusy !== null}
                className="px-2.5 py-1 rounded-lg border border-primary/20 text-[11px] font-medium hover:bg-warm-sand/50 disabled:opacity-50"
                title="Remember these zones as the shop default, so a new product can fill them in one click"
              >
                {zonePresetBusy === "save" ? "Saving..." : "Save as shop default"}
              </button>
              <button
                type="button"
                onClick={() => void applyZonePreset()}
                disabled={zonePresetBusy !== null}
                className="px-2.5 py-1 rounded-lg border border-primary/20 text-[11px] font-medium hover:bg-warm-sand/50 disabled:opacity-50"
                title="Fill this product’s zones from the shop default"
              >
                {zonePresetBusy === "apply" ? "Applying..." : "Apply shop default"}
              </button>
              {zonePresetNote && <span className="text-[11px] text-foreground/70">{zonePresetNote}</span>}
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <PrintZoneEditor
                mockupUrl={form.mockupImages?.[zoneView] ?? form.images?.[0]}
                zone={form.printZones?.[zoneView]}
                onChange={(z) => updateField("printZones", { ...(form.printZones ?? {}), [zoneView]: z })}
                label={zoneView}
              />
              <div className="space-y-1">
                {(() => {
                  const zone = form.printZones?.[zoneView];
                  const setZoneField = (field: "x_percent" | "y_percent" | "width_percent" | "height_percent", value: number) => {
                    const currentZones = form.printZones ?? ({} as NonNullable<typeof form.printZones>);
                    const currentZone = currentZones[zoneView] ?? { x_percent: 30, y_percent: 25, width_percent: 40, height_percent: 50 };
                    updateField("printZones", { ...currentZones, [zoneView]: { ...currentZone, [field]: value } });
                  };
                  const clearZone = () => {
                    if (!form.printZones) return;
                    const rest = { ...form.printZones };
                    delete rest[zoneView];
                    updateField("printZones", Object.keys(rest).length ? rest : undefined);
                  };
                  return (
                    <>
                      <div className="flex items-center justify-between">
                        <span className="text-[10px] font-medium text-foreground capitalize">
                          {zoneView === "sideL" ? "Left Side" : zoneView === "sideR" ? "Right Side" : zoneView} — % of mockup
                        </span>
                        {zone && (
                          <button onClick={clearZone} className="text-[10px] text-danger hover:opacity-80">
                            Use default
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        {([
                          ["x_percent", "X %"],
                          ["y_percent", "Y %"],
                          ["width_percent", "W %"],
                          ["height_percent", "H %"],
                        ] as const).map(([field, lbl]) => (
                          <div key={field}>
                            <label className="block text-[9px] text-foreground/70">{lbl}</label>
                            <input
                              type="number"
                              min="0"
                              max="100"
                              step="1"
                              value={zone?.[field] ?? ""}
                              placeholder="—"
                              onChange={(e) => setZoneField(field, parseFloat(e.target.value) || 0)}
                              className="w-full px-1.5 py-1 rounded border border-primary/20 focus:border-gold outline-none text-[11px]"
                            />
                          </div>
                        ))}
                      </div>
                      <p className="text-[10px] text-foreground/60 pt-1">Tip: the zone maps to the preview box (portrait mockups fit best).</p>
                    </>
                  );
                })()}
              </div>
            </div>
          </div>

          {/* Product Options — dynamic variant dimensions (Phase 3) */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-primary">
                Product Options ({(form.options ?? []).length} configured)
              </label>
            </div>
            <p className="text-xs text-foreground/70 mb-3">
              Option dimensions define your variants (SKUs). Standard examples: Size, Color.
              Add custom dimensions like Material, Finish, or Grommet Count for non-apparel products.
              Leave empty to use the site-standard Size × Color grid.
            </p>
            <div className="space-y-2 mb-3">
              {(form.options ?? []).map((opt, idx) => (
                <div key={opt.id} className="bg-warm-sand/30 rounded-lg p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={opt.name}
                      onChange={(e) => {
                        const opts = [...(form.options ?? [])];
                        opts[idx] = { ...opt, name: e.target.value };
                        updateField("options", opts);
                      }}
                      placeholder="Option name (e.g. Size)"
                      className="flex-1 px-2 py-1 rounded border border-primary/10 bg-white text-sm focus:border-gold outline-none"
                    />
                    <select
                      value={opt.type}
                      onChange={(e) => {
                        const opts = [...(form.options ?? [])];
                        opts[idx] = { ...opt, type: e.target.value as "select" | "color" | "text" };
                        updateField("options", opts);
                      }}
                      className="w-24 px-2 py-1 rounded border border-primary/10 bg-white text-xs focus:border-gold outline-none"
                    >
                      <option value="select">Select</option>
                      <option value="color">Color</option>
                      <option value="text">Text</option>
                    </select>
                    <label className="flex items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={opt.required}
                        onChange={(e) => {
                          const opts = [...(form.options ?? [])];
                          opts[idx] = { ...opt, required: e.target.checked };
                          updateField("options", opts);
                        }}
                        className="accent-gold"
                      />
                      Required
                    </label>
                    <button
                      onClick={() => {
                        const opts = (form.options ?? []).filter((_, i) => i !== idx);
                        updateField("options", opts);
                      }}
                      className="text-danger hover:text-danger text-xs px-2"
                    >
                      ✕
                    </button>
                  </div>
                  {opt.type !== "text" && (
                    <input
                      type="text"
                      value={opt.values.join(", ")}
                      onChange={(e) => {
                        const opts = [...(form.options ?? [])];
                        opts[idx] = { ...opt, values: e.target.value.split(",").map((v) => v.trim()).filter(Boolean) };
                        updateField("options", opts);
                      }}
                      placeholder="Values separated by commas (e.g. S, M, L, XL)"
                      className="w-full px-2 py-1 rounded border border-primary/10 bg-white text-xs focus:border-gold outline-none"
                    />
                  )}
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const opts = [...(form.options ?? []), { id: crypto.randomUUID(), name: "", type: "select" as const, values: [], required: true }];
                updateField("options", opts);
              }}
              className="w-full py-2 border-2 border-dashed border-primary/20 rounded-xl text-xs text-foreground/80 hover:border-primary/40 transition-colors"
            >
              + Add Option Dimension
            </button>
          </div>

          {/* Variants */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-primary">
                Variants * ({form.variants.length} total)
              </label>
              <button
                onClick={() => setUseMatrixEditor(!useMatrixEditor)}
                className="text-xs text-gold-deep hover:text-gold-deep transition-colors"
              >
                {useMatrixEditor ? "Manual Entry" : "Matrix Editor"}
              </button>
            </div>

            {useMatrixEditor ? (
              <VariantMatrixEditor
                variants={form.variants}
                onChange={(variants) => updateField("variants", variants)}
                options={form.options}
              />
            ) : (
              <>
                <div className="space-y-2 mb-3">
                  {form.variants.map((v) => (
                    <div key={v.id} className="flex items-center gap-2 bg-warm-sand/30 rounded-lg px-3 py-2 text-sm">
                      <input
                        type="text"
                        value={v.name}
                        onChange={(e) => updateVariant(v.id, "name", e.target.value)}
                        placeholder="Size / Color"
                        className="flex-1 min-w-0 px-2 py-1 rounded-lg border border-primary/10 bg-white text-sm focus:border-gold focus:ring-1 focus:ring-gold outline-none"
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        value={v.price}
                        onChange={(e) => updateVariant(v.id, "price", parseFloat(e.target.value) || 0)}
                        className="w-20 px-2 py-1 rounded-lg border border-primary/10 bg-white text-sm text-right focus:border-gold focus:ring-1 focus:ring-gold outline-none"
                        placeholder="$0.00"
                      />
                      <input
                        type="text"
                        value={v.sku ?? ""}
                        onChange={(e) => updateVariant(v.id, "sku", e.target.value)}
                        placeholder="SKU"
                        className="w-20 px-2 py-1 rounded-lg border border-primary/10 bg-white text-xs focus:border-gold focus:ring-1 focus:ring-gold outline-none"
                      />
                      <input
                        type="number"
                        min="0"
                        value={v.inventory ?? ""}
                        onChange={(e) => updateVariant(v.id, "inventory", e.target.value === "" ? undefined : parseInt(e.target.value) || 0)}
                        placeholder="Stock"
                        className="w-16 px-2 py-1 rounded-lg border border-primary/10 bg-white text-xs focus:border-gold focus:ring-1 focus:ring-gold outline-none"
                      />
                      <button
                        onClick={() => removeVariant(v.id)}
                        className="text-danger hover:text-danger text-xs shrink-0"
                        title="Remove variant"
                      >
                        ✕
                      </button>
                      {/* Custom fields per variant — key/value attrs (grommets, material, etc.) */}
                      {(v.customFields?.length ?? 0) > 0 && (
                        <div className="w-full space-y-1">
                          <label className="block text-[10px] font-medium text-foreground">Custom Fields</label>
                          {v.customFields!.map((f, i) => (
                            <div key={i} className="flex items-center gap-2">
                              <input type="text" value={f.key} placeholder="Key" onChange={(e) => {
                                const fields = [...(v.customFields ?? [])];
                                fields[i] = { ...fields[i], key: e.target.value };
                                updateVariant(v.id, "customFields", fields);
                              }} className="flex-1 px-2 py-1 rounded-lg border border-primary/20 focus:border-gold outline-none text-xs" />
                              <input type="text" value={f.value} placeholder="Value" onChange={(e) => {
                                const fields = [...(v.customFields ?? [])];
                                fields[i] = { ...fields[i], value: e.target.value };
                                updateVariant(v.id, "customFields", fields);
                              }} className="flex-1 px-2 py-1 rounded-lg border border-primary/20 focus:border-gold outline-none text-xs" />
                              <button onClick={() => {
                                const fields = (v.customFields ?? []).filter((_, j) => j !== i);
                                updateVariant(v.id, "customFields", fields.length > 0 ? fields : undefined);
                              }} className="text-danger hover:text-danger text-xs shrink-0">✕</button>
                            </div>
                          ))}
                          <button
                            onClick={() => updateVariant(v.id, "customFields", [...(v.customFields ?? []), { key: "", value: "" }])}
                            className="text-[10px] text-gold-deep hover:text-gold-deep"
                          >
                            + Add field
                          </button>
                        </div>
                      )}
                      {(v.customFields?.length ?? 0) === 0 && (
                        <button
                          onClick={() => updateVariant(v.id, "customFields", [{ key: "", value: "" }])}
                          className="text-[10px] text-foreground/70 hover:text-gold-deep"
                          title="Add custom attributes like grommets, material, etc."
                        >
                          +Attrs
                        </button>
                      )}
                    </div>
                  ))}
                  {form.variants.length === 0 && (
                    <p className="text-xs text-foreground/70">No variants. Add at least one.</p>
                  )}
                </div>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={newVariant.name}
                    onChange={(e) => setNewVariant({ ...newVariant, name: e.target.value })}
                    placeholder="Name (e.g. Small / Black)"
                    className="flex-1 px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
                  />
                  <input
                    type="number"
                    step="0.01"
                    value={newVariant.price}
                    onChange={(e) => setNewVariant({ ...newVariant, price: e.target.value })}
                    placeholder="Price"
                    className="w-24 px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
                  />
                  <input
                    type="text"
                    value={newVariant.sku}
                    onChange={(e) => setNewVariant({ ...newVariant, sku: e.target.value })}
                    placeholder="SKU"
                    className="w-24 px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
                  />
                  <button
                    onClick={addVariant}
                    disabled={!newVariant.name || !newVariant.price}
                    className="px-4 py-2 bg-primary text-white rounded-xl text-sm font-medium hover:bg-primary-light transition-colors disabled:opacity-50"
                  >
                    Add
                  </button>
                </div>
              </>
            )}
          </div>

          {/* Colors */}
          <div>
            <label className="block text-xs font-medium text-primary mb-2">
              Colors ({form.colors.length} selected)
            </label>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {(siteConfig.catalog_options?.colors ?? []).map((color) => (
                <button
                  key={color.name}
                  onClick={() => toggleColor(color.name.toLowerCase())}
                  className={`px-3 py-1 rounded-full text-xs font-medium capitalize transition-colors ${
                    form.colors.includes(color.name.toLowerCase())
                      ? "bg-primary text-white"
                      : "bg-warm-sand/50 text-foreground hover:bg-warm-sand"
                  }`}
                >
                  {color.name}
                </button>
              ))}
            </div>
            {/* Custom color — prominent picker + hex input + name */}
            <div className="mt-3 pt-3 border-t border-primary/10">
              <label className="text-xs font-medium text-primary block mb-2">Add Custom Color</label>
              <div className="flex gap-2 items-center flex-wrap">
                <div className="flex items-center gap-1">
                  <input
                    type="color"
                    value={newHex}
                    onChange={(e) => setNewHex(e.target.value)}
                    className="w-9 h-9 rounded-lg border-2 border-primary/20 cursor-pointer hover:border-gold transition-colors shrink-0"
                    title="Pick color"
                  />
                  <input
                    type="text"
                    value={newHex}
                    onChange={(e) => setNewHex(e.target.value)}
                    placeholder="#1E4D4F"
                    className="w-24 px-2 py-2 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-xs font-mono"
                  />
                </div>
                <input
                  type="text"
                  value={newColor}
                  onChange={(e) => setNewColor(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addCustomColor(); } }}
                  placeholder="Color name (e.g. neon green)"
                  className="flex-1 min-w-[120px] px-3 py-2 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
                />
                <button
                  onClick={addCustomColor}
                  disabled={!newColor.trim()}
                  className="px-4 py-2 bg-gold text-on-gold rounded-xl text-sm font-medium hover:bg-gold-light transition-colors disabled:opacity-50 shrink-0"
                >
                  Add
                </button>
              </div>
              {/* Image color picker */}
              <div className="mt-3">
                <label className="text-xs text-foreground/70 block mb-1">Pick color from image</label>
                <input
                  type="file"
                  accept="image/*"
                  onChange={handleColorPickerImageUpload}
                  className="text-xs file:mr-2 file:py-1 file:px-3 file:rounded-lg file:border-0 file:text-xs file:font-medium file:bg-warm-sand file:text-foreground hover:file:bg-warm-sand/80 file:cursor-pointer"
                />
                {colorPickerImage && (
                  <div className="mt-2">
                    <p className="text-xs text-foreground/70 mb-1">Click on the image to pick a color:</p>
                    <canvas
                      ref={loadCanvasImage}
                      onClick={handleImageColorPick}
                      className="max-w-full max-h-48 border border-primary/20 rounded-lg cursor-crosshair"
                      style={{ imageRendering: "pixelated" }}
                    />
                    <button
                      onClick={() => { setColorPickerImage(null); setColorPickerCanvas(null); }}
                      className="mt-1 text-xs text-danger hover:text-danger"
                    >
                      Clear image
                    </button>
                  </div>
                )}
              </div>
            </div>
            {form.colors.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-3">
                <span className="text-[10px] text-foreground/70 w-full">Selected colors — click ✕ to delete:</span>
                {form.colors.map((c) => {
                  const inLibrary = (siteConfig.catalog_options?.colors ?? []).some(
                    (cc) => cc.name.toLowerCase() === c,
                  );
                  return (
                    <span key={c} className="flex items-center gap-1.5 px-2.5 py-0.5 bg-primary/10 rounded-full text-[10px]">
                      <span className="w-3 h-3 rounded-full border border-primary/20 inline-block" style={{ backgroundColor: colorSwatch(c) }} />
                      {c}
                      {!inLibrary && (
                        <button
                          onClick={() => saveColorToLibrary(c)}
                          className="text-gold-deep hover:underline"
                          title="Save to the site color library (reusable on all products)"
                        >
                          Save
                        </button>
                      )}
                      <button
                        onClick={() => removeColor(c)}
                        className="text-danger hover:opacity-80 font-bold"
                        title="Delete this color from the product"
                      >
                        ✕
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          {/* Color Images — assign gallery images to colors + swatch hex */}
          {form.colors.length > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <AdminTooltip content="Assign a gallery image to each color so the product page shows the right photo when a customer selects a color. The hex input sets the swatch dot color shown in the picker." dismissKey="color-images">
                  <label className="text-xs font-medium text-primary">Color Images</label>
                </AdminTooltip>
              </div>
              <div className="space-y-2">
                {form.colors.map((color) => {
                  const tint = form.colorTints?.[color] ?? "";
                  const perColor = form.mockupImagesByColor?.[color] ?? {};
                  return (
                    <div key={color} className="bg-warm-sand/30 rounded-lg px-3 py-2 space-y-2">
                      {/* Swatch hex + clear */}
                      <div className="flex items-center gap-3">
                        <span className="w-20 capitalize text-xs font-medium shrink-0">{color}</span>
                        <input
                          type="color"
                          value={tint || "#cccccc"}
                          onChange={(e) => setColorTint(color, e.target.value)}
                          className="w-9 h-9 rounded-lg border-2 border-primary/20 cursor-pointer hover:border-gold transition-colors shrink-0"
                          title={`Swatch color for ${color}`}
                        />
                        <input
                          type="text"
                          value={tint}
                          onChange={(e) => setColorTint(color, e.target.value)}
                          placeholder="#000000"
                          className="w-24 px-2 py-1.5 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-xs font-mono"
                        />
                        {tint && (
                          <button onClick={() => clearColorTint(color)} className="text-danger hover:text-danger text-xs shrink-0" title="Clear swatch color">✕</button>
                        )}
                      </div>
                      {/* Per-color photo row — assign gallery images to colors */}
                      <div className="flex items-start gap-2 flex-wrap">
                        <span className="w-20 text-[10px] text-foreground/80 shrink-0 pt-0.5">Images</span>
                        {(["front", "back", "sleeve", "sideL", "sideR"] as const).map((view) => {
                          const photo = perColor[view];
                          return (
                            <div key={view} className="flex items-center gap-1">
                              <div className="relative w-12 h-12 rounded-lg overflow-hidden bg-white border border-primary/10 shrink-0">
                                {photo ? (
                                  /* eslint-disable-next-line @next/next/no-img-element */
                                  <img src={photo} alt={`${color} ${view}`} className="w-full h-full object-cover" />
                                ) : (
                                  <div className="w-full h-full flex items-center justify-center text-[8px] text-foreground/70 capitalize">
                                    {view === "sideL" ? "Left" : view === "sideR" ? "Right" : view}
                                  </div>
                                )}
                              </div>
                              <div className="flex flex-col gap-0.5">
                                {/* Visual photo picker — click a thumbnail to assign it to this view */}
                                <div className="flex gap-0.5 flex-wrap max-w-[120px]">
                                  {form.images.length === 0 && (
                                    <span className="text-[8px] text-foreground/70">no gallery images</span>
                                  )}
                                  {form.images.map((url, i) => (
                                    <button
                                      key={url}
                                      type="button"
                                      onClick={() => setPerColorImage(color, view, url)}
                                      title={`Use image ${i + 1} for ${color} ${view}`}
                                      className={"w-6 h-6 rounded overflow-hidden border transition-all " + (
                                        photo === url
                                          ? "border-gold ring-1 ring-gold scale-110"
                                          : "border-primary/15 hover:border-gold opacity-70 hover:opacity-100"
                                      )}
                                    >
                                      {/* eslint-disable-next-line @next/next/no-img-element */}
                                      <img src={url} alt={`img ${i + 1}`} className="w-full h-full object-cover" />
                                    </button>
                                  ))}
                                </div>
                                {photo && (
                                  <button onClick={() => removePerColorImage(color, view)} className="text-[9px] text-danger hover:text-danger text-left">
                                    remove
                                  </button>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        <p className="text-[9px] text-foreground/70 w-full">
                          Click a thumbnail to assign it to this color. The front image is shown on the product page when this color is selected. Upload photos in the Image Manager first.
                        </p>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Modifier Images — assign a background per modifier, like Color Images */}
          {(form.modifiers?.length ?? 0) > 0 && (
            <div>
              <div className="flex items-center gap-2 mb-2">
                <AdminTooltip content="Assign a background image to a modifier. When a customer picks that modifier in the customizer, this is the image they see — for items where the modifier adds something printed on top of a plain background." dismissKey="modifier-images">
                  <label className="text-xs font-medium text-primary">Modifier Images</label>
                </AdminTooltip>
              </div>
              <div className="space-y-2">
                {(form.modifiers ?? []).map((mod) => {
                  const perModifier = form.mockupImagesByModifier?.[mod.name] ?? {};
                  return (
                    <div key={mod.id} className="bg-warm-sand/30 rounded-lg px-3 py-2 space-y-2">
                      <div className="flex items-center gap-3">
                        <span className="text-xs font-medium">{mod.name || "(unnamed modifier)"}</span>
                        {!mod.name && (
                          <span className="text-[10px] text-danger">Name it above to assign images</span>
                        )}
                      </div>
                      {mod.name && (
                        <div className="flex items-start gap-2 flex-wrap">
                          <span className="w-20 text-[10px] text-foreground/80 shrink-0 pt-0.5">Images</span>
                          {PRODUCT_PHOTO_VIEWS.map((view) => {
                            const photo = perModifier[view];
                            return (
                              <div key={view} className="flex items-center gap-1">
                                <div className="relative w-12 h-12 rounded-lg overflow-hidden bg-white border border-primary/10 shrink-0">
                                  {photo ? (
                                    /* eslint-disable-next-line @next/next/no-img-element */
                                    <img src={photo} alt={`${mod.name} ${view}`} className="w-full h-full object-cover" />
                                  ) : (
                                    <div className="w-full h-full flex items-center justify-center text-[8px] text-foreground/70 capitalize">
                                      {PRODUCT_PHOTO_VIEW_LABELS[view]}
                                    </div>
                                  )}
                                </div>
                                <div className="flex flex-col gap-0.5">
                                  <div className="flex gap-0.5 flex-wrap max-w-[120px]">
                                    {form.images.length === 0 && (
                                      <span className="text-[8px] text-foreground/70">no gallery images</span>
                                    )}
                                    {form.images.map((url, i) => (
                                      <button
                                        key={url}
                                        type="button"
                                        onClick={() => setPerModifierImage(mod.name, view, url)}
                                        title={`Use image ${i + 1} for ${mod.name} ${PRODUCT_PHOTO_VIEW_LABELS[view]}`}
                                        className={"w-6 h-6 rounded overflow-hidden border transition-all " + (
                                          photo === url
                                            ? "border-gold ring-1 ring-gold scale-110"
                                            : "border-primary/15 hover:border-gold opacity-70 hover:opacity-100"
                                        )}
                                      >
                                        {/* eslint-disable-next-line @next/next/no-img-element */}
                                        <img src={url} alt={`img ${i + 1}`} className="w-full h-full object-cover" />
                                      </button>
                                    ))}
                                  </div>
                                  {photo && (
                                    <button onClick={() => removePerModifierImage(mod.name, view)} className="text-[9px] text-danger hover:text-danger text-left">
                                      remove
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                          <p className="text-[9px] text-foreground/70 w-full">
                            Click a thumbnail to make it the background for this modifier. Only products with a
                            matching modifier name in the customizer use it.
                          </p>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* Tags */}
          <div>
            <label className="block text-xs font-medium text-primary mb-1">Tags</label>
            <div className="flex flex-wrap gap-1.5 mb-2">
              {form.tags.map((tag) => (
                <span key={tag} className="flex items-center gap-1 px-2.5 py-1 bg-primary/10 text-primary rounded-full text-xs">
                  {tag}
                  <button onClick={() => removeTag(tag)} className="hover:text-danger">&times;</button>
                </span>
              ))}
            </div>
            <div className="flex gap-2">
              <input
                type="text"
                value={newTag}
                onChange={(e) => setNewTag(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addTag(); } }}
                placeholder="Add tag..."
                className="flex-1 px-3 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
              />
              <button
                onClick={addTag}
                disabled={!newTag.trim()}
                className="px-4 py-2 bg-primary/10 text-primary rounded-xl text-sm font-medium hover:bg-primary/20 transition-colors disabled:opacity-50"
              >
                Add
              </button>
            </div>
          </div>

          {/* Product Add-ons — modular per-product control */}
          <div>
            <div className="flex items-center gap-2 mb-2">
              <AdminTooltip content="Add-ons customers can toggle in the customizer. Uncheck standard ones that don't apply to this product, edit any price, or add your own. Remove all to offer no add-ons." dismissKey="product-addons">
                <label className="text-xs font-medium text-primary">
                  Add-ons for this product ({workingAddons.length})
                </label>
              </AdminTooltip>
              {form.productAddons === undefined && (
                <span className="text-[10px] text-foreground/80 italic">using site defaults</span>
              )}
            </div>

            {/* Standard add-ons */}
            <div className="space-y-1 mb-3">
              {standardAddons.map((std) => {
                const active = workingAddons.find((a) => a.id === std.id);
                return (
                  <div key={std.id} className="flex items-center gap-2 bg-warm-sand/30 rounded-lg px-3 py-2 text-sm">
                    <input
                      type="checkbox"
                      checked={!!active}
                      onChange={() => toggleStandardAddon(std.id, std.name)}
                      className="accent-gold w-4 h-4 shrink-0"
                    />
                    <span className="flex-1">{std.name}</span>
                    {active && (
                      <>
                        <span className="text-foreground/80">$</span>
                        <input
                          type="number" step="0.01" min="0" value={active.price}
                          onChange={(e) => updateAddon(std.id, "price", parseFloat(e.target.value) || 0)}
                          className="w-20 px-2 py-1 rounded-lg border border-primary/10 bg-white text-sm text-right focus:border-gold outline-none"
                        />
                      </>
                    )}
                  </div>
                );
              })}
            </div>

            {/* Custom add-ons */}
            <div className="space-y-2">
              {customAddons.map((a) => (
                <div key={a.id} className="flex items-center gap-2 bg-warm-sand/30 rounded-lg px-3 py-2 text-sm">
                  <input type="text" value={a.name} placeholder="Add-on name"
                    onChange={(e) => updateAddon(a.id, "name", e.target.value)}
                    className="flex-1 px-2 py-1 rounded-lg border border-primary/10 bg-white text-sm focus:border-gold outline-none" />
                  <span className="text-foreground/80">$</span>
                  <input type="number" step="0.01" min="0" value={a.price}
                    onChange={(e) => updateAddon(a.id, "price", parseFloat(e.target.value) || 0)}
                    className="w-20 px-2 py-1 rounded-lg border border-primary/10 bg-white text-sm text-right focus:border-gold outline-none" />
                  <button onClick={() => removeAddon(a.id)} className="text-danger hover:text-danger text-xs">✕</button>
                </div>
              ))}
              <button
                onClick={addCustomAddon}
                className="w-full py-2 border-2 border-dashed border-primary/20 rounded-xl text-xs text-foreground/80 hover:border-primary/40 transition-colors"
              >
                + Add Custom Add-on
              </button>
            </div>

            {form.productAddons !== undefined && (
              <button onClick={() => updateField("productAddons", undefined)} className="mt-2 text-xs text-foreground/80 hover:text-gold-deep transition-colors">
                Reset to site defaults
              </button>
            )}
          </div>

          {/* Modifiers — add-ons with pricing model + text/file inputs (Phase 3) */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-primary">
                Modifiers ({(form.modifiers ?? []).length} configured)
              </label>
            </div>
            <p className="text-xs text-foreground/70 mb-3">
              Modifiers are add-ons that adjust price and can collect customer input.
              &quot;Fixed&quot; = dollar amount; &quot;Percent&quot; = % of base price.
              Input types: Toggle (price only), Text (e.g. name/number, engraving), File (e.g. custom artwork upload).
              Takes precedence over the legacy Add-ons section above.
            </p>

            {/* Task 1 — pick a whole set instead of rebuilding it row by row.
                Options are the set names already used across the catalogue. */}
            {knownModifierSets.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 mb-3">
                <label htmlFor="modifier-set" className="text-[11px] font-medium text-primary">
                  Apply an existing set
                </label>
                <select
                  id="modifier-set"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) applyModifierSet(e.target.value);
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-primary/20 bg-white text-xs text-foreground focus:border-gold outline-none max-w-[280px]"
                >
                  <option value="">Choose a set…</option>
                  {knownModifierSets.map((set) => (
                    <option key={set.name} value={set.name}>
                      {set.name} ({set.choices.length})
                    </option>
                  ))}
                </select>
                <span className="text-[10px] text-foreground/70">
                  adds its choices below, skipping any this product already has
                </span>
              </div>
            )}

            {/* The Group field offers the names that already exist, so the same
                set stops being spelled three different ways. Free text still
                works — a datalist suggests, it does not restrict. */}
            <datalist id="modifier-set-names">
              {knownModifierSets.map((set) => (
                <option key={set.name} value={set.name} />
              ))}
            </datalist>
            <div className="space-y-2 mb-3">
              {(form.modifiers ?? []).map((mod, idx) => (
                <div key={mod.id} className="bg-warm-sand/30 rounded-lg p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={mod.name}
                      onChange={(e) => {
                        const mods = [...(form.modifiers ?? [])];
                        mods[idx] = { ...mod, name: e.target.value };
                        updateField("modifiers", mods);
                      }}
                      placeholder="Modifier name"
                      className="flex-1 px-2 py-1 rounded border border-primary/10 bg-white text-sm focus:border-gold outline-none"
                    />
                    <select
                      value={mod.priceType}
                      onChange={(e) => {
                        const mods = [...(form.modifiers ?? [])];
                        mods[idx] = { ...mod, priceType: e.target.value as "fixed" | "percentage" };
                        updateField("modifiers", mods);
                      }}
                      className="w-24 px-2 py-1 rounded border border-primary/10 bg-white text-xs focus:border-gold outline-none"
                    >
                      <option value="fixed">$ Fixed</option>
                      <option value="percentage">% Percent</option>
                    </select>
                    <input
                      type="number"
                      step="0.01"
                      min="0"
                      value={mod.price}
                      onChange={(e) => {
                        const mods = [...(form.modifiers ?? [])];
                        mods[idx] = { ...mod, price: parseFloat(e.target.value) || 0 };
                        updateField("modifiers", mods);
                      }}
                      className="w-20 px-2 py-1 rounded border border-primary/10 bg-white text-sm text-right focus:border-gold outline-none"
                    />
                    <button
                      onClick={() => {
                        const mods = (form.modifiers ?? []).filter((_, i) => i !== idx);
                        updateField("modifiers", mods);
                      }}
                      className="text-danger hover:text-danger text-xs px-2"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <select
                      value={mod.inputType ?? "toggle"}
                      onChange={(e) => {
                        const mods = [...(form.modifiers ?? [])];
                        mods[idx] = { ...mod, inputType: e.target.value as "toggle" | "text" | "file" };
                        updateField("modifiers", mods);
                      }}
                      className="w-28 px-2 py-1 rounded border border-primary/10 bg-white text-xs focus:border-gold outline-none"
                    >
                      <option value="toggle">Toggle</option>
                      <option value="text">Text input</option>
                      <option value="file">File upload</option>
                    </select>
                    <input
                      type="text"
                      value={mod.group ?? ""}
                      onChange={(e) => {
                        const mods = [...(form.modifiers ?? [])];
                        mods[idx] = { ...mod, group: e.target.value };
                        updateField("modifiers", mods);
                      }}
                      list="modifier-set-names"
                      placeholder="Group (e.g. Add-ons)"
                      className="w-28 px-2 py-1 rounded border border-primary/10 bg-white text-xs focus:border-gold outline-none"
                      title="Optional group name — modifiers sharing a group render together in the customizer."
                    />
                    {(mod.inputType === "text" || mod.inputType === "file") && (
                      <input
                        type="text"
                        value={mod.inputLabel ?? ""}
                        onChange={(e) => {
                          const mods = [...(form.modifiers ?? [])];
                          mods[idx] = { ...mod, inputLabel: e.target.value };
                          updateField("modifiers", mods);
                        }}
                        placeholder="Input label (e.g. Enter name/number)"
                        className="flex-1 px-2 py-1 rounded border border-primary/10 bg-white text-xs focus:border-gold outline-none"
                      />
                    )}
                  </div>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const mods = [...(form.modifiers ?? []), { id: crypto.randomUUID(), name: "", priceType: "fixed" as const, price: 0, inputType: "toggle" as const }];
                updateField("modifiers", mods);
              }}
              className="w-full py-2 border-2 border-dashed border-primary/20 rounded-xl text-xs text-foreground/80 hover:border-primary/40 transition-colors"
            >
              + Add Modifier
            </button>
            {form.modifiers !== undefined && (
              <button onClick={() => updateField("modifiers", undefined)} className="mt-2 text-xs text-foreground/80 hover:text-gold-deep transition-colors">
                Reset to site defaults
              </button>
            )}
          </div>

          {/* Design Pinning — select which designs are printable on this product */}
          <div>
            <div className="flex items-center gap-2 mb-2">
              <AdminTooltip content="Select which designs customers can print on this product. The number you may pin is the site's design limit (Settings → Store Settings, default 25). These designs appear first in the customizer library when this product is selected. Designs tagged with this product's category are pinned automatically on a new product." dismissKey="product-designs">
                <label className="text-xs font-medium text-primary">
                  Printable Designs ({form.designAssets?.length ?? 0} selected)                <span className="ml-2 text-[10px] text-foreground/60">sort:</span>
                <select
                  value={designSort}
                  onChange={(e) => setDesignSort(e.target.value as typeof designSort)}
                  aria-label="Sort designs"
                  className="px-1.5 py-0.5 rounded border border-primary/20 bg-white text-[10px] text-foreground"
                >
                  <option value="name-asc">A to Z</option>
                  <option value="name-desc">Z to A</option>
                  <option value="newest">Newest</option>
                  <option value="oldest">Oldest</option>
                </select>
                </label>
              </AdminTooltip>
            </div>

            {/* Task 3 — a "Design Your Own" product takes the customer's own
                artwork, so the printable-design controls are replaced by an
                upload. The file is stored and attached to THIS product
                (DesignAsset.productId), which is what the customizer reads. */}
            {takesCustomerArtwork ? (
              <div className="rounded-xl border border-primary/20 bg-warm-sand/20 p-3 space-y-2">
                <p className="text-[11px] text-foreground/80">
                  This product is in <strong>Design Your Own</strong>, so customers bring their
                  own artwork instead of choosing from the design library. Upload the design here
                  and it is attached to this product only.
                </p>
                <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg border-2 border-dashed border-primary/20 cursor-pointer hover:border-primary/40 transition-colors text-xs text-foreground">
                  {ownDesignUploading ? "Uploading…" : "Upload the design file"}
                  <input
                    type="file"
                    accept="image/*"
                    disabled={ownDesignUploading}
                    className="hidden"
                    onChange={async (e) => {
                      const file = e.target.files?.[0];
                      e.target.value = "";
                      if (file) await handleOwnDesignUpload(file);
                    }}
                  />
                </label>
                {(form.designAssets ?? []).length > 0 && (
                  <p className="text-[11px] text-foreground/70">
                    Attached: {(form.designAssets ?? []).map((a) => a.name).join(", ")}
                  </p>
                )}
                {designNote && <p className="text-[11px] text-foreground">{designNote}</p>}
              </div>
            ) : (
              <>
                {allDesigns.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <button
                  type="button"
                  onClick={() => autoPinForCategory(form.categoryId)}
                  disabled={!form.categoryId}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium border border-primary/20 text-foreground hover:border-gold hover:text-gold-deep disabled:opacity-40 transition-colors"
                >
                  {matchingDesignCount > 0
                    ? `Pin this category's designs (${matchingDesignCount})`
                    : "Pin this category's designs"}
                </button>
                <button
                  type="button"
                  onClick={refreshPinned}
                  disabled={(form.designAssets?.length ?? 0) === 0}
                  className="px-2.5 py-1 rounded-lg text-[11px] font-medium border border-primary/20 text-foreground hover:border-gold hover:text-gold-deep disabled:opacity-40 transition-colors"
                >
                  Refresh pinned from library
                </button>
                {designNote && <span className="text-[11px] text-foreground/70">{designNote}</span>}
              </div>
            )}
            {/* Group selection as a dropdown: a whole design group in one pick,
                with the count so an empty group is obvious before choosing it. */}
            {allDesigns.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 mb-2">
                <label htmlFor="design-group" className="text-[11px] font-medium text-primary">
                  Add a design group
                </label>
                <select
                  id="design-group"
                  value=""
                  onChange={(e) => {
                    if (e.target.value) applyDesignGroup(e.target.value);
                  }}
                  className="px-2.5 py-1.5 rounded-lg border border-primary/20 bg-white text-xs text-foreground focus:border-gold outline-none max-w-[260px]"
                >
                  <option value="">Choose a group…</option>
                  {designGroups.map((group) => (
                    <option key={group.label} value={group.label}>
                      {group.label}
                      {group.count > 0 ? ` (${group.count})` : " (no designs yet)"}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {allDesigns.length === 0 ? (
              <p className="text-xs text-foreground/70">No designs available. Add designs in the Designs tab first.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5 max-h-32 overflow-y-auto p-1">
                {sortedDesigns.slice(0, 50).map((d) => {
                  const selected = form.designAssets?.some((a) => a.id === d.id);
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => pinDesignManually(d)}
                      className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium border transition-all ${
                        selected
                          ? "bg-gold/10 border-gold/30 text-gold-deep"
                          : "bg-warm-sand/30 border-transparent text-foreground hover:border-primary/20"
                      }`}
                    >
                      <Image
                        src={d.image_url}
                        alt={designAssetLabel(d)}
                        width={20}
                        height={20}
                        className="rounded object-cover shrink-0"
                      />
                      <span className="truncate max-w-[120px]">{designAssetLabel(d)}</span>
                    </button>
                  );
                })}
              </div>
            )}
              </>
            )}
          </div>

          {/* Single-design constraint */}
          <div>
            <AdminTooltip content="When enabled, customers pick only ONE design for this item (a single image — the Name/Number text tool is hidden). Use for items that can only take one printed design." dismissKey="single-design">
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="checkbox"
                  checked={!!form.singleDesign}
                  onChange={(e) => updateField("singleDesign", e.target.checked ? true : undefined)}
                  className="accent-gold"
                />
                Limit to one design per item
              </label>
            </AdminTooltip>
          </div>

          {/* Product Attributes — optional visual specs (bg, shape, border, custom fields) */}
          <div>
            <div className="flex items-center gap-2 mb-2">
              <AdminTooltip content="Optional visual attributes shown on the product page. Leave fields empty to hide them. Custom key-value pairs can hold any extra spec (e.g. material, grommets)." dismissKey="product-attrs">
                <label className="text-xs font-medium text-primary">Product Attributes (optional)</label>
              </AdminTooltip>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[10px] font-medium text-foreground mb-1">Background Color</label>
                <div className="flex gap-1 items-center">
                  <input
                    type="color"
                    value={form.attributes?.backgroundColor ?? "#ffffff"}
                    onChange={(e) => updateField("attributes", { ...form.attributes, backgroundColor: e.target.value })}
                    className="w-8 h-8 rounded-lg border border-primary/20 cursor-pointer shrink-0"
                  />
                  <input
                    type="text"
                    value={form.attributes?.backgroundColor ?? ""}
                    onChange={(e) => updateField("attributes", { ...form.attributes, backgroundColor: e.target.value || undefined })}
                    placeholder="#1E4D4F"
                    className="flex-1 px-2 py-1.5 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-xs font-mono"
                  />
                </div>
              </div>
              <div>
                <label className="block text-[10px] font-medium text-foreground mb-1">Patch Shape</label>
                <select
                  value={form.attributes?.patchShape ?? ""}
                  onChange={(e) => updateField("attributes", { ...form.attributes, patchShape: e.target.value || undefined })}
                  className="w-full px-2 py-1.5 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-xs"
                >
                  <option value="">—</option>
                  <option value="circle">Circle</option>
                  <option value="square">Square</option>
                  <option value="rounded">Rounded</option>
                  <option value="oval">Oval</option>
                </select>
              </div>
              <div>
                <label className="block text-[10px] font-medium text-foreground mb-1">Border Style</label>
                <select
                  value={form.attributes?.borderStyle ?? ""}
                  onChange={(e) => updateField("attributes", { ...form.attributes, borderStyle: e.target.value || undefined })}
                  className="w-full px-2 py-1.5 rounded-lg border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-xs"
                >
                  <option value="">—</option>
                  <option value="none">None</option>
                  <option value="solid">Solid</option>
                  <option value="dashed">Dashed</option>
                  <option value="dotted">Dotted</option>
                </select>
              </div>
            </div>
            {/* Custom key-value pairs */}
            <div className="mt-3">
              <label className="block text-[10px] font-medium text-foreground mb-1">Custom Fields</label>
              <div className="space-y-1">
                {(form.attributes?.customFields ?? []).map((f, i) => (
                  <div key={i} className="flex items-center gap-2">
                    <input type="text" value={f.key} placeholder="Key" onChange={(e) => {
                      const fields = [...(form.attributes?.customFields ?? [])];
                      fields[i] = { ...fields[i], key: e.target.value };
                      updateField("attributes", { ...form.attributes, customFields: fields });
                    }} className="flex-1 px-2 py-1 rounded-lg border border-primary/20 focus:border-gold outline-none text-xs" />
                    <input type="text" value={f.value} placeholder="Value" onChange={(e) => {
                      const fields = [...(form.attributes?.customFields ?? [])];
                      fields[i] = { ...fields[i], value: e.target.value };
                      updateField("attributes", { ...form.attributes, customFields: fields });
                    }} className="flex-1 px-2 py-1 rounded-lg border border-primary/20 focus:border-gold outline-none text-xs" />
                    <button onClick={() => {
                      const fields = (form.attributes?.customFields ?? []).filter((_, j) => j !== i);
                      updateField("attributes", { ...form.attributes, customFields: fields.length > 0 ? fields : undefined });
                    }} className="text-danger hover:text-danger text-xs shrink-0">✕</button>
                  </div>
                ))}
                <button onClick={() => {
                  const fields = [...(form.attributes?.customFields ?? []), { key: "", value: "" }];
                  updateField("attributes", { ...form.attributes, customFields: fields });
                }} className="text-xs text-gold-deep hover:text-gold-deep transition-colors">+ Add field</button>
              </div>
            </div>
          </div>

          {/* Images */}
          <div>
            <label className="block text-xs font-medium text-primary mb-2">
              Images ({form.images.length})
            </label>
            {uploadError && (
              <p className="text-xs text-danger mb-2">{uploadError}</p>
            )}
            <div className="flex flex-wrap gap-3 mb-2">
              {form.images.map((url) => (
                <div key={url} className="relative group">
                  <Image
                    src={url}
                    alt=""
                    width={80}
                    height={80}
                    className="rounded-xl object-cover border border-warm-sand"
                  />
                  <button
                    onClick={() => removeImage(url)}
                    className="absolute -top-1.5 -right-1.5 bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs opacity-0 group-hover:opacity-100 transition-opacity"
                  >
                    &times;
                  </button>
                </div>
              ))}
            </div>
            <label className="inline-flex items-center gap-2 px-4 py-2.5 border-2 border-dashed border-primary/20 rounded-xl cursor-pointer hover:border-primary/40 transition-colors text-sm text-foreground">
              {uploading ? `Uploading ${Math.round(uploadProgress)}%...` : "Choose Image"}
              <input
                type="file"
                accept="image/*"
                onChange={handleImageUpload}
                disabled={uploading}
                className="hidden"
              />
            </label>

            {/* Reuse a photo that already exists instead of uploading it again. */}
            {libraryPhotos.length > 0 && (
              <div className="mt-3">
                <button
                  type="button"
                  onClick={() => setGalleryPickerOpen((v) => !v)}
                  className="text-xs font-medium text-gold-deep hover:underline"
                >
                  {galleryPickerOpen ? "Close the library" : "Add from the photo library"}
                </button>

                {galleryPickerOpen && (
                  <div className="mt-2 rounded-xl border border-primary/20 bg-warm-sand/20 p-3">
                    <div className="flex items-center gap-2 flex-wrap mb-2">
                      <input
                        type="search"
                        value={galleryQuery}
                        onChange={(e) => setGalleryQuery(e.target.value)}
                        placeholder="Search blanks, colours, tags…"
                        aria-label="Search the photo library"
                        className="flex-1 min-w-[160px] px-2.5 py-1.5 rounded-lg border border-primary/20 bg-white focus:border-gold outline-none text-xs"
                      />
                      <button
                        type="button"
                        onClick={addGalleryPicks}
                        disabled={galleryPicked.length === 0}
                        className="px-3 py-1.5 rounded-lg text-xs font-medium bg-gold text-on-gold hover:bg-gold-light disabled:opacity-40 transition-colors"
                      >
                        Add {galleryPicked.length > 0 ? galleryPicked.length : ""} to gallery
                      </button>
                    </div>
                    <div className="grid grid-cols-3 sm:grid-cols-5 gap-2 max-h-56 overflow-y-auto">
                      {galleryCandidates.slice(0, 40).map((photo) => {
                        const on = galleryPicked.includes(photo.image_url);
                        return (
                          <button
                            key={photo.id}
                            type="button"
                            aria-pressed={on}
                            onClick={() =>
                              setGalleryPicked((prev) =>
                                on ? prev.filter((u) => u !== photo.image_url) : [...prev, photo.image_url],
                              )
                            }
                            className={`rounded-lg overflow-hidden border-2 text-left transition-colors ${
                              on ? "border-gold" : "border-transparent hover:border-primary/30"
                            }`}
                          >
                            <Image
                              src={photo.image_url}
                              alt={`${photo.name}${photo.view ? ` — ${PRODUCT_PHOTO_VIEW_LABELS[photo.view]}` : ""}`}
                              width={120}
                              height={120}
                              className="w-full h-20 object-contain bg-white"
                            />
                            <span className="block px-1 py-0.5 text-[9px] text-foreground/70 truncate">
                              {photo.name}
                              {photo.color ? ` · ${photo.color}` : ""}
                            </span>
                          </button>
                        );
                      })}
                      {galleryCandidates.length === 0 && (
                        <p className="col-span-full text-xs text-foreground/70">
                          Nothing in the library matches. Add photos in the Product Photos tab.
                        </p>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Save */}
          <div className="space-y-2 pt-2">
            {saveError && (
              <div className="bg-red-50 text-red-600 rounded-xl p-3 text-sm flex items-center justify-between">
                <span>{saveError}</span>
                <button onClick={() => setSaveError(null)} className="text-danger hover:text-danger ml-2">&times;</button>
              </div>
            )}
            <div className="flex gap-3">
              <button
                onClick={handleSave}
                disabled={saving}
                className="px-6 py-2.5 bg-gold text-on-gold rounded-xl font-semibold hover:bg-gold-light transition-colors disabled:opacity-50 btn-tactile btn-gold-tactile"
              >
                {saving ? "Saving..." : editing?.id ? "Update Product" : "Create Product"}
              </button>
              <button
                onClick={resetForm}
                className="px-4 py-2.5 text-sm text-foreground hover:text-primary transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
