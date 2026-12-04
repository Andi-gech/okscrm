import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource/poppins/300.css";
import "@fontsource/poppins/400.css";
import "@fontsource/poppins/500.css";
import "@fontsource/poppins/600.css";
import "@fontsource/poppins/700.css";
import "@fontsource/poppins/800.css";
import App from "./ui/App";
import "./ui/styles.css";
import "./ui/veritas-theme.css";

// A crash anywhere in the render tree would otherwise white-screen the whole
// workspace. This keeps a usable "Reload" screen in production builds.
class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error, info: unknown) {
    console.error("[okscrm] render error", error, info);
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 32, fontFamily: "system-ui, sans-serif", color: "#f5f5f6", background: "#030303", minHeight: "100vh" }}>
          <h1 style={{ fontSize: 20 }}>OKSCRM hit an unexpected error</h1>
          <p style={{ opacity: 0.8 }}>{String(this.state.error.message || this.state.error)}</p>
          <button
            type="button"
            style={{ marginTop: 12, padding: "10px 16px", borderRadius: 999, border: "1px solid rgba(255,255,255,0.18)", background: "linear-gradient(135deg,#6366f1,#8b5cf6 48%,#f43f5e)", color: "#fff", cursor: "pointer" }}
            onClick={() => { this.setState({ error: null }); location.reload(); }}
          >
            Reload
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

window.addEventListener("error", (event) => console.error("[okscrm] window error", event.error || event.message));
window.addEventListener("unhandledrejection", (event) => console.error("[okscrm] unhandled rejection", event.reason));

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
