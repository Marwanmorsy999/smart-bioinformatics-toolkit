# Platform design system and page map

Covers every page in `public/` except the AI Assistant (`research-assistant.html` and its
`assistant.html` redirect), which keeps its own stylesheets.

## Stylesheets

`platform.css` is the only page layer. It replaced `system.css`, which has been removed. The Plus Jakarta Sans
font face is declared in `tokens.css`; the logo files in `brand/` are shared with the Assistant.

Pages load styles in this order. Later files win.

`tokens.css` → `main.css` → `components.css` / `tool-views.css` / `app-views.css` → page file →
`research-system.css` → **`platform.css`**

`platform.css` is the page layer. It is loaded last, and only by non-Assistant pages. Change the look
of a public page there, not in the shared files above it: the Assistant loads those too.

The homepage is the one exception. Its page file, `home.css`, scopes every rule to `body.home-page` and
gives the landing page a blue accent (`#1A56DB`), rounded cards with soft shadows and a muted, looping
background video (`media/home-hero.mp4`, controlled by `js/home-hero.js`) in the hero. The video has
no controls. It plays only while on screen, and not at all under reduced motion or Save-Data. The rules below
still apply to every other page.

### Rules

- Background `#F5F7F6`, white working surfaces, one accent `#176B67`. Amber, red and blue are for status only.
- Headings: Plus Jakarta Sans, self-hosted. Body: the system font. Data and code: the mono token. No external fonts.
- Minimum text size 12px. Body text 14–16px.
- Corners 4–6px, no shadows. A border marks a working surface (input, result), not every paragraph.
- Numbers on steps only when the order matters. No kickers, icon tiles or pill clusters.
- Result tables keep headings on one line and right-align numbers. Wide tables scroll inside their own frame.
- A page never scrolls sideways.

### Page pattern

1. Breadcrumb, `h1`, one short lede.
2. `.tool-spec`: Input, Method, Output, Runs on.
3. The input form. The research-use line sits beside Run, with details one click away.
4. Results, with an empty state that says what will appear.
5. Guide, below the tool.

Shared pieces: `.breadcrumbs`, `.tool-spec`, `.tool-index` (catalogue table), `.subnav` (project pages),
`.site-footer`.

## Pages and routes

Clean URLs are canonical: `/tools.html` redirects to `/tools`.

| Route | Purpose | Reached from |
| --- | --- | --- |
| `/` | Home: what the platform does and the tool index | Logo, Home |
| `/tools` | Catalogue (`#analyze`), FASTA check and statistics (`#tools`), about (`#about`) | Analyze menu, footer |
| `/16s` | 16S rRNA identification | Analyze menu, footer |
| `/phylo` | Phylogenetic tree | Analyze menu, footer |
| `/protein` | Protein annotation | Analyze menu, footer |
| `/microbiome` | Microbiome analysis | Analyze menu, footer |
| `/microbiome-studio` | Stored microbiome result viewer | Microbiome page, footer |
| `/blast` | BLAST table analyzer | Analyze menu, footer |
| `/taxonomy` | Taxonomy consensus | Analyze menu, footer |
| `/history` | Runs started in this browser; `?run=<id>` opens one | Tools page, footer |
| `/workbench` | Projects, datasets, plans | Run history → Project tools |
| `/workspace` | Project records | Run history → Project tools |
| `/ai` | Plan and approve an analysis | Run history → Project tools |
| `/benchmark` | Synthetic risk-coverage demonstration | Footer, taxonomy page |
| `/research-use` | Evidence and limitations | Main menu, footer |
| `/research-assistant` | AI Assistant | Main menu, "Open AI Assistant" |
| `/assistant` | Redirects to the Assistant | Old links |
| anything else | `404.html` with status 404 | — |

`/#tools` and `/#about` are old bookmarks. `nav.js` sends them to the tools page.

### 404 page

`404.html` needs `not_found_handling = "404-page"` on the assets binding. It is set for staging and
local development. The production block is unchanged, so production returns a blank 404 until that
setting is added there.

`404.html` can be served for a nested address, so it uses root-absolute URLs and
`<html data-root-links>`, which makes `nav.js` do the same.

## Tests

- `tests/route_integrity.test.mjs`: links, anchors, assets, shared navigation and footer, 404 setup.
- `tests/route_navigation.test.mjs`: the same routes in Chromium: direct load, reload, menu, back and forward, small screens.

Add a new page to the footer or a menu, and to the table above. The integrity test fails for a page nothing links to.

## Notes for the AI Assistant

No Assistant file was changed, and `platform.css` does not load there. What is shared:

- **Menu.** `js/nav.js` writes the menu on every page, the Assistant included. The Analyze menu now
  starts with "All tools". Element ids, classes and keyboard behaviour are unchanged.
- **Routes the site links to:** `/research-assistant`. Keep it, and the `/assistant` redirect for old
  links. The workbench adds its project parameter to the link when a project is open.
- **Tokens.** `platform.css` gives new values to names that `tokens.css` defines. To match the rest of
  the site, use the names (`--accent`, `--surface`, `--line`, `--ink`, `--radius-3`) rather than fixed
  colours, then either load `platform.css` before the Assistant's own stylesheet or copy its `:root`
  block. Loading it also styles `body`, headings and the header, so compare screenshots first.
- **Page names used in links:** "Research workbench", "Research workspace", "AI research workspace",
  "Run history", "Microbiome Results Studio".
