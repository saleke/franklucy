"use client";

import { useCallback, useRef } from "react";

export function useIdempotentPost() {
  const pending = useRef<{ url: string; body: string; key: string } | null>(null);
  const inFlight = useRef(false);

  return useCallback(async (url: string, payload: unknown) => {
    if (inFlight.current) return null;
    const body = JSON.stringify(payload);
    if (pending.current && (pending.current.url !== url || pending.current.body !== body)) {
      throw new Error("A previous request is still unconfirmed. Retry it with the original details before submitting a different transaction.");
    }
    const attempt = pending.current ?? { url, body, key: crypto.randomUUID() };
    pending.current = attempt;
    inFlight.current = true;
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": attempt.key },
        body: attempt.body,
      });
      const data = await response.json();
      if (response.ok || [400, 404, 422].includes(response.status)) pending.current = null;
      return { response, data };
    } catch {
      throw new Error("The result could not be confirmed. Retry with the same details to avoid recording it twice.");
    } finally {
      inFlight.current = false;
    }
  }, []);
}
