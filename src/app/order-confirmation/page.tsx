"use client";

import { Suspense } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import PageLayout from "@/components/layout/page-layout";

function ConfirmationContent() {
  const searchParams = useSearchParams();
  const orderId = searchParams.get("orderId") || "";
  // Never assume success. The checkout passes the real payment status; a bare or
  // hand-edited URL carries none, and this page used to default to "COMPLETED",
  // so /order-confirmation/ on its own announced a confirmed order to anyone.
  const paymentStatus = searchParams.get("status") || "";
  const confirmed = paymentStatus === "COMPLETED" && orderId.length > 0;
  // "0" means the charge succeeded but the Firestore mirror write failed —
  // surface a warning instead of a silently missing order history.
  const mirrorFailed = searchParams.get("mirrored") === "0";

  // The address the customer actually typed, remembered at redirect time. Shown back so a
  // password manager quietly filling the field is noticed now rather than after a missing
  // receipt. Absent when storage is blocked, so the line simply does not render.
  // What Square actually charged, remembered at redirect time. Without it the page
  // confirmed the order without ever stating the amount the customer paid.
  const chargedCents = (() => {
    try {
      const raw = sessionStorage.getItem("animas-last-order-charged");
      const n = raw ? Number(raw) : NaN;
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  })();
  const receiptEmail = (() => {
    try {
      return sessionStorage.getItem("animas-last-order-email") || "";
    } catch {
      return "";
    }
  })();

  return (
    <PageLayout>
      <main className="flex-1 max-w-2xl mx-auto w-full px-4 sm:px-6 pt-12 sm:pt-20 pb-16 text-center">
        {confirmed ? (
          <>
            {/* Success Icon */}
            <div className="mx-auto w-20 h-20 rounded-full bg-green-100 flex items-center justify-center mb-6">
              <svg viewBox="0 0 24 24" fill="currentColor" className="w-10 h-10 text-green-600">
                <path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41L9 16.17z" />
              </svg>
            </div>

            <h1 className="text-3xl sm:text-4xl font-bold font-display mb-4">
              Order Confirmed!
            </h1>
            <p className="text-foreground mb-8 max-w-md mx-auto leading-relaxed">
              Thank you for your order! We&apos;ve received it and will begin processing
              right away. Please keep your order reference below — we&apos;ll be in touch at
              the email address you gave us. If a Square receipt is enabled for our shop,
              it arrives separately from Square.
            </p>
            {chargedCents > 0 && (
              <p className="text-lg font-semibold text-gold-deep mb-6">
                Charged {"$"}{(chargedCents / 100).toFixed(2)}
                <span className="block text-xs font-normal text-foreground/70 mt-1">
                  Including sales tax
                </span>
              </p>
            )}
            {receiptEmail && (
              <p className="text-sm text-foreground/80 mb-8 max-w-md mx-auto">
                Your receipt is being sent to <strong>{receiptEmail}</strong>. If that address
                is wrong, tell us the order reference below and we will send it again.
              </p>
            )}
          </>
        ) : (
          <>
            <h1 className="text-3xl sm:text-4xl font-bold font-display mb-4">Order Status</h1>
            <p className="text-foreground mb-8 max-w-md mx-auto leading-relaxed">
              We can&apos;t confirm an order from this page. If you have just paid, check your
              email for the Square receipt, or send us your order reference and we&apos;ll look
              it up.
            </p>
          </>
        )}

        {mirrorFailed && (
          <div className="bg-gold/10 border border-gold/30 rounded-xl p-4 mb-6 text-sm text-left max-w-md mx-auto">
            Your payment succeeded, but we couldn&apos;t save your order to your
            account history right away. Keep your order reference — if it
            doesn&apos;t appear in your account, contact us and we&apos;ll sort it out.
          </div>
        )}

        {orderId && (
          <div className="bg-warm-sand rounded-2xl p-6 mb-8 inline-block">
            <p className="text-xs text-foreground/80 mb-1">Order Reference</p>
            <p className="text-lg font-mono font-bold text-primary">{orderId}</p>
            {paymentStatus && (
              <p className="text-xs text-green-600 mt-2">
                Payment Status: {paymentStatus}
              </p>
            )}
          </div>
        )}

        <div className="flex flex-col sm:flex-row gap-4 justify-center">
          <Link
            href="/shop"
            className="inline-flex items-center justify-center h-14 px-10 rounded-2xl bg-gold text-on-gold font-semibold hover:bg-gold-light transition-colors btn-tactile btn-gold-tactile"
          >
            Continue Shopping
          </Link>
          <Link
            href="/"
            className="inline-flex items-center justify-center h-14 px-10 rounded-2xl bg-primary/10 text-primary font-semibold hover:bg-primary/20 transition-colors"
          >
            Back to Home
          </Link>
        </div>

        <div className="mt-12 text-sm text-foreground/80">
          <p>
            Questions about your order?{" "}
            <Link href="/contact" className="text-gold-deep hover:underline">
              Contact us
            </Link>
          </p>
          <p className="mt-1">970-769-2779 &middot; AnimasReflections@gmail.com</p>
        </div>
      </main>
    </PageLayout>
  );
}

export default function OrderConfirmationPage() {
  return (
    <Suspense fallback={
      <PageLayout>
        <div className="flex items-center justify-center min-h-[50vh]">
          <div className="flex gap-3">
            <div className="w-3 h-3 bg-gold rounded-full animate-bounce" />
            <div className="w-3 h-3 bg-gold rounded-full animate-bounce [animation-delay:130ms]" />
            <div className="w-3 h-3 bg-gold rounded-full animate-bounce [animation-delay:260ms]" />
          </div>
        </div>
      </PageLayout>
    }>
      <ConfirmationContent />
    </Suspense>
  );
}
