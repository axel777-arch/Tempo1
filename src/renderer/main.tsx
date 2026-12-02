import React from "react";
import ReactDOM from "react-dom/client";
import { installWebTempoBridge } from "./webBridge";
import App from "./App";
import "./styles.css";

installWebTempoBridge();

class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div className="app-crash-fallback">
          <div className="app-crash-card">
            <span className="eyebrow">RUNTIME RECOVERY</span>
            <h2>TEMPO hit an unexpected display error</h2>
            <p>{this.state.error.message}</p>
            <button
              className="primary-button"
              type="button"
              onClick={() => window.location.reload()}
            >
              Reload workspace
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </React.StrictMode>,
);
