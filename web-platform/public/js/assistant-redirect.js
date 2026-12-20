/* Legacy route forwarder: assistant.html -> research-assistant.html.
   Preserves query parameters and the fragment so saved links keep working.
   Kept as an external file because the site Content-Security-Policy allows
   only same-origin scripts (script-src 'self'), never inline script. */
(function () {
  "use strict";
  var target = "research-assistant.html" + window.location.search + window.location.hash;
  var link = document.getElementById("assistant-redirect-link");
  if (link) link.href = target;
  window.location.replace(target);
})();
