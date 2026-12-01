import { toolsOnLabel } from "@/hooks/useIntegrations";

export type CustomMcpListedTool = {
  name: string;
  description?: string;
};

export function CustomMcpToolChoices({
  tools,
  disabledTools,
  onChange,
}: {
  tools: CustomMcpListedTool[];
  disabledTools: string[];
  onChange: (disabledTools: string[]) => void;
}) {
  const disabled = new Set(disabledTools);
  const names = tools.map((tool) => tool.name);
  const allOn = tools.length > 0 && names.every((name) => !disabled.has(name));

  function toggle(name: string, on: boolean) {
    const next = new Set(disabled);
    if (on) next.delete(name);
    else next.add(name);
    onChange(names.filter((item) => next.has(item)));
  }

  return (
    <div className="ig-tool-choices">
      <div className="ig-tool-list" role="group" aria-label="available tools">
        {tools.map((tool) => {
          const on = !disabled.has(tool.name);
          const desc = tool.description?.trim();
          return (
            <label key={tool.name} className="ig-tool-opt">
              <span className="ig-tool-opt-text">
                <span className="ig-tool-opt-name">{tool.name}</span>
                {desc ? <span className="ig-tool-opt-desc">{desc}</span> : null}
              </span>
              <input
                type="checkbox"
                checked={on}
                onChange={(event) => toggle(tool.name, event.target.checked)}
              />
            </label>
          );
        })}
      </div>
      <div className="ig-tool-foot">
        <span className="ig-tool-count">{toolsOnLabel(tools.length, disabledTools)}</span>
        <button
          type="button"
          className="wb-btn"
          onClick={() => onChange(allOn ? names : [])}
        >
          {allOn ? "deselect all" : "select all"}
        </button>
      </div>
    </div>
  );
}
