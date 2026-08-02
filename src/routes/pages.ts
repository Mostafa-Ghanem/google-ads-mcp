import type { Env } from "../types/env";
import { baseUrl } from "../types/env";
import { listAccounts } from "../db/repositories";
import { getActiveConnection, getAppUser } from "../db/repositories";
import { readSession } from "../auth/mcp-oauth";

function escapeHtml(value: unknown): string {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function layout(env: Env, title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en" dir="ltr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — ${escapeHtml(env.APP_NAME)}</title>
<style>
  :root { color-scheme: light dark; --fg:#101418; --muted:#5b6672; --line:#e3e7ec; --bg:#ffffff; --accent:#0b5fff; }
  @media (prefers-color-scheme: dark) {
    :root { --fg:#e9edf2; --muted:#9aa6b2; --line:#252b33; --bg:#0d1117; --accent:#5b8cff; }
  }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg);
         font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif; }
  .wrap { max-width: 780px; margin: 0 auto; padding: 48px 24px 96px; }
  header { border-bottom:1px solid var(--line); padding-bottom:20px; margin-bottom:32px; }
  h1 { font-size: 26px; margin: 0 0 6px; letter-spacing:-0.01em; }
  h2 { font-size: 18px; margin: 32px 0 10px; }
  p, li { color: var(--fg); }
  .muted { color: var(--muted); font-size: 14px; margin:0; }
  a { color: var(--accent); }
  .btn { display:inline-block; background:var(--accent); color:#fff; text-decoration:none;
         padding:11px 20px; border-radius:8px; font-weight:600; border:0; cursor:pointer; font-size:15px; }
  .btn.secondary { background:transparent; color:var(--fg); border:1px solid var(--line); }
  code, pre { font-family: ui-monospace,SFMono-Regular,Menlo,monospace; font-size: 13px; }
  pre { background:rgba(127,127,127,.10); padding:14px 16px; border-radius:8px; overflow-x:auto; }
  table { width:100%; border-collapse:collapse; margin-top:12px; font-size:14px; display:block; overflow-x:auto; }
  th, td { text-align:left; padding:9px 10px; border-bottom:1px solid var(--line); white-space:nowrap; }
  th { color:var(--muted); font-weight:600; font-size:12px; text-transform:uppercase; letter-spacing:.04em; }
  .tag { display:inline-block; padding:2px 8px; border-radius:999px; font-size:12px; border:1px solid var(--line); }
  footer { margin-top:56px; padding-top:20px; border-top:1px solid var(--line); }
  form { display:inline; }
</style>
</head>
<body>
  <div class="wrap">
    <header>
      <h1>${escapeHtml(env.APP_NAME)}</h1>
      <p class="muted">Owned and operated by ${escapeHtml(env.APP_OWNER)} / ${escapeHtml(env.APP_ORGANIZATION)}</p>
    </header>
    ${body}
    <footer class="muted">
      <a href="/">Home</a> · <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> ·
      <a href="/data-deletion">Data deletion</a> ·
      <a href="mailto:${escapeHtml(env.SUPPORT_EMAIL)}">${escapeHtml(env.SUPPORT_EMAIL)}</a>
    </footer>
  </div>
</body>
</html>`;

  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

export function homePage(env: Env, request: Request): Response {
  const base = baseUrl(env, request);
  return layout(
    env,
    "Home",
    `<p>A secure, multi-user Model Context Protocol connector for Google Ads. Connect your own Google account
      and manage campaigns from Claude, ChatGPT, Codex or any MCP client.</p>

     <p><a class="btn" href="/google/connect">Connect your Google Ads account</a>
        <a class="btn secondary" href="/account">View connected accounts</a></p>

     <h2>MCP endpoint</h2>
     <pre>${escapeHtml(base)}/mcp</pre>
     <p class="muted">Add it as a remote MCP server. Your client will walk through the OAuth flow automatically.</p>

     <h2>What this connector guarantees</h2>
     <ul>
       <li>You are never asked for a manager (MCC) account id — it is discovered and applied internally.</li>
       <li>New campaigns, ad groups, ads and keywords are always created <strong>paused</strong>.</li>
       <li>Enabling a campaign, raising a budget or any destructive change needs an explicit confirmation.</li>
       <li>Refresh tokens are stored encrypted and never leave the server.</li>
       <li>Every write is recorded in an audit log tied to your user.</li>
     </ul>`
  );
}

export function privacyPage(env: Env): Response {
  return layout(
    env,
    "Privacy Policy",
    `<h2>Privacy Policy</h2>
     <p class="muted">Last updated: 2 August 2026</p>

     <p>${escapeHtml(env.APP_NAME)} is operated by ${escapeHtml(env.APP_OWNER)} (${escapeHtml(
       env.APP_ORGANIZATION
     )}). This page explains what the service stores and why.</p>

     <h2>What we store</h2>
     <ul>
       <li>Your Google account identifier and email address, to identify you across sessions.</li>
       <li>An encrypted Google refresh token, so the connector can act on the Google Ads accounts you authorised.</li>
       <li>The list of Google Ads accounts you can access, including names, currencies and time zones.</li>
       <li>An audit log of every write operation: which tool ran, on which account, and what it changed.</li>
     </ul>

     <h2>What we never store</h2>
     <ul>
       <li>Your Google password.</li>
       <li>Plain-text access or refresh tokens, in the database or in logs.</li>
       <li>Payment or billing credentials.</li>
     </ul>

     <h2>How the data is used</h2>
     <p>Solely to execute the Google Ads operations you request through your MCP client. Data is never sold,
        never shared with third parties, and never used for advertising or model training.</p>

     <h2>Google API Services disclosure</h2>
     <p>Use of information received from Google APIs adheres to the
        <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>,
        including the Limited Use requirements. The connector requests only the
        <code>https://www.googleapis.com/auth/adwords</code> scope plus basic profile identity.</p>

     <h2>Retention and deletion</h2>
     <p>Data is kept while your connection is active. Disconnecting deletes your tokens and account mappings
        immediately — see <a href="/data-deletion">data deletion</a>.</p>

     <h2>Contact</h2>
     <p><a href="mailto:${escapeHtml(env.SUPPORT_EMAIL)}">${escapeHtml(env.SUPPORT_EMAIL)}</a></p>`
  );
}

export function termsPage(env: Env): Response {
  return layout(
    env,
    "Terms of Service",
    `<h2>Terms of Service</h2>
     <p class="muted">Last updated: 2 August 2026</p>

     <p>By connecting a Google Ads account to ${escapeHtml(env.APP_NAME)} you agree to these terms.</p>

     <h2>The service</h2>
     <p>The connector exposes Google Ads read and write operations to MCP clients on your behalf. You remain
        the account owner and are responsible for every change made through it, including advertising spend.</p>

     <h2>Your responsibilities</h2>
     <ul>
       <li>Only connect Google Ads accounts you are authorised to manage.</li>
       <li>Review the confirmation summaries before approving any spend-affecting change.</li>
       <li>Comply with the Google Ads policies and terms that apply to your accounts.</li>
     </ul>

     <h2>Spend protection</h2>
     <p>Campaigns are created paused and are never enabled automatically. You are nonetheless responsible for
        budgets and spend on any campaign you approve.</p>

     <h2>No warranty</h2>
     <p>The service is provided "as is", without warranty of any kind. To the maximum extent permitted by law,
        ${escapeHtml(env.APP_OWNER)} and ${escapeHtml(
          env.APP_ORGANIZATION
        )} are not liable for advertising spend, lost revenue or
        other damages arising from use of the connector.</p>

     <h2>Termination</h2>
     <p>You may disconnect at any time from <a href="/account">your account page</a>. We may suspend access
        that breaches these terms or Google's policies.</p>

     <h2>Contact</h2>
     <p><a href="mailto:${escapeHtml(env.SUPPORT_EMAIL)}">${escapeHtml(env.SUPPORT_EMAIL)}</a></p>`
  );
}

export function dataDeletionPage(env: Env): Response {
  return layout(
    env,
    "Data deletion",
    `<h2>Delete your data</h2>

     <p>There are two ways to remove everything this connector holds about you.</p>

     <h2>1. Disconnect (immediate, self-service)</h2>
     <p>Open <a href="/account">your account page</a> and press <strong>Disconnect</strong>. This deletes your
        encrypted refresh token, every cached access token and the full list of discovered Google Ads accounts.</p>

     <h2>2. Revoke access in Google</h2>
     <p>Visit <a href="https://myaccount.google.com/permissions">Google Account permissions</a> and remove
        ${escapeHtml(env.APP_NAME)}. Any stored token stops working immediately.</p>

     <h2>Full erasure request</h2>
     <p>To also erase the audit log, email
        <a href="mailto:${escapeHtml(env.SUPPORT_EMAIL)}">${escapeHtml(env.SUPPORT_EMAIL)}</a>
        from the address you connected with. Requests are completed within 30 days.</p>`
  );
}

export async function accountPage(env: Env, request: Request): Promise<Response> {
  const appUserId = await readSession(env, request);
  if (!appUserId) {
    return layout(
      env,
      "Account",
      `<h2>Not signed in</h2>
       <p>Connect your Google Ads account to see the accounts this connector can reach.</p>
       <p><a class="btn" href="/google/connect">Connect your Google Ads account</a></p>`
    );
  }

  const [user, connection, accounts] = await Promise.all([
    getAppUser(env, appUserId),
    getActiveConnection(env, appUserId),
    listAccounts(env, appUserId),
  ]);

  if (!connection) {
    return layout(
      env,
      "Account",
      `<h2>No Google account connected</h2>
       <p><a class="btn" href="/google/connect">Connect your Google Ads account</a></p>`
    );
  }

  const leaves = accounts.filter((a) => a.can_query_metrics);

  const rows = leaves
    .map(
      (account) => `<tr>
        <td><code>${escapeHtml(account.customer_id)}</code></td>
        <td>${escapeHtml(account.descriptive_name ?? "—")}</td>
        <td>${escapeHtml(account.currency_code ?? "—")}</td>
        <td>${escapeHtml(account.time_zone ?? "—")}</td>
        <td><span class="tag">${account.direct_access ? "Direct" : "Manager"}</span></td>
      </tr>`
    )
    .join("");

  return layout(
    env,
    "Account",
    `<h2>Connected</h2>
     <p class="muted">Signed in as <strong>${escapeHtml(user?.email ?? connection.google_email)}</strong></p>

     <p><strong>${accounts.length}</strong> account(s) discovered —
        <strong>${leaves.length}</strong> usable advertising account(s),
        <strong>${accounts.length - leaves.length}</strong> manager account(s).</p>

     <table>
       <thead><tr><th>Customer ID</th><th>Name</th><th>Currency</th><th>Time zone</th><th>Access</th></tr></thead>
       <tbody>${rows || `<tr><td colspan="5">No advertising accounts found.</td></tr>`}</tbody>
     </table>

     <p style="margin-top:28px">
       <form method="post" action="/google/refresh-accounts"><button class="btn" type="submit">Refresh accounts</button></form>
       <form method="post" action="/google/disconnect"><button class="btn secondary" type="submit">Disconnect</button></form>
     </p>

     <h2>MCP endpoint</h2>
     <pre>${escapeHtml(baseUrl(env, request))}/mcp</pre>
     <p class="muted">Manager account ids are resolved internally and are intentionally not shown here.</p>`
  );
}

export function healthResponse(env: Env): Response {
  return new Response(
    JSON.stringify({
      status: "ok",
      service: env.APP_NAME,
      google_ads_api_version: env.GOOGLE_ADS_API_VERSION,
      time: new Date().toISOString(),
    }),
    { headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } }
  );
}

export function notFound(): Response {
  return new Response("Not found", { status: 404 });
}
