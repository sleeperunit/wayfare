import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Workbox } from "workbox-window";
import { App } from "./App";
import "./styles/app.css";
import "./styles/picker.css";
import { ensurePopoverPolyfillIfNeeded } from "./utils/form_aria_sync";

ensurePopoverPolyfillIfNeeded();

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  const workbox = new Workbox("/sw.js");
  workbox.addEventListener("waiting", () => {
    workbox.messageSkipWaiting();
  });
  void workbox.register();
}

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root mount element #root not found");
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
