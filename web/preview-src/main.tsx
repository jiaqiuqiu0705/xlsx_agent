import * as React from "react";
import { createRoot } from "react-dom/client";
import { Viewer, Worker } from "@react-pdf-viewer/core";
import { searchPlugin } from "@react-pdf-viewer/search";
import "@react-pdf-viewer/core/lib/styles/index.css";
import "@react-pdf-viewer/search/lib/styles/index.css";

type PreviewRequest = {
  fileUrl: string;
  fileName?: string;
  keywords?: string[];
};

interface ErrorBoundaryProps {
  children: React.ReactNode;
}
interface ErrorBoundaryState {
  hasError: boolean;
  error: string;
}

class PreviewErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: "" };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error: error.message || String(error) };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="preview-error">
          <p>PDF 预览组件发生错误</p>
          <p className="muted">{this.state.error}</p>
          <p className="muted">请刷新页面后重试。</p>
        </div>
      );
    }
    return this.props.children;
  }
}

function PdfPreviewPanel() {
  const [request, setRequest] = React.useState<PreviewRequest | null>(null);
  const [isLoaded, setIsLoaded] = React.useState(false);
  const [current, setCurrent] = React.useState(0);
  const [total, setTotal] = React.useState(0);
  const [error, setError] = React.useState<string | null>(null);

  // `searchPlugin()` uses hooks internally, so call it directly.
  const searchPluginInstance = searchPlugin();
  const { highlight, clearHighlights, jumpToMatch, jumpToNextMatch, jumpToPreviousMatch } =
    searchPluginInstance;

  React.useEffect(() => {
    function handleMessage(event: MessageEvent) {
      if (event.data?.type === "preview-request") {
        setIsLoaded(false);
        setCurrent(0);
        setTotal(0);
        setError(null);
        const payload = event.data.payload as PreviewRequest;
        setRequest({
          fileUrl: payload?.fileUrl || "",
          fileName: payload?.fileName || "",
          keywords: Array.isArray(payload?.keywords) ? payload.keywords : [],
        });
      }
    }
    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, []);

  React.useEffect(() => {
    if (!isLoaded || !request?.keywords?.length) return;
    let cancelled = false;

    async function run() {
      clearHighlights();
      setCurrent(0);
      setTotal(0);

      const keywords = request.keywords ?? [];
      if (keywords.length === 0) return;

      const flagged = keywords.map((k) => ({
        keyword: k,
        matchCase: false,
        wholeWords: false,
      }));

      try {
        await highlight(flagged);
        if (cancelled) return;
        setTotal(keywords.length);
        setCurrent(keywords.length > 0 ? 1 : 0);
        if (keywords.length > 0) {
          jumpToMatch(0);
        }
      } catch (err) {
        if (!cancelled) {
          console.warn("highlight failed:", err);
        }
      }
    }
    run();
    return () => {
      cancelled = true;
    };
  }, [isLoaded, request?.keywords, highlight, clearHighlights, jumpToMatch]);

  function handlePrev() {
    if (total > 0) {
      jumpToPreviousMatch();
      setCurrent((c) => Math.max(1, c - 1));
    }
  }

  function handleNext() {
    if (total > 0) {
      jumpToNextMatch();
      setCurrent((c) => Math.min(total, c + 1));
    }
  }

  function handleClose() {
    setRequest(null);
    setIsLoaded(false);
    setError(null);
    setCurrent(0);
    setTotal(0);
    window.parent.postMessage({ type: "preview-close" }, "*");
  }

  if (!request) {
    return (
      <div className="preview-empty">
        <p>点击聊天中的来源链接预览报表文件</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="preview-error">
        <p>无法加载文件: {error}</p>
        <p className="muted">请确认文件为 PDF 格式且路径正确。</p>
      </div>
    );
  }

  return (
    <div className="pdf-preview-panel">
      <div className="pdf-preview-toolbar">
        <span className="preview-file-name">
          {request.fileName || "文件预览"}
        </span>
        <span className="preview-match-info">
          {total === 0 ? "0/0" : `${current}/${total}`}
        </span>
        <button type="button" className="preview-nav-btn" onClick={handlePrev} disabled={total === 0}>
          ‹
        </button>
        <button type="button" className="preview-nav-btn" onClick={handleNext} disabled={total === 0}>
          ›
        </button>
        <button type="button" className="preview-close-btn" onClick={handleClose}>
          ✕
        </button>
      </div>
      <div className="pdf-preview-viewer">
        <PreviewErrorBoundary>
          <Worker workerUrl="/preview-dist/pdf.worker.min.js">
            <Viewer
              fileUrl={request.fileUrl}
              plugins={[searchPluginInstance]}
              onDocumentLoad={() => setIsLoaded(true)}
              onError={(err: Error) => {
                setError(err.message || "文件加载失败");
                setIsLoaded(false);
              }}
            />
          </Worker>
        </PreviewErrorBoundary>
      </div>
    </div>
  );
}

const rootEl = document.getElementById("preview-root");
if (rootEl) {
  createRoot(rootEl).render(
    <PreviewErrorBoundary>
      <PdfPreviewPanel />
    </PreviewErrorBoundary>
  );
}
