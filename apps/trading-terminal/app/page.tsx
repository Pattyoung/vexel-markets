import { Frame } from "@vexel/ui";
import { CustomerWorkspace } from "@vexel/ui/demo-workspace";

export default function Page() {
  return <Frame label="Trading terminal" dark><CustomerWorkspace page="/" terminal /></Frame>;
}
