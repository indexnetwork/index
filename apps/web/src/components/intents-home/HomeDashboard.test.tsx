import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const loadRadar = vi.fn().mockResolvedValue(undefined);
const setOpen = vi.fn();
const data: { intents: Array<{ id: string; payload: string }>; entriesByIntent: Record<string, unknown[]>; radar: Record<string, unknown> } = {
  intents: [], entriesByIntent: {}, radar: {},
};

vi.mock("@/contexts/AuthContext", () => ({ useAuthContext: () => ({ user: { name: "Ada Lovelace" } }) }));
vi.mock("@/contexts/IntentsDataContext", () => ({
  useIntentsData: () => ({
    intents: data.intents, intentsLoaded: true, radar: data.radar, radarFailed: {}, entriesByIntent: data.entriesByIntent,
    opportunityActionLoading: {}, handleOpportunityAction: vi.fn(), loadRadar,
  }),
}));
vi.mock("@/components/intents-home/agentWindowContext", () => ({
  useAgentWindow: () => ({ setOpen, log: null, setLog: vi.fn(), decisions: {}, decide: vi.fn() }),
}));
vi.mock("@/components/intents-home/undo", () => ({ useUndo: () => vi.fn() }));
vi.mock("@/components/intents-home/homeSectionsContext", () => ({ usePublishHomeSections: () => {} }));
vi.mock("@/components/intents-home/PeopleYouCanHelp", () => ({ default: () => null }));
vi.mock("@/components/intents-home/ConnectAgent", () => ({ HomeAgentNote: () => null }));
vi.mock("@/components/intents-home/useHelpRows", () => ({
  useHelpRows: () => ({ rows: [], setRows: vi.fn(), service: {} }),
}));
vi.mock("@/components/intents-home/usePersonalQuestions", () => ({
  usePersonalQuestions: () => ({ questions: [], all: [], loaded: true, answer: vi.fn() }),
}));

import HomeDashboard from "./HomeDashboard";

const MADE = [{ id: "i1", text: "looking for founders building agent infrastructure" }, { id: "i2", text: "a designer for my app" }];
const home = (state?: unknown) => render(<MemoryRouter initialEntries={[{ pathname: "/", state }]}><HomeDashboard /></MemoryRouter>);

describe("Home, straight from creating intents", () => {
  beforeEach(() => {
    data.intents = MADE.map((m) => ({ id: m.id, payload: m.text }));
    data.entriesByIntent = {};
    data.radar = { i1: {}, i2: {} };
  });

  const NOTE = "your agent is out looking for the right people. the ones it starts talking with show up here.";

  it("opens in progress from the start, saying the agent is out looking", () => {
    home({ looking: MADE });
    expect(screen.getByText(/^in progress/)).toBeTruthy();
    expect(screen.getByText(NOTE)).toBeTruthy();
  });

  it("says it before the intent list has caught up, instead of the welcome", () => {
    data.intents = [];
    home({ looking: MADE.slice(0, 1) });
    expect(screen.getByText(NOTE)).toBeTruthy();
    expect(screen.queryByText("welcome to index.")).toBeNull();
  });

  it("counts the people the agent is talking with once talks start, in place of the note", () => {
    data.entriesByIntent = { i1: [{ stage: "talks", intentId: "i1", item: { opportunityId: "o1", userId: "u1", name: "Grace Hopper" } }] };
    home({ looking: MADE });
    expect(screen.getByText("your agent is talking with 1 person")).toBeTruthy();
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("stops once someone is waiting on each intent", () => {
    const wait = (intentId: string, opportunityId: string, userId: string, name: string) => ({ stage: "awaiting", intentId, item: { opportunityId, userId, name } });
    data.entriesByIntent = { i1: [wait("i1", "o1", "u1", "Grace Hopper")], i2: [wait("i2", "o2", "u2", "Alan Turing")] };
    home({ looking: MADE });
    expect(screen.queryByText(/^in progress/)).toBeNull();
    expect(screen.getByText("Grace Hopper")).toBeTruthy();
  });

  it("is the ordinary Home otherwise", () => {
    home();
    expect(screen.queryByText(/^in progress/)).toBeNull();
    expect(screen.getByText("nobody yet. your agents are still looking.")).toBeTruthy();
  });
});
