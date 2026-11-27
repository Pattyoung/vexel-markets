import { notFound } from "next/navigation";
import { getScreen, screenKeys } from "../../lib/screens";
import { ScreenPage } from "../screen-page";

export function generateStaticParams() {
  return screenKeys.map(key => ({ screen: key ? [key] : [] }));
}

export default async function Page({ params }: { params: Promise<{ screen?: string[] }> }) {
  const { screen = [] } = await params;
  if (screen.length > 1) notFound();
  const key = screen[0] ?? "";
  const content = getScreen(key);
  if (!content) notFound();
  return <ScreenPage screen={content} current={key ? `/${key}` : "/"} />;
}
