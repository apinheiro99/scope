import { notFound } from "next/navigation";
import { readReport, findApplication, trackerCanDelete } from "@/lib/scope";
import { loadApplications } from "@/lib/application-source";
import { ReportView } from "@/components/report-view";

export const dynamic = "force-dynamic";

export default async function ReportPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const app = await findApplication(id);
  const report = readReport(id, await loadApplications());
  if (!app && !report) notFound();
  return <ReportView id={id} app={app} report={report?.content ?? null} file={report?.file ?? null} canDelete={trackerCanDelete()} />;
}
