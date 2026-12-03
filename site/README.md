# Website

The public website at `fleetmind.dev` (PLAN 5.28): plain HTML and CSS, with one small script for the theme switch and the copy button. The pages work with scripting off; the theme then follows the system. Nothing is loaded from another origin.

    python3 -m http.server --directory site

| Page | File |
| --- | --- |
| Home | `index.html` |
| Docs | `docs/index.html` |
| Roadmap | `roadmap/index.html` |

`assets/palette.css`, `assets/motion.css`, the font and the favicon are copies of `docs/brand`; change them there and copy them again (a test checks they are equal). `assets/site.css` holds the page styles and uses only the brand's semantic tokens. `test/site.test.ts` checks the pages (acceptance 32) and runs with the rest of the suite.

## Deploy

`.github/workflows/site.yml` publishes this folder to Cloudflare Workers (static assets, `wrangler.jsonc`) when `site/` changes on `main`, so merging into `main` is the website's release too. `.assetsignore` keeps this file, the config and the tests off the site. The workflow needs two repository secrets:

- `CLOUDFLARE_ACCOUNT_ID`: the account that holds the domain.
- `CLOUDFLARE_API_TOKEN`: a token with only "Workers Scripts: Edit" on that account and "Workers Routes: Edit" on the domain's zone.

Check a change without publishing it:

    npx wrangler@4.170.0 deploy --config site/wrangler.jsonc --dry-run

## Before the first release

- The product picture is built in markup with sample data, because the web app has no release to capture. Replace it with screenshots in both themes at release.
- The primary action is "Follow on GitHub" and the install block runs from source. Switch both when the install guide is final.
