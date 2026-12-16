/* global location, URLSearchParams, document, history, BroadcastChannel, setTimeout, window */
// Where a sign-in page (OAuth 2.0) sends the browser back to OSSys. What it was given
// (the query, or the fragment) is posted, with its state, on the channel the Net module listens on;
// the program that chose that state takes it from there. The code is taken out of the address and
// the tab closes itself. Nothing here is kept, and nothing else of OSSys runs in this tab.
(function () {
  var query = location.search.slice(1) || location.hash.slice(1);
  var params = new URLSearchParams(query);
  var state = params.get("state") || "";
  var said = document.getElementById("said");
  history.replaceState(null, "", location.pathname);
  if (!state || typeof BroadcastChannel !== "function") {
    said.textContent = "This page is where signing in comes back to OSSys, and nothing came back to it here.";
    return;
  }
  var channel = new BroadcastChannel("ossys-oauth-redirect");
  channel.postMessage({ state: state, query: query });
  channel.close();
  var error = params.get("error");
  said.textContent = error
    ? "Signing in did not work (" + error + (params.get("error_description") ? ": " + params.get("error_description") : "") + "). OSSys has been told. This tab can be closed."
    : "Signed in. OSSys has it now; this tab can be closed.";
  setTimeout(function () { window.close(); }, error ? 4000 : 300);
})();
