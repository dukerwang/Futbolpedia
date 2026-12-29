/**
 * Public Privacy Policy page served at `/privacy` for Chrome Web Store, Edge Add-ons,
 * Microsoft Store, and visitors to futbolpedia.org.
 */

export const PRIVACY_LAST_UPDATED = 'December 25, 2026';

export function renderPrivacyHtml(): string {
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Privacy Policy · Futbolpedia</title>
    <meta name="description" content="Privacy Policy for Futbolpedia web app and browser extension." />
    <link rel="icon" type="image/svg+xml" href="/favicon.svg" />
    <style>
      :root {
        --bg: #f5f2e9;
        --surface: #fffefa;
        --ink: #1a1f2e;
        --muted: #66635d;
        --rule: #d6d3ca;
        --accent: #059669;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #1a1f2e;
          --surface: #252b3d;
          --ink: #faf9f6;
          --muted: #b0b5c2;
          --rule: #3e4559;
          --accent: #34d399;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        padding: 32px 20px 64px;
        background: var(--bg);
        color: var(--ink);
        font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        line-height: 1.65;
      }
      main {
        max-width: 720px;
        margin: 0 auto;
        background: var(--surface);
        border: 1px solid var(--rule);
        padding: 36px 32px;
      }
      header {
        border-bottom: 1px solid var(--rule);
        padding-bottom: 20px;
        margin-bottom: 24px;
      }
      h1 {
        margin: 0 0 8px;
        font-family: Georgia, "Times New Roman", serif;
        font-size: 32px;
        line-height: 1.2;
      }
      .updated {
        margin: 0;
        font-size: 13px;
        color: var(--muted);
      }
      h2 {
        margin: 28px 0 8px;
        font-family: Georgia, "Times New Roman", serif;
        font-size: 20px;
        line-height: 1.3;
      }
      p, ul {
        margin: 0 0 14px;
        font-size: 15px;
      }
      ul { padding-left: 20px; }
      li { margin-bottom: 6px; }
      a { color: var(--accent); }
      footer {
        margin-top: 32px;
        padding-top: 16px;
        border-top: 1px solid var(--rule);
        font-size: 13px;
        color: var(--muted);
      }
      @media (max-width: 600px) {
        main { padding: 24px 18px; }
        h1 { font-size: 26px; }
      }
    </style>
  </head>
  <body>
    <main>
      <header>
        <h1>Futbolpedia Privacy Policy</h1>
        <p class="updated">Last updated: ${PRIVACY_LAST_UPDATED}</p>
      </header>

      <p>
        This policy explains what data Futbolpedia handles across the web app
        (including the installable web app on desktop and mobile) and the
        Futbolpedia browser extension for Chrome and Edge.
      </p>

      <h2>Futbolpedia Browser Extension</h2>
      <ul>
        <li>
          <strong>What is sent to Futbolpedia:</strong> When you open the side panel,
          search for a player, or right-click a highlighted name to scout them, the
          extension requests published scouting cards from
          <code>https://futbolpedia.org/api/cards</code> and
          <code>https://futbolpedia.org/api/cards/card</code>. Only the card key you
          open is sent; your browsing history and page contents are never collected or
          transmitted.
        </li>
        <li>
          <strong>What stays on your device:</strong> The extension caches the
          published card directory and your recent player lookups locally in your
          browser's extension storage. You can clear recent lookups inside the side
          panel at any time, and removing the extension deletes all local extension
          storage.
        </li>
        <li>
          <strong>Permissions:</strong> The extension uses <code>sidePanel</code> to
          display scouting dossiers beside the page you are reading,
          <code>contextMenus</code> to add the right-click scout action for selected
          text, <code>storage</code> to cache the card directory and recent lookups
          locally, and host access limited strictly to
          <code>https://futbolpedia.org/*</code>.
        </li>
      </ul>

      <h2>Futbolpedia Web App</h2>
      <ul>
        <li>
          <strong>Local conversations and preferences:</strong> Your chat threads,
          theme preference, and optional read-only Gaffa club connection are stored in
          your browser's local storage. When you submit a question or rating request,
          your messages are sent to Futbolpedia's server and Google Gemini to generate
          the reply.
        </li>
        <li>
          <strong>Abuse prevention, rate limits, and rating challenges:</strong>
          Requests to Futbolpedia's API use an anonymous first-party visitor cookie
          (valid for one year) and a salted, one-way hash of your network address
          (with IPv6 masked to its /64 prefix) to enforce daily usage limits. When you
          submit a rating challenge that is accepted, that same hashed address is also
          stored as an anonymous <code>client_id</code> alongside the challenge's
          rationale and evidence text so Futbolpedia can count distinct visitors
          proposing a revision. Raw IP addresses are not stored in the database.
        </li>
        <li>
          <strong>Shared links:</strong> Published player cards and conversations you
          explicitly share are stored on Futbolpedia's servers so anyone with the link
          can view them.
        </li>
      </ul>

      <h2>Third-Party Services and Data Sharing</h2>
      <p>
        Futbolpedia does not sell your data, run third-party advertising networks, or
        embed cross-site tracking analytics. When you ask the web app's analyst a
        question or rate a new player on <code>futbolpedia.org</code>, the server
        processes your prompt using Google Gemini APIs and public football data
        sources to generate the response. Every page on the web app also loads web
        fonts from Google Fonts (<code>fonts.googleapis.com</code> and
        <code>fonts.gstatic.com</code>), which sends your browser's network address
        to Google.
      </p>

      <h2>Changes and Contact</h2>
      <p>
        If these practices change, this page will be updated with a new revision date.
        For privacy questions or removal requests for a shared conversation link,
        visit <a href="https://futbolpedia.org/">futbolpedia.org</a> or reach out via
        the support contact listed on the store listing.
      </p>

      <footer>
        <a href="/">Back to Futbolpedia</a>
      </footer>
    </main>
  </body>
</html>`;
}
