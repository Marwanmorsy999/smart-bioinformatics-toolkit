# Web platform

The static website is in `public/`. It uses plain HTML, CSS and vanilla JavaScript ES modules. No frontend framework and no npm runtime dependencies are required.

## Install and test

Use Node.js **22.5.0 or newer**. CI uses Node 24.

From this directory, perform the canonical clean install, install the browser once, and run the required suites:

```bash
npm ci
npx playwright install chromium
npm test
npm run test:e2e
npm run lint:js
python -m pip install -r ../python-engine/requirements-dev.txt
python -m ruff check --config ../python-engine/pyproject.toml ../python-engine/src/smartbio/taxonomy ../python-engine/tests/test_taxonomy.py ../python-engine/tests/test_verdict.py ../python-engine/tests/test_report.py
```

On Linux CI runners, install Chromium and its system dependencies with `npx playwright install --with-deps chromium`.

The preflight fails before tests when Node is older than 22.5.0 or Playwright Chromium is unavailable. It prints the detected version and exact remediation command. Browser tests are required and are never silently skipped.

## Local development

To serve the static website in a second terminal:

```bash
python -m http.server 8000 --directory public
```

Open <http://localhost:8000>.

## Cloudflare Pages deployment

Connect the GitHub repository to Cloudflare Pages with:

- Project root directory: `web-platform`
- Framework preset: None
- Build command: empty
- Build output directory: `public`
- Production branch: your main branch

The free `*.pages.dev` address is sufficient for the MVP. Do not add R2 or a paid hosting service. Pages Functions can be added under `web-platform/functions/` in a later milestone when the API is implemented.
