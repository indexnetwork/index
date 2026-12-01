import { render, screen } from "@testing-library/react";
import { describe, expect, test } from "vitest";

import { CustomMcpToolChoices } from "./CustomMcpToolChoices";

const tools = [
  { name: "list_events", description: "List calendar events" },
  { name: "create_event", description: "Create an event" },
  { name: "ping" },
];

describe("CustomMcpToolChoices", () => {
  test("lists each tool and the count, with no checkboxes or toggle", () => {
    render(<CustomMcpToolChoices tools={tools} />);
    expect(screen.getByText("list_events")).toBeInTheDocument();
    expect(screen.getByText("List calendar events")).toBeInTheDocument();
    expect(screen.getByText("create_event")).toBeInTheDocument();
    expect(screen.getByText("ping")).toBeInTheDocument();
    expect(screen.getByText("3 tools")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });
});
