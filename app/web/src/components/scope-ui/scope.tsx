import { cn } from "@/lib/cn";

/** Root of a page body. The tokens are global (styles/tokens.css); the class lets the app chrome recognize the page. */
export function Scope({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("scope", className)} {...props} />;
}
