import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, test, vi } from "vitest";

import { CustomMcpToolChoices } from "./CustomMcpToolChoices";

const tools = [
  { name: "list_events", description: "List calendar events" },
  { name: "create_event", description: "Create an event" },
  { name: "ping" },
];

describe("CustomMcpToolChoices", () => {
  test("defaults every tool to checked and shows a deselect all toggle", () => {
    render(<CustomMcpToolChoices tools={tools} disabledTools={[]} onChange={vi.fn()} />);
    const boxes = screen.getAllByRole("checkbox");
    expect(boxes).toHaveLength(3);
    expect(boxes.every((box) => (box as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByText("3 tools")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "deselect all" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "select all" })).toBeNull();
    expect(screen.getByText("list_events")).toBeInTheDocument();
    expect(screen.getByText("List calendar events")).toBeInTheDocument();
    expect(screen.getByText("ping")).toBeInTheDocument();
    const row = screen.getByText("list_events").closest("label");
    expect(row).not.toBeNull();
    const name = screen.getByText("list_events");
    const box = row!.querySelector("input[type='checkbox']");
    expect(box).not.toBeNull();
    expect(Boolean(name.compareDocumentPosition(box!) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);
  });

  test("the single toggle deselects all, then selects all", () => {
    const onChange = vi.fn();
    const { rerender } = render(<CustomMcpToolChoices tools={tools} disabledTools={[]} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "deselect all" }));
    expect(onChange).toHaveBeenCalledWith(["list_events", "create_event", "ping"]);
    rerender(<CustomMcpToolChoices tools={tools} disabledTools={["list_events", "create_event", "ping"]} onChange={onChange} />);
    expect(screen.getAllByRole("checkbox").every((box) => !(box as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByText("0 of 3 tools on")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "select all" }));
    expect(onChange).toHaveBeenLastCalledWith([]);
    expect(screen.queryByRole("button", { name: "deselect all" })).toBeNull();
  });

  test("shows select all when only some tools are on", () => {
    render(<CustomMcpToolChoices tools={tools} disabledTools={["ping"]} onChange={vi.fn()} />);
    expect(screen.getByText("2 of 3 tools on")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "select all" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "deselect all" })).toBeNull();
  });

  test("toggling one checkbox reports the disabled list", () => {
    const onChange = vi.fn();
    render(<CustomMcpToolChoices tools={tools} disabledTools={[]} onChange={onChange} />);
    fireEvent.click(screen.getByRole("checkbox", { name: /create_event/ }));
    expect(onChange).toHaveBeenCalledWith(["create_event"]);
  });
});
