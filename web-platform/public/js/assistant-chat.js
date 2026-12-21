// Layout behaviour for the Assistant's chat page. research-assistant.js owns the
// chat itself (conversations, search filtering, attachments, sending); this
// module only opens and closes sidebar sections, sizes the message box and
// sends on Enter. It makes no request and stores one UI preference.

const byId = (id) => document.getElementById(id);

const historyToggle = byId("ra-history-toggle");
const searchToggle = byId("ra-search-toggle");
const historyPanel = byId("ra-history-panel");
const searchField = document.querySelector(".ra-history-search");
const searchInput = byId("ra-conversation-search");
const sidebarToggle = byId("ra-sidebar-toggle");
const sidebar = byId("ra-sidebar");
const newConversation = byId("ra-new-conversation");
const attachButton = byId("ra-attach-button");
const fileInput = byId("ra-sequence-file");
const composer = byId("ra-composer");
const input = byId("ra-model-input");
const send = byId("ra-send-model");

// Whether the history list was left open, so a returning visitor sees it again.
const HISTORY_KEY = "sbt.assistant.historyOpen";

function readHistoryPreference() {
  try { return localStorage.getItem(HISTORY_KEY) === "1"; } catch { return false; }
}

function saveHistoryPreference(open) {
  try { localStorage.setItem(HISTORY_KEY, open ? "1" : "0"); } catch { /* storage may be blocked */ }
}

function setHistoryOpen(open, { remember = true } = {}) {
  if (!historyPanel || !historyToggle) return;
  historyPanel.hidden = !open;
  historyToggle.setAttribute("aria-expanded", String(open));
  if (!open) setSearchOpen(false);
  if (remember) saveHistoryPreference(open);
}

function setSearchOpen(open) {
  if (!searchField || !searchToggle) return;
  searchField.hidden = !open;
  searchToggle.setAttribute("aria-expanded", String(open));
}

historyToggle?.addEventListener("click", () => {
  setHistoryOpen(historyToggle.getAttribute("aria-expanded") !== "true");
});

searchToggle?.addEventListener("click", () => {
  const open = searchToggle.getAttribute("aria-expanded") !== "true";
  if (open) {
    setHistoryOpen(true);
    setSearchOpen(true);
    searchInput?.focus();
  } else {
    setSearchOpen(false);
    // A closed search no longer filters the list.
    if (searchInput && searchInput.value) {
      searchInput.value = "";
      searchInput.dispatchEvent(new Event("input", { bubbles: true }));
    }
  }
});

searchInput?.addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    searchToggle?.click();
    searchToggle?.focus();
  }
});

setHistoryOpen(readHistoryPreference(), { remember: false });

// Narrow screens: the sidebar is a drawer opened by #ra-sidebar-toggle
// (research-assistant.js flips its state). Close it after a choice is made.
function drawerOpen() {
  return sidebarToggle?.getAttribute("aria-expanded") === "true" && getComputedStyle(sidebarToggle).display !== "none";
}

function closeDrawer() {
  if (drawerOpen()) sidebarToggle.click();
}

newConversation?.addEventListener("click", () => {
  closeDrawer();
  input?.focus();
});

sidebar?.addEventListener("click", (event) => {
  if (event.target.closest(".ra-conversation-select")) closeDrawer();
});

// A tap on the dimmed backdrop (drawn on the shell itself) closes the drawer.
const shell = document.querySelector(".ra-shell");
shell?.addEventListener("click", (event) => {
  if (event.target === shell) closeDrawer();
});

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && drawerOpen()) {
    closeDrawer();
    sidebarToggle.focus();
  }
});

// The plus button opens the existing file picker.
attachButton?.addEventListener("click", () => fileInput?.click());

// The message box grows with its text, up to a limit, then scrolls.
const MAX_INPUT_HEIGHT = 220;

function fitInput() {
  if (!input) return;
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, MAX_INPUT_HEIGHT)}px`;
  input.style.overflowY = input.scrollHeight > MAX_INPUT_HEIGHT ? "auto" : "hidden";
}

input?.addEventListener("input", fitInput);
// The chat script clears the box after sending; size it again afterwards.
composer?.addEventListener("submit", () => { setTimeout(fitInput, 0); });

// Enter sends, Shift+Enter starts a new line. Text being composed with an
// input method editor is left alone.
input?.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
  event.preventDefault();
  if (send && !send.disabled) composer?.requestSubmit(send);
});

fitInput();
