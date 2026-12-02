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

  const currentFile = (function () {
    const parts = (window.location && window.location.pathname ? window.location.pathname : "").split("/");
    let name = parts[parts.length - 1] || "index.html";
    if (name === "") name = "index.html";
    return name;
  })();

  function focusableIn(container) {
    return Array.prototype.slice.call(
      container.querySelectorAll(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])'
      )
    ).filter(function (el) {
      return !el.hasAttribute("hidden") && el.getAttribute("aria-hidden") !== "true" && (!el.closest("details:not([open])") || el.tagName.toLowerCase() === "summary");
    });
  }


  // Four primary destinations. Related tools are grouped by researcher task.
  function renderPrimaryNavigation(nav) {
    const workspaceItems = [
      ["workspace.html", "Projects", "workspace.html"],
      ["workbench.html", "Research workbench", "workbench.html"],
      ["history.html", "Research history", "history.html"]
    ];
    const analysisItems = [
      ["16s.html", "16S identification", "16s.html"],
      ["protein.html", "Protein annotation", "protein.html"],
      ["phylo.html", "Phylogenetics", "phylo.html"],
      ["microbiome.html", "Microbiome analysis", "microbiome.html"]
    ];
    const primaryItems = [
      ["microbiome-studio.html", "Results", "microbiome-studio.html"],
      ["research-assistant.html", "Assistant", "research-assistant.html"]
    ];

    nav.replaceChildren();

    function makeLink(item) {
      const link = document.createElement("a");
      link.href = item[0];
      link.textContent = item[1];
      if (item[2] === currentFile) link.setAttribute("aria-current", "location");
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

      const active = items.some(function (item) { return item[2] === currentFile; });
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

    nav.appendChild(makeGroup("Workspace", workspaceItems));
    nav.appendChild(makeGroup("Analyze", analysisItems));
    primaryItems.forEach(function (item) { nav.appendChild(makeLink(item)); });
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
      if (!open) {
        nav.querySelectorAll("details[open]").forEach(function (item) { item.open = false; });
      } else if (!isDesktop()) {
        // Surface project navigation immediately on mobile, including History.
        const workspaceGroup = nav.querySelector('details.nav-group[data-nav-group="workspace"]');
        if (workspaceGroup) workspaceGroup.open = true;
      }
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
        if (filePart === currentFile) {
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

    // Following a link closes the panel so it never covers the new page.
    nav.addEventListener("click", function (event) {
      const target = event.target;
      if (target instanceof Element && target.closest("a")) setOpen(false);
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
