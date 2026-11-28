import { Link, Route, Routes } from "react-router";
import { ReviewerProvider, useReviewerApi } from "./components/ReviewerProvider.js";
import { DocumentDetail } from "./pages/DocumentDetail.js";
import { DocumentList } from "./pages/DocumentList.js";

function Header() {
  const reviewer = useReviewerApi();
  return (
    <header className="topbar">
      <Link to="/" className="brand">
        Extraction Review
      </Link>
      <div className="topbar-right">
        {reviewer.name ? (
          <>
            Reviewer: <strong>{reviewer.name}</strong>{" "}
            <button className="link" onClick={reviewer.change}>
              change
            </button>
          </>
        ) : (
          <button className="link" onClick={reviewer.change}>
            Set reviewer name
          </button>
        )}
      </div>
    </header>
  );
}

export function App() {
  return (
    <ReviewerProvider>
      <Header />
      <Routes>
        <Route path="/" element={<DocumentList />} />
        <Route path="/documents/:id" element={<DocumentDetail />} />
      </Routes>
    </ReviewerProvider>
  );
}
