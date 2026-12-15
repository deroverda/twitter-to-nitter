"use strict";

const path = new URL(location.href).searchParams.get("path") || "/";
const retry = new URL("https://x.com/");
try {
  const target = new URL(path.startsWith("/") ? path : `/${path}`, retry);
  // Copy only path, query and fragment so the link can never leave x.com.
  retry.pathname = target.pathname;
  retry.search = target.search;
  retry.hash = target.hash;
} catch {
  // Unparseable path: fall back to the x.com home page.
}

document.getElementById("retry").href = retry.href;
