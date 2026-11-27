import { readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";

// Native Session resolves every rule from the selected owner registry.
// Verify the actual deployment bundle, not an incidental developer checkout.
export function validateProtocolToolRules(registryPath, ownerRoot) {
  const registry = JSON.parse(readFileSync(registryPath, "utf8"));
  const root = realpathSync(ownerRoot);
  const protocols = Object.entries(registry.protocols ?? {});
  if (!protocols.length) throw Error("No protocols in " + registryPath);
  for (const [id, protocol] of protocols) {
    const rule = protocol.tools_use;
    const endpoint = protocol.request?.endpoint;
    if (typeof rule !== "string" || !rule || isAbsolute(rule) || /^[A-Za-z]:|^\\/.test(rule))
      throw Error(id + ": tools_use must be a relative rule path");
    const path = realpathSync(resolve(dirname(registryPath), rule));
    const offset = relative(root, path);
    if (!offset || offset === ".." || offset.startsWith(".." + sep) || isAbsolute(offset))
      throw Error(id + ": tools_use escapes its deployment bundle");
    const rules = JSON.parse(readFileSync(path, "utf8"));
    if (!["indexed_delta_batch", "completed_item"].includes(rules[endpoint]?.stream?.mode))
      throw Error(id + ": missing matching tools_use stream rule for " + endpoint);
  }
  return protocols.length;
}

export function validatePackagedProtocolToolRules(appRoot) {
  return [
    validateProtocolToolRules(resolve(appRoot, "session-backend/configs/model_protocol.json"),
      resolve(appRoot, "session-backend")),
    validateProtocolToolRules(resolve(appRoot, "configs/model_protocol.json"), appRoot),
  ];
}
