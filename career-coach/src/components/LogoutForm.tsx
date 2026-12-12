"use client";

import { useActionState } from "react";

export type LogoutFormState = { error: string | null };

/** Log-out button for the server-rendered shell: shows a retryable error if sign-out failed. */
export function LogoutForm({ action }: { action: (prev: LogoutFormState) => Promise<LogoutFormState> }) {
  const [state, formAction, pending] = useActionState(action, { error: null });
  return (
    <div className="flex flex-col items-end gap-1">
      <form action={formAction}>
        <button className="btn btn-ghost px-3 py-1.5 text-xs" type="submit" disabled={pending}>
          Log out
        </button>
      </form>
      {state.error ? (
        <p role="alert" className="max-w-[16rem] text-right text-xs text-[var(--ink-soft)]">
          {state.error}
        </p>
      ) : null}
    </div>
  );
}
