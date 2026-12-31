import { PageHeader } from "@/components/scope-ui";
import { ApplyView } from "@/components/apply-view";
import { ApplyBackdropMount } from "@/components/apply/apply-backdrop-mount";

export const dynamic = "force-dynamic";

export default function ApplyPage() {
  return (
    <div className="relative min-h-screen">
      {/* full-viewport blurred form wallpaper (behind everything) */}
      <ApplyBackdropMount />
      <div className="relative z-10 mx-auto max-w-3xl px-6 py-8">
        <PageHeader
          title="Apply"
          subtitle="SCOPE reads the real application form on your machine and shows it here in plain language, pre-filled from your CV. You check every answer, then submit it yourself. It never submits for you."
        />
        <div className="mt-6">
          <ApplyView />
        </div>
      </div>
    </div>
  );
}
