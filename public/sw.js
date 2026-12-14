/* FlowStateFx v1.0.1 — Lightweight Network-First PWA Service Worker */
"use strict";
const CACHE_NAME = "flowstatefx-shell-v101";
const SHELL_ASSETS = ["/manifest.json", "/app.css", "/icons/flowstatefx-logo.svg", "/icons/icon-192.png", "/icons/icon-512.png"];
self.addEventListener("install", (event) => { event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(SHELL_ASSETS)).catch(() => {})); self.skipWaiting(); });
self.addEventListener("activate", (event) => { event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))); self.clients.claim(); });
self.addEventListener("fetch", (event) => {
  const req = event.request; if (req.method !== "GET") return;
  const url = new URL(req.url); if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/health") return;
  event.respondWith(fetch(req).then((res) => { if (res && res.ok && res.type === "basic" && /\.(css|js|png|svg|json)$/i.test(url.pathname)) { const c = res.clone(); caches.open(CACHE_NAME).then((x) => x.put(req, c)).catch(() => {}); } return res; }).catch(() => caches.match(req)));
});
