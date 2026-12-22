import type { CapabilityType, PluginContext } from "@weivel/typescript/context";
import proxy from "../../../src/plugin.js";
import { isEnded } from "../ended.js";

/** A context that offers no implementation its provider ended, as the host's own stops offering a provider's that died. */
function withoutEnded(context: PluginContext): PluginContext {
  const all = <Implementation>(type: CapabilityType<Implementation>): Implementation[] => context.capabilities.all(type).filter((implementation) => !isEnded(implementation));
  return { ...context, capabilities: { ...context.capabilities, all } };
}

/** The proxy as it ships, under a context whose providers a test can end while it runs. */
export default {
  activate: (context: PluginContext): Promise<void> => proxy.activate(withoutEnded(context)),
  deactivate: (): Promise<void> => proxy.deactivate(),
};
