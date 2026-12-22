/* Global shell: accessible mobile navigation.
   Shell-only behaviour. No analysis, API or scientific logic lives here.
   No inline handlers; everything is wired with addEventListener.

   - accessible mobile toggle (aria-expanded / aria-label)
   - Escape closes and returns focus to the toggle
   - focus stays trapped inside the open panel on small screens
   - following a link or clicking outside closes the panel
   - resets on return to desktop width
   - marks the current page (aria-current="location") when not already marked
*/
(function () {
  "use strict";

  const DESKTOP = "(min-width: 1025px)";

  // Static Workers serve clean URLs, so the address bar may hold either
  // "research-assistant" or "research-assistant.html". Compare both forms so
  // the current page is still marked on extensionless routes.
  function normalizedFile(name) {
    const base = String(name || "").split("#")[0].split("?")[0].split("/").pop() || "index.html";
    return base.replace(/\.html$/i, "") || "index.html";
  }

  const currentFile = (function () {
    const parts = (window.location && window.location.pathname ? window.location.pathname : "").split("/");
    let name = parts[parts.length - 1] || "index.html";
    if (name === "") name = "index.html";
    return name;
  })();
  const currentNormalized = normalizedFile(currentFile);

  function isCurrentPage(file) {
    if (!file) return false;
    return normalizedFile(file) === currentNormalized;
  }

  // Preserve bookmarks to the former tools landing page.
  if (currentNormalized === "index" && ["#tools", "#about"].includes(window.location.hash)) {
    window.location.replace("tools.html" + window.location.hash);
    return;
  }

  // Every page lives at the site root. The "page not found" page can also be
  // served for a nested address, where relative links would point below it.
  const linkPrefix = document.documentElement.hasAttribute("data-root-links") ? "/" : "";

  function focusableIn(container) {
    return Array.prototype.slice.call(
      container.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
      )
    ).filter(function (el) {
      return !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true" && (!el.closest("details:not([open])") || el.tagName.toLowerCase() === "summary");
    });
  }


  // Assistant-first navigation. Public analysis tools stay one click away.
  function renderPrimaryNavigation(nav) {
    // [href, label, page to mark as current]. "All tools" opens the tool cards
    // on the homepage; the tools page itself is the Sequence tools page.
    const analysisItems = [
      ["index.html#capabilities", "All tools", null],
      ["tools.html#tools", "Sequence tools", "tools.html"],
      ["16s.html", "16S identification", "16s.html"],
      ["phylo.html", "Phylogenetics", "phylo.html"],
      ["protein.html", "Protein annotation", "protein.html"],
      ["microbiome.html", "Microbiome analysis", "microbiome.html"],
      ["blast.html", "BLAST results", "blast.html"],
      ["taxonomy.html", "Taxonomy", "taxonomy.html"]
    ];
    // The AI Assistant is reached through the "Open AI Assistant" button in
    // the header, so it is not repeated as a menu item.
    const primaryItems = [
      ["index.html", "Home", "index.html"],
    ];

    nav.replaceChildren();

    function makeLink(item) {
      const link = document.createElement("a");
      link.href = linkPrefix + item[0];
      link.textContent = item[1];
      if (isCurrentPage(item[2])) link.setAttribute("aria-current", "location");
      return link;
    }

    function makeGroup(label, items) {
      const group = document.createElement("details");
      group.className = "nav-more nav-group";
      group.dataset.navGroup = label.toLowerCase();

      const summary = document.createElement("summary");
      summary.textContent = label;
      summary.setAttribute("aria-label", label + " menu");

      const panel = document.createElement("div");
      panel.className = "nav-more-panel";
      panel.setAttribute("aria-label", label + " destinations");

      const active = items.some(function (item) { return isCurrentPage(item[2]); });
      if (active) {
        summary.setAttribute("aria-current", "location");
        group.dataset.active = "true";
      }

      items.forEach(function (item) { panel.appendChild(makeLink(item)); });
      group.append(summary, panel);

      group.addEventListener("toggle", function () {
        if (!group.open) return;
        nav.querySelectorAll("details.nav-group[open]").forEach(function (sibling) {
          if (sibling !== group) sibling.open = false;
        });
      });

      return group;
    }

    nav.appendChild(makeLink(primaryItems[0]));
    nav.appendChild(makeGroup("Analyze", analysisItems));
  }

  for (const header of document.querySelectorAll(".topbar")) {
    const toggle = header.querySelector(".nav-toggle");
    if (!toggle) continue;

    const nav = document.getElementById(toggle.getAttribute("aria-controls"));
    if (!nav) continue;

    renderPrimaryNavigation(nav);

    const isDesktop = function () {
      return window.matchMedia ? window.matchMedia(DESKTOP).matches : true;
    };

    function setOpen(open) {
      header.dataset.navOpen = String(open);
      toggle.setAttribute("aria-expanded", String(open));
      toggle.setAttribute("aria-label", open ? "Close navigation" : "Open navigation");
      if (!open) nav.querySelectorAll("details[open]").forEach(function (item) { item.open = false; });
    }

    // Mark current page once, without disturbing explicit markings.
    (function markCurrent() {
      const links = Array.prototype.slice.call(nav.querySelectorAll("a[href]"));
      const alreadyMarked = links.some(function (a) {
        return a.hasAttribute("aria-current") || a.classList.contains("active");
      });
      if (alreadyMarked) return;
      for (const link of links) {
        const href = link.getAttribute("href") || "";
        // Ignore hash-only, external and empty links; match the bare file name.
        if (href.charAt(0) === "#" || /^[a-z]+:/i.test(href)) continue;
        const filePart = href.split("#")[0].split("?")[0].split("/").pop() || "index.html";
        if (isCurrentPage(filePart)) {
          link.setAttribute("aria-current", "location");
          break; // only one current link
        }
      }
    })();

    toggle.addEventListener("click", function () {
      setOpen(toggle.getAttribute("aria-expanded") !== "true");
      if (header.dataset.navOpen === "true" && !isDesktop()) {
        const items = focusableIn(nav);
        // Move focus into the panel for keyboard users on mobile.
        if (items.length) items[0].focus();
      }
    });

    // Do not remove the activated anchor during its click dispatch: some browsers
    // cancel native navigation when its ancestor is synchronously collapsed.
    // Close the panel on the next task, after the browser handles the link action.
    nav.addEventListener("click", function (event) {
      const target = event.target;
      const link = target instanceof Element ? target.closest("a") : null;
      if (!link) return;
      window.setTimeout(function () {
        setOpen(false);
        // A link to a section of this page was scrolled to while the open menu
        // still made the header tall. Scroll again now that it has collapsed.
        const url = new URL(link.href, window.location.href);
        if (url.pathname !== window.location.pathname || url.hash.length < 2) return;
        const section = document.getElementById(decodeURIComponent(url.hash.slice(1)));
        if (section) section.scrollIntoView({ block: "start" });
      }, 0);
    });

    // Clicking outside the header closes the panel.
    document.addEventListener("click", function (event) {
      const target = event.target;
      const insideMore = target instanceof Element && target.closest(".nav-more");
      if (!insideMore) {
        nav.querySelectorAll(".nav-more[open]").forEach(function (item) { item.open = false; });
      }
      if (header.dataset.navOpen !== "true") return;
      if (target instanceof Node && header.contains(target)) return;
      setOpen(false);
    });

    document.addEventListener("keydown", function (event) {
      const open = header.dataset.navOpen === "true";
      const moreOpen = nav.querySelector(".nav-more[open]");

      if (event.key === "Escape" && moreOpen) {
        event.preventDefault();
        moreOpen.open = false;
        const summary = moreOpen.querySelector("summary");
        if (summary) summary.focus();
        if (!open) return;
      }

      if (!open) return;

      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        toggle.focus();
        return;
      }

      // Simple focus trap on small screens while the panel is open.
      if (event.key === "Tab" && !isDesktop()) {
        const scope = [toggle].concat(focusableIn(nav));
        if (!scope.length) return;
        const first = scope[0];
        const last = scope[scope.length - 1];
        const active = document.activeElement;
        if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus();
        }
      }
    });

    const desktop = window.matchMedia ? window.matchMedia(DESKTOP) : null;
    const resetOnDesktop = function () {
      if (desktop && desktop.matches) setOpen(false);
    };
    if (desktop) {
      if (typeof desktop.addEventListener === "function") {
        desktop.addEventListener("change", resetOnDesktop);
      } else if (typeof desktop.addListener === "function") {
        desktop.addListener(resetOnDesktop);
      }
    }
    resetOnDesktop();
  }
})();
