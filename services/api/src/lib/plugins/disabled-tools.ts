/** Per-connection tool choices for custom MCP servers. Names only; never availability data. */
export type NamedTool = { name?: unknown } | string;

function toolName(tool: NamedTool): string | null {
  if (typeof tool === 'string') {
    const name = tool.trim();
    return name ? name : null;
  }
  if (tool && typeof tool === 'object' && typeof tool.name === 'string') {
    const name = tool.name.trim();
    return name ? name : null;
  }
  return null;
}

export function toolNamesOf(tools: NamedTool[] | null | undefined): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const tool of tools ?? []) {
    const name = toolName(tool);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

/** Tool names the user turned off. Unknown names are dropped. Missing or empty means every tool is on. */
export function normalizeDisabledTools(tools: NamedTool[] | null | undefined, disabled: unknown): string[] {
  if (!Array.isArray(disabled)) return [];
  const allowed = new Set(toolNamesOf(tools));
  const names: string[] = [];
  const seen = new Set<string>();
  for (const item of disabled) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (!name || !allowed.has(name) || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  return names;
}

export function isToolEnabled(disabledTools: unknown, name: string): boolean {
  if (!Array.isArray(disabledTools)) return true;
  return !disabledTools.includes(name);
}

export function filterEnabledTools<T extends { name: string }>(tools: T[], disabledTools: unknown): T[] {
  if (!Array.isArray(disabledTools) || disabledTools.length === 0) return tools;
  const disabled = new Set(disabledTools.filter((item): item is string => typeof item === 'string'));
  return tools.filter((tool) => !disabled.has(tool.name));
}
