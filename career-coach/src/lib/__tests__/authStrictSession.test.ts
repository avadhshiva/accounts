import { beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => {
  const store = new Map<string, string>();
  return {
    store,
    get: vi.fn((name: string) =>
      store.has(name) ? { name, value: store.get(name)! } : undefined
    ),
    set: vi.fn((name: string, value: string) => store.set(name, value)),
    delete: vi.fn((name: string) => store.delete(name)),
  };
});

vi.mock("next/headers", () => ({
  cookies: async () => jar,
}));

import {
  createSession,
  getSessionUserStrict,
  SessionUnavailableError,
} from "@/lib/auth";
import { userRepo } from "@/lib/db";

const COOKIE = "pathly_session";

describe("getSessionUserStrict", () => {
  beforeEach(() => {
    jar.store.clear();
    vi.restoreAllMocks();
  });

  it("returns null when no session cookie exists", async () => {
    await expect(getSessionUserStrict()).resolves.toBeNull();
    expect(jar.get).toHaveBeenCalledWith(COOKIE);
  });

  it("returns null for an invalid JWT without querying the repository", async () => {
    const findById = vi.spyOn(userRepo, "findById");
    jar.store.set(COOKIE, "not-a-valid-jwt");

    await expect(getSessionUserStrict()).resolves.toBeNull();
    expect(findById).not.toHaveBeenCalled();
  });

  it("throws SessionUnavailableError when the user repository fails", async () => {
    await createSession("strict-session-test-user", 1);

    const findById = vi
      .spyOn(userRepo, "findById")
      .mockRejectedValueOnce(new Error("database connection failed"));

    await expect(getSessionUserStrict()).rejects.toBeInstanceOf(
      SessionUnavailableError
    );

    expect(findById).toHaveBeenCalledWith("strict-session-test-user");
  });
});
