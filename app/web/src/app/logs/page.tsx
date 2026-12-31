import { LogsView } from "@/components/logs/logs-view";
import { seedScreenSnapshot } from "@/lib/screen-seed";
import type { LogsScreenView } from "@/lib/screen-views";

export const dynamic = "force-dynamic";

export default async function LogsPage() {
  return <LogsView initial={await seedScreenSnapshot<LogsScreenView>("logs")} />;
}
