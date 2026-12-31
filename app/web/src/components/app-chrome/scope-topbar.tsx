// Shared top bar of the SCOPE app chrome (approved reference mock): the SCOPE wordmark, the product description and the slogan.
// Mounted once by AppShell for every adopted route (see ADOPTED_CHROME_ROUTES there); routes never render it themselves.
import Image from "next/image";
import "./scope-chrome.css";

export function ScopeTopbar() {
  return (
    <header className="scope-topbar" data-testid="scope-topbar">
      <Image src="/brand/scope-wordmark-approved.png" alt="SCOPE" width={2172} height={724} priority className="scope-topbar-wordmark h-[68px] w-auto shrink-0" />
      <p className="scope-topbar-tag hidden md:block">Search and classification of<br />opportunities for professional employment</p>
      <p className="scope-topbar-slogan hidden xl:block">Intelligent search. Precise matches. Real opportunities.</p>
    </header>
  );
}
