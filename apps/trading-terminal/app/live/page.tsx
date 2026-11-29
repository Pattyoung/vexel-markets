import { Frame } from "@vexel/ui";
import { LiveTerminal } from "./terminal";

export default function Page(){
  return <Frame label="Live account terminal" badge="Isolated account gateway" dark><LiveTerminal /></Frame>;
}
