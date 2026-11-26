import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./styles/globals.css";

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
        RSPi Web
      </div>
    </StrictMode>,
  );
}
