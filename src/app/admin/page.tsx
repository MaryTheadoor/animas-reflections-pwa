"use client";

import { useState, useEffect, useCallback, Fragment, Component, type ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { doc, getDoc, setDoc, deleteDoc, collection, getDocs, query, orderBy, limit } from "firebase/firestore";
import { ref, uploadBytesResumable, getDownloadURL, deleteObject } from "firebase/storage";
import { httpsCallable } from "firebase/functions";
import { db, storage, functions } from "@/lib/firebase";
import { stripUndefined } from "@/lib/firestore-utils";
import { confirmServerWrite, SERVER_WRITE_NOT_CONFIRMED } from "@/lib/server-write";
import { useAuth, RequireAdmin } from "@/context/auth-context";
import { SITE } from "@/lib/content";
import ProductManager from "@/components/admin/product-manager";
import CategoryManager from "@/components/admin/category-manager";
import SeoManager from "@/components/admin/seo-manager";
import ThemeEditor from "@/components/admin/theme-editor";
import CopyEditor from "@/components/admin/copy-editor";
import { useSiteConfigLoading } from "@/hooks/useSiteConfig";
import ImageManager from "@/components/admin/image-manager";
import ProductPhotoManager from "@/components/admin/product-photo-manager";
import HelpGuide from "@/components/admin/help-guide";
import OrderFulfillment from "@/components/admin/order-fulfillment";
import {
  formatDate,
  formatMoney,
  mergeOrders,
  parseOrderMirror,
  statusClass,
  toDate,
  type AdminOrder,
  type OrderMirror,
  type SquareOrder,
} from "@/components/admin/order-model";
import type { ManagedCategory, DesignAsset } from "@/types";
import { designAssetLabel } from "@/lib/design-assets";
import { designMatchesCategory } from "@/lib/design-category";
import PlaceholderImage from "@/components/ui/placeholder-image";
import { DismissedTooltipsCount } from "@/components/ui/admin-tooltip";
import { useNewOrderAlerts } from "@/hooks/useNewOrderAlerts";
import NotificationCentre from "@/components/admin/notification-centre";

class ErrorBoundary extends Component<{ children: ReactNode }, { error: string | null }> {
  constructor(props: { children: ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error: error.message };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="flex items-center justify-center min-h-screen bg-cream">
          <div className="text-center p-8">
            <h1 className="text-xl font-bold font-display mb-4">Dashboard Error</h1>
            <p className="text-danger text-sm mb-4 font-mono">{this.state.error}</p>
            <button onClick={() => { this.setState({ error: null }); window.location.reload(); }}
              className="px-6 py-3 bg-gold text-on-gold rounded-2xl font-semibold">
              Reload Dashboard
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

interface SiteConfigData {
  shipping_tier_stickers: number;
  shipping_tier_apparel: number;
  free_shipping_threshold: number;
  addon_price: number;
  design_pin_limit: number;
  catalog_options?: {
    colors?: { name: string; hex: string }[];
    sizes?: string[];
    productTypes?: { value: string; label: string }[];
    customOptionNames?: string[];
  };
  addon_defaults?: {
    defaultPriceType?: "fixed" | "percentage";
    defaultPrice?: number;
    standardAddons?: { id: string; name: string; priceType: "fixed" | "percentage"; price: number }[];
  };
  customer_fields?: {
    id: string;
    label: string;
    type: "text" | "email" | "tel" | "select";
    required: boolean;
    placeholder?: string;
    squareMapping?: string;
  }[];
}

const DEFAULT_CONFIG: SiteConfigData = {
  shipping_tier_stickers: 3.0,
  shipping_tier_apparel: 7.5,
  free_shipping_threshold: 100.0,
  addon_price: 5.0,
  design_pin_limit: 25,
  catalog_options: {
    colors: [
      { name: "Black", hex: "#000000" },
      { name: "White", hex: "#FFFFFF" },
      { name: "Navy", hex: "#1E3A5F" },
      { name: "Heather Grey", hex: "#9CA3AF" },
      { name: "Charcoal", hex: "#4B5563" },
      { name: "Royal Blue", hex: "#2563EB" },
      { name: "Red", hex: "#DC2626" },
      { name: "Forest Green", hex: "#166534" },
      { name: "Maroon", hex: "#7F1D1D" },
      { name: "Sand", hex: "#D4A574" },
    ],
    sizes: ["XS", "S", "M", "L", "XL", "2XL", "3XL", "4XL"],
    productTypes: [
      { value: "apparel", label: "Apparel" },
      { value: "sticker", label: "Sticker / Slap" },
      { value: "sign", label: "Wood Sign" },
      { value: "jewelry", label: "Jewelry" },
      { value: "accessory", label: "Accessory" },
      { value: "other", label: "Other" },
    ],
    customOptionNames: [],
  },
  addon_defaults: {
    defaultPriceType: "fixed",
    defaultPrice: 5.0,
    standardAddons: [
      { id: "back_print", name: "Back Print", priceType: "fixed", price: 5.0 },
      { id: "sleeve_print", name: "Sleeve Print", priceType: "fixed", price: 5.0 },
      { id: "personalization", name: "Name/Number", priceType: "fixed", price: 5.0 },
    ],
  },
  customer_fields: [
    { id: "firstName", label: "First Name", type: "text", required: true, squareMapping: "firstName" },
    { id: "lastName", label: "Last Name", type: "text", required: false, squareMapping: "lastName" },
    { id: "email", label: "Email", type: "email", required: true, squareMapping: "email" },
    { id: "phone", label: "Phone", type: "tel", required: false, squareMapping: "phone" },
    { id: "address", label: "Street Address", type: "text", required: true, squareMapping: "address.addressLine1" },
    { id: "city", label: "City", type: "text", required: true, squareMapping: "address.locality" },
    { id: "state", label: "State", type: "text", required: false, squareMapping: "address.administrativeDistrictLevel1" },
    { id: "zip", label: "ZIP Code", type: "text", required: true, squareMapping: "address.postalCode" },
  ],
};

function DashboardContent() {
  const { user, logout } = useAuth();
  const [tab, setTab] = useState<"products" | "categories" | "seo" | "settings" | "designs" | "images" | "photos" | "orders" | "users" | "admins" | "theme" | "help">("products");
  const siteConfigLoading = useSiteConfigLoading();
  const [config, setConfig] = useState<SiteConfigData>(DEFAULT_CONFIG);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [designs, setDesigns] = useState<DesignAsset[]>([]);
  const [uploading, setUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [designCategory, setDesignCategory] = useState("");
  const [designName, setDesignName] = useState("");
  const [designDescription, setDesignDescription] = useState("");
  const [designTags, setDesignTags] = useState("");
  /**
   * Real category ids this design belongs to. This is the MACHINE link: a new
   * product in one of these categories pins the design automatically. The free
   * text label above stays because it is what customers search by, and it still
   * matches by name for designs created before this field existed.
   */
  const [designCategoryIds, setDesignCategoryIds] = useState<string[]>([]);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  /** Set when the form is editing an existing design rather than creating one. */
  const [editingDesignId, setEditingDesignId] = useState<string | null>(null);
  const [uploadSuccess, setUploadSuccess] = useState(false);
  const [adminEmails, setAdminEmails] = useState<string[]>([]);
  const [newAdminEmail, setNewAdminEmail] = useState("");
  const [managedCategories, setManagedCategories] = useState<ManagedCategory[]>([]);

  const loadDesigns = useCallback(async () => {
    try {
      const snap = await getDocs(collection(db, "designs"));
      const items: DesignAsset[] = [];
      snap.forEach((d) => {
        const data = d.data() as DesignAsset;
        if (data.name && data.image_url) items.push(data);
      });
      items.sort((a, b) => (a.created_at ?? "").localeCompare(b.created_at ?? ""));
      setDesigns(items);
    } catch (e) {
      console.error("Designs load failed:", e);
      setDesigns([]);
    }
  }, []);

  const loadCats = useCallback(async () => {
    try {
      const snap = await getDocs(collection(db, "categories"));
      const cats: ManagedCategory[] = [];
      snap.forEach((d) => { const data = d.data() as ManagedCategory; if (data.id && data.name) cats.push(data); });
      cats.sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
      setManagedCategories(cats);
    } catch {}
  }, []);

  useEffect(() => {
    const loadConfig = async () => {
      try { const snap = await getDoc(doc(db, "config", "site"));
      if (snap.exists()) setConfig({ ...DEFAULT_CONFIG, ...snap.data() } as SiteConfigData);
      } catch {}
    };
    const loadAdmins = async () => {
      try { const snap = await getDoc(doc(db, "config", "admin"));
      if (snap.exists()) setAdminEmails((snap.data() as { emails?: string[] }).emails ?? []);
      } catch {}
    };
    // Deferred via setTimeout (same pattern as the designs-tab loader) so the
    // initial data fetch doesn't set state synchronously in the effect body.
    const t = setTimeout(() => {
      loadConfig();
      loadAdmins();
      void loadCats();
    }, 0);
    return () => clearTimeout(t);
  }, [loadCats]);

  // CategoryManager broadcasts this after any category mutation so this
  // dashboard (and the product editor) sees the current list without a reload.
  useEffect(() => {
    const onChanged = () => { void loadCats(); };
    window.addEventListener("admin-categories-changed", onChanged);
    return () => window.removeEventListener("admin-categories-changed", onChanged);
  }, [loadCats]);

  // Reload designs when switching tabs
  useEffect(() => {
    if (tab !== "designs") return;
    const t = setTimeout(() => loadDesigns(), 0);
    return () => clearTimeout(t);
  }, [tab, loadDesigns]);

  const saveConfig = async () => {
    setSaving(true);
    try {
      const callable = httpsCallable(functions, "saveSiteConfig");
      await callable(config as unknown as Record<string, unknown>);
      setSaving(false);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setSaving(false);
      alert("Failed to save: " + (err instanceof Error ? err.message : "Unknown error"));
    }
  };

  const migrateDesigns = async () => {
    if (!confirm("Migrate all designs from old catalog format to individual docs?")) return;
    try {
      const snap = await getDoc(doc(db, "designs", "catalog"));
      if (!snap.exists()) {
        alert("No old catalog to migrate.");
        return;
      }
      const items = (snap.data() as { items?: DesignAsset[] }).items ?? [];
      if (items.length === 0) {
        alert("No designs to migrate.");
        return;
      }
      for (const item of items) {
        const designRef = doc(db, "designs", item.id);
        const payload: Record<string, unknown> = { ...item };
        await setDoc(designRef, payload);
        const confirmed = await confirmServerWrite(designRef, payload).catch(() => false);
        if (!confirmed) throw new Error(SERVER_WRITE_NOT_CONFIRMED);
      }
      await deleteDoc(doc(db, "designs", "catalog"));
      setDesigns(items);
      alert(`Migrated ${items.length} designs to individual docs.`);
    } catch (err) {
      alert(err instanceof Error && err.message === SERVER_WRITE_NOT_CONFIRMED
        ? SERVER_WRITE_NOT_CONFIRMED
        : "Migration failed: " + (err instanceof Error ? err.message : "Unknown"));
    }
  };

  const handleDesignUpload = async () => {
    const editing = editingDesignId ? designs.find((d) => d.id === editingDesignId) : undefined;
    // On create an image is required; on edit it is optional — you may be changing only
    // the name or category.
    if (!editing && !selectedFile) { setUploadError("Choose an image file"); return; }
    if (!designName.trim() || !designCategory.trim()) { setUploadError("Name and category are required"); return; }
    if (!user) { setUploadError("You must be signed in to upload designs"); return; }
    setUploading(true); setUploadError(null); setUploadProgress(0); setUploadSuccess(false);
    const designId = editing?.id ?? crypto.randomUUID();
    const tags = designTags.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean);
    try {
      // Keep the existing image unless a replacement file was chosen.
      let imageUrl = editing?.image_url;
      if (selectedFile) {
        const fileRef = ref(storage, `designs/${designId}_${selectedFile.name}`);
        const task = uploadBytesResumable(fileRef, selectedFile);

        // Track progress
        task.on("state_changed",
          (snapshot) => {
            setUploadProgress(Math.round((snapshot.bytesTransferred / snapshot.totalBytes) * 100));
          }
        );

        // Await completion
        await task;
        imageUrl = await getDownloadURL(fileRef);
      }
      if (!imageUrl) { setUploadError("No image on this design and none chosen"); setUploading(false); return; }

      // Blank description/tags are written as null so an edit can CLEAR them — with
      // merge semantics an omitted field keeps its stored value. stripUndefined keeps
      // null, so this is the way to remove one.
      const asset = {
        id: designId,
        name: designName.trim(),
        description: designDescription.trim() || null,
        category: designCategory.trim(),
        // EMPTY means "pins to nothing" — an explicit opt-out, distinct from
        // absent, which falls back to matching the label and tags by name.
        categoryIds: designCategoryIds,
        image_url: imageUrl,
        tags: tags.length > 0 ? tags : null,
        created_at: editing?.created_at ?? new Date().toISOString(),
      } as unknown as DesignAsset;

      // merge so fields this form does not model (e.g. productId) survive an edit.
      const designRef = doc(db, "designs", designId);
      const payload: Record<string, unknown> = stripUndefined({ ...asset });
      await setDoc(designRef, payload, { merge: true });
      const confirmed = await confirmServerWrite(designRef, payload).catch(() => false);
      if (!confirmed) throw new Error(SERVER_WRITE_NOT_CONFIRMED);
      setDesigns((prev) =>
        editing ? prev.map((d) => (d.id === designId ? asset : d)) : [...prev, asset],
      );
      setUploading(false);
      setUploadProgress(0);
      setEditingDesignId(null);
      setDesignName(""); setDesignCategory(""); setDesignDescription(""); setDesignTags("");
      setDesignCategoryIds([]);
      setSelectedFile(null);
      setUploadSuccess(true);
      setTimeout(() => setUploadSuccess(false), 4000);
    } catch (err) {
      console.error("Design save failed:", err);
      setUploading(false);
      setUploadError(err instanceof Error ? err.message : "Upload failed");
    }
  };

  /** Load a design into the form for editing. */
  const startEditDesign = (d: DesignAsset) => {
    setEditingDesignId(d.id);
    setDesignName(d.name);
    setDesignCategory(d.category);
    setDesignDescription(d.description ?? "");
    setDesignTags((d.tags ?? []).join(", "));
    setDesignCategoryIds(d.categoryIds ?? []);
    setSelectedFile(null);
    setUploadError(null);
    setUploadSuccess(false);
  };

  /**
   * Does the free-text label or a tag already name this category?
   *
   * Designs created before the picker existed carry no category ids, so they pin
   * by NAME. The picker shows those with a "≈" instead of silently leaving them
   * out — the operator should be able to see why a design already pins.*/
  const designCategoryMatches = (cat: ManagedCategory) =>
    designMatchesCategory(
      {
        id: "draft",
        name: designName,
        category: designCategory,
        tags: designTags.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean),
        image_url: "",
        created_at: "",
      } as DesignAsset,
      cat,
    );

  const cancelEditDesign = () => {
    setEditingDesignId(null);
    setDesignName(""); setDesignCategory(""); setDesignDescription(""); setDesignTags("");
    setDesignCategoryIds([]);
    setSelectedFile(null);
    setUploadError(null);
  };

  const removeDesign = async (id: string) => {
    if (!confirm("Delete this design?")) return;
    const target = designs.find((d) => d.id === id);
    setDesigns((prev) => prev.filter((d) => d.id !== id));
    try {
      if (target?.image_url) {
        const urlPath = decodeURIComponent(target.image_url.split("/o/")[1]?.split("?")[0] ?? "");
        if (urlPath) await deleteObject(ref(storage, urlPath));
      }
    } catch {}
    await deleteDoc(doc(db, "designs", id)).catch(() => {});
    try {
      const snap = await getDoc(doc(db, "designs", "catalog"));
      if (snap.exists()) {
        const items = (snap.data() as { items?: DesignAsset[] }).items ?? [];
        const updated = items.filter((d) => d.id !== id);
        if (updated.length === 0) {
          await deleteDoc(doc(db, "designs", "catalog"));
        } else {
          const catalogRef = doc(db, "designs", "catalog");
          const payload = { items: updated };
          await setDoc(catalogRef, payload);
          const confirmed = await confirmServerWrite(catalogRef, payload).catch(() => false);
          if (!confirmed) throw new Error(SERVER_WRITE_NOT_CONFIRMED);
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message === SERVER_WRITE_NOT_CONFIRMED) {
        setUploadError(SERVER_WRITE_NOT_CONFIRMED);
      }
    }
  };

  const addAdmin = async () => {
    const email = newAdminEmail.trim().toLowerCase();
    if (!email || adminEmails.includes(email)) return;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      alert("Enter a valid email address");
      return;
    }
    const updated = [...adminEmails, email];
    try {
      const callable = httpsCallable(functions, "saveAdminEmails");
      await callable({ emails: updated });
      setAdminEmails(updated); // only on success — the UI must not lie
      setNewAdminEmail("");
    } catch (err) {
      alert("Failed to add admin: " + (err instanceof Error ? err.message : "Unknown error"));
    }
  };

  const removeAdmin = async (email: string) => {
    const updated = adminEmails.filter((e) => e !== email);
    try {
      const callable = httpsCallable(functions, "saveAdminEmails");
      await callable({ emails: updated });
      setAdminEmails(updated); // only on success
    } catch (err) {
      alert("Failed to remove admin: " + (err instanceof Error ? err.message : "Unknown error"));
    }
  };

  const orderAlerts = useNewOrderAlerts();

  return (
    <div className="min-h-screen bg-cream">
      <header className="bg-primary text-white px-6 py-4">
        <div className="max-w-5xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <Image src="/logo.png" alt={SITE.name} width={36} height={36} className="rounded-lg" />
            <div><h1 className="font-bold font-display">Admin Dashboard</h1><p className="text-xs text-white/60">{user?.email}</p></div>
          </div>
          <div className="flex items-center gap-4">
            {orderAlerts.permission === "default" && (
              <button
                type="button"
                onClick={() => void orderAlerts.enableDesktopAlerts()}
                className="text-xs px-3 py-1.5 bg-white/10 rounded-xl hover:bg-white/20 transition-colors"
                title="Ask the browser to show a desktop notification when an order lands"
              >
                Enable order alerts
              </button>
            )}
            <Link href="/" className="text-sm text-white/70 hover:text-white transition-colors">View Site</Link>
            <button onClick={logout} className="text-sm px-3 py-1.5 bg-white/10 rounded-xl hover:bg-white/20 transition-colors">Logout</button>
          </div>
        </div>
      </header>

      {orderAlerts.latest && (
        <div className="bg-gold/15 border-b border-gold/40 px-6 py-3">
          <div className="max-w-5xl mx-auto flex flex-wrap items-center gap-3 text-sm">
            <span className="font-semibold text-gold-deep">
              {orderAlerts.count === 1
                ? `New order - ${orderAlerts.latest.total.toFixed(2)}`
                : `${orderAlerts.count} new orders`}
            </span>
            <span className="text-foreground">{orderAlerts.latest.customer}</span>
            <button
              type="button"
              onClick={() => { setTab("orders"); orderAlerts.dismiss(); }}
              className="ml-auto px-3 py-1 rounded-lg bg-primary text-white text-xs font-medium"
            >
              Open orders
            </button>
            <button type="button" onClick={orderAlerts.dismiss} className="text-xs text-foreground/70 hover:underline">
              Dismiss
            </button>
          </div>
        </div>
      )}
      <main className="max-w-5xl mx-auto px-6 py-4 space-y-6">
        <NotificationCentre />
        <DismissedTooltipsCount />

        {/* ── Tab Navigation ── */}
        <div className="flex flex-wrap gap-1 bg-white rounded-2xl p-1.5 border border-warm-sand">
          {[
            { key: "products" as const, label: "Products" },
            { key: "categories" as const, label: "Categories" },
            { key: "seo" as const, label: "SEO" },
            { key: "settings" as const, label: "Settings" },
            { key: "designs" as const, label: "Designs" },
            { key: "images" as const, label: "Images" },
            { key: "photos" as const, label: "Product Photos" },
            { key: "orders" as const, label: "Orders" },
            { key: "users" as const, label: "Users" },
            { key: "admins" as const, label: "Admins" },
            { key: "theme" as const, label: "Content & Theme" },
            { key: "help" as const, label: "Help" },
          ].map((t) => (
            <button
              key={t.key}
              onClick={() => setTab(t.key)}
              className={`px-4 py-2 rounded-xl text-sm font-medium transition-colors ${
                tab === t.key
                  ? "bg-primary text-white"
                  : "text-foreground hover:text-primary hover:bg-warm-sand/50"
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>

        {/* ── Products ──
            Kept mounted (hidden via CSS) — switching tabs used to unmount the
            editor and silently destroy in-progress product edits. */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "products" ? "" : "hidden"}`}>
          <ProductManager categories={managedCategories} />
        </section>

        {/* ── Categories ── — same keep-mounted treatment as Products */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "categories" ? "" : "hidden"}`}>
          <CategoryManager />
        </section>

        {/* ── SEO ── — keep-mounted like Products/Categories (PROJECT_CONTEXT.md
            Known Issue #30): a tab switch must never unmount an editor and
            discard in-progress SEO copy. */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "seo" ? "" : "hidden"}`}>
          <SeoManager />
        </section>

        {/* ── Settings ── — keep-mounted like Products/Categories. This block is
            two sibling cards, so the wrapper is a bare section and each card
            keeps its own styling. */}
        <section className={tab === "settings" ? "" : "hidden"}>
        {/* ── Catalog Options ── */}
        <section className="bg-white rounded-2xl shadow-card border border-warm-sand p-6 mb-6">
          <h2 className="text-xl font-bold font-display mb-6">Catalog Options</h2>
          <p className="text-sm text-foreground/80 mb-6">
            Configure the available options for products across the site. These settings affect the product editor, customizer, and search filters.
          </p>

          {/* Colors */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-gold" /> Colors
            </h3>
            <div className="space-y-2 mb-3">
              {(config.catalog_options?.colors ?? []).map((color, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="color"
                    value={color.hex}
                    onChange={(e) => {
                      const colors = [...(config.catalog_options?.colors ?? [])];
                      colors[idx] = { ...color, hex: e.target.value };
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, colors } });
                    }}
                    className="w-8 h-8 rounded border border-primary/20 cursor-pointer shrink-0"
                  />
                  <input
                    type="text"
                    value={color.name}
                    onChange={(e) => {
                      const colors = [...(config.catalog_options?.colors ?? [])];
                      colors[idx] = { ...color, name: e.target.value };
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, colors } });
                    }}
                    className="flex-1 px-3 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm"
                    placeholder="Color name"
                  />
                  <input
                    type="text"
                    value={color.hex}
                    onChange={(e) => {
                      const colors = [...(config.catalog_options?.colors ?? [])];
                      colors[idx] = { ...color, hex: e.target.value };
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, colors } });
                    }}
                    className="w-24 px-2 py-1.5 rounded border border-primary/20 focus:border-gold outline-none font-mono text-xs"
                    placeholder="#000000"
                  />
                  <button
                    onClick={() => {
                      const colors = (config.catalog_options?.colors ?? []).filter((_, i) => i !== idx);
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, colors } });
                    }}
                    className="text-danger hover:text-danger text-xs px-2"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const colors = [...(config.catalog_options?.colors ?? []), { name: "", hex: "#000000" }];
                setConfig({ ...config, catalog_options: { ...config.catalog_options, colors } });
              }}
              className="px-4 py-2 bg-warm-sand text-foreground rounded-xl text-sm font-medium hover:bg-warm-sand/80 transition-colors"
            >
              + Add Color
            </button>
          </div>

          {/* Sizes */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-plum" /> Sizes
            </h3>
            <div className="flex flex-wrap gap-2 mb-3">
              {(config.catalog_options?.sizes ?? []).map((size, idx) => (
                <div key={idx} className="flex items-center gap-1 bg-warm-sand/50 rounded-lg px-3 py-1.5">
                  <input
                    type="text"
                    value={size}
                    onChange={(e) => {
                      const sizes = [...(config.catalog_options?.sizes ?? [])];
                      sizes[idx] = e.target.value;
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, sizes } });
                    }}
                    className="w-16 px-2 py-0.5 rounded border border-primary/20 focus:border-gold outline-none text-sm text-center"
                  />
                  <button
                    onClick={() => {
                      const sizes = (config.catalog_options?.sizes ?? []).filter((_, i) => i !== idx);
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, sizes } });
                    }}
                    className="text-danger hover:text-danger text-xs"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const sizes = [...(config.catalog_options?.sizes ?? []), ""];
                setConfig({ ...config, catalog_options: { ...config.catalog_options, sizes } });
              }}
              className="px-4 py-2 bg-warm-sand text-foreground rounded-xl text-sm font-medium hover:bg-warm-sand/80 transition-colors"
            >
              + Add Size
            </button>
          </div>

          {/* Product Types */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-primary" /> Product Types
            </h3>
            <div className="space-y-2 mb-3">
              {(config.catalog_options?.productTypes ?? []).map((pt, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={pt.value}
                    onChange={(e) => {
                      const productTypes = [...(config.catalog_options?.productTypes ?? [])];
                      productTypes[idx] = { ...pt, value: e.target.value };
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, productTypes } });
                    }}
                    className="w-32 px-3 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm font-mono"
                    placeholder="value"
                  />
                  <input
                    type="text"
                    value={pt.label}
                    onChange={(e) => {
                      const productTypes = [...(config.catalog_options?.productTypes ?? [])];
                      productTypes[idx] = { ...pt, label: e.target.value };
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, productTypes } });
                    }}
                    className="flex-1 px-3 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm"
                    placeholder="Display label"
                  />
                  <button
                    onClick={() => {
                      const productTypes = (config.catalog_options?.productTypes ?? []).filter((_, i) => i !== idx);
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, productTypes } });
                    }}
                    className="text-danger hover:text-danger text-xs px-2"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const productTypes = [...(config.catalog_options?.productTypes ?? []), { value: "", label: "" }];
                setConfig({ ...config, catalog_options: { ...config.catalog_options, productTypes } });
              }}
              className="px-4 py-2 bg-warm-sand text-foreground rounded-xl text-sm font-medium hover:bg-warm-sand/80 transition-colors"
            >
              + Add Product Type
            </button>
          </div>

          {/* Custom Option Names */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-teal-700" /> Custom Option Names
            </h3>
            <p className="text-xs text-foreground/70 mb-3">
              Additional option dimensions beyond size/color (e.g., &quot;Material&quot;, &quot;Finish&quot;, &quot;Grommet Count&quot;)
            </p>
            <div className="flex flex-wrap gap-2 mb-3">
              {(config.catalog_options?.customOptionNames ?? []).map((name, idx) => (
                <div key={idx} className="flex items-center gap-1 bg-warm-sand/50 rounded-lg px-3 py-1.5">
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => {
                      const customOptionNames = [...(config.catalog_options?.customOptionNames ?? [])];
                      customOptionNames[idx] = e.target.value;
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, customOptionNames } });
                    }}
                    className="w-32 px-2 py-0.5 rounded border border-primary/20 focus:border-gold outline-none text-sm"
                  />
                  <button
                    onClick={() => {
                      const customOptionNames = (config.catalog_options?.customOptionNames ?? []).filter((_, i) => i !== idx);
                      setConfig({ ...config, catalog_options: { ...config.catalog_options, customOptionNames } });
                    }}
                    className="text-danger hover:text-danger text-xs"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const customOptionNames = [...(config.catalog_options?.customOptionNames ?? []), ""];
                setConfig({ ...config, catalog_options: { ...config.catalog_options, customOptionNames } });
              }}
              className="px-4 py-2 bg-warm-sand text-foreground rounded-xl text-sm font-medium hover:bg-warm-sand/80 transition-colors"
            >
              + Add Custom Option
            </button>
          </div>

          {/* Standard Add-ons */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-gold" /> Standard Add-ons
            </h3>
            <p className="text-xs text-foreground/70 mb-3">
              Default add-ons available on all products (can be overridden per product)
            </p>
            <div className="space-y-2 mb-3">
              {(config.addon_defaults?.standardAddons ?? []).map((addon, idx) => (
                <div key={idx} className="flex items-center gap-2">
                  <input
                    type="text"
                    value={addon.id}
                    onChange={(e) => {
                      const standardAddons = [...(config.addon_defaults?.standardAddons ?? [])];
                      standardAddons[idx] = { ...addon, id: e.target.value };
                      setConfig({ ...config, addon_defaults: { ...config.addon_defaults, standardAddons } });
                    }}
                    className="w-32 px-3 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm font-mono"
                    placeholder="id"
                  />
                  <input
                    type="text"
                    value={addon.name}
                    onChange={(e) => {
                      const standardAddons = [...(config.addon_defaults?.standardAddons ?? [])];
                      standardAddons[idx] = { ...addon, name: e.target.value };
                      setConfig({ ...config, addon_defaults: { ...config.addon_defaults, standardAddons } });
                    }}
                    className="flex-1 px-3 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm"
                    placeholder="Name"
                  />
                  <select
                    value={addon.priceType}
                    onChange={(e) => {
                      const standardAddons = [...(config.addon_defaults?.standardAddons ?? [])];
                      standardAddons[idx] = { ...addon, priceType: e.target.value as "fixed" | "percentage" };
                      setConfig({ ...config, addon_defaults: { ...config.addon_defaults, standardAddons } });
                    }}
                    className="w-24 px-2 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm"
                  >
                    <option value="fixed">$ Fixed</option>
                    <option value="percentage">% Percent</option>
                  </select>
                  <input
                    type="number"
                    step="0.01"
                    value={addon.price}
                    onChange={(e) => {
                      const standardAddons = [...(config.addon_defaults?.standardAddons ?? [])];
                      standardAddons[idx] = { ...addon, price: parseFloat(e.target.value) || 0 };
                      setConfig({ ...config, addon_defaults: { ...config.addon_defaults, standardAddons } });
                    }}
                    className="w-20 px-2 py-1.5 rounded border border-primary/20 focus:border-gold outline-none text-sm text-right"
                  />
                  <button
                    onClick={() => {
                      const standardAddons = (config.addon_defaults?.standardAddons ?? []).filter((_, i) => i !== idx);
                      setConfig({ ...config, addon_defaults: { ...config.addon_defaults, standardAddons } });
                    }}
                    className="text-danger hover:text-danger text-xs px-2"
                  >
                    ✕
                  </button>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const standardAddons = [...(config.addon_defaults?.standardAddons ?? []), { id: "", name: "", priceType: "fixed" as const, price: 0 }];
                setConfig({ ...config, addon_defaults: { ...config.addon_defaults, standardAddons } });
              }}
              className="px-4 py-2 bg-warm-sand text-foreground rounded-xl text-sm font-medium hover:bg-warm-sand/80 transition-colors"
            >
              + Add Add-on
            </button>
          </div>

          {/* Customer Fields */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-primary" /> Customer Fields
            </h3>
            <p className="text-xs text-foreground/70 mb-3">
              Fields collected at checkout for shipping and order processing
            </p>
            <div className="space-y-3 mb-3">
              {(config.customer_fields ?? []).map((field, idx) => (
                <div key={idx} className="bg-warm-sand/30 rounded-lg p-3 space-y-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={field.id}
                      onChange={(e) => {
                        const customer_fields = [...(config.customer_fields ?? [])];
                        customer_fields[idx] = { ...field, id: e.target.value };
                        setConfig({ ...config, customer_fields });
                      }}
                      className="w-32 px-2 py-1 rounded border border-primary/20 focus:border-gold outline-none text-xs font-mono"
                      placeholder="field id"
                    />
                    <input
                      type="text"
                      value={field.label}
                      onChange={(e) => {
                        const customer_fields = [...(config.customer_fields ?? [])];
                        customer_fields[idx] = { ...field, label: e.target.value };
                        setConfig({ ...config, customer_fields });
                      }}
                      className="flex-1 px-2 py-1 rounded border border-primary/20 focus:border-gold outline-none text-sm"
                      placeholder="Label"
                    />
                    <select
                      value={field.type}
                      onChange={(e) => {
                        const customer_fields = [...(config.customer_fields ?? [])];
                        customer_fields[idx] = { ...field, type: e.target.value as "text" | "email" | "tel" | "select" };
                        setConfig({ ...config, customer_fields });
                      }}
                      className="w-24 px-2 py-1 rounded border border-primary/20 focus:border-gold outline-none text-xs"
                    >
                      <option value="text">Text</option>
                      <option value="email">Email</option>
                      <option value="tel">Phone</option>
                      <option value="select">Select</option>
                    </select>
                    <label className="flex items-center gap-1 text-xs">
                      <input
                        type="checkbox"
                        checked={field.required}
                        onChange={(e) => {
                          const customer_fields = [...(config.customer_fields ?? [])];
                          customer_fields[idx] = { ...field, required: e.target.checked };
                          setConfig({ ...config, customer_fields });
                        }}
                        className="accent-gold"
                      />
                      Required
                    </label>
                    <button
                      onClick={() => {
                        const customer_fields = (config.customer_fields ?? []).filter((_, i) => i !== idx);
                        setConfig({ ...config, customer_fields });
                      }}
                      className="text-danger hover:text-danger text-xs px-2"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="text"
                      value={field.placeholder || ""}
                      onChange={(e) => {
                        const customer_fields = [...(config.customer_fields ?? [])];
                        customer_fields[idx] = { ...field, placeholder: e.target.value };
                        setConfig({ ...config, customer_fields });
                      }}
                      className="flex-1 px-2 py-1 rounded border border-primary/20 focus:border-gold outline-none text-xs"
                      placeholder="Placeholder text"
                    />
                    <input
                      type="text"
                      value={field.squareMapping || ""}
                      onChange={(e) => {
                        const customer_fields = [...(config.customer_fields ?? [])];
                        customer_fields[idx] = { ...field, squareMapping: e.target.value };
                        setConfig({ ...config, customer_fields });
                      }}
                      className="flex-1 px-2 py-1 rounded border border-primary/20 focus:border-gold outline-none text-xs font-mono"
                      placeholder="Square mapping (e.g., email)"
                    />
                  </div>
                </div>
              ))}
            </div>
            <button
              onClick={() => {
                const customer_fields = [...(config.customer_fields ?? []), { id: "", label: "", type: "text" as const, required: false }];
                setConfig({ ...config, customer_fields });
              }}
              className="px-4 py-2 bg-warm-sand text-foreground rounded-xl text-sm font-medium hover:bg-warm-sand/80 transition-colors"
            >
              + Add Customer Field
            </button>
          </div>
        </section>

        {/* ── Site Settings — Theming Engine ── */}
        <section className="bg-white rounded-2xl shadow-card border border-warm-sand p-6">
          <h2 className="text-xl font-bold font-display mb-6">Store Settings</h2>

          {/* ── Colours, fonts and copy live in Content & Theme ──
              Everything that used to sit here was a DEAD CONTROL. The site
              reads config/site.theme (mergeTheme → themeToCss) and
              config/site.content (mergeContent → useSiteContent()), and the
              live document already sets every theme.light token — so editing
              these flat colour/font fields changed nothing on screen, and the
              announcement/hero/about/footer copy below was likewise ignored.
              The flat field names are still honoured by mergeTheme() for
              documents that predate the theme editor; they just have no UI. */}
          <div className="mb-8 rounded-xl border border-gold/40 bg-gold/10 p-4">
            <p className="text-sm text-foreground">
              Colours, fonts and site copy are edited in the{" "}
              <button
                type="button"
                onClick={() => setTab("theme")}
                className="text-gold-deep hover:underline font-medium"
              >
                Content &amp; Theme
              </button>{" "}
              tab, with a per-token picker and a live preview.
            </p>
          </div>

          {/* ── Shipping & Pricing ── */}
          <div className="mb-8">
            <h3 className="font-bold font-display text-sm mb-4 flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-teal-700" /> Shipping &amp; Pricing
            </h3>
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              <div>
                <label className="text-xs font-medium text-primary block mb-1">Stickers Rate ($)</label>
                <input type="number" step="0.01" value={config.shipping_tier_stickers}
                  onChange={(e) => setConfig({ ...config, shipping_tier_stickers: parseFloat(e.target.value) || 0 })}
                  className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm" />
              </div>
              <div>
                <label className="text-xs font-medium text-primary block mb-1">Apparel Rate ($)</label>
                <input type="number" step="0.01" value={config.shipping_tier_apparel}
                  onChange={(e) => setConfig({ ...config, shipping_tier_apparel: parseFloat(e.target.value) || 0 })}
                  className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm" />
              </div>
              <div>
                <label className="text-xs font-medium text-primary block mb-1">Free Shipping Over ($)</label>
                <input type="number" step="0.01" value={config.free_shipping_threshold}
                  onChange={(e) => setConfig({ ...config, free_shipping_threshold: parseFloat(e.target.value) || 0 })}
                  className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm" />
              </div>
              <div>
                <label className="text-xs font-medium text-primary block mb-1">Default Add-on Price ($)</label>
                <input type="number" step="0.01" value={config.addon_price}
                  onChange={(e) => setConfig({ ...config, addon_price: parseFloat(e.target.value) || 0 })}
                  className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm" />
              </div>
              <div>
                <label className="text-xs font-medium text-primary block mb-1">Designs per product (limit)</label>
                <input type="number" step="1" min="1" value={config.design_pin_limit}
                  onChange={(e) => setConfig({ ...config, design_pin_limit: Math.max(1, parseInt(e.target.value) || 25) })}
                  className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm" />
                <p className="text-[10px] text-foreground/70 mt-1">How many printable designs a product can pin (default 25).</p>
              </div>
            </div>
          </div>

          <div className="flex gap-3 items-center">
            <button onClick={saveConfig} disabled={saving}
              className="px-6 py-2.5 bg-gold text-on-gold rounded-xl font-semibold hover:bg-gold-light transition-colors disabled:opacity-50 btn-tactile btn-gold-tactile">
              {saving ? "Saving..." : "Save Theme"}
            </button>
            {saved && <span className="text-sm text-green-600 animate-fade-in-up">Saved!</span>}
          </div>
        </section>
        </section>

        {/* ── Admin Management ── */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "admins" ? "" : "hidden"}`}>
            <h2 className="text-xl font-bold font-display mb-4">Admin Users</h2>
            <p className="text-sm text-foreground mb-4">
              Users listed here have full access to the admin dashboard. They must sign in first via the login page.
            </p>
          <div className="flex gap-2 mb-4">
            <input
              type="email"
              value={newAdminEmail}
              onChange={(e) => setNewAdminEmail(e.target.value)}
              placeholder="Add admin email..."
              className="flex-1 px-4 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm"
            />
            <button
              onClick={addAdmin}
              disabled={!newAdminEmail.trim()}
              className="px-4 py-2 bg-primary text-white rounded-xl text-sm font-medium hover:bg-primary-light transition-colors disabled:opacity-50"
            >
              Add
            </button>
          </div>
          {adminEmails.length > 0 ? (
            <div className="space-y-1">
              {adminEmails.map((email) => (
                <div key={email} className="flex items-center justify-between bg-warm-sand/30 rounded-lg px-4 py-2 text-sm">
                  <span className="text-primary">{email}</span>
                  <button
                    onClick={() => removeAdmin(email)}
                    className="text-danger hover:text-danger text-xs font-medium"
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-sm text-foreground/80">No admin emails configured. Add at least one to enable admin access.</p>
          )}
          <p className="text-xs text-foreground/70 mt-3">
            The hardcoded fallback admin is <code className="bg-warm-sand px-1 rounded">mary.theadoor.doctor@gmail.com</code>.
          </p>
        </section>

        {/* ── Design Catalog ── */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "designs" ? "" : "hidden"}`}>
            <h2 className="text-xl font-bold font-display mb-4">Design Catalog</h2>
            <div className="flex items-center justify-between mb-4">
              <p className="text-sm text-foreground">
                {designs.length} designs. Upload brand logos, team designs, and artwork. Each design has its own database record.
              </p>
              <button
                onClick={migrateDesigns}
                className="px-3 py-1 text-xs bg-amber-50 text-amber-700 rounded-lg hover:bg-amber-100 transition-colors"
                title="Migrate from old catalog format to individual design docs"
              >
                Migrate Old Data
              </button>
            </div>

            {uploadError && (
              <div className="mb-4 p-3 bg-red-50 text-red-600 rounded-xl text-sm flex items-center justify-between">
                <span>{uploadError}</span>
                <button onClick={() => setUploadError(null)} className="text-danger hover:text-danger ml-2">&times;</button>
              </div>
            )}
            {uploadSuccess && (
              <div className="mb-4 p-3 bg-green-50 text-green-700 rounded-xl text-sm">
                {editingDesignId ? "Design updated." : "Design published successfully! It will appear in the product editor under Printable Designs."}
              </div>
            )}

            {editingDesignId && (
              <div className="mb-4 p-3 bg-warm-sand/30 border border-warm-sand rounded-xl text-sm flex items-center justify-between gap-3">
                <span>
                  Editing <strong>{designs.find((d) => d.id === editingDesignId)?.name ?? "design"}</strong> — change any field, and choose a file only if you want to replace the image.
                </span>
                <button onClick={cancelEditDesign} className="text-xs text-primary hover:underline shrink-0">
                  Cancel
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
              <input type="text" value={designName} onChange={(e) => setDesignName(e.target.value)}
                placeholder="Design name *" className="px-4 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm" />
              <input type="text" value={designCategory} onChange={(e) => setDesignCategory(e.target.value)}
                placeholder="Category label * (e.g. Durango High Football)" className="px-4 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm" />
              <input type="text" value={designDescription} onChange={(e) => setDesignDescription(e.target.value)}
                placeholder="Description (optional)" className="px-4 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm" />
              <input type="text" value={designTags} onChange={(e) => setDesignTags(e.target.value)}
                placeholder="Tags: comma, separated" className="px-4 py-2 rounded-xl border border-primary/20 focus:border-gold focus:ring-1 focus:ring-gold outline-none text-sm" />
            </div>

            {/* The real categories, so a new product in one of them pins this
                design automatically. The label above is free text and is what
                customers search by; this is the machine link. */}
            <div className="mb-4">
              <span className="text-xs font-medium text-primary block mb-1.5">
                Pins onto these categories{" "}
                <span className="text-foreground/70 font-normal">
                  — a new product in one of them gets this design automatically
                </span>
              </span>
              <div className="flex flex-wrap gap-1.5">
                {managedCategories.length === 0 && (
                  <span className="text-xs text-foreground/70">No categories yet — create one in the Categories tab.</span>
                )}
                {managedCategories.map((cat) => {
                  const on = designCategoryIds.includes(cat.id);
                  return (
                    <button
                      key={cat.id}
                      type="button"
                      aria-pressed={on}
                      onClick={() =>
                        setDesignCategoryIds(
                          on ? designCategoryIds.filter((id) => id !== cat.id) : [...designCategoryIds, cat.id],
                        )
                      }
                      className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                        on ? "bg-primary text-white" : "bg-warm-sand/50 text-foreground hover:bg-warm-sand"
                      }`}
                    >
                      {!on && designCategoryMatches(cat) ? "≈ " : ""}
                      {cat.name}
                    </button>
                  );
                })}
              </div>
              {designCategoryIds.length === 0 && (
                <p className="text-[10px] text-foreground/70 mt-1">
                  None selected: this design stays manual. A category marked ≈ is one the label or a tag already
                  names, so it pins even without being selected.
                </p>
              )}
            </div>
            <div className="flex items-center gap-3 mb-6">
              <label className={`flex-1 flex items-center justify-center px-4 py-2 rounded-xl border-2 border-dashed cursor-pointer transition-colors text-sm ${
                selectedFile ? "border-gold bg-gold/5 text-gold-deep" : "border-primary/20 text-foreground hover:border-primary/40"
              }`}>
                {selectedFile
                  ? `File: ${selectedFile.name}`
                  : editingDesignId
                    ? "Choose a file to replace the image (optional)"
                    : "Choose Image File"}
                <input type="file" accept="image/*" onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
                  disabled={uploading} className="hidden" />
              </label>
              <button
                onClick={handleDesignUpload}
                disabled={uploading || (!editingDesignId && !selectedFile) || !designName.trim() || !designCategory.trim()}
                className="px-6 py-2 rounded-xl bg-gold text-on-gold font-semibold hover:bg-gold-light transition-colors disabled:opacity-40 btn-tactile btn-gold-tactile text-sm shrink-0"
              >
                {uploading
                  ? `Uploading ${Math.round(uploadProgress)}%`
                  : editingDesignId
                    ? "Save Changes"
                    : "Publish Design"}
              </button>
            </div>
          {designs.length > 0 && (
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
              {designs.map((d) => (
                <div key={d.id} className="bg-warm-sand/50 rounded-xl p-3 relative group">
                  <div className="mx-auto mb-2 h-20 rounded-lg overflow-hidden bg-warm-sand/80 flex items-center justify-center">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={d.image_url}
                      alt={d.name}
                      className="object-contain h-20 w-full"
                      onError={(e) => {
                        (e.target as HTMLImageElement).style.display = "none";
                        (e.target as HTMLImageElement).nextElementSibling?.classList.remove("hidden");
                      }}
                    />
                    <PlaceholderImage className="hidden h-full" />
                  </div>
                  <p className="text-xs font-medium truncate">{designAssetLabel(d)}</p>
                  <p className="text-xs text-foreground/80 truncate">{d.category}</p>
                  {d.tags && d.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1 mt-1 justify-center">
                      {d.tags.slice(0, 3).map((t) => (
                        <span key={t} className="text-[9px] bg-primary/10 text-foreground px-1.5 py-0.5 rounded-full">{t}</span>
                      ))}
                    </div>
                  )}
                  <button
                    onClick={() => startEditDesign(d)}
                    title="Edit this design's name, category, description, tags or image"
                    className="absolute top-1 right-7 opacity-0 group-hover:opacity-100 bg-primary text-white rounded-full w-5 h-5 flex items-center justify-center text-[10px] transition-opacity"
                  >
                    ✎
                  </button>
                  <button onClick={() => removeDesign(d.id)}
                    className="absolute top-1 right-1 opacity-0 group-hover:opacity-100 bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs transition-opacity">&times;</button>
                </div>
              ))}
            </div>
          )}
          {designs.length === 0 && <p className="text-sm text-foreground/80 text-center py-8">No designs uploaded yet.</p>}
        </section>

        {/* ── Image Manager ── */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "images" ? "" : "hidden"}`}>
          <ImageManager />
        </section>

        {/* ── Product Photo Library (shared, reusable blank-product photos) ── */}
        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "photos" ? "" : "hidden"}`}>
          <ProductPhotoManager />
        </section>

        {/* ── Recent Orders ── */}
        {tab === "orders" && (
          <section className="bg-white rounded-2xl shadow-card border border-warm-sand p-6">
            <h2 className="text-xl font-bold font-display mb-4">Recent Orders</h2>
            <OrdersSection />
          </section>
        )}

        {/* ── User Management ── */}
        {tab === "users" && (
          <section className="bg-white rounded-2xl shadow-card border border-warm-sand p-6">
            <h2 className="text-xl font-bold font-display mb-4">User Management</h2>
            <UsersSection />
          </section>
        )}

        <section className={`bg-white rounded-2xl shadow-card border border-warm-sand p-6 ${tab === "theme" ? "" : "hidden"}`}>
          {siteConfigLoading ? (
            <p className="text-sm text-foreground/70">Loading theme &amp; copy…</p>
          ) : (
            <div className="space-y-10">
              <ThemeEditor />
              <div className="border-t border-warm-sand pt-8">
                <CopyEditor onOpenHelp={() => setTab("help")} />
              </div>
            </div>
          )}
        </section>

        {/* ── Help & Tutorials ── */}
        {tab === "help" && (
          <section className="bg-white rounded-2xl shadow-card border border-warm-sand p-6">
            <HelpGuide />
          </section>
        )}
      </main>
    </div>
  );
}

/** How many mirrors the orders table reads at most (newest first). */
const ORDERS_LIMIT = 100;

/**
 * Read the order mirrors from Firestore — the source of truth for the list.
 *
 * `orderBy("createdAt")` silently excludes documents that have no `createdAt`,
 * so if that read fails (or is not satisfiable) fall back to an unordered but
 * still bounded read and let `mergeOrders` sort by date in memory.
 */
async function loadOrderMirrors(): Promise<OrderMirror[]> {
  const read = async (ordered: boolean) => {
    const snap = await getDocs(ordered
      ? query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(ORDERS_LIMIT))
      : query(collection(db, "orders"), limit(ORDERS_LIMIT)));
    return snap.docs.map((d) => parseOrderMirror(d.id, d.data() as Record<string, unknown>));
  };
  try {
    return await read(true);
  } catch {
    return read(false);
  }
}

function OrdersSection() {
  const [orders, setOrders] = useState<AdminOrder[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /** False when the Square lookup itself failed, so "not found in Square" is not a claim. */
  const [squareAvailable, setSquareAvailable] = useState(true);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [designOpenId, setDesignOpenId] = useState<string | null>(null);
  const [trackingUrl, setTrackingUrl] = useState("");
  const [trackingNumber, setTrackingNumber] = useState("");
  const [savingTracking, setSavingTracking] = useState(false);
  const [page, setPage] = useState(0);
  const PER_PAGE = 15;

  /**
   * Firestore drives the list; Square only enriches it. Square's order search
   * returns COMPLETED/CANCELED orders and the newest 50 of those, so a list
   * built from it silently drops orders the shop still has to ship (F-11).
   */
  const loadOrders = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNotice(null);
    setPage(0);

    let mirrors: OrderMirror[] | null = null;
    let mirrorError = "";
    try {
      mirrors = await loadOrderMirrors();
    } catch (e) {
      mirrorError = e instanceof Error ? e.message : "Unknown error";
    }

    let square: SquareOrder[] = [];
    let squareError = "";
    try {
      const res = await httpsCallable(functions, "fetchRecentOrders")({});
      square = (res.data as { orders?: SquareOrder[] }).orders ?? [];
    } catch (e) {
      squareError = e instanceof Error ? e.message : "Unknown error";
    }

    setSquareAvailable(!squareError);

    if (mirrors) {
      setOrders(mergeOrders(mirrors, square));
      setNotice(squareError
        ? `Square lookup failed (${squareError}) — showing Firestore records only. Without Square, each order's state and charged total come from its own record.`
        : null);
    } else if (squareError) {
      // Neither source answered — that is a real error, not an empty shop.
      setOrders([]);
      setError(`Could not load orders. Firestore: ${mirrorError}. Square: ${squareError}.`);
    } else {
      // Firestore is unreadable but Square answered: fall back to the old
      // Square-only view rather than showing an empty table.
      setOrders(mergeOrders([], square));
      setNotice(`Could not read orders from Firestore (${mirrorError}) — showing Square's recent orders only, so anything Square does not list is missing.`);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    // Deferred so the fetch does not set state synchronously in the effect body
    // (same pattern as the designs-tab loader).
    const t = setTimeout(() => { void loadOrders(); }, 0);
    return () => clearTimeout(t);
  }, [loadOrders]);

  const saveTracking = async (order: AdminOrder) => {
    setSavingTracking(true);
    try {
      const callable = httpsCallable(functions, "updateOrderTracking");
      await callable({ orderId: order.docId, trackingUrl, trackingNumber });
      // updateOrderTracking flips the mirror to SHIPPED; reflect that locally.
      setOrders((prev) => prev.map((o) => (o.docId === order.docId
        ? { ...o, trackingUrl, trackingNumber, status: "SHIPPED" }
        : o)));
      setTrackingUrl("");
      setTrackingNumber("");
    } catch (e) {
      alert("Failed to save tracking: " + (e instanceof Error ? e.message : "Unknown"));
    } finally {
      setSavingTracking(false);
    }
  };

  const totalPages = Math.max(1, Math.ceil(orders.length / PER_PAGE));
  const currentPage = Math.min(page, totalPages - 1);
  const pagedOrders = orders.slice(currentPage * PER_PAGE, (currentPage + 1) * PER_PAGE);
  const selected = orders.find((o) => o.id === expandedId) ?? null;

  if (loading) return <p className="text-sm text-foreground">Loading orders...</p>;
  if (error) {
    return (
      <div className="space-y-2">
        <p className="text-sm text-danger">{error}</p>
        <button
          onClick={() => { void loadOrders(); }}
          className="px-2.5 py-1 rounded-lg border border-warm-sand bg-white text-xs font-medium hover:border-gold"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-foreground/80">
        <span>
          {orders.length} order{orders.length === 1 ? "" : "s"}
          {orders.length >= ORDERS_LIMIT && ` (newest ${ORDERS_LIMIT})`}
        </span>
        <div className="flex items-center gap-2">
          {totalPages > 1 && (
            <div className="flex items-center gap-1">
              <button onClick={() => setPage(0)} disabled={currentPage === 0} className="px-2 py-1 rounded hover:bg-warm-sand disabled:opacity-30">&laquo;</button>
              <button onClick={() => setPage(Math.max(0, currentPage - 1))} disabled={currentPage === 0} className="px-2 py-1 rounded hover:bg-warm-sand disabled:opacity-30">&lsaquo;</button>
              <span className="px-2">{currentPage + 1} / {totalPages}</span>
              <button onClick={() => setPage(Math.min(totalPages - 1, currentPage + 1))} disabled={currentPage >= totalPages - 1} className="px-2 py-1 rounded hover:bg-warm-sand disabled:opacity-30">&rsaquo;</button>
              <button onClick={() => setPage(totalPages - 1)} disabled={currentPage >= totalPages - 1} className="px-2 py-1 rounded hover:bg-warm-sand disabled:opacity-30">&raquo;</button>
            </div>
          )}
          <button
            onClick={() => { void loadOrders(); }}
            className="px-2.5 py-1 rounded-lg border border-warm-sand bg-white font-medium hover:border-gold"
          >
            Refresh
          </button>
        </div>
      </div>

      {notice && (
        <p className="text-xs text-gold-ink bg-gold/10 rounded-lg px-3 py-2">{notice}</p>
      )}

      {orders.length === 0 ? (
        <p className="text-sm text-foreground/80">No orders yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-foreground border-b border-warm-sand">
              <th className="pb-2 font-medium">Order ID</th><th className="pb-2 font-medium">Customer</th><th className="pb-2 font-medium">Status</th><th className="pb-2 font-medium text-right">Total</th><th className="pb-2 font-medium">Designs</th><th className="pb-2 font-medium">Date</th><th className="pb-2 font-medium">Tracking</th>
            </tr></thead>
            <tbody>
              {pagedOrders.map((o) => {
                const designCount = (o.items ?? []).filter((i) => i.designUrl).length;
                const isDesignOpen = designOpenId === o.id;
                const isOpen = expandedId === o.id;
                const tax = o.totals?.tax ?? 0;
                return (
                  <Fragment key={o.docId}>
                    <tr className="border-b border-warm-sand/30 align-top">
                      <td className="py-2 font-mono text-xs text-foreground">
                        <button
                          onClick={() => {
                            setExpandedId(isOpen ? null : o.id);
                            setTrackingUrl(o.trackingUrl ?? "");
                            setTrackingNumber(o.trackingNumber ?? "");
                          }}
                          className="text-gold-deep hover:underline"
                          title="Address, customization notes and packing slip"
                        >
                          {isOpen ? "▾" : "▸"} {o.id.slice(0, 12)}
                        </button>
                        {o.paymentId && (
                          <span className="block text-[10px] font-normal text-foreground/60" title={o.paymentId}>
                            pay {o.paymentId.slice(0, 10)}…
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-xs text-foreground">{o.customerEmail || o.customerName || "-"}</td>
                      <td className="py-2">
                        <span className={`text-xs px-2 py-0.5 rounded-full ${statusClass(o.status)}`}>{o.status}</span>
                        {!o.inSquare && squareAvailable && (
                          <span className="block text-[10px] font-medium text-danger mt-1">not found in Square</span>
                        )}
                        {o.inSquare && o.squareState && o.squareState.toUpperCase() !== o.status && (
                          <span className="block text-[10px] text-foreground/60 mt-0.5">Square: {o.squareState}</span>
                        )}
                        {!o.hasMirror && (
                          <span className="block text-[10px] text-foreground/60 mt-0.5">no Firestore record</span>
                        )}
                      </td>
                      <td className="py-2 text-right font-mono">
                        {formatMoney(o.total)}
                        {tax > 0 && <span className="block text-[10px] text-foreground/60">tax {formatMoney(tax)}</span>}
                      </td>
                      <td className="py-2 text-xs">
                        {designCount > 0 ? (
                          <button
                            onClick={() => setDesignOpenId(isDesignOpen ? null : o.id)}
                            className="text-gold-deep hover:underline font-medium"
                          >
                            {isDesignOpen ? "▾" : "▸"} {designCount} file{designCount > 1 ? "s" : ""}
                          </button>
                        ) : (
                          <span className="text-foreground/70">—</span>
                        )}
                      </td>
                      <td className="py-2 text-foreground">{formatDate(o.createdAt) ?? "—"}</td>
                      <td className="py-2">
                        {o.trackingUrl ? (
                          <a href={o.trackingUrl} target="_blank" rel="noopener noreferrer" className="text-gold-deep text-xs hover:underline">Track</a>
                        ) : (
                          <button
                            onClick={() => { setExpandedId(o.id); setTrackingUrl(""); setTrackingNumber(""); }}
                            className="text-xs text-foreground/70 hover:text-gold-deep"
                          >
                            + Add
                          </button>
                        )}
                      </td>
                    </tr>
                    {isDesignOpen && designCount > 0 && (
                      <tr className="bg-warm-sand/10">
                        <td colSpan={7} className="py-3 px-4">
                          <p className="text-xs font-medium text-foreground mb-2">Design files for printing:</p>
                          <div className="space-y-1">
                            {(o.items ?? []).filter((i) => i.designUrl).map((item, i) => (
                              <div key={i} className="flex items-center gap-2 text-xs">
                                <span className="text-foreground/80">{item.name} × {item.quantity}</span>
                                <a href={item.designUrl} target="_blank" rel="noopener noreferrer"
                                  className="text-gold-deep hover:underline truncate max-w-xs">
                                  {item.designUrl?.split("/").pop()?.split("?")[0] ?? "View design"} ↗
                                </a>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {selected && (
        <div className="mt-4 p-4 bg-warm-sand/30 rounded-xl space-y-4">
          <div className="flex items-start justify-between gap-2">
            <div className="text-xs text-foreground/80">
              <p className="font-mono text-foreground">{selected.id}</p>
              {selected.customerName && <p>{selected.customerName}</p>}
              {selected.customerEmail && <p>{selected.customerEmail}</p>}
              {!selected.customerName && !selected.customerEmail && <p>No customer on record</p>}
            </div>
            <div className="flex items-center gap-3 shrink-0">
              <span className={`text-xs px-2 py-0.5 rounded-full ${statusClass(selected.status)}`}>{selected.status}</span>
              <button onClick={() => setExpandedId(null)} className="text-xs text-foreground/70 hover:text-primary">Close ✕</button>
            </div>
          </div>

          <OrderFulfillment key={selected.docId} order={selected} />

          <div className="border-t border-warm-sand/60 pt-3 space-y-2">
            <p className="text-xs font-medium text-foreground">Tracking</p>
            <input
              type="url"
              value={trackingUrl}
              onChange={(e) => setTrackingUrl(e.target.value)}
              placeholder="https://track.carrier.com/..."
              className="w-full px-3 py-2 rounded-lg border border-primary/20 bg-white text-sm focus:border-gold outline-none"
            />
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={trackingNumber}
                onChange={(e) => setTrackingNumber(e.target.value)}
                placeholder="Tracking number (e.g. 1Z999AA10123456784)"
                className="flex-1 px-3 py-2 rounded-lg border border-primary/20 bg-white text-sm focus:border-gold outline-none"
              />
              <button
                onClick={() => { void saveTracking(selected); }}
                disabled={savingTracking || (!trackingUrl && !trackingNumber)}
                className="px-4 py-2 bg-gold text-on-gold rounded-lg text-sm font-semibold disabled:opacity-50"
              >
                {savingTracking ? "Saving..." : "Save"}
              </button>
              <button
                onClick={() => { setTrackingUrl(""); setTrackingNumber(""); }}
                className="px-3 py-2 text-sm text-foreground/80 hover:text-primary"
              >
                Cancel
              </button>
            </div>
            <p className="text-[11px] text-foreground/60">Saving tracking marks this order SHIPPED.</p>
          </div>
        </div>
      )}
    </div>
  );
}

function UsersSection() {
  type UserRow = {
    uid: string;
    email: string;
    displayName?: string;
    createdAt?: unknown;
    updatedAt?: unknown;
    orderCount: number;
  };
  const [users, setUsers] = useState<UserRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    // Load users and all orders together, then tally orders per customer email.
    // (orders/ is readable by any signed-in user per firestore.rules.)
    Promise.all([getDocs(collection(db, "users")), getDocs(collection(db, "orders"))])
      .then(([userSnap, orderSnap]) => {
        const counts = new Map<string, number>();
        orderSnap.forEach((d) => {
          const email = (d.data() as { customerEmail?: string }).customerEmail?.toLowerCase();
          if (email) counts.set(email, (counts.get(email) ?? 0) + 1);
        });
        const rows: UserRow[] = userSnap.docs.map((d) => {
          const data = d.data() as { email?: string; displayName?: string; createdAt?: unknown; updatedAt?: unknown };
          const email = data.email ?? "";
          return {
            uid: d.id,
            email,
            displayName: data.displayName,
            createdAt: data.createdAt,
            updatedAt: data.updatedAt,
            orderCount: counts.get(email.toLowerCase()) ?? 0,
          };
        });
        // Most recently active first.
        rows.sort((a, b) => (toDate(b.updatedAt)?.getTime() ?? 0) - (toDate(a.updatedAt)?.getTime() ?? 0));
        setUsers(rows);
      })
      .catch((err) => setError(err.message))
      .finally(() => setLoading(false));
  }, []);

  if (loading) return <p className="text-sm text-foreground">Loading users...</p>;
  if (error) {
    return (
      <div>
        <p className="text-sm text-danger mb-2">Could not load users: {error}</p>
        <p className="text-xs text-foreground/80">
          Manage authentication in{" "}
          <a
            href="https://console.firebase.google.com/project/animas-reflections-pwa/authentication/users"
            target="_blank"
            rel="noopener noreferrer"
            className="text-gold-deep hover:underline"
          >
            Firebase Console
          </a>
          . Update Firestore rules if needed.
        </p>
      </div>
    );
  }
  if (!users?.length) {
    return (
      <div>
        <p className="text-sm text-foreground/80">
          No registered users found. Manage authentication in{" "}
          <a
            href="https://console.firebase.google.com/project/animas-reflections-pwa/authentication/users"
            target="_blank"
            rel="noopener noreferrer"
            className="text-gold-deep hover:underline"
          >
            Firebase Console
          </a>
          .
        </p>
      </div>
    );
  }

  return (
    <div>
      <p className="text-xs text-foreground/80 mb-3">{users.length} users registered.</p>
      <div className="space-y-2">
        {users.map((u) => (
          <div key={u.uid} className="flex items-center justify-between gap-4 text-sm p-3 bg-warm-sand/30 rounded-lg">
            <div className="min-w-0">
              <p className="font-medium truncate">{u.displayName || u.email}</p>
              {u.displayName && <p className="text-xs text-foreground/80 truncate">{u.email}</p>}
            </div>
            <div className="flex items-center gap-4 shrink-0 text-xs text-foreground/80">
              <span className="px-2 py-0.5 bg-gold/10 text-gold-ink rounded-full font-medium">
                {u.orderCount} {u.orderCount === 1 ? "order" : "orders"}
              </span>
              <span className="text-right leading-tight">
                {formatDate(u.createdAt) && <span className="block">Joined {formatDate(u.createdAt)}</span>}
                {formatDate(u.updatedAt) && <span className="block">Last seen {formatDate(u.updatedAt)}</span>}
              </span>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

export default function AdminDashboard() {
  return <RequireAdmin><ErrorBoundary><DashboardContent /></ErrorBoundary></RequireAdmin>;
}
