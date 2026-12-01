"use client";

import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import Image from "next/image";
import { deleteDoc, doc, setDoc } from "firebase/firestore";
import { deleteObject, getDownloadURL, ref, uploadBytes } from "firebase/storage";
import { db, storage } from "@/lib/firebase";
import { stripUndefined } from "@/lib/firestore-utils";
import AdminTooltip from "@/components/ui/admin-tooltip";
import { notifyProductPhotosChanged, useProductPhotos } from "@/hooks/useProductPhotos";
import { useSiteConfig } from "@/hooks/useSiteConfig";
import { useCatalog } from "@/hooks/useCatalog";
import {
  PRODUCT_PHOTO_VIEWS,
  PRODUCT_PHOTO_VIEW_LABELS,
  type ProductPhoto,
  type ProductPhotoView,
  type ProductType,
} from "@/types";
import {
  blankPhotoSets,
  coveredViews,
  filterPhotos,
  inferViewFromFilename,
  inferColorFromFilename,
  missingViews,
  safePhotoName,
} from "@/lib/product-photos";

/* ─── Admin → Product Photos ──────────────────────────────────────────
   The reusable library of blank-product photos.

   Why this exists: building a product meant uploading the same blank garment
   over and over — five mockup views per product, plus one per colour. Here it is
   uploaded once, with its blank product and view recorded, so a product can be
   filled from the library instead of from the filesystem.

   The list is grouped into blank-product sets rather than shown as a flat grid,
   because that is the unit that gets applied: "Gildan 18500 Hoodie" with front,
   back and sleeve already covered is one click, and it says which views are
   still missing rather than leaving that to be discovered afterwards.

   Distinction to keep in mind: the Images tab manages ONE product's photos; this
   manages the shared library those products draw from.
   ────────────────────────────────────────────────────────────────────── */

interface FormState {
  name: string;
  view: "" | ProductPhotoView;
  color: string;
  modifier: string;
  productType: "" | ProductType;
  categoryIds: string[];
  tags: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  view: "",
  color: "",
  modifier: "",
  productType: "",
  categoryIds: [],
  tags: "",
};

export default function ProductPhotoManager() {
  const { photos, loading, error: loadError, refresh } = useProductPhotos();
  const siteConfig = useSiteConfig();
  const { categories, products } = useCatalog();
  /** Modifier names already used across the catalogue, for the datalist. */
  const modifierOptions = useMemo(() => {
    const names = new Set<string>();
    for (const product of products) {
      for (const modifier of product.modifiers ?? []) {
        if (modifier.name) names.add(modifier.name);
      }
    }
    return [...names].sort();
  }, [products]);

  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [files, setFiles] = useState<File[]>([]);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Clicking Edit on a photo far down the page used to change a form the operator
  // could not see. Scroll the editor into view and flash it while it is open.
  const editorRef = useRef<HTMLElement>(null);
  const [flashEditor, setFlashEditor] = useState(false);
  // First-visit explainer. Read in an effect, not the state initialiser: this
  // component is prerendered, and localStorage does not exist on the server.
  const [helpOpen, setHelpOpen] = useState(false);
  useEffect(() => {
    // Deferred through setTimeout — the pattern the dashboard config load uses —
    // so the read does not set state synchronously inside the effect body.
    const t = setTimeout(() => {
      try {
        setHelpOpen(localStorage.getItem("pp-help-dismissed") !== "1");
      } catch {
        setHelpOpen(true);
      }
    }, 0);
    return () => clearTimeout(t);
  }, []);
  const dismissHelp = () => {
    setHelpOpen(false);
    try {
      localStorage.setItem("pp-help-dismissed", "1");
    } catch {
      // Private mode: the panel just comes back next visit.
    }
  };

  const colorOptions = siteConfig.catalog_options?.colors ?? [];
  const typeOptions = siteConfig.catalog_options?.productTypes ?? [];

  const sets = useMemo(() => blankPhotoSets(photos), [photos]);
  const visible = useMemo(() => filterPhotos(photos, { query }), [photos, query]);

  /** Sets, each with its member photos, narrowed to the current search. */
  const shownSets = useMemo(() => {
    const visibleIds = new Set(visible.map((p) => p.id));
    return sets
      .map((set) => ({
        set,
        members: photos
          .filter((p) => ((p.name ?? "").trim() || "Untitled blank") === set.name)
          .filter((p) => visibleIds.has(p.id)),
      }))
      .filter((entry) => entry.members.length > 0);
  }, [sets, photos, visible]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((prev) => ({ ...prev, [key]: value }));

  const resetForm = () => {
    setForm(EMPTY_FORM);
    setFiles([]);
    setEditingId(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  };

  const payload = () => {
    const tags = form.tags
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);
    return {
      name: form.name.trim(),
      // An empty category list means "fits anywhere" (absent), not "excluded
      // from everything" — that opt-out is data-level, not a UI choice.
      categoryIds: form.categoryIds.length > 0 ? form.categoryIds : null,
      tags: tags.length > 0 ? tags : null,
      color: form.color.trim() || null,
      modifier: form.modifier.trim() || null,
      productType: form.productType || null,
    };
  };

  /** Create one library entry per chosen file. */
  const handleUpload = async () => {
    const cleanName = form.name.trim();
    if (!cleanName) {
      setError("Give the blank product a name — it is what groups the views together.");
      return;
    }
    if (files.length === 0) {
      setError("Choose at least one image.");
      return;
    }
    setBusy(true);
    setError(null);
    setStatus(null);
    try {
      const meta = payload();
      let done = 0;
      for (const file of files) {
        setStatus(`Uploading ${done + 1} of ${files.length}…`);
        const id = crypto.randomUUID();
        const objectRef = ref(storage, `product-photos/${id}_${safePhotoName(file.name)}`);
        await uploadBytes(objectRef, file);
        const image_url = await getDownloadURL(objectRef);
        // The chosen view wins; otherwise read it out of the filename, so
        // "gildan-front.png" + "gildan-back.png" can be uploaded in one go.
        const view = form.view || inferViewFromFilename(file.name) || null;
        await setDoc(
          doc(db, "product_photos", id),
          stripUndefined({
            id,
            image_url,
            view,
            // `meta` already carries the trimmed name, category list and tags.
            ...meta,
            created_at: new Date().toISOString(),
          }) as unknown as ProductPhoto,
        );
        // The product editor's "apply a saved blank" picker reads this library.
        notifyProductPhotosChanged();
        done += 1;
      }
      setStatus(`Added ${done} photo${done === 1 ? "" : "s"} to “${cleanName}”.`);
      resetForm();
      await refresh();
    } catch (err) {
      setError("Upload failed: " + (err instanceof Error ? err.message : "unknown error"));
    } finally {
      setBusy(false);
    }
  };

  /** Save metadata edits, and replace the image only if a new file was chosen. */
  const handleSaveEdit = async () => {
    if (!editingId) return;
    if (!form.name.trim()) {
      setError("A photo needs a blank product name.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      let image_url: string | undefined;
      let view: ProductPhotoView | null = form.view || null;
      if (files[0]) {
        const objectRef = ref(storage, `product-photos/${editingId}_${safePhotoName(files[0].name)}`);
        await uploadBytes(objectRef, files[0]);
        image_url = await getDownloadURL(objectRef);
        // A replacement keeps the view unless the operator changed it.
        if (!form.view) view = inferViewFromFilename(files[0].name) ?? null;
      }
      await setDoc(
        doc(db, "product_photos", editingId),
        stripUndefined({ ...payload(), view, ...(image_url ? { image_url } : {}) }),
        { merge: true },
      );
      // The product editor's "apply a saved blank" picker reads this library.
      notifyProductPhotosChanged();
      setStatus("Saved.");
      resetForm();
      await refresh();
    } catch (err) {
      setError("Save failed: " + (err instanceof Error ? err.message : "unknown error"));
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (photo: ProductPhoto) => {
    if (!confirm(`Delete this photo of “${photo.name}”?`)) return;
    setError(null);
    try {
      const urlPath = decodeURIComponent(photo.image_url.split("/o/")[1]?.split("?")[0] ?? "");
      if (urlPath) await deleteObject(ref(storage, urlPath));
    } catch {
      // An external URL has no Storage object to remove.
    }
    try {
      await deleteDoc(doc(db, "product_photos", photo.id));
      await refresh();
    } catch (err) {
      setError("Delete failed: " + (err instanceof Error ? err.message : "unknown error"));
    }
  };

  const startEdit = (photo: ProductPhoto) => {
    setEditingId(photo.id);
    setFiles([]);
    setError(null);
    setStatus(null);
    setForm({
      name: photo.name ?? "",
      view: photo.view ?? "",
      color: photo.color ?? "",
      modifier: photo.modifier ?? "",
      productType: photo.productType ?? "",
      categoryIds: photo.categoryIds ?? [],
      tags: (photo.tags ?? []).join(", "),
    });
    if (fileInputRef.current) fileInputRef.current.value = "";
    setFlashEditor(true);
    window.setTimeout(() => {
      editorRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 0);
    window.setTimeout(() => setFlashEditor(false), 1600);
  };

  /** Assign a view to a photo that has none — the reason a set reads 0 of 5. */
  const assignView = async (photo: ProductPhoto, view: ProductPhotoView) => {
    try {
      await setDoc(doc(db, "product_photos", photo.id), stripUndefined({ view }), { merge: true });
      notifyProductPhotosChanged();
      await refresh();
    } catch (err) {
      setError("Could not set the view: " + (err instanceof Error ? err.message : "unknown error"));
    }
  };

  /** Fill missing views from filenames ("hoodie-front.png" -> Front). */
  const guessViews = async (blankName: string) => {
    const candidates = photos.filter(
      (p) => ((p.name ?? "").trim() || "Untitled blank") === blankName && (!p.view || !p.color),
    );
    let filled = 0;
    let colours = 0;
    for (const photo of candidates) {
      const file = photo.image_url.split("?")[0].split("/").pop() ?? "";
      const view = photo.view ?? inferViewFromFilename(file);
      // Colour is guessed the same way, against the shop's own colour list so the result
      // matches what products actually offer.
      const colour = photo.color ?? inferColorFromFilename(file, colorOptions.map((c) => c.name));
      if (!view && !colour) continue;
      await setDoc(
        doc(db, "product_photos", photo.id),
        stripUndefined({ ...(photo.view ? {} : { view }), ...(photo.color ? {} : { color: colour }) }),
        { merge: true },
      );
      if (!photo.view && view) filled += 1;
      if (!photo.color && colour) colours += 1;
    }
    notifyProductPhotosChanged();
    await refresh();
    setStatus(
      filled > 0 || colours > 0
        ? `From filenames in “${blankName}”: ${filled} view${filled === 1 ? "" : "s"}, ${colours} colour${colours === 1 ? "" : "s"} filled.`
        : "No filename in that blank named a view or a colour — set them by hand below.",
    );
  };

  const handleFiles = (e: ChangeEvent<HTMLInputElement>) => {
    setFiles(Array.from(e.target.files ?? []).filter((f) => f.type.startsWith("image/")));
  };

  const inferred = files.map((f) => inferViewFromFilename(f.name));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold font-display mb-1">Product Photo Library</h2>
        <p className="text-sm text-foreground/70">
          Upload a blank product once and reuse it on every product that uses it. Record which
          view each photo is, and upload all the views at once — the filename decides the view
          when you leave it on <em>Auto</em>. The <strong>Images</strong> tab still manages one
          product&rsquo;s own photos; this is the shared library those products draw from.
        </p>
      </div>


      {helpOpen && (
        <section className="rounded-2xl border border-gold/30 bg-gold/5 p-4">
          <div className="flex items-start justify-between gap-3">
            <h3 className="font-bold font-display text-sm">How the photo library works</h3>
            <button onClick={dismissHelp} className="text-xs font-medium text-gold-deep hover:underline">
              Got it
            </button>
          </div>
          <ol className="mt-2 space-y-1.5 text-xs text-foreground/85 list-decimal pl-5">
            <li>
              <strong>One blank product = one set.</strong> Photos that share the blank product name
              (e.g. “Gildan 18500 Hoodie”) are grouped, so a product can take all five mockup views
              in one action.
            </li>
            <li>
              <strong>Every photo needs a view.</strong> Front, Back, Sleeve, Left Side or Right
              Side — that is the slot it fills. Leave View on <em>Auto</em> and the filename decides
              (“hoodie-front.png” → Front).
            </li>
            <li>
              <strong>Colour is optional, and it changes the job.</strong> Leave it blank for the
              garment&rsquo;s standard views — those fill a product&rsquo;s base mockups. Set a
              colour only when the photo shows that colour; those fill that colour&rsquo;s slot
              instead, which is what a customer sees after picking the colour.
            </li>
            <li>
              <strong>Modifier is optional too.</strong> Naming a modifier makes the photo the
              background when a customer selects that option (a printed logo, for example).
            </li>
            <li>
              <strong>Applying is one click.</strong> In a product&rsquo;s editor, open
              &ldquo;Apply a saved blank product&rdquo; and click the set. Only the views the set
              actually has are filled; nothing else on the product changes. Save the product
              afterwards.
            </li>
          </ol>
        </section>
      )}

      {/* ── Add / edit ── */}
      <section
        ref={editorRef}
        className={`bg-white rounded-2xl shadow-card border p-5 space-y-4 transition-all ${
          flashEditor ? "border-gold ring-2 ring-gold/40" : "border-warm-sand"
        }`}
      >
        <h3 className="font-bold font-display text-sm">
          {editingId ? "Edit photo" : "Add photos"}
        </h3>

        {editingId && (
          <div className="flex items-center justify-between gap-3 rounded-xl bg-gold/10 border border-gold/40 px-3 py-2">
            <p className="text-xs text-foreground">
              Editing <strong>{form.name || "this photo"}</strong>
              {form.view ? " — " + PRODUCT_PHOTO_VIEW_LABELS[form.view] : ""}. The current image is
              kept unless you choose a replacement.
            </p>
            <button onClick={resetForm} className="text-xs font-medium text-gold-deep hover:underline">
              Cancel
            </button>
          </div>
        )}

        {editingId && (() => {
          const current = photos.find((p) => p.id === editingId);
          return current?.image_url ? (
            <div className="flex items-center gap-3">
              <Image
                src={current.image_url}
                alt="Current photo"
                width={80}
                height={80}
                className="rounded-lg object-cover border border-warm-sand"
              />
              <p className="text-[11px] text-foreground/70">
                This is the current photo. Upload a file below only to replace it.
              </p>
            </div>
          ) : null;
        })()}

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          <div className="sm:col-span-2 lg:col-span-1">
            <label htmlFor="pp-name" className="text-xs font-medium text-primary block mb-1">
              Blank product *
            </label>
            <AdminTooltip content="Photos that share this name are one set. A product filled from the set receives every mockup view it has in one click.">
              <span className="sr-only">Help with the blank product name</span>
            </AdminTooltip>
            <input
              id="pp-name"
              list="pp-name-options"
              value={form.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="Gildan 18500 Hoodie"
              className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
            />
            <datalist id="pp-name-options">
              {sets.map((s) => (
                <option key={s.name} value={s.name} />
              ))}
            </datalist>
          </div>

          <div>
            <label htmlFor="pp-view" className="text-xs font-medium text-primary block mb-1">
              View
            </label>
            <select
              id="pp-view"
              value={form.view}
              onChange={(e) => set("view", e.target.value as FormState["view"])}
              className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
            >
              <option value="">Auto (read from the filename)</option>
              {PRODUCT_PHOTO_VIEWS.map((v) => (
                <option key={v} value={v}>
                  {PRODUCT_PHOTO_VIEW_LABELS[v]}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="pp-color" className="text-xs font-medium text-primary block mb-1">
              Colour (optional)
            </label>
            <AdminTooltip content="Leave blank for the garment's standard Front/Back/Sleeve photos — that is what fills a product's base mockups. Set a colour only when this photo shows that colour.">
              <span className="sr-only">Help with colour</span>
            </AdminTooltip>
            <input
              id="pp-color"
              list="pp-color-options"
              value={form.color}
              onChange={(e) => set("color", e.target.value)}
              placeholder="e.g. Black"
              className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
            />
            <p className="text-[10px] text-foreground/70 mt-1">
              Leave this <strong>blank</strong> for the garment&rsquo;s standard Front/Back/Sleeve
              photos — that is what fills a product&rsquo;s mockups in one click. Set a colour only
              when the photo shows that colour specifically.
            </p>
            <datalist id="pp-color-options">
              {colorOptions.map((c) => (
                <option key={c.name} value={c.name} />
              ))}
            </datalist>
          </div>

          <div>
            <label htmlFor="pp-modifier" className="text-xs font-medium text-primary block mb-1">
              Modifier (optional)
            </label>
            <AdminTooltip content="Optional. Naming a modifier makes this photo the background when a customer selects that option in the customizer or product page.">
              <span className="sr-only">Help with modifier</span>
            </AdminTooltip>
            <input
              id="pp-modifier"
              list="pp-modifier-options"
              value={form.modifier}
              onChange={(e) => set("modifier", e.target.value)}
              placeholder="e.g. Back Print"
              className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
            />
            <datalist id="pp-modifier-options">
              {modifierOptions.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
            <p className="text-[10px] text-foreground/70 mt-1">
              The background shown when a customer picks this modifier.
            </p>
          </div>

          <div>
            <label htmlFor="pp-type" className="text-xs font-medium text-primary block mb-1">
              Product type
            </label>
            <select
              id="pp-type"
              value={form.productType}
              onChange={(e) => set("productType", e.target.value as FormState["productType"])}
              className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
            >
              <option value="">Any type</option>
              {typeOptions.map((t) => (
                <option key={t.value} value={t.value}>
                  {t.label}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="pp-tags" className="text-xs font-medium text-primary block mb-1">
              Tags (comma separated)
            </label>
            <input
              id="pp-tags"
              value={form.tags}
              onChange={(e) => set("tags", e.target.value)}
              placeholder="fleece, heavyweight"
              className="w-full px-3 py-2 rounded-lg border border-primary/20 focus:border-gold outline-none text-sm"
            />
          </div>
        </div>

        {/* Categories: none selected = fits any category */}
        <div>
          <span className="text-xs font-medium text-primary block mb-1.5">
            Categories <span className="text-foreground/70 font-normal">— none selected fits any category</span>
          </span>
          <div className="flex flex-wrap gap-1.5">
            {categories.length === 0 && (
              <span className="text-xs text-foreground/70">No categories yet.</span>
            )}
            {categories.map((cat) => {
              const on = form.categoryIds.includes(cat.id);
              return (
                <button
                  key={cat.id}
                  type="button"
                  aria-pressed={on}
                  onClick={() =>
                    set(
                      "categoryIds",
                      on ? form.categoryIds.filter((id) => id !== cat.id) : [...form.categoryIds, cat.id],
                    )
                  }
                  className={`px-3 py-1 rounded-full text-xs font-medium transition-colors ${
                    on ? "bg-primary text-white" : "bg-warm-sand/50 text-foreground hover:bg-warm-sand"
                  }`}
                >
                  {cat.name}
                </button>
              );
            })}
          </div>
        </div>

        <div>
          <label htmlFor="pp-files" className="text-xs font-medium text-primary block mb-1">
            {editingId ? "Replace image (optional)" : "Images *"}
          </label>
          <input
            id="pp-files"
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple={!editingId}
            onChange={handleFiles}
            className="w-full text-sm text-foreground file:mr-3 file:px-3 file:py-1.5 file:rounded-lg file:border-0 file:bg-warm-sand file:text-foreground file:text-xs file:font-medium"
          />
          {!editingId && files.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-foreground/70">
              {files.map((f, i) => (
                <li key={f.name + i}>
                  {f.name}{" "}
                  <span className="text-gold-deep">
                    → {inferred[i] ? PRODUCT_PHOTO_VIEW_LABELS[inferred[i]!] : form.view ? PRODUCT_PHOTO_VIEW_LABELS[form.view] : "no view — pick one"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={editingId ? handleSaveEdit : handleUpload}
            disabled={busy}
            className="px-5 py-2 rounded-xl text-sm font-medium bg-gold text-on-gold hover:bg-gold-light transition-colors disabled:opacity-50"
          >
            {busy ? "Working…" : editingId ? "Save changes" : `Add ${files.length > 1 ? `${files.length} photos` : "photo"}`}
          </button>
          {status && <span className="text-xs text-foreground/70">{status}</span>}
          {error && (
            <span role="alert" className="text-xs text-danger">
              {error}
            </span>
          )}
          {loadError && <span role="alert" className="text-xs text-danger">Library read failed: {loadError}</span>}
        </div>
      </section>

      {/* ── Library ── */}
      <section className="space-y-4">
        <div className="flex items-center gap-3 flex-wrap">
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search blank products, colours, tags…"
            aria-label="Search the photo library"
            className="flex-1 min-w-[220px] px-3 py-2 rounded-xl border border-primary/20 bg-white focus:border-gold outline-none text-sm"
          />
          <span className="text-xs text-foreground/70">
            {photos.length} photo{photos.length === 1 ? "" : "s"} · {sets.length} blank
            {sets.length === 1 ? "" : "s"}
          </span>
        </div>

        {loading && <p className="text-sm text-foreground/70">Loading the library…</p>}

        {!loading && shownSets.length === 0 && (
          <p className="text-sm text-foreground/70">
            {photos.length === 0
              ? "Nothing here yet. Add a blank product's photos above and they can be reused on every product."
              : "No blank products match that search."}
          </p>
        )}

        {shownSets.map(({ set: blank, members }) => {
          const covered = coveredViews(blank);
          const missing = missingViews(blank);
          const colours = Object.keys(blank.byColorView);
          const modifiers = Object.keys(blank.byModifier);
          const unplaced = blank.unplaced.length;
          return (
            <div key={blank.name} className="bg-white rounded-2xl shadow-card border border-warm-sand p-4">
              <div className="flex items-start justify-between gap-3 flex-wrap mb-3">
                <div>
                  <h3 className="font-bold font-display text-sm">{blank.name}</h3>
                  <p className="text-xs text-foreground/70 mt-0.5">
                    {members.length} photo{members.length === 1 ? "" : "s"} ·{" "}
                    {covered.length > 0
                      ? `covers ${covered.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ")}`
                      : colours.length > 0
                        ? "no base views yet"
                        : "no views yet"}
                    {missing.length > 0 &&
                      ` · missing ${missing.map((v) => PRODUCT_PHOTO_VIEW_LABELS[v]).join(", ")}`}
                    {colours.length > 0 && ` · ${colours.length} colour-specific`}
                    {modifiers.length > 0 && ` · ${modifiers.length} modifier-specific`}
                    {unplaced > 0 && ` · ${unplaced} with no view`}
                  </p>
                  {covered.length === 0 && colours.length > 0 && (
                    <p className="text-[11px] text-gold-deep mt-1 max-w-xl">
                      These photos are tied to a <strong>colour</strong>, so they fill that colour&rsquo;s
                      slots — not the product&rsquo;s base mockups. For the garment&rsquo;s standard
                      Front/Back/Sleeve shots, upload them with the colour left blank.
                    </p>
                  )}
                  {unplaced > 0 && (
                    <button
                      type="button"
                      onClick={() => guessViews(blank.name)}
                      className="mt-1 text-[11px] font-medium text-gold-deep hover:underline"
                    >
                      Guess views from filenames
                    </button>
                  )}
                  {blank.productType && (
                    <span className="inline-block mt-1 mr-1 px-2 py-0.5 rounded-full bg-primary/10 text-primary text-[10px] font-medium">
                      {typeOptions.find((t) => t.value === blank.productType)?.label ?? blank.productType}
                    </span>
                  )}
                  {blank.categoryIds.map((id) => (
                    <span key={id} className="inline-block mt-1 mr-1 px-2 py-0.5 rounded-full bg-plum/10 text-plum-ink text-[10px] font-medium">
                      {categories.find((c) => c.id === id)?.name ?? id}
                    </span>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-6 gap-3">
                {members.map((photo) => (
                  <figure key={photo.id} className="space-y-1">
                    <div className="relative aspect-square rounded-xl overflow-hidden bg-warm-sand/40 border border-warm-sand">
                      {photo.image_url ? (
                        <Image
                          src={photo.image_url}
                          alt={`${photo.name}${photo.view ? ` — ${PRODUCT_PHOTO_VIEW_LABELS[photo.view]}` : ""}`}
                          width={200}
                          height={200}
                          className="w-full h-full object-contain"
                        />
                      ) : null}
                    </div>
                    <figcaption className="text-[10px] text-foreground/70 leading-tight">
                      {photo.view ? PRODUCT_PHOTO_VIEW_LABELS[photo.view] : "no view"}
                      {photo.color ? ` · ${photo.color}` : ""}{photo.modifier ? ` · ${photo.modifier}` : ""}
                    </figcaption>
                    {!photo.view && (
                      <select
                        aria-label={`Set a view for this ${photo.name} photo`}
                        defaultValue=""
                        onChange={(e) => {
                          const view = e.target.value as ProductPhotoView;
                          if (view) void assignView(photo, view);
                        }}
                        className="w-full px-1.5 py-1 rounded-md border border-primary/20 text-[10px] bg-white"
                      >
                        <option value="">Set view…</option>
                        {PRODUCT_PHOTO_VIEWS.map((v) => (
                          <option key={v} value={v}>
                            {PRODUCT_PHOTO_VIEW_LABELS[v]}
                          </option>
                        ))}
                      </select>
                    )}
                    <div className="flex gap-2 text-[10px]">
                      <button onClick={() => startEdit(photo)} className="text-primary hover:underline">
                        Edit
                      </button>
                      <button onClick={() => handleDelete(photo)} className="text-danger hover:underline">
                        Delete
                      </button>
                    </div>
                  </figure>
                ))}
              </div>
            </div>
          );
        })}
      </section>
    </div>
  );
}
