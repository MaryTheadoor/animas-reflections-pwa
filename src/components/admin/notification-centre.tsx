"use client";

/**
 * Standing notices for the admin: things that are wrong right now and nobody has been told.
 *
 * The new-order alert says "something good happened". This says "something is broken", which is the
 * half that usually goes unnoticed — a payment recorded but never completed, or an email alert that
 * is silently inert because no sending account exists.
 *
 * Every check here is first-party: Firestore and our own health endpoint. Nothing needs a third-party
 * service, and nothing fires unless it has something specific to say — a notice bar that is always on
 * is a notice bar nobody reads.
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { collection, onSnapshot, query, where } from "firebase/firestore";
import { db } from "@/lib/firebase";

interface StuckOrder {
  id: string;
  at: number;
}

const STUCK_AFTER_MS = 30 * 60 * 1000;

function ageMinutes(iso: string | undefined): number | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return null;
  return (Date.now() - t) / 60000;
}

export default function NotificationCentre() {
  const [stuck, setStuck] = useState<StuckOrder[]>([]);
  const [emailOff, setEmailOff] = useState(false);
  const [dismissed, setDismissed] = useState<Set<string>>(new Set());

  // Orders recorded but never paid: the signature of a payment that failed after the order was
  // written. Left alone these sit in the list for ever looking like real orders.
  useEffect(() => {
    const q = query(collection(db, "orders"), where("status", "==", "AWAITING_PAYMENT"));
    const unsubscribe = onSnapshot(
      q,
      (snap) => {
        const now = Date.now();
        const old = snap.docs
          .map((d) => {
            const data = d.data() as Record<string, unknown>;
            const minutes = ageMinutes(String(data.createdAt ?? ""));
            return { id: d.id, minutes };
          })
          .filter((o): o is { id: string; minutes: number } => o.minutes !== null && o.minutes * 60000 > STUCK_AFTER_MS)
          .map((o) => ({ id: o.id, at: now - o.minutes * 60000 }));
        setStuck(old);
      },
      () => {
        // A read failure is the Orders tab's problem to report; stay quiet here.
      },
    );
    return () => unsubscribe();
  }, []);

  // Is the order-alert email actually able to send?
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const base = "https://us-central1-animas-reflections-pwa.cloudfunctions.net";
        const res = await fetch(`${base}/health`);
        const body = (await res.json()) as { orderAlerts?: boolean };
        if (!cancelled) setEmailOff(body.orderAlerts === false);
      } catch {
        // No health endpoint means no claim either way — say nothing rather than guess.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const notices: { key: string; text: string; action?: { label: string; href: string } }[] = [];

  if (stuck.length > 0) {
    notices.push({
      key: "stuck-payments",
      text:
        stuck.length === 1
          ? "1 order was recorded but never completed payment — the customer may have been charged."
          : `${stuck.length} orders were recorded but never completed payment — customers may have been charged.`,
      action: { label: "Check orders", href: "/admin" },
    });
  }

  if (emailOff) {
    notices.push({
      key: "email-off",
      text: "Order-alert emails are not sending — no sending account is configured. The admin alerts below still work.",
    });
  }

  const visible = notices.filter((n) => !dismissed.has(n.key));
  if (visible.length === 0) return null;

  return (
    <div className="space-y-2 mb-4">
      {visible.map((n) => (
        <div
          key={n.key}
          className="flex flex-wrap items-center gap-3 rounded-xl border border-danger/30 bg-danger/5 px-4 py-2.5 text-xs"
        >
          <span className="text-foreground">{n.text}</span>
          {n.action && (
            <Link href={n.action.href} className="font-medium text-gold-deep hover:underline">
              {n.action.label}
            </Link>
          )}
          <button
            type="button"
            onClick={() => setDismissed((prev) => new Set(prev).add(n.key))}
            className="ml-auto text-foreground/60 hover:underline"
          >
            Dismiss
          </button>
        </div>
      ))}
    </div>
  );
}
