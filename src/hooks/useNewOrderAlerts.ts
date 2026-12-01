"use client";

/**
 * Live "an order just landed" alert for the admin.
 *
 * The shop had no notification channel at all: Square only emails new-order notices for its own
 * Square Online storefront, orders created here through the Orders API never triggered one, and
 * emailing from the site needs a sending account. This needs none of that — it watches the same
 * `orders` collection the Orders tab reads and makes a noise with a tab open.
 *
 * Deliberately narrow:
 *   - only fires for documents that appear AFTER the first snapshot, so opening the admin does not
 *     shout about yesterday's orders;
 *   - only for orders that look paid (a PENDING/awaiting-payment record is not a sale yet);
 *   - never throws: a browser that denies notifications still gets the on-screen banner and beep.
 */
import { useEffect, useRef, useState } from "react";
import { collection, limit, onSnapshot, orderBy, query } from "firebase/firestore";
import { db } from "@/lib/firebase";

export interface NewOrderAlert {
  id: string;
  customer: string;
  total: number;
  at: number;
}

const PAID_STATUSES = new Set(["PAID", "COMPLETED", "PROCESSING", "FULFILLED", "SHIPPED", "DELIVERED"]);

/** A short two-tone chime, generated so no audio file has to ship. */
function chime(): void {
  try {
    const Ctx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctx) return;
    const ctx = new Ctx();
    const now = ctx.currentTime;
    [880, 1320].forEach((freq, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, now + i * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.25, now + i * 0.18 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + i * 0.18 + 0.16);
      osc.connect(gain).connect(ctx.destination);
      osc.start(now + i * 0.18);
      osc.stop(now + i * 0.18 + 0.18);
    });
    setTimeout(() => void ctx.close(), 800);
  } catch {
    // audio blocked or unsupported — the banner still shows
  }
}

/** Unacknowledged order ids, so a reload does not silently lose the badge. */
const UNACK_KEY = "animas-unack-orders";

function readUnack(): string[] {
  try {
    const raw = localStorage.getItem(UNACK_KEY);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}

function writeUnack(ids: string[]): void {
  try {
    localStorage.setItem(UNACK_KEY, JSON.stringify(ids));
  } catch {
    // storage blocked: the badge simply does not survive a reload
  }
}

export function useNewOrderAlerts() {
  const [latest, setLatest] = useState<NewOrderAlert | null>(null);
  const [count, setCount] = useState(() => readUnack().length);
  const seen = useRef<Set<string> | null>(null);

  useEffect(() => {
    const q = query(collection(db, "orders"), orderBy("createdAt", "desc"), limit(25));
    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        const first = seen.current === null;
        if (first) {
          seen.current = new Set(snap.docs.map((d) => d.id));
          return;
        }
        const fresh: NewOrderAlert[] = [];
        for (const docSnap of snap.docs) {
          if (seen.current!.has(docSnap.id)) continue;
          seen.current!.add(docSnap.id);

          const data = docSnap.data() as Record<string, unknown>;
          const status = String(data.status ?? "").toUpperCase();
          if (!PAID_STATUSES.has(status)) continue;

          const totals = (data.totals ?? {}) as Record<string, unknown>;
          const total = Number(totals.grandTotal ?? 0);
          fresh.push({
            id: docSnap.id,
            customer: String(data.customerName || data.customerEmail || "customer"),
            total: Number.isFinite(total) ? total : 0,
            at: Date.now(),
          });
        }
        if (fresh.length === 0) return;

        setLatest(fresh[0]);
        // Remembered, so a reload keeps the badge instead of quietly forgetting the order.
        writeUnack([...new Set([...readUnack(), ...fresh.map((f) => f.id)])]);
        setCount((n) => n + fresh.length);
        chime();

        try {
          if ("Notification" in window) {
            if (Notification.permission === "granted") {
              const top = fresh[0];
              new Notification(
                fresh.length === 1 ? `New order $${top.total.toFixed(2)}` : `${fresh.length} new orders`,
                { body: `${top.customer} — open Admin → Orders`, tag: "animas-order" },
              );
            }
          }
        } catch {
          // notifications denied or unsupported; the banner still shows
        }
      },
      () => {
        // A read failure must not break the admin — the Orders tab reports those itself.
      },
    );
    return () => unsubscribe();
  }, []);

  // The tab title is the only notification that reaches someone looking at another tab.
  useEffect(() => {
    const base = "Admin | Animas Reflections";
    document.title = count > 0 ? `(${count}) New order — ${base}` : base;
    return () => {
      document.title = base;
    };
  }, [count]);

  /** Ask once, from a click — browsers ignore permission requests that are not user-initiated. */
  const enableDesktopAlerts = async (): Promise<boolean> => {
    try {
      if (!("Notification" in window)) return false;
      if (Notification.permission === "granted") return true;
      const result = await Notification.requestPermission();
      return result === "granted";
    } catch {
      return false;
    }
  };

  return {
    latest,
    count,
    dismiss: () => {
      writeUnack([]);
      setLatest(null);
      setCount(0);
    },
    enableDesktopAlerts,
    permission: typeof window !== "undefined" && "Notification" in window ? Notification.permission : "unsupported",
  };
}
