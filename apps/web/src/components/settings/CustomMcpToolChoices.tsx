import { toolsOnLabel } from "@/hooks/useIntegrations";

export type CustomMcpListedTool = {
  name: string;
  description?: string;
};

export function CustomMcpToolChoices({ tools }: { tools: CustomMcpListedTool[] }) {
  return (
    <div className="ig-tool-choices">
      <div className="ig-tool-list" role="list" aria-label="available tools">
        {tools.map((tool) => {
          const desc = tool.description?.trim();
          return (
            <div key={tool.name} className="ig-tool-opt" role="listitem">
              <span className="ig-tool-opt-text">
                <span className="ig-tool-opt-name">{tool.name}</span>
                {desc ? <span className="ig-tool-opt-desc">{desc}</span> : null}
              </span>
            </div>
          );
        })}
      </div>
      <div className="ig-tool-foot">
        <span className="ig-tool-count">{toolsOnLabel(tools.length)}</span>
      </div>
    </div>
  );
}
