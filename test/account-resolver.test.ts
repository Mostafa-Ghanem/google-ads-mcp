import { describe, expect, it } from "vitest";
import { resolveAccountContext, withPermissionRetry } from "../src/google-ads/account-resolver";
import { AppError } from "../src/google-ads/errors";
import { normalizeCustomerId } from "../src/google-ads/client";

/** Minimal D1 stand-in that records the bound parameters. */
function fakeDb(row: unknown, capture: { bindings?: unknown[] } = {}) {
  return {
    prepare() {
      return {
        bind(...args: unknown[]) {
          capture.bindings = args;
          return { first: async () => row };
        },
      };
    },
  } as unknown as D1Database;
}

const directAccount = {
  customer_id: "1234567890",
  login_customer_id: null,
  direct_access: 1,
  can_query_metrics: 1,
  is_manager: 0,
  descriptive_name: "Grenada Client",
  currency_code: "SAR",
  time_zone: "Asia/Riyadh",
  google_connection_id: "conn-1",
};

const managedAccount = {
  ...directAccount,
  customer_id: "9998887776",
  login_customer_id: "1112223334",
  direct_access: 0,
};

const managerAccount = {
  ...directAccount,
  customer_id: "1112223334",
  is_manager: 1,
  can_query_metrics: 0,
};

describe("normalizeCustomerId", () => {
  it("strips every non-digit", () => {
    expect(normalizeCustomerId("123-456-7890")).toBe("1234567890");
    expect(normalizeCustomerId(" 123 456 7890 ")).toBe("1234567890");
    expect(normalizeCustomerId(1234567890)).toBe("1234567890");
  });

  it("rejects input with no digits", () => {
    expect(() => normalizeCustomerId("abc")).toThrow(AppError);
    expect(() => normalizeCustomerId("")).toThrow(AppError);
  });
});

describe("resolveAccountContext", () => {
  it("omits login-customer-id for a directly accessible account", async () => {
    const context = await resolveAccountContext(fakeDb(directAccount), "user-1", "123-456-7890");
    expect(context.customerId).toBe("1234567890");
    expect(context.loginCustomerId).toBeUndefined();
    expect(context.canQueryMetrics).toBe(true);
  });

  it("supplies the manager id for an account reached through an MCC", async () => {
    const context = await resolveAccountContext(fakeDb(managedAccount), "user-1", "9998887776");
    expect(context.loginCustomerId).toBe("1112223334");
  });

  it("scopes the lookup to the calling user", async () => {
    const capture: { bindings?: unknown[] } = {};
    await resolveAccountContext(fakeDb(directAccount, capture), "user-1", "1234567890");
    expect(capture.bindings).toEqual(["user-1", "1234567890"]);
  });

  it("refuses an account that was never discovered for this user", async () => {
    await expect(resolveAccountContext(fakeDb(null), "user-2", "1234567890")).rejects.toMatchObject({
      code: "ACCOUNT_NOT_CONNECTED",
    });
  });

  it("refuses metrics on a manager account", async () => {
    await expect(resolveAccountContext(fakeDb(managerAccount), "user-1", "1112223334")).rejects.toMatchObject({
      code: "MANAGER_ACCOUNT_NOT_QUERYABLE",
    });
  });

  it("allows a manager account when the caller opts in", async () => {
    const context = await resolveAccountContext(fakeDb(managerAccount), "user-1", "1112223334", {
      allowManager: true,
    });
    expect(context.isManager).toBe(true);
    expect(context.canQueryMetrics).toBe(false);
  });
});

describe("withPermissionRetry", () => {
  const env = {} as any;

  it("re-syncs once and retries once on USER_PERMISSION_DENIED", async () => {
    let resyncs = 0;
    let attempts = 0;

    const result = await withPermissionRetry(
      env,
      "user-1",
      async () => {
        resyncs++;
      },
      async () => {
        attempts++;
        if (attempts === 1) {
          throw new AppError({ code: "USER_PERMISSION_DENIED", message: "denied" });
        }
        return "ok";
      }
    );

    expect(result).toBe("ok");
    expect(resyncs).toBe(1);
    expect(attempts).toBe(2);
  });

  it("does not retry more than once", async () => {
    let attempts = 0;
    await expect(
      withPermissionRetry(
        env,
        "user-1",
        async () => undefined,
        async () => {
          attempts++;
          throw new AppError({ code: "USER_PERMISSION_DENIED", message: "denied" });
        }
      )
    ).rejects.toMatchObject({ code: "USER_PERMISSION_DENIED" });
    expect(attempts).toBe(2);
  });

  it("passes other errors straight through without re-syncing", async () => {
    let resyncs = 0;
    await expect(
      withPermissionRetry(
        env,
        "user-1",
        async () => {
          resyncs++;
        },
        async () => {
          throw new AppError({ code: "VALIDATION_ERROR", message: "bad" });
        }
      )
    ).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(resyncs).toBe(0);
  });
});
