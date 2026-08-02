import { callGoogleAds, searchGoogleAds } from "../../google-ads/client";
import { AppError, validationError } from "../../google-ads/errors";
import { numericId } from "../../google-ads/gaql";
import { bytesToBase64 } from "../../crypto/aes-gcm";
import { money } from "../../types/tool-results";
import { CUSTOMER_ID_PROPERTY, num, oneOf, str, type ToolDefinition } from "./shared";

export const ISSUE_MONTHS = [
  "JANUARY",
  "FEBRUARY",
  "MARCH",
  "APRIL",
  "MAY",
  "JUNE",
  "JULY",
  "AUGUST",
  "SEPTEMBER",
  "OCTOBER",
  "NOVEMBER",
  "DECEMBER",
] as const;

/** Invoicing is only available on monthly-invoicing accounts, not card billing. */
const NOT_INVOICED_HINT =
  "Invoices are only available on accounts set up for monthly invoicing. Card-billed accounts have no invoice API.";

/** Base64 payloads are hard on an LLM context, so cap what we hand back. */
export const MAX_INLINE_PDF_BYTES = 4 * 1024 * 1024;

export const billingTools: ToolDefinition[] = [
  {
    name: "list_google_ads_invoices",
    title: "List invoices",
    description:
      "Lists the monthly invoices issued for an account's billing setup, with totals, due dates and the PDF link. Only works on monthly-invoicing accounts.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        issue_year: { type: "integer", description: "Year the invoice was issued, e.g. 2026." },
        issue_month: {
          type: "string",
          enum: [...ISSUE_MONTHS],
          description: "Month the invoice was issued.",
        },
        billing_setup_id: {
          type: "string",
          description: "Billing setup id. Omit to use the account's approved billing setup automatically.",
        },
      },
      required: ["customer_id", "issue_year", "issue_month"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const year = num(args, "issue_year");
      if (year === undefined || year < 2000 || year > 2100) {
        throw validationError("issue_year must be a four-digit year.");
      }
      const month = oneOf(str(args, "issue_month"), ISSUE_MONTHS, "issue_month");
      const accessToken = await runtime.accessToken();

      // Resolve the billing setup unless the caller pinned one.
      let billingSetupId = str(args, "billing_setup_id", false);
      if (!billingSetupId) {
        const setups = await searchGoogleAds(runtime.env, {
          customerId: account.customerId,
          loginCustomerId: account.loginCustomerId,
          accessToken,
          query: `
            SELECT billing_setup.id, billing_setup.status,
                   billing_setup.payments_account_info.payments_account_id
            FROM billing_setup
            WHERE billing_setup.status = 'APPROVED'
            LIMIT 10`,
          pageSize: 10,
        });

        billingSetupId = String(setups.results?.[0]?.billingSetup?.id ?? "");
        if (!billingSetupId) {
          throw new AppError({
            code: "VALIDATION_ERROR",
            message: `No approved billing setup was found on account ${account.customerId}.`,
            suggestedAction: NOT_INVOICED_HINT,
          });
        }
      }

      const query = new URLSearchParams({
        billingSetup: `customers/${account.customerId}/billingSetups/${numericId(billingSetupId, "billing_setup_id")}`,
        issueYear: String(Math.trunc(year)),
        issueMonth: month,
      });

      const response = await callGoogleAds<any>(runtime.env, {
        customerId: account.customerId,
        loginCustomerId: account.loginCustomerId,
        accessToken,
        path: `invoices?${query.toString()}`,
        method: "GET",
      });

      const invoices = (response?.invoices ?? []).map((invoice: any) => ({
        id: invoice.id ?? null,
        resource_name: invoice.resourceName ?? null,
        type: invoice.type ?? null,
        billing_setup: invoice.billingSetup ?? null,
        payments_account_id: invoice.paymentsAccountId ?? null,
        payments_profile_id: invoice.paymentsProfileId ?? null,
        issue_date: invoice.issueDate ?? null,
        due_date: invoice.dueDate ?? null,
        service_start_date: invoice.serviceDateRange?.startDate ?? null,
        service_end_date: invoice.serviceDateRange?.endDate ?? null,
        currency_code: invoice.currencyCode ?? null,
        subtotal: money(invoice.subtotalAmountSubtotal?.amountMicros ?? invoice.subtotalAmountMicros ?? 0, invoice.currencyCode ?? null),
        tax: money(invoice.taxAmountMicros ?? 0, invoice.currencyCode ?? null),
        total: money(invoice.totalAmountMicros ?? 0, invoice.currencyCode ?? null),
        pdf_url: invoice.pdfUrl ?? null,
      }));

      return {
        customer_id: account.customerId,
        billing_setup_id: billingSetupId,
        issue_year: Math.trunc(year),
        issue_month: month,
        count: invoices.length,
        invoices,
        note: invoices.length ? undefined : NOT_INVOICED_HINT,
      };
    },
  },

  {
    name: "download_google_ads_invoice_pdf",
    title: "Download an invoice PDF",
    description:
      "Fetches an invoice PDF from the pdf_url returned by list_google_ads_invoices, using the connected Google credentials. Returns the file size and metadata; pass return_base64 to also get the file contents inline.",
    risk: "LOW",
    inputSchema: {
      type: "object",
      properties: {
        customer_id: CUSTOMER_ID_PROPERTY,
        pdf_url: { type: "string", description: "The pdf_url value from list_google_ads_invoices." },
        return_base64: {
          type: "boolean",
          description: "Include the PDF bytes as base64 in the response. Only for files under 4 MB. Defaults to false.",
        },
      },
      required: ["customer_id", "pdf_url"],
      additionalProperties: false,
    },
    async handler(args, runtime) {
      const account = await runtime.resolveAccount(args.customer_id);
      runtime.setLoginCustomerIdUsed(account.loginCustomerId);

      const pdfUrl = str(args, "pdf_url");
      let parsed: URL;
      try {
        parsed = new URL(pdfUrl);
      } catch {
        throw validationError("pdf_url is not a valid URL.");
      }

      // Only ever follow a Google-issued invoice link.
      if (!/(^|\.)google\.com$|(^|\.)googleapis\.com$/i.test(parsed.hostname)) {
        throw validationError("pdf_url must point at a Google-hosted invoice returned by list_google_ads_invoices.");
      }

      const response = await fetch(pdfUrl, {
        headers: {
          Authorization: `Bearer ${await runtime.accessToken()}`,
          "developer-token": runtime.env.GOOGLE_ADS_DEVELOPER_TOKEN,
          ...(account.loginCustomerId ? { "login-customer-id": account.loginCustomerId } : {}),
        },
      });

      if (!response.ok) {
        throw new AppError({
          code: "GOOGLE_ADS_API_ERROR",
          message: `Downloading the invoice failed with HTTP ${response.status}.`,
          retryable: response.status >= 500,
          suggestedAction: "Re-list the invoices; pdf_url values are short-lived.",
          httpStatus: response.status >= 500 ? 502 : 400,
        });
      }

      const bytes = new Uint8Array(await response.arrayBuffer());
      const wantsInline = args.return_base64 === true;

      return {
        customer_id: account.customerId,
        content_type: response.headers.get("content-type") ?? "application/pdf",
        bytes: bytes.byteLength,
        size_human: `${(bytes.byteLength / 1024).toFixed(1)} KB`,
        base64:
          wantsInline && bytes.byteLength <= MAX_INLINE_PDF_BYTES ? bytesToBase64(bytes) : undefined,
        base64_omitted_reason: wantsInline
          ? bytes.byteLength > MAX_INLINE_PDF_BYTES
            ? "The PDF is larger than the 4 MB inline limit."
            : undefined
          : "return_base64 was not requested.",
      };
    },
  },
];
