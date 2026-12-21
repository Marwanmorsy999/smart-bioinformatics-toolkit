/* Homepage hero: a muted, looping background video behind the copy.
   Decorative only: it has no sound, reads no data and sends nothing.
   It plays only while the hero is on screen and the tab is visible. It does
   not play when the visitor prefers reduced motion or has asked to save data:
   the poster frame stays instead. */
(function () {
  "use strict";

  const video = document.getElementById("hp-hero-video");
  if (!video || typeof video.play !== "function") return;
  const reduceQuery = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const saveData = Boolean(navigator.connection && navigator.connection.saveData);

  let onScreen = true;

  video.muted = true;

  function allowed() {
    return !saveData && !(reduceQuery && reduceQuery.matches);
  }

  function sync() {
    if (allowed() && onScreen && document.visibilityState !== "hidden") {
      const attempt = video.play();
      // The browser may refuse, for example in a battery saver mode: the poster stays.
      if (attempt && typeof attempt.catch === "function") attempt.catch(function () {});
    } else if (!video.paused) {
      video.pause();
    }
  }

  if (reduceQuery && typeof reduceQuery.addEventListener === "function") {
    reduceQuery.addEventListener("change", sync);
  }

  if (typeof window.IntersectionObserver === "function") {
    new IntersectionObserver(function (entries) {
      onScreen = entries[entries.length - 1].isIntersecting;
      sync();
    }).observe(video);
  }

  document.addEventListener("visibilitychange", sync);

  sync();
})();
