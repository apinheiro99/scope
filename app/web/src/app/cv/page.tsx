import { CvEditor } from "@/components/cv-editor";
import { readResumes } from "@/lib/resumes-source";

export const dynamic = "force-dynamic";

export default async function CvPage() {
  const { view, error } = await readResumes();
  return <CvEditor view={view} error={error} />;
}
