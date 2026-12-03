"use client";

import Script from "next/script";
import { useEffect, useRef, useState } from "react";

declare global {
  interface Window {
    turnstile: {
      ready(callback: () => void): void;
      render(container: HTMLElement, options: { sitekey: string; action: string }): string;
      remove(widgetId: string): void;
    };
  }
}

export function MagicLinkChallenge({ siteKey }: { siteKey: string }) {
  const container = useRef<HTMLDivElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!ready || !container.current) return;

    const widgetId = window.turnstile.render(container.current, {
      sitekey: siteKey,
      action: "magic_link",
    });
    return () => window.turnstile.remove(widgetId);
  }, [ready, siteKey]);

  return (
    <>
      <div ref={container} />
      <Script
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        onReady={() => window.turnstile.ready(() => setReady(true))}
      />
    </>
  );
}
