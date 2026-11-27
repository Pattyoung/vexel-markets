import { notFound } from "next/navigation";
import { getScreen, screenKeys } from "../../lib/screens";
import { Website } from "../website";

export function generateStaticParams() {
  return screenKeys.map(key => ({ screen: key ? [key] : [] }));
}

export default async function Page({ params }: { params: Promise<{ screen?: string[] }> }) {
  const { screen = [] } = await params;
  if (screen.length > 1) notFound();
  const key = screen[0] ?? "";
  const content = getScreen(key);
  if (!content) notFound();
  return <Website screen={content} current={key ? `/${key}` : "/"} />;
}
