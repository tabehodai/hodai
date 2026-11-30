import { PortalHeader } from "./pilot-ui";

export default function NotFound() {
  return (
    <div className="shell">
      <PortalHeader />
      <main className="narrow-view">
        <div className="intro"><h1>Page not found</h1></div>
        <a className="pilot-button" href="/">Back to home</a>
      </main>
    </div>
  );
}
