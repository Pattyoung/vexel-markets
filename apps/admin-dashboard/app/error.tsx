"use client";

import { Button, State } from "@vexel/ui";

export default function ErrorScreen({ reset }: { reset: () => void }) {
  return <main className="workspace"><State title="Workspace unavailable" error><Button onClick={reset}>Try again</Button></State></main>;
}
