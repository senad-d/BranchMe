import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerBranchMeCommand } from "./commands/branchme-command.ts";
import { registerGitContextAwareness } from "./git-context.ts";
import { withGitTransport } from "./git-transport.ts";
import { branchMeVerdict, withStructuredResults } from "./structured-result.ts";
import { registerBranchMeTools } from "./tools/branchme-tools.ts";

export function branchMeExtension(pi: ExtensionAPI): void {
  registerBranchMeCommand(pi);
  const structured = withStructuredResults(pi, branchMeVerdict);
  registerBranchMeTools({ registerTool: structured.registerTool.bind(structured), exec: withGitTransport(pi).exec });
  registerGitContextAwareness(pi);
}

export default branchMeExtension;
